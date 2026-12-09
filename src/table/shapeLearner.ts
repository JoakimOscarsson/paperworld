/**
 * Refines the whole map together: every marker's real, hand-drawn corners, and the lens's focal length,
 * from several views (a small bundle adjustment).
 *
 * One view of a quad cannot tell a drawn rectangle from a tilted square: its outline fits either. And a
 * helper placed through a slightly wrong pose lands a little off, more so the further it lies from the
 * main marker. Several views from different places fix both: only the true shapes and places (with the
 * true focal length) make all of them agree. So keyframes are kept: the corners of the markers seen in a
 * view, and the camera pose the tracker had for it, from places some way apart. Each time one is added,
 * the corners of every marker seen in two keyframes or more, every keyframe's pose and (once the views are
 * spread out enough) the focal length are fitted to all of their corners (Levenberg–Marquardt, numeric
 * derivatives over each observation's own few numbers).
 *
 * The main marker sets the world's terms: centred on the origin, its top and bottom edges along x on
 * average, its mean side 1. So the main marker's size is the world's unit.
 */
import { cameraCentre, expR, mul, solveSPD, type Intrinsics, type Pose, type V3 } from './math';
import { frameOf } from './tableMap';

interface Keyframe {
  /** id → its corners in this view, px */
  obs: Map<number, Float64Array>;
  pose: Pose;
  centre: V3;
}

export interface RefineResult {
  /** id → refined corners on the table */
  corners: Map<number, V3[]>;
  /** focal length, px (unchanged unless it was learned) */
  f: number;
  /** reprojection RMS over all corners, px */
  rms: number;
  /** widest angle between two keyframes' viewing directions (from the origin), rad */
  spread: number;
}

export class ShapeLearner {
  readonly keyframes: Keyframe[] = [];
  result: RefineResult | null = null;
  constructor(
    /** a new keyframe must be this far from every other, as a share of its distance from the origin */
    private minMove = 0.15,
    private maxFrames = 14,
    /** how far from square a drawn marker's corners may be, as a share of its side (1 σ) */
    private squareSigma = 0.05,
  ) {}

  reset(): void {
    this.keyframes.length = 0;
    this.result = null;
  }

  /** The markers seen in a view (id → corners, px), with the view's pose. True if it was kept. */
  /** Drops every view of marker `id` (it was moved, or placed wrong, and is being placed anew). */
  drop(id: number): void {
    for (const k of this.keyframes) k.obs.delete(id);
    for (let i = this.keyframes.length - 1; i >= 0; i--) if (!this.keyframes[i].obs.size) this.keyframes.splice(i, 1);
  }

