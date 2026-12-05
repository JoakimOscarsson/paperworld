/**
 * Temporally stable camera pose of the card, fitted directly to the tracked corners.
 *
 * Why not just decompose the homography each frame (pose.ts)? That decomposition orthonormalises a noisy,
 * not-quite-rectangular frame, so (a) the pose does not reproduce the tracked corners — the world's base
 * slides on the rectangle — and (b) the tilt, which four corners pin down poorly when the card is fairly
 * frontal or small, jitters, and everything standing out of the card swings with it. Near-frontal views
 * also have two almost equally good tilts (the planar-pose ambiguity), so it can flip.
 *
 * Here, each frame:
 *  1. Gauss-Newton fits rotation + translation + a small width stretch so the model rectangle (with the
 *     locked aspect) reprojects onto the four tracked corners. It starts from the previous pose and from the
 *     homography decomposition, and keeps the continued one unless the other is clearly better (no flips).
 *     The stretch matters: a drawn rectangle never matches its model exactly, and without it the fit
 *     explains the mismatch with tilt — for a small, frontal card a 2 % width error is ~10° of tilt.
 *  2. A rotation prior pulls towards the previous rotation. Its weight adapts like a One Euro filter: strong
 *     for the tiny changes that are mostly noise, fading for real, larger rotations, so there is little lag.
 *     When no rectangle of this shape fits the corners (a tracking glitch), the rotation is held.
 *  3. The translation is always free, so the base stays locked onto the corners.
 */
import { poseFromHomography } from './pose';

type V3 = [number, number, number];
/** Row-major 3×3. */
type M3 = number[];

export interface StablePose {
  /**
   * Column-major 4×4 card → Three.js camera space (as `CardPose.matrix`). Its x axis carries the small
   * width stretch (within a few %), so the world's base matches the tracked corners exactly.
   */
  matrix: number[];
  /** Largest corner reprojection error, px. */
  error: number;
}

export interface PoseParams {
  /** Rotation prior strength, px of corner error per radian, for small changes. */
  priorWeight: number;
  /** Rotation change (rad) at which the prior has faded to half strength. */
  fadeAngle: number;
  /** Corner RMS error (px) above which a fresh start from the homography may replace the continued pose. */
  switchAbove: number;
  /**
   * How firmly the rectangle's width is held to the locked aspect, px of corner error per unit of log
   * stretch. A drawn rectangle never matches its model exactly; letting the width give a little stops the
   * fit from explaining that mismatch with tilt, which for a small, frontal card swings the world by 10°+.
   */
  stretchWeight: number;
  /**
   * Corner RMS error, as a fraction of the rectangle's size on screen, above which the corners are treated as
   * unreliable (no rectangle of this shape fits them, so the tracker is likely off): the rotation is held
   * and only the position follows.
   */
  distrustAbove: number;
}

/** What the tracker decided on the last frame, for the debug recorder. */
export interface PoseDebug {
  /** which start won: the pose continued from the last frame, or a fresh one from the homography */
  chosen: 'continued' | 'fresh' | 'none';
  rmsContinued: number | null;
  rmsFresh: number | null;
  /** corners fit no rectangle of this shape: rotation held */
  distrust: boolean;
  /** rotation change the data asked for (rad), and the prior weight that resulted */
  change: number;
  weight: number;
  /** log width stretch */
  sigma: number;
  /** corner diagonal, px */
  size: number;
}

/** How far (rad) a fit started from the homography decomposition may rotate away from it. */
const MAX_FRESH_DRIFT = 0.6;

export class PoseTracker {
  last: PoseDebug | null = null;
  params: PoseParams = { priorWeight: 500, fadeAngle: 0.05, switchAbove: 2, stretchWeight: 60, distrustAbove: 0.05 };
  private R: M3 | null = null;
  private t: V3 = [0, 0, -3];
  private sigma = 0;

  reset(): void {
    this.R = null;
  }

