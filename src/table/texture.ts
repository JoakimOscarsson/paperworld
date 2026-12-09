/**
 * The table's own texture as a fallback: while the markers give the pose, small patches of the surface
 * around them (wood grain, fabric, a stain, the table's edge) are picked, placed on the table plane (z = 0)
 * through that pose and checked frame after frame. A patch that keeps turning up where its place on the
 * plane projects is on the table; one that drifts (a wall, a cable, a cup: not on the plane) is dropped.
 * With no marker in view, the checked patches are searched for around where the motion so far puts them,
 * and the pose fitted to them carries tracking on until a marker is back.
 *
 * Patches are compared by normalised cross-correlation, and their picture is renewed on every good match,
 * so they follow the slow change of perspective. The places stay fixed: a renewed picture can wander a
 * little over the texture, but the pose cannot drift with it.
 */
import type { Gray } from '../image';
import { apply, cameraCentre, project, transpose, type Intrinsics, type Pose } from './math';
import { fitPose } from './poseSolve';

/** Patch side (odd), px. */
const P = 9;
const HP = (P - 1) >> 1;

interface Patch {
  /** place on the table plane */
  X: number;
  Y: number;
  /** picture, normalised (zero mean, unit length) */
  pic: Float32Array;
  /** frames found where it projects / not */
  good: number;
  bad: number;
  /** where it was last found */
  u: number;
  v: number;
  /** frames since it was last searched for successfully */
  age: number;
}

export interface TextureFit {
  pose: Pose;
  rms: number;
  points: number;
  /** image positions of the patches that fitted (u, v, …), for drawing */
  image: number[];
}

export class TextureTracker {
  readonly patches: Patch[] = [];
  private buf = new Float32Array(P * P);
  private frame = 0;

  constructor(
    public maxPatches = 100,
    /** good frames before a patch is trusted */
    public minGood = 3,
    /** grid cell for picking new patches, px */
    private cell = 24,
  ) {}

  reset(): void {
    this.patches.length = 0;
  }

  get trusted(): number {
    let n = 0;
    for (const p of this.patches) n += this.ok(p) ? 1 : 0;
    return n;
  }

  private ok(p: Patch): boolean {
    return p.good >= this.minGood && p.bad * 3 <= p.good;
  }

  /** Samples the normalised picture at integer (x, y); false if outside or flat. */
  private sample(g: Gray, x: number, y: number, out: Float32Array): boolean {
    if (x < HP || y < HP || x >= g.w - HP || y >= g.h - HP) return false;
    let s = 0;
    for (let j = 0, k = 0; j < P; j++) for (let i = 0, o = (y - HP + j) * g.w + x - HP; i < P; i++, k++) s += out[k] = g.data[o + i];
    const m = s / (P * P);
    let ss = 0;
    for (let k = 0; k < P * P; k++) (out[k] -= m), (ss += out[k] * out[k]);
    if (ss < P * P * 16) return false;
    const n = 1 / Math.sqrt(ss);
    for (let k = 0; k < P * P; k++) out[k] *= n;
    return true;
  }

  /** NCC of `pic` with the picture at integer (x, y) (−1 if outside). */
  private score(g: Gray, pic: Float32Array, x: number, y: number): number {
    if (x < HP || y < HP || x >= g.w - HP || y >= g.h - HP) return -1;
    let s = 0, sp = 0, ss = 0;
    for (let j = 0, k = 0; j < P; j++)
      for (let i = 0, o = (y - HP + j) * g.w + x - HP; i < P; i++, k++) {
        const v = g.data[o + i];
        s += v;
        sp += v * pic[k];
        ss += v * v;
      }
    // pic has zero mean: Σ(v − m)·pic = Σ v·pic
    const vv = ss - (s * s) / (P * P);
    return vv > P * P * 4 ? sp / Math.sqrt(vv) : -1;
  }

