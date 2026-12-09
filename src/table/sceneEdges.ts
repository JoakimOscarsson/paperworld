/**
 * Straight edges on the table that are not markers: the paper sheets the markers are drawn on, the table's
 * own edge, tape, a book's side, a seam. Like the texture (texture.ts), they are learned only while the
 * markers give a good pose, and they never move the markers' map; they fill in for the markers: more edges
 * for the pose fit, and tracking carried on while no marker is in view (a pan across the table between two
 * markers, with a sheet's corner or the table's edge still in view).
 *
 * Learning: every few frames a light line detector finds straight dark-to-light steps in the picture
 * (`detectSegments`). Each is put on the table plane (z = 0) through the pose and merged with an edge
 * already on the list if it lies on the same line, with the light on the same side. An edge counts once it
 * has been seen in the same place from views a little apart: one that is not on the table (above it, or
 * standing up: a cup, a wall, a hand) lands somewhere else from each view, and never gathers enough sightings.
 * One that stops turning up where it should (a sheet moved, something taken away) is dropped.
 *
 * Using them: `sampleSceneEdges` searches across each trusted edge where a pose puts it, exactly as the
 * markers' outlines are searched (edgeModel.ts), and the points go into the same edge fit. On their own they
 * only carry a pose on from the last frames: sheets all look alike, and edges repeat.
 */
import type { Gray } from '../image';
import { bilinear } from '../image';
import { apply, cameraCentre, transpose, type Intrinsics, type Pose, type V3 } from './math';
import type { EdgeOptions, EdgeSet } from './edgeModel';

/** A straight edge in the picture: from A to B, with the light side towards (nx, ny). */
export interface Segment {
  ax: number;
  ay: number;
  bx: number;
  by: number;
  nx: number;
  ny: number;
  /** how strong the step is, grey levels */
  contrast: number;
}

/** An edge on the table plane: the line n · p = c (n the unit normal towards the light side), between s0 and s1 along it. */
export interface SceneLine {
  id: number;
  nx: number;
  ny: number;
  c: number;
  s0: number;
  s1: number;
  /** detections merged into it */
  seen: number;
  /** frames it was measured where the pose put it, found there or not */
  hits: number;
  missed: number;
  /** total weight of its sightings (for averaging) */
  weight: number;
  /** directions it was found from (unit, from the edge to the camera), a few kept far apart */
  views: V3[];
  /** frame it was last seen on */
  last: number;
  trusted: boolean;
}

/** A trusted edge as saved with a calibration. */
export interface SavedLine {
  nx: number;
  ny: number;
  c: number;
  s0: number;
  s1: number;
  seen: number;
}

export class SceneEdges {
  readonly lines: SceneLine[] = [];
  private nextId = 1;
  private frame = 0;
  params = {
    /** run the detector to learn every this many good frames */
    every: 6,
    /** shortest edge picked, px */
    minLen: 36,
    /** least step, grey levels (Sobel, per pixel) */
    minGrad: 12,
    /** most edges kept */
    maxLines: 60,
    /** hits before an edge is trusted, and how far apart their views must be (rad) */
    minSeen: 8,
    minSpread: 0.12,
  };
  /** The segments found on the last detection (debug view). */
  lastSegments: Segment[] = [];

  reset(): void {
    this.lines.length = 0;
    this.lastSegments = [];
  }

  /** The trusted edges, to save with a calibration. */
  export(): SavedLine[] {
    return this.trusted.map((l) => ({ nx: +l.nx.toFixed(5), ny: +l.ny.toFixed(5), c: +l.c.toFixed(4), s0: +l.s0.toFixed(3), s1: +l.s1.toFixed(3), seen: l.seen }));
  }