  /**
   * `corners`: TL, TR, BR, BL in px (x right, y down) of a `w` × `h` image; `aspect`: the rectangle's
   * width / height; `f`: focal length in px, principal point at the image centre; `H`: the homography
   * (unit square → px) for the fallback start.
   */
  update(corners: ArrayLike<number>, aspect: number, w: number, h: number, f: number, H: ArrayLike<number>): StablePose | null {
    const cx = w / 2, cy = h / 2;
    const a = aspect / 2;
    // card space: x right, y up the card, z towards the viewer
    const model: V3[] = [[-a, 0.5, 0], [a, 0.5, 0], [a, -0.5, 0], [-a, -0.5, 0]];
    const obs = [0, 1, 2, 3].map((k) => [corners[2 * k], corners[2 * k + 1]]);
    const cam = { f, cx, cy, model, obs };

    const starts: { R: M3; t: V3; sigma: number }[] = [];
    if (this.R) starts.push({ R: this.R.slice(), t: [...this.t] as V3, sigma: this.sigma });
    const dec = poseFromHomography(H, w, h, f);
    if (dec) {
      const m = dec.matrix;
      starts.push({ R: [m[0], m[4], m[8], m[1], m[5], m[9], m[2], m[6], m[10]], t: [m[12], m[13], m[14]], sigma: 0 });
    }
    if (!starts.length) return null;

    // 1. data-only fit from each start. The fit continuing from the previous pose wins unless the other is
    //    clearly better: near-frontal views have two almost equally good tilts, and hopping between them is
    //    the worst kind of jump.
    const sw = this.params.stretchWeight;
    const fits = starts.map((s) => solve(cam, { R: s.R, t: s.t, sigma: s.sigma }, null, 0, sw, 12));
    // a fresh fit must stay near the decomposition it started from; one that wandered off is degenerate
    const iFresh = fits.length - 1;
    const freshFit = fits[iFresh];
    if (freshFit && dec && norm(logR(mul(freshFit.R, transpose(starts[iFresh].R)))) > MAX_FRESH_DRIFT) fits[iFresh] = null;
    let best = fits[0];
    const alt = fits[1];
    const rms = (x: { cost: number }) => Math.sqrt(x.cost / 8);
    const hadPrev = !!this.R;
    const dbg: PoseDebug = {
      chosen: 'none', rmsContinued: hadPrev && fits[0] ? rms(fits[0]) : null,
      rmsFresh: (hadPrev ? alt : fits[0]) ? rms((hadPrev ? alt : fits[0])!) : null,
      distrust: false, change: 0, weight: 0, sigma: 0, size: 0,
    };
    this.last = dbg;
    if (!best || (alt && rms(best) > this.params.switchAbove && rms(alt) < rms(best) * 0.5)) best = alt;
    if (!best) return null;
    dbg.chosen = hadPrev && best === fits[0] ? 'continued' : 'fresh';

    // 2. with the adaptive rotation prior, starting from the data fit
    let st: State = best;
    if (this.R) {
      const size = Math.max(Math.hypot(obs[0][0] - obs[2][0], obs[0][1] - obs[2][1]), Math.hypot(obs[1][0] - obs[3][0], obs[1][1] - obs[3][1]));
      const distrust = rms(best) > this.params.distrustAbove * size;
      const change = norm(logR(mul(st.R, transpose(this.R))));
      const k = change / this.params.fadeAngle;
      const weight = distrust ? 1e6 : this.params.priorWeight / (1 + k * k);
      const r = solve(cam, distrust ? { R: this.R, t: st.t, sigma: this.sigma } : st, this.R, weight, sw, 6);
      if (r) st = r;
      Object.assign(dbg, { distrust, change, weight, size });
    }
    const { R, t, sigma } = st;
    this.R = R;
    this.t = t;
    this.sigma = sigma;
    dbg.sigma = sigma;
    const res = residuals(cam, st);
    let error = 0;
    for (let i = 0; i < 8; i += 2) error = Math.max(error, Math.hypot(res[i], res[i + 1]));
    const sx = Math.exp(sigma);
    return {
      matrix: [R[0] * sx, R[3] * sx, R[6] * sx, 0, R[1], R[4], R[7], 0, R[2], R[5], R[8], 0, t[0], t[1], t[2], 1],
      error,
    };
  }
}