  /**
   * Searches for `p` within `r` px of (u, v): coarse (step 2) then fine, then a sub-pixel peak. Null if
   * no match of NCC ≥ `min`, or the best is not clearly better than elsewhere.
   */
  private find(g: Gray, p: Patch, u: number, v: number, r: number, min: number): [number, number, number] | null {
    const cx = Math.round(u), cy = Math.round(v);
    let best = -2, bx = cx, by = cy;
    const step = r > 3 ? 2 : 1;
    for (let dy = -r; dy <= r; dy += step)
      for (let dx = -r; dx <= r; dx += step) {
        const s = this.score(g, p.pic, cx + dx, cy + dy);
        if (s > best) (best = s), (bx = cx + dx), (by = cy + dy);
      }
    if (step > 1) {
      const x0 = bx, y0 = by;
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++) {
          if (!dx && !dy) continue;
          const s = this.score(g, p.pic, x0 + dx, y0 + dy);
          if (s > best) (best = s), (bx = x0 + dx), (by = y0 + dy);
        }
    }
    if (best < min) return null;
    // sub-pixel: a parabola through the neighbours on each axis
    const l = this.score(g, p.pic, bx - 1, by), rr = this.score(g, p.pic, bx + 1, by);
    const t = this.score(g, p.pic, bx, by - 1), b = this.score(g, p.pic, bx, by + 1);
    const ox = l > -1 && rr > -1 ? (0.5 * (l - rr)) / (l - 2 * best + rr || -1e-9) : 0;
    const oy = t > -1 && b > -1 ? (0.5 * (t - b)) / (t - 2 * best + b || -1e-9) : 0;
    return [bx + Math.max(-0.5, Math.min(0.5, ox)), by + Math.max(-0.5, Math.min(0.5, oy)), best];
  }

  /** Renews a patch's picture where it was found (its look changes slowly with the viewpoint). */
  private renew(g: Gray, p: Patch, x: number, y: number): void {
    if (this.sample(g, Math.round(x), Math.round(y), this.buf)) p.pic.set(this.buf);
  }

  /** The place on the table plane under image point (x, y), or null if the ray is too grazing. */
  private onTable(K: Intrinsics, pose: Pose, x: number, y: number): [number, number] | null {
    const C = cameraCentre(pose), r = apply(transpose(pose.R), [(x - K.cx) / K.f, (y - K.cy) / K.f, 1]);
    if (-r[2] / Math.hypot(r[0], r[1], r[2]) < 0.1 || C[2] <= 0) return null;
    const s = -C[2] / r[2];
    return [C[0] + s * r[0], C[1] + s * r[1]];
  }

  /**
   * With a pose from the markers: follows every patch from the last frame (searching around where its
   * place projects), places it anew under this pose (so a fallback starts from the latest pose, with the
   * markers' own small errors, and only drifts from there), counts how often it moved as a point on the
   * table would (one on a wall or a cup does not: it is dropped), and picks new ones where there are few.
   * `avoid`: screen quads (8 numbers each) not to pick patches in (the markers and their paper).
   * `rePlace`: false while the pose itself comes from the texture (the places then stay as they were).
   */
  learn(g: Gray, K: Intrinsics, pose: Pose, avoid: ArrayLike<number>[] = [], rePlace = true, tol = 2.5): void {
    this.frame++;
    const uv = [0, 0];
    for (let i = this.patches.length - 1; i >= 0; i--) {
      const p = this.patches[i];
      const q = project(K, pose, [p.X, p.Y, 0], uv);
      if (!q || q[0] < HP + 2 || q[1] < HP + 2 || q[0] > g.w - HP - 3 || q[1] > g.h - HP - 3) {
        this.patches.splice(i, 1);
        continue;
      }
      const f = this.find(g, p, q[0], q[1], 5, 0.75);
      if (!f) {
        if (++p.bad >= 3) this.patches.splice(i, 1);
        continue;
      }
      if (Math.hypot(f[0] - q[0], f[1] - q[1]) < tol) p.good++;
      else p.bad++;
      (p.u = f[0]), (p.v = f[1]), (p.age = 0);
      this.renew(g, p, f[0], f[1]);
      if (rePlace) {
        const X = this.onTable(K, pose, f[0], f[1]);
        if (!X) {
          this.patches.splice(i, 1);
          continue;
        }
        (p.X = X[0]), (p.Y = X[1]);
      }
      if (p.bad >= 3 && p.bad * 2 > p.good) this.patches.splice(i, 1);
    }
    if (rePlace && this.frame % 3 === 0 && this.patches.length < this.maxPatches) this.pick(g, K, pose, avoid);
  }

  private pick(g: Gray, K: Intrinsics, pose: Pose, avoid: ArrayLike<number>[]): void {
    const c = this.cell, W = g.w, H = g.h, d = g.data;
    const taken = new Set<number>();
    const uv = [0, 0];
    for (const p of this.patches) {
      const q = project(K, pose, [p.X, p.Y, 0], uv);
      if (q) taken.add(Math.floor(q[1] / c) * 1000 + Math.floor(q[0] / c));
    }
    const inQuad = (x: number, y: number, q: ArrayLike<number>) => {
      // grown by a fifth about its centre, so a marker's surroundings (its paper's edge) count too
      const mx = (q[0] + q[2] + q[4] + q[6]) / 4, my = (q[1] + q[3] + q[5] + q[7]) / 4;
      let sign = 0;
      for (let k = 0; k < 4; k++) {
        const ax = mx + (q[2 * k] - mx) * 1.6, ay = my + (q[2 * k + 1] - my) * 1.6;
        const bx = mx + (q[(2 * k + 2) % 8] - mx) * 1.6, by = my + (q[(2 * k + 3) % 8] - my) * 1.6;
        const cr = Math.sign((bx - ax) * (y - ay) - (by - ay) * (x - ax));
        if (sign && cr && cr !== sign) return false;
        sign = sign || cr;
      }
      return true;
    };
    for (let cy = 0; cy + c <= H; cy += c)
      for (let cx = 0; cx + c <= W; cx += c) {
        if (this.patches.length >= this.maxPatches) return;
        if (taken.has((cy / c) * 1000 + cx / c)) continue;
        // the strongest corner in the cell (the smaller eigenvalue of the gradients' structure tensor),
        // on every other pixel
        let best = 0, bx = 0, by = 0;
        for (let y = cy + HP + 1; y < cy + c - HP - 1; y += 2)
          for (let x = cx + HP + 1; x < cx + c - HP - 1; x += 2) {
            let a = 0, b = 0, e = 0;
            for (let j = -2; j <= 2; j += 2)
              for (let i = -2; i <= 2; i += 2) {
                const o = (y + j) * W + x + i;
                const gx = d[o + 1] - d[o - 1], gy = d[o + W] - d[o - W];
                (a += gx * gx), (b += gx * gy), (e += gy * gy);
              }
            const tr = a + e, det = a * e - b * b;
            const lmin = tr / 2 - Math.sqrt(Math.max(0, (tr * tr) / 4 - det));
            if (lmin > best) (best = lmin), (bx = x), (by = y);
          }
        if (best < 9 * 40) continue; // a texture too faint to find again
        if (avoid.some((q) => inQuad(bx, by, q))) continue;
        // its place on the table: the ray through it, cut with z = 0, not too grazing
        const X = this.onTable(K, pose, bx, by);
        if (!X) continue;
        const pic = new Float32Array(P * P);
        if (!this.sample(g, bx, by, pic)) continue;
        this.patches.push({ X: X[0], Y: X[1], pic, good: 0, bad: 0, u: bx, v: by, age: 0 });
      }
  }

  /**
   * No marker to go by: finds the trusted patches around where `pred` puts them (within `r` px) and fits
   * the pose to them. Null if too few are found, or they do not agree on a pose.
   */
  track(g: Gray, K: Intrinsics, pred: Pose, r = 10): TextureFit | null {
    const world: number[] = [], image: number[] = [];
    const found: Patch[] = [];
    const uv = [0, 0];
    let tried = 0;
    for (const p of this.patches) {
      if (!this.ok(p)) continue;
      const q = project(K, pred, [p.X, p.Y, 0], uv);
      if (!q || q[0] < HP || q[1] < HP || q[0] >= g.w - HP || q[1] >= g.h - HP) continue;
      tried++;
      const f = this.find(g, p, q[0], q[1], r, 0.7);
      if (!f) continue;
      world.push(p.X, p.Y, 0);
      image.push(f[0], f[1]);
      found.push(p);
    }
    if (found.length < 6 || found.length < 0.4 * tried) return null;
    let fit = fitPose(K, world, image, pred, 10, 1.5);
    if (!fit) return null;
    // again on the ones that agree
    const w2: number[] = [], i2: number[] = [], f2: Patch[] = [];
    for (let i = 0; i < found.length; i++)
      if (Math.abs(fit.residuals[i]) < 2) w2.push(world[3 * i], world[3 * i + 1], 0), i2.push(image[2 * i], image[2 * i + 1]), f2.push(found[i]);
    if (f2.length < 6 || f2.length < 0.6 * found.length) return null;
    fit = fitPose(K, w2, i2, fit.pose, 6, 1.5);
    if (!fit || fit.rms > 1.2 || cameraCentre(fit.pose)[2] <= 0) return null;
    for (let i = 0; i < f2.length; i++) {
      const p = f2[i];
      (p.u = i2[2 * i]), (p.v = i2[2 * i + 1]), (p.age = 0);
      this.renew(g, p, p.u, p.v);
    }
    return { pose: fit.pose, rms: fit.rms, points: f2.length, image: i2 };
  }
}