  /**
   * Puts back saved edges, as candidates: sheets get moved between sessions, so each has to be found in
   * its place again (from views spread apart) before it is used. Ones that are not there are soon dropped.
   */
  restore(saved: readonly SavedLine[]): void {
    for (const l of saved) this.lines.push({ id: this.nextId++, nx: l.nx, ny: l.ny, c: l.c, s0: l.s0, s1: l.s1, seen: Math.max(2, l.seen), hits: 0, missed: 0, weight: 10, views: [], last: this.frame, trusted: false });
  }

  get trusted(): SceneLine[] {
    return this.lines.filter((l) => l.trusted);
  }

  /**
   * Learns from a frame with a good pose from the markers. `markers`: their corners on the table (their own
   * edges are modelled already, and are left out).
   */
  learn(g: Gray, K: Intrinsics, pose: Pose, markers: readonly (readonly V3[])[], sizes: readonly number[]): void {
    this.frame++;
    // the edges in view: where they should be?
    if (this.frame % 2 === 0) this.check(g, K, pose);
    if (this.frame % this.params.every) return;
    const segs = detectSegments(g, this.params.minLen, this.params.minGrad);
    this.lastSegments = segs;
    const C = cameraCentre(pose);
    if (C[2] <= 0) return;
    const Rt = transpose(pose.R);
    const toTable = (x: number, y: number): [number, number] | null => {
      const d = apply(Rt, [(x - K.cx) / K.f, (y - K.cy) / K.f, 1]);
      // grazing rays put a point far off for a pixel's error
      if (-d[2] / Math.hypot(d[0], d[1], d[2]) < 0.12) return null;
      const s = -C[2] / d[2];
      return [C[0] + s * d[0], C[1] + s * d[1]];
    };
    const near = (x: number, y: number) =>
      markers.some((m, i) => {
        const cx = (m[0][0] + m[1][0] + m[2][0] + m[3][0]) / 4, cy = (m[0][1] + m[1][1] + m[2][1] + m[3][1]) / 4;
        return Math.hypot(x - cx, y - cy) < 0.85 * sizes[i];
      });
    const seenNow = new Set<number>();
    for (const sg of segs) {
      const A = toTable(sg.ax, sg.ay), B = toTable(sg.bx, sg.by);
      const mx = (sg.ax + sg.bx) / 2, my = (sg.ay + sg.by) / 2;
      const Lp = toTable(mx + 3 * sg.nx, my + 3 * sg.ny), M = toTable(mx, my);
      if (!A || !B || !Lp || !M) continue;
      // a marker's own outline
      if (near(A[0], A[1]) || near(B[0], B[1]) || near(M[0], M[1])) continue;
      const len = Math.hypot(B[0] - A[0], B[1] - A[1]);
      if (len < 0.3) continue;
      const ux = (B[0] - A[0]) / len, uy = (B[1] - A[1]) / len;
      let nx = -uy, ny = ux;
      if (nx * (Lp[0] - M[0]) + ny * (Lp[1] - M[1]) < 0) (nx = -nx), (ny = -ny);
      const c = nx * M[0] + ny * M[1];
      // along the line: the direction (−n_y, n_x)
      const sa = -ny * A[0] + nx * A[1], sb = -ny * B[0] + nx * B[1];
      const dist = Math.hypot(M[0] - C[0], M[1] - C[1], C[2]);
      const w = Math.min(3, Math.hypot(sg.bx - sg.ax, sg.by - sg.ay) / 60) * Math.min(1, C[2] / dist + 0.2);
      // the same line: the same way round, close in angle and offset, overlapping or nearly
      const tol = 0.02 * dist + 0.04;
      let match: SceneLine | null = null;
      for (const l of this.lines) {
        if (l.nx * nx + l.ny * ny < Math.cos(0.07)) continue;
        if (Math.abs(l.nx * A[0] + l.ny * A[1] - l.c) > tol || Math.abs(l.nx * B[0] + l.ny * B[1] - l.c) > tol) continue;
        const ls0 = Math.min(sa, sb), ls1 = Math.max(sa, sb);
        if (ls0 > l.s1 + 1 || ls1 < l.s0 - 1) continue;
        match = l;
        break;
      }
      if (!match) {
        if (this.lines.length >= this.params.maxLines) this.evict();
        this.lines.push({ id: this.nextId++, nx, ny, c, s0: Math.min(sa, sb), s1: Math.max(sa, sb), seen: 1, hits: 0, missed: 0, weight: w, views: [], last: this.frame, trusted: false });
        seenNow.add(this.nextId - 1);
        continue;
      }
      if (seenNow.has(match.id)) continue;
      seenNow.add(match.id);
      // averaged in (the weight capped, so it follows a little if it was placed slightly off at first)
      const W = Math.min(match.weight, 30);
      let ax = match.nx * W + nx * w, ay = match.ny * W + ny * w;
      const an = Math.hypot(ax, ay);
      (ax /= an), (ay /= an);
      match.c = (match.c * W + c * w) / (W + w);
      match.nx = ax;
      match.ny = ay;
      match.weight = W + w;
      match.s0 = Math.min(match.s0, sa, sb);
      match.s1 = Math.max(match.s1, sa, sb);
      match.seen++;
      match.last = this.frame;
    }
    // sighted once and not again for a while: not on the table, or a passing thing
    for (let i = this.lines.length - 1; i >= 0; i--) {
      const l = this.lines[i];
      if (!l.trusted && this.frame - l.last > 40 * this.params.every) this.lines.splice(i, 1);
    }
  }