  add(obs: Map<number, Float64Array>, pose: Pose): boolean {
    if (!obs.size) return false;
    const C = cameraCentre(pose);
    const n = Math.hypot(C[0], C[1], C[2]);
    if (!(n > 0) || C[2] <= 0) return false;
    const far = (k: Keyframe) => Math.hypot(k.centre[0] - C[0], k.centre[1] - C[1], k.centre[2] - C[2]) / n;
    // close to a kept view: only new if it shows a marker that view did not (or a marker seen once, early,
    // would never get a second view to fix its place)
    if (this.keyframes.some((k) => far(k) < this.minMove && [...obs.keys()].every((id) => k.obs.has(id)))) return false;
    this.keyframes.push({ obs: new Map([...obs].map(([id, c]) => [id, Float64Array.from(c)])), pose, centre: C });
    if (this.keyframes.length > this.maxFrames) {
      // drop the one closest to another, so the views stay spread out; but not one of a marker's last two
      // views (its place would then rest on one view, or none)
      const count = new Map<number, number>();
      for (const k of this.keyframes) for (const id of k.obs.keys()) count.set(id, (count.get(id) ?? 0) + 1);
      const keep = (k: Keyframe) => [...k.obs.keys()].some((id) => count.get(id)! <= 2);
      const free = this.keyframes.some((k) => !keep(k));
      let worst = 0, wd = Infinity;
      for (let i = 0; i < this.keyframes.length; i++)
        for (let j = 0; j < this.keyframes.length; j++) {
          if (i === j || (free && keep(this.keyframes[i]))) continue;
          const a = this.keyframes[i].centre, b = this.keyframes[j].centre;
          const d = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) / Math.hypot(...a);
          if (d < wd) (wd = d), (worst = i);
        }
      this.keyframes.splice(worst, 1);
    }
    return true;
  }

  /** Views of marker `id` kept, and the widest angle between them seen from `at` (the marker), rad. */
  viewsOf(id: number, at: V3): { n: number; spread: number } {
    const dirs: number[][] = [];
    for (const k of this.keyframes) {
      if (!k.obs.has(id)) continue;
      const d = [k.centre[0] - at[0], k.centre[1] - at[1], k.centre[2] - at[2]], n = Math.hypot(d[0], d[1], d[2]);
      if (n > 0) dirs.push(d.map((v) => v / n));
    }
    let s = 0;
    for (const a of dirs) for (const b of dirs) s = Math.max(s, Math.acos(Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2]))));
    return { n: dirs.length, spread: s };
  }

  get spread(): number {
    let s = 0;
    const dirs = this.keyframes.map((k) => {
      const n = Math.hypot(...k.centre);
      return k.centre.map((v) => v / n);
    });
    for (const a of dirs) for (const b of dirs) s = Math.max(s, Math.acos(Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2]))));
    return s;
  }

  /**
   * Fits, starting from `start` (id → corners on the table; must hold the main marker `mainId`). Returns
   * null without enough keyframes or spread, or if the fit is poor.
   */
  solve(K: Intrinsics, start: Map<number, readonly V3[]>, mainId: number, learnF: boolean, minFrames = 3, fPrior = K.f): RefineResult | null {
    const r = this.solveOnce(K, start, mainId, learnF, minFrames, fPrior);
    if (!r || !r.worst.length) return r?.result ?? null;
    // views of a marker that still do not fit (a misread, a smudge, a hand): drop them and fit again
    for (const [k, id] of r.worst) this.keyframes[k]?.obs.delete(id);
    for (let i = this.keyframes.length - 1; i >= 0; i--) if (!this.keyframes[i].obs.size) this.keyframes.splice(i, 1);
    return this.solveOnce(K, start, mainId, learnF, minFrames, fPrior)?.result ?? null;
  }

  private solveOnce(K: Intrinsics, start: Map<number, readonly V3[]>, mainId: number, learnF: boolean, minFrames: number, fPrior: number): { result: RefineResult | null; worst: [number, number][] } | null {
    const kfs = this.keyframes;
    const spread = this.spread;
    if (kfs.length < minFrames || spread < (12 * Math.PI) / 180) return null;
    // markers seen in two keyframes or more (and the main one in at least one)
    const count = new Map<number, number>();
    for (const k of kfs) for (const id of k.obs.keys()) if (start.has(id)) count.set(id, (count.get(id) ?? 0) + 1);
    if (!count.get(mainId)) return null;
    const ids = [...count].filter(([id, n]) => id === mainId || n >= 2).map(([id]) => id);
    const mIndex = new Map(ids.map((id, i) => [id, i]));
    const useF = learnF && kfs.length >= 5 && spread > (25 * Math.PI) / 180;
    const nM = 8 * ids.length, iF = nM, nF = useF ? 1 : 0, iP = nM + nF;
    const np = iP + 6 * kfs.length;
    const p = new Float64Array(np);
    ids.forEach((id, i) => start.get(id)!.forEach((c, k) => ((p[8 * i + 2 * k] = c[0]), (p[8 * i + 2 * k + 1] = c[1]))));
    const f0 = K.f;
    // observations: (keyframe, marker) pairs, 8 residuals each; then the gauge (4) and the lens prior
    const obs: { k: number; m: number; c: Float64Array }[] = [];
    kfs.forEach((kf, k) => kf.obs.forEach((c, id) => mIndex.has(id) && obs.push({ k, m: mIndex.get(id)!, c })));
    // after the views and the gauge: each marker's prior, 8 residuals each
    const iSq = 8 * obs.length + 4 + nF;
    const nr = iSq + 8 * ids.length;
    const obsRes = (q: Float64Array, o: (typeof obs)[number], out: Float64Array, at: number): boolean => {
      const f = useF ? f0 * Math.exp(q[iF]) : f0;
      const b = iP + 6 * o.k;
      const kp = kfs[o.k].pose;
      const R = mul(expR([q[b], q[b + 1], q[b + 2]]), kp.R);
      for (let j = 0; j < 4; j++) {
        const X = q[8 * o.m + 2 * j], Y = q[8 * o.m + 2 * j + 1];
        const x = R[0] * X + R[1] * Y + kp.t[0] + q[b + 3], y = R[3] * X + R[4] * Y + kp.t[1] + q[b + 4], z = R[6] * X + R[7] * Y + kp.t[2] + q[b + 5];
        if (z <= 1e-6) return false;
        let ex = (f * x) / z + K.cx - o.c[2 * j], ey = (f * y) / z + K.cy - o.c[2 * j + 1];
        // Huber at 2 px, as a scaled residual
        const e = Math.hypot(ex, ey);
        if (e > 2) {
          const s = Math.sqrt((2 * (2 * e - 2)) / (e * e));
          ex *= s;
          ey *= s;
        }
        out[at + 2 * j] = ex;
        out[at + 2 * j + 1] = ey;
      }
      return true;
    };
    const mi = mIndex.get(mainId)!;
    const gaugeRes = (q: Float64Array, out: Float64Array, at: number) => {
      const g = frameOf([0, 1, 2, 3].map((k) => [q[8 * mi + 2 * k], q[8 * mi + 2 * k + 1]]));
      out[at] = 100 * g.x;
      out[at + 1] = 100 * g.y;
      out[at + 2] = 100 * Math.sin(g.th);
      out[at + 3] = 100 * (g.s - 1);
      // the lens: near a typical phone's (σ ≈ 20 %). A flat table seen from similar angles hardly pins the
      // focal length down, and without this it wanders
      if (useF) out[at + 4] = 5 * (q[iF] + Math.log(f0 / fPrior));
    };
    const all = (q: Float64Array, out: Float64Array): number => {
      for (let i = 0; i < obs.length; i++) if (!obsRes(q, obs[i], out, 8 * i)) return Infinity;
      gaugeRes(q, out, 8 * obs.length);
      for (let m = 0; m < ids.length; m++) squareRes(q, m, out, iSq + 8 * m);
      let c = 0;
      for (let i = 0; i < nr; i++) c += out[i] * out[i];
      return c;
    };
    // A drawn marker is roughly square: off by a few percent of its side, at most. Without this a slight
    // projective warp of the whole map fits views from similar places nearly as well as the truth, and it
    // moves far-off markers most; with it, the warp has to bend every marker's shape and is ruled out.
    const squareRes = (q: Float64Array, m: number, out: Float64Array, at: number) => {
      const o = 8 * m;
      const cx = (q[o] + q[o + 2] + q[o + 4] + q[o + 6]) / 4, cy = (q[o + 1] + q[o + 3] + q[o + 5] + q[o + 7]) / 4;
      let a = 0, b = 0;
      for (let k = 0; k < 4; k++) {
        const [ux, uy] = SQ[k], px = q[o + 2 * k] - cx, py = q[o + 2 * k + 1] - cy;
        a += ux * px + uy * py;
        b += ux * py - uy * px;
      }
      // least squares: Σ|u|² = 4 · ½ = 2 for the unit square
      a /= 2;
      b /= 2;
      const side = Math.hypot(a, b) || 1, w = 1 / (this.squareSigma * side);
      for (let k = 0; k < 4; k++) {
        const [ux, uy] = SQ[k];
        out[at + 2 * k] = w * (q[o + 2 * k] - cx - (a * ux - b * uy));
        out[at + 2 * k + 1] = w * (q[o + 2 * k + 1] - cy - (b * ux + a * uy));
      }
    };
    const r0 = new Float64Array(nr), r1 = new Float64Array(nr), tmp = new Float64Array(8);
    let cost = all(p, r0);
    if (!isFinite(cost)) return null;
    const A = new Float64Array(np * np), b = new Float64Array(np);
    // the parameters each observation depends on
    const deps = obs.map((o) => [...Array.from({ length: 8 }, (_, j) => 8 * o.m + j), ...(useF ? [iF] : []), ...Array.from({ length: 6 }, (_, j) => iP + 6 * o.k + j)]);
    const gdeps = [...Array.from({ length: 8 }, (_, j) => 8 * mi + j), ...(useF ? [iF] : [])];
    let lambda = 1e-3;
    const Jrow = new Float64Array(np);
    for (let it = 0; it < 12; it++) {
      A.fill(0);
      b.fill(0);
      const accum = (rows: number, res: (q: Float64Array, out: Float64Array) => void, dp: number[], base: Float64Array, baseAt: number) => {
        // numeric Jacobian of `rows` residuals over parameters `dp`
        const J: Float64Array[] = dp.map((j) => {
          const h = j < nM ? 1e-5 : 1e-6;
          const save = p[j];
          p[j] = save + h;
          res(p, tmp);
          p[j] = save;
          const col = new Float64Array(rows);
          for (let r = 0; r < rows; r++) col[r] = (tmp[r] - base[baseAt + r]) / h;
          return col;
        });
        for (let r = 0; r < rows; r++) {
          for (let a = 0; a < dp.length; a++) Jrow[a] = J[a][r];
          for (let a = 0; a < dp.length; a++) {
            const ja = Jrow[a];
            if (!ja) continue;
            b[dp[a]] -= ja * base[baseAt + r];
            for (let c = 0; c < dp.length; c++) A[dp[a] * np + dp[c]] += ja * Jrow[c];
          }
        }
      };
      for (let i = 0; i < obs.length; i++) accum(8, (q, out) => obsRes(q, obs[i], out, 0), deps[i], r0, 8 * i);
      accum(4 + nF, (q, out) => gaugeRes(q, out, 0), gdeps, r0, 8 * obs.length);
      for (let m = 0; m < ids.length; m++) accum(8, (q, out) => squareRes(q, m, out, 0), Array.from({ length: 8 }, (_, j) => 8 * m + j), r0, iSq + 8 * m);
      let ok = false;
      for (let tries = 0; tries < 6 && !ok; tries++) {
        const M = A.slice();
        for (let a = 0; a < np; a++) M[a * np + a] += lambda * (1 + M[a * np + a]) + 1e-12;
        const d = solveSPD(M, b, np);
        if (!d) {
          lambda *= 10;
          continue;
        }
        const q = p.slice();
        for (let a = 0; a < np; a++) q[a] += d[a];
        const c2 = all(q, r1);
        if (c2 < cost) {
          const done = cost - c2 < 1e-8 * cost;
          p.set(q);
          r0.set(r1);
          cost = c2;
          lambda = Math.max(1e-9, lambda * 0.3);
          ok = true;
          if (done) it = 99;
        } else lambda *= 10;
      }
      if (!ok) break;
    }
    let s = 0;
    for (let i = 0; i < 8 * obs.length; i++) s += r0[i] * r0[i];
    const rms = Math.sqrt(s / (4 * obs.length));
    const worst: [number, number][] = [];
    obs.forEach((o, i) => {
      let e = 0;
      for (let j = 0; j < 8; j++) e += r0[8 * i + j] ** 2;
      if (Math.sqrt(e / 4) > Math.max(2, 3 * rms)) worst.push([o.k, ids[o.m]]);
    });
    if (!(rms < 1.5)) return { result: null, worst };
    // keep the refined poses as the keyframes' new starting points
    kfs.forEach((k, i) => {
      const o = iP + 6 * i;
      k.pose = { R: mul(expR([p[o], p[o + 1], p[o + 2]]), k.pose.R), t: [k.pose.t[0] + p[o + 3], k.pose.t[1] + p[o + 4], k.pose.t[2] + p[o + 5]] };
    });
    const corners = new Map(ids.map((id, i) => [id, [0, 1, 2, 3].map((k) => [p[8 * i + 2 * k], p[8 * i + 2 * k + 1], 0] as V3)]));
    this.result = { corners, f: useF ? f0 * Math.exp(p[iF]) : f0, rms, spread };
    return { result: this.result, worst };
  }
}

/** The unit square's corners: TL, TR, BR, BL (y up, as on the table). */
const SQ = [[-0.5, 0.5], [0.5, 0.5], [0.5, -0.5], [-0.5, -0.5]];