interface Cam {
  f: number;
  cx: number;
  cy: number;
  model: V3[];
  obs: number[][];
}

interface State {
  R: M3;
  t: V3;
  /** log of the width stretch */
  sigma: number;
}

/** Corner residuals (projected − observed), 8 values. Three.js camera: looks down −z, y up. */
function residuals(c: Cam, s: State): number[] {
  const out: number[] = [];
  const sx = Math.exp(s.sigma);
  for (let i = 0; i < 4; i++) {
    const m = c.model[i];
    const q = add(apply(s.R, [m[0] * sx, m[1], m[2]]), s.t);
    const z = -q[2];
    out.push(c.cx + (c.f * q[0]) / z - c.obs[i][0], c.cy - (c.f * q[1]) / z - c.obs[i][1]);
  }
  return out;
}

/**
 * Gauss-Newton on (rotation, translation, width stretch) minimising corner reprojection error, plus
 * stretchWeight² · sigma² and, with `prior`, weight² · |log(R · priorᵀ)|². Left-multiplicative rotation
 * updates. Returns the state and its data cost (sum of squared corner errors).
 */
function solve(c: Cam, s0: State, prior: M3 | null, weight: number, stretchWeight: number, iters: number): (State & { cost: number }) | null {
  let { R, t, sigma } = s0;
  const n = 7;
  for (let it = 0; it < iters; it++) {
    const A = new Array(n * n).fill(0), b = new Array(n).fill(0);
    const sx = Math.exp(sigma);
    for (let i = 0; i < 4; i++) {
      const m = c.model[i];
      const p = apply(R, [m[0] * sx, m[1], m[2]]);
      const q = add(p, t);
      const z = -q[2];
      if (!(z > 1e-3)) return null;
      const u = c.cx + (c.f * q[0]) / z - c.obs[i][0];
      const v = c.cy - (c.f * q[1]) / z - c.obs[i][1];
      // d(u,v)/dq
      const du: V3 = [c.f / z, 0, (c.f * q[0]) / (z * z)];
      const dv: V3 = [0, -c.f / z, (-c.f * q[1]) / (z * z)];
      // dq/dω = −[p]×, so (row · dq/dω) = p × row;  dq/dσ = R · (sx·x, 0, 0)
      const dqs: V3 = [R[0] * m[0] * sx, R[3] * m[0] * sx, R[6] * m[0] * sx];
      const Ju = [...cross(p, du), ...du, dot(du, dqs)];
      const Jv = [...cross(p, dv), ...dv, dot(dv, dqs)];
      for (let r = 0; r < n; r++) {
        b[r] -= Ju[r] * u + Jv[r] * v;
        for (let k = 0; k < n; k++) A[r * n + k] += Ju[r] * Ju[k] + Jv[r] * Jv[k];
      }
    }
    const ws = stretchWeight * stretchWeight;
    A[6 * n + 6] += ws;
    b[6] -= ws * sigma;
    if (prior && weight > 0) {
      const d = logR(mul(R, transpose(prior)));
      const w2 = weight * weight;
      for (let r = 0; r < 3; r++) {
        A[r * n + r] += w2;
        b[r] -= w2 * d[r];
      }
    }
    for (let r = 0; r < n; r++) A[r * n + r] *= 1 + 1e-6; // tiny damping
    const x = solveN(A, b, n);
    if (!x) break;
    R = mul(expR([x[0], x[1], x[2]]), R);
    t = add(t, [x[3], x[4], x[5]]);
    sigma = Math.max(-0.15, Math.min(0.15, sigma + x[6]));
    if (x.reduce((s, v) => s + Math.abs(v), 0) < 1e-7) break;
  }
  const st = { R, t, sigma };
  if (!plausible(c, st)) return null;
  const cost = residuals(c, st).reduce((s, r) => s + r * r, 0);
  return Number.isFinite(cost) ? { ...st, cost } : null;
}