  /** Trusted edges the pose puts in view: found there? Ones that keep being missed are dropped. */
  /**
   * Every edge sighted twice or more, measured where the pose puts it: found there (within a couple of
   * pixels, along most of its length) is a hit, from this view. An edge is trusted once hit from views
   * spread apart: one that is not on the table, or was placed a little off, misses from some of them.
   * Edges that keep missing are dropped.
   */
  private check(g: Gray, K: Intrinsics, pose: Pose): void {
    const C = cameraCentre(pose);
    for (let i = this.lines.length - 1; i >= 0; i--) {
      const l = this.lines[i];
      if (l.seen < 2) continue;
      const es = emptySet();
      sampleSceneEdges(g, K, pose, [l], { search: 2.5, minGrad: 8 }, es);
      if (es.tried < 6) continue;
      if (es.image.length / 2 >= 0.6 * es.tried) {
        l.hits++;
        l.missed = Math.max(0, l.missed - 0.5);
        l.last = this.frame;
        const m = (l.s0 + l.s1) / 2, mx = l.nx * l.c - l.ny * m, my = l.ny * l.c + l.nx * m;
        const d = Math.hypot(C[0] - mx, C[1] - my, C[2]);
        const v: V3 = [(C[0] - mx) / d, (C[1] - my) / d, C[2] / d];
        if (l.views.every((u) => u[0] * v[0] + u[1] * v[1] + u[2] * v[2] < Math.cos(0.05))) {
          l.views.push(v);
          if (l.views.length > 8) l.views.splice(1, 1);
        }
        if (!l.trusted && l.hits >= this.params.minSeen && spread(l.views) >= this.params.minSpread && l.missed * 3 <= l.hits) l.trusted = true;
      } else {
        l.missed++;
        if (l.trusted ? l.missed > 8 + l.hits / 4 : l.missed > l.hits + 4) this.lines.splice(i, 1);
      }
    }
  }


  private evict(): void {
    let worst = -1, ws = Infinity;
    for (let i = 0; i < this.lines.length; i++) {
      const l = this.lines[i];
      const s = (l.trusted ? 1000 : 0) + l.seen - (this.frame - l.last) / 30;
      if (s < ws) (ws = s), (worst = i);
    }
    if (worst >= 0) this.lines.splice(worst, 1);
  }
}

function spread(views: V3[]): number {
  let s = 0;
  for (const a of views) for (const b of views) s = Math.max(s, Math.acos(Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2]))));
  return s;
}

export function emptySet(): EdgeSet {
  return { world: [], image: [], normal: [], marker: [], line: [], dir: [], tried: 0, inner: false };
}

/**
 * Searches across each edge in `lines` where `pose` puts it, for the dark-to-light step, and adds the points
 * found to `out` (marker −1, line −id, dir by the edge's direction on the table).
 */
export function sampleSceneEdges(g: Gray, K: Intrinsics, pose: Pose, lines: readonly SceneLine[], o: EdgeOptions, out: EdgeSet): void {
  const W = g.w, H = g.h, R = pose.R;
  const proj = (x: number, y: number): [number, number] | null => {
    const Z = R[6] * x + R[7] * y + pose.t[2];
    if (Z < 0.05) return null;
    return [(K.f * (R[0] * x + R[1] * y + pose.t[0])) / Z + K.cx, (K.f * (R[3] * x + R[4] * y + pose.t[1])) / Z + K.cy];
  };
  const Rs = Math.max(1, Math.min(o.search, 6));
  const Ri = Math.ceil(Rs) + 1;
  const prof = new Float64Array(2 * Ri + 1);
  for (const l of lines) {
    // the visible stretch of the line: sample points along it, every ~6 px on screen
    const ux = -l.ny, uy = l.nx;
    const P0: [number, number] = [l.nx * l.c + ux * l.s0, l.ny * l.c + uy * l.s0];
    const P1: [number, number] = [l.nx * l.c + ux * l.s1, l.ny * l.c + uy * l.s1];
    const pa = proj(P0[0], P0[1]), pb = proj(P1[0], P1[1]);
    if (!pa || !pb) continue;
    const L = Math.hypot(pb[0] - pa[0], pb[1] - pa[1]);
    if (L < 12) continue;
    const N = Math.max(3, Math.min(24, Math.round(L / 6)));
    const dir = Math.abs(ux) >= Math.abs(uy) ? 0 : 1;
    for (let i = 0; i < N; i++) {
      const t = (i + 0.5) / N;
      const X = P0[0] + (P1[0] - P0[0]) * t, Y = P0[1] + (P1[1] - P0[1]) * t;
      const p = proj(X, Y), q = proj(X + l.nx * 0.05, Y + l.ny * 0.05);
      if (!p || !q) continue;
      if (p[0] < Ri + 1 || p[1] < Ri + 1 || p[0] > W - Ri - 2 || p[1] > H - Ri - 2) continue;
      let nx = q[0] - p[0], ny = q[1] - p[1];
      const nl = Math.hypot(nx, ny);
      if (nl < 1e-6) continue;
      (nx /= nl), (ny /= nl);
      out.tried++;
      for (let k = -Ri; k <= Ri; k++) prof[k + Ri] = bilinear(g, p[0] + nx * k, p[1] + ny * k);
      let best = 0, bi = -1;
      for (let k = 1; k < 2 * Ri; k++) {
        if (Math.abs(k - Ri) > Rs) continue;
        const d = prof[k + 1] - prof[k - 1];
        if (d > best) (best = d), (bi = k);
      }
      if (bi < 0 || best < o.minGrad) continue;
      let sub = 0;
      const g0 = bi >= 2 ? prof[bi] - prof[bi - 2] : best, g2 = bi + 2 <= 2 * Ri ? prof[bi + 2] - prof[bi] : best;
      const c2 = g0 - 2 * best + g2;
      if (c2 < 0) sub = Math.max(-0.5, Math.min(0.5, (0.5 * (g0 - g2)) / c2));
      const k = bi - Ri + sub;
      out.world.push(X, Y, 0);
      out.image.push(p[0] + nx * k, p[1] + ny * k);
      out.normal.push(nx, ny);
      out.marker.push(-1);
      out.line.push(-l.id);
      out.dir.push(dir);
    }
  }
}

/**
 * Straight dark-to-light steps in the picture, at least `minLen` px long: the gradient on a 2-px grid, grown
 * into regions of like direction (as LSD does), each fitted with a line and kept if it is straight and thin.
 */