/**
 * Rejects degenerate solutions Gauss-Newton can wander into at strong tilts: the card behind or grazing
 * the camera, absurdly far away (> 100 card heights), or seen from behind.
 */
function plausible(c: Cam, s: State): boolean {
  const dist = Math.hypot(s.t[0], s.t[1], s.t[2]);
  if (!(dist < 100)) return false;
  const sx = Math.exp(s.sigma);
  for (const m of c.model) {
    const q = add(apply(s.R, [m[0] * sx, m[1], m[2]]), s.t);
    if (!(-q[2] > 0.05)) return false;
  }
  // the card's front (+z) must face the camera: (R·ẑ) · (camera − card) > 0
  const nz: V3 = [s.R[2], s.R[5], s.R[8]];
  return -dot(nz, s.t) > 0;
}

// ── small linear algebra
const apply = (R: M3, p: V3): V3 => [
  R[0] * p[0] + R[1] * p[1] + R[2] * p[2],
  R[3] * p[0] + R[4] * p[1] + R[5] * p[2],
  R[6] * p[0] + R[7] * p[1] + R[8] * p[2],
];
const add = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a: V3) => Math.hypot(a[0], a[1], a[2]);
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const transpose = (R: M3): M3 => [R[0], R[3], R[6], R[1], R[4], R[7], R[2], R[5], R[8]];
function mul(A: M3, B: M3): M3 {
  const C = new Array(9);
  for (let i = 0; i < 3; i++)
    for (let j = 0; j < 3; j++) C[i * 3 + j] = A[i * 3] * B[j] + A[i * 3 + 1] * B[3 + j] + A[i * 3 + 2] * B[6 + j];
  return C;
}
/** Rodrigues: axis-angle → rotation matrix. */
function expR(w: V3): M3 {
  const th = norm(w);
  if (th < 1e-12) return [1, -w[2], w[1], w[2], 1, -w[0], -w[1], w[0], 1];
  const k = [w[0] / th, w[1] / th, w[2] / th];
  const s = Math.sin(th), c = Math.cos(th), v = 1 - c;
  return [
    c + k[0] * k[0] * v, k[0] * k[1] * v - k[2] * s, k[0] * k[2] * v + k[1] * s,
    k[1] * k[0] * v + k[2] * s, c + k[1] * k[1] * v, k[1] * k[2] * v - k[0] * s,
    k[2] * k[0] * v - k[1] * s, k[2] * k[1] * v + k[0] * s, c + k[2] * k[2] * v,
  ];
}
/** Rotation matrix → axis-angle. */
function logR(R: M3): V3 {
  const c = Math.min(1, Math.max(-1, (R[0] + R[4] + R[8] - 1) / 2));
  const th = Math.acos(c);
  const v: V3 = [R[7] - R[5], R[2] - R[6], R[3] - R[1]];
  if (th < 1e-6) return [v[0] / 2, v[1] / 2, v[2] / 2];
  const k = th / (2 * Math.sin(th));
  return [v[0] * k, v[1] * k, v[2] * k];
}
/** Solves the n×n system A x = b (Gaussian elimination with partial pivoting). */
function solveN(A: number[], b: number[], n: number): number[] | null {
  const M = A.slice(), y = b.slice();
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(M[r * n + col]) > Math.abs(M[piv * n + col])) piv = r;
    if (Math.abs(M[piv * n + col]) < 1e-12) return null;
    if (piv !== col) {
      for (let k = 0; k < n; k++) [M[col * n + k], M[piv * n + k]] = [M[piv * n + k], M[col * n + k]];
      [y[col], y[piv]] = [y[piv], y[col]];
    }
    for (let r = col + 1; r < n; r++) {
      const fac = M[r * n + col] / M[col * n + col];
      for (let k = col; k < n; k++) M[r * n + k] -= fac * M[col * n + k];
      y[r] -= fac * y[col];
    }
  }
  const x = new Array(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let s = y[r];
    for (let k = r + 1; k < n; k++) s -= M[r * n + k] * x[k];
    x[r] = s / M[r * n + r];
  }
  return x;
}