export function detectSegments(g: Gray, minLen: number, minGrad: number): Segment[] {
  const S = 2;
  const gw = Math.floor((g.w - 2) / S), gh = Math.floor((g.h - 2) / S);
  const ang = new Float32Array(gw * gh), mag = new Float32Array(gw * gh);
  const d = g.data, W = g.w;
  const thr = 4 * minGrad;
  for (let j = 0; j < gh; j++) {
    const y = 1 + j * S;
    for (let i = 0; i < gw; i++) {
      const x = 1 + i * S, o = y * W + x;
      const gx = d[o - W + 1] + 2 * d[o + 1] + d[o + W + 1] - d[o - W - 1] - 2 * d[o - 1] - d[o + W - 1];
      const gy = d[o + W - 1] + 2 * d[o + W] + d[o + W + 1] - d[o - W - 1] - 2 * d[o - W] - d[o - W + 1];
      const m = Math.abs(gx) + Math.abs(gy);
      if (m < thr) continue;
      mag[j * gw + i] = m;
      ang[j * gw + i] = Math.atan2(gy, gx);
    }
  }
  const used = new Uint8Array(gw * gh);
  const out: Segment[] = [];
  const stack: number[] = [], reg: number[] = [];
  const tolA = 0.4;
  const minPts = Math.max(6, Math.round(minLen / S / 1.5));
  for (let s = 0; s < gw * gh; s++) {
    if (!mag[s] || used[s]) continue;
    // grow: 8-neighbours whose gradient points the same way as the region's
    reg.length = 0;
    stack.length = 0;
    stack.push(s);
    used[s] = 1;
    let sx = Math.cos(ang[s]), sy = Math.sin(ang[s]);
    let ra = ang[s];
    while (stack.length) {
      const k = stack.pop()!;
      reg.push(k);
      const ki = k % gw, kj = (k - ki) / gw;
      for (let dj = -1; dj <= 1; dj++)
        for (let di = -1; di <= 1; di++) {
          const ni = ki + di, nj = kj + dj;
          if (ni < 0 || nj < 0 || ni >= gw || nj >= gh) continue;
          const n = nj * gw + ni;
          if (used[n] || !mag[n]) continue;
          let da = Math.abs(ang[n] - ra);
          if (da > Math.PI) da = 2 * Math.PI - da;
          if (da > tolA) continue;
          used[n] = 1;
          stack.push(n);
          sx += Math.cos(ang[n]);
          sy += Math.sin(ang[n]);
          ra = Math.atan2(sy, sx);
        }
    }
    if (reg.length < minPts) continue;
    // its line: through the points' mean, along the direction across the gradient
    let mx = 0, my = 0, wsum = 0, cs = 0;
    for (const k of reg) {
      const w = mag[k], x = 1 + (k % gw) * S, y = 1 + Math.floor(k / gw) * S;
      mx += w * x;
      my += w * y;
      wsum += w;
      cs += mag[k];
    }
    mx /= wsum;
    my /= wsum;
    const gx = Math.cos(ra), gy = Math.sin(ra);
    // the edge runs across the gradient
    const ux = -gy, uy = gx;
    let lo = Infinity, hi = -Infinity, e = 0;
    for (const k of reg) {
      const x = 1 + (k % gw) * S - mx, y = 1 + Math.floor(k / gw) * S - my;
      const along = x * ux + y * uy, across = x * gx + y * gy;
      lo = Math.min(lo, along);
      hi = Math.max(hi, along);
      e += across * across;
    }
    const len = hi - lo, rms = Math.sqrt(e / reg.length);
    // straight and thin: a step blurred over a few pixels is a band of 2–3 grid points across
    if (len < minLen || rms > 2.2 || reg.length > (len / S) * 4) continue;
    out.push({ ax: mx + ux * lo, ay: my + uy * lo, bx: mx + ux * hi, by: my + uy * hi, nx: gx, ny: gy, contrast: cs / reg.length / 4 });
  }
  return out;
}
