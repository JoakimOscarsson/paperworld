/**
 * The camera's pose from marker corners: a robust Gauss-Newton fit of rotation and translation to any number
 * of world ↔ image point pairs, and starting guesses from a single marker's outline.
 */
import { add, apply, cross, expR, logR, mul, normalize, orthonormalize, rotZ, solveSPD, transpose, type Intrinsics, type M3, type Pose, type V3 } from './math';
import { homographyFromCorners, invert3 } from '../geometry';

export interface FitResult {
  pose: Pose;
  /** Root-mean-square reprojection error, px. */
  rms: number;
  /** Reprojection error of each point, px. */
  residuals: Float64Array;
}

/**
 * Fits `start` to the points: `world` = [x, y, z, …], `image` = [u, v, …]. Errors beyond `huber` px count
 * linearly (so a moved or misread marker pulls less). Null if the points end up behind the camera.
 */
export function fitPose(K: Intrinsics, world: ArrayLike<number>, image: ArrayLike<number>, start: Pose, iters = 10, huber = 2): FitResult | null {
  const n = image.length >> 1;
  let R = start.R.slice(), t: V3 = [...start.t] as V3;
  const A = new Float64Array(36), b = new Float64Array(6);
  const res = new Float64Array(n);
  let lambda = 1e-3;
  let cost = evaluate(K, world, image, R, t, huber, res);
  if (!isFinite(cost)) return null;
  for (let it = 0; it < iters; it++) {
    A.fill(0);
    b.fill(0);
    for (let i = 0; i < n; i++) {
      const Xw = [world[3 * i], world[3 * i + 1], world[3 * i + 2]];
      const a = apply(R, Xw);
      const X = a[0] + t[0], Y = a[1] + t[1], Z = a[2] + t[2];
      if (Z <= 1e-6) return null;
      const iz = 1 / Z, f = K.f;
      const ru = f * X * iz + K.cx - image[2 * i], rv = f * Y * iz + K.cy - image[2 * i + 1];
      const e = Math.hypot(ru, rv);
      const w = e <= huber ? 1 : huber / e;
      // d(u, v)/dXc
      const du = [f * iz, 0, -f * X * iz * iz], dv = [0, f * iz, -f * Y * iz * iz];
      // dXc/dω = −[a]×, dXc/dt = I
      const Ju = new Float64Array(6), Jv = new Float64Array(6);
      const col = (d: number[], J: Float64Array) => {
        // −[a]× = [[0, a2, −a1], [−a2, 0, a0], [a1, −a0, 0]]
        J[0] = d[1] * -a[2] + d[2] * a[1];
        J[1] = d[0] * a[2] + d[2] * -a[0];
        J[2] = d[0] * -a[1] + d[1] * a[0];
        J[3] = d[0];
        J[4] = d[1];
        J[5] = d[2];
      };
      col(du, Ju);
      col(dv, Jv);
      for (let p = 0; p < 6; p++) {
        b[p] -= w * (Ju[p] * ru + Jv[p] * rv);
        for (let q = 0; q <= p; q++) A[p * 6 + q] += w * (Ju[p] * Ju[q] + Jv[p] * Jv[q]);
      }
    }
    for (let p = 0; p < 6; p++) for (let q = 0; q < p; q++) A[q * 6 + p] = A[p * 6 + q];
    let accepted = false;
    for (let tries = 0; tries < 5 && !accepted; tries++) {
      const M = A.slice();
      for (let p = 0; p < 6; p++) M[p * 7] += lambda * (1 + M[p * 7]);
      const dx = solveSPD(M, b, 6);
      if (!dx) {
        lambda *= 10;
        continue;
      }
      const R2 = mul(expR([dx[0], dx[1], dx[2]]), R);
      const t2: V3 = [t[0] + dx[3], t[1] + dx[4], t[2] + dx[5]];
      const c2 = evaluate(K, world, image, R2, t2, huber, null);
      if (c2 <= cost) {
        R = R2;
        t = t2;
        const done = cost - c2 < 1e-6 * (cost + 1e-9) || Math.hypot(dx[0], dx[1], dx[2]) < 1e-7;
        cost = c2;
        lambda = Math.max(1e-7, lambda * 0.3);
        accepted = true;
        if (done) it = iters;
      } else lambda *= 10;
    }
    if (!accepted) break;
  }
  R = orthonormalize(R);
  evaluate(K, world, image, R, t, huber, res);
  let s = 0;
  for (let i = 0; i < n; i++) s += res[i] * res[i];
  return { pose: { R, t }, rms: Math.sqrt(s / Math.max(1, n)), residuals: res };
}

/** Robust cost; fills `res` with each point's error. Infinity if a point is behind the camera. */
function evaluate(K: Intrinsics, world: ArrayLike<number>, image: ArrayLike<number>, R: M3, t: V3, huber: number, res: Float64Array | null): number {
  let c = 0;
  for (let i = 0, n = image.length >> 1; i < n; i++) {
    const a = apply(R, [world[3 * i], world[3 * i + 1], world[3 * i + 2]]);
    const Z = a[2] + t[2];
    if (Z <= 1e-6) return Infinity;
    const e = Math.hypot((K.f * (a[0] + t[0])) / Z + K.cx - image[2 * i], (K.f * (a[1] + t[1])) / Z + K.cy - image[2 * i + 1]);
    if (res) res[i] = e;
    c += e <= huber ? 0.5 * e * e : huber * (e - 0.5 * huber);
  }
  return c;
}

/**
 * A soft pull towards a pose (the one the motion so far predicts): with only an edge or two in view, the
 * edges correct what they can see, and the rest stays where the motion put it. Spreads: rad, and world units.
 */
export interface PosePrior {
  pose: Pose;
  rot: number;
  pos: number;
}

/**
 * Fits `start` to edge points: point i lies on a world edge through `world[i]`, and was found in the image
 * at `image[i]` by searching along the unit `normal[i]` across the edge's predicted image. Only the
 * distance along that normal counts (the point may sit anywhere along the edge): one number per point,
 * as in RAPiD-style model tracking. Errors beyond `huber` px count linearly.
 */
export function fitPoseEdges(K: Intrinsics, world: ArrayLike<number>, image: ArrayLike<number>, normal: ArrayLike<number>, start: Pose, iters = 8, huber = 1.5, prior?: PosePrior): FitResult | null {
  const n = image.length >> 1;
  let R = start.R.slice(), t: V3 = [...start.t] as V3;
  const A = new Float64Array(36), b = new Float64Array(6), J = new Float64Array(6);
  const res = new Float64Array(n);
  const dev = (R: M3, t: V3): number[] => {
    // R · Rp^T ≈ I + [w]x for a small turn w (the increments below turn on the left, the same way)
    const P = prior!.pose, D = mul(R, transpose(P.R));
    return [(0.5 * (D[7] - D[5])) / prior!.rot, (0.5 * (D[2] - D[6])) / prior!.rot, (0.5 * (D[3] - D[1])) / prior!.rot, (t[0] - P.t[0]) / prior!.pos, (t[1] - P.t[1]) / prior!.pos, (t[2] - P.t[2]) / prior!.pos];
  };
  const cost = (R: M3, t: V3, out: Float64Array | null) => {
    let c = 0;
    if (prior) for (const d of dev(R, t)) c += 0.5 * d * d;
    for (let i = 0; i < n; i++) {
      const a = apply(R, [world[3 * i], world[3 * i + 1], world[3 * i + 2]]);
      const Z = a[2] + t[2];
      if (Z <= 1e-6) return Infinity;
      const e = normal[2 * i] * ((K.f * (a[0] + t[0])) / Z + K.cx - image[2 * i]) + normal[2 * i + 1] * ((K.f * (a[1] + t[1])) / Z + K.cy - image[2 * i + 1]);
      if (out) out[i] = e;
      const ae = Math.abs(e);
      c += ae <= huber ? 0.5 * e * e : huber * (ae - 0.5 * huber);
    }
    return c;
  };
  let c0 = cost(R, t, null);
  if (!isFinite(c0)) return null;
  let lambda = 1e-3;
  for (let it = 0; it < iters; it++) {
    A.fill(0);
    b.fill(0);
    for (let i = 0; i < n; i++) {
      const a = apply(R, [world[3 * i], world[3 * i + 1], world[3 * i + 2]]);
      const X = a[0] + t[0], Y = a[1] + t[1], Z = a[2] + t[2];
      const iz = 1 / Z, f = K.f, nx = normal[2 * i], ny = normal[2 * i + 1];
      const e = nx * (f * X * iz + K.cx - image[2 * i]) + ny * (f * Y * iz + K.cy - image[2 * i + 1]);
      const w = Math.abs(e) <= huber ? 1 : huber / Math.abs(e);
      // d e / d Xc
      const d0 = nx * f * iz, d1 = ny * f * iz, d2 = -(nx * f * X + ny * f * Y) * iz * iz;
      J[0] = d1 * -a[2] + d2 * a[1];
      J[1] = d0 * a[2] + d2 * -a[0];
      J[2] = d0 * -a[1] + d1 * a[0];
      J[3] = d0;
      J[4] = d1;
      J[5] = d2;
      for (let p = 0; p < 6; p++) {
        b[p] -= w * J[p] * e;
        for (let q = 0; q <= p; q++) A[p * 6 + q] += w * J[p] * J[q];
      }
    }
    if (prior) {
      const d = dev(R, t);
      for (let p = 0; p < 6; p++) {
        const sp = p < 3 ? prior.rot : prior.pos;
        A[p * 7] += 1 / (sp * sp);
        b[p] -= d[p] / sp;
      }
    }
    for (let p = 0; p < 6; p++) for (let q = 0; q < p; q++) A[q * 6 + p] = A[p * 6 + q];
    let accepted = false;
    for (let tries = 0; tries < 5 && !accepted; tries++) {
      const M = A.slice();
      for (let p = 0; p < 6; p++) M[p * 7] += lambda * (1 + M[p * 7]);
      const dx = solveSPD(M, b, 6);
      if (!dx) {
        lambda *= 10;
        continue;
      }
      const R2 = mul(expR([dx[0], dx[1], dx[2]]), R);
      const t2: V3 = [t[0] + dx[3], t[1] + dx[4], t[2] + dx[5]];
      const c2 = cost(R2, t2, null);
      if (c2 <= c0) {
        const done = c0 - c2 < 1e-7 * (c0 + 1e-9);
        R = R2;
        t = t2;
        c0 = c2;
        lambda = Math.max(1e-7, lambda * 0.3);
        accepted = true;
        if (done) it = iters;
      } else lambda *= 10;
    }
    if (!accepted) break;
  }
  R = orthonormalize(R);
  cost(R, t, res);
  let s = 0;
  for (let i = 0; i < n; i++) s += res[i] * res[i];
  return { pose: { R, t }, rms: Math.sqrt(s / Math.max(1, n)), residuals: res };
}

/** The marker's model corners (marker frame, side 1): TL (the filled corner), TR, BR, BL. */
export const MARKER_MODEL: readonly V3[] = [
  [-0.5, 0.5, 0],
  [0.5, 0.5, 0],
  [0.5, -0.5, 0],
  [-0.5, -0.5, 0],
];

/**
 * The marker's pose in the camera from its outline alone, two ways: the homography's decomposition and
 * its mirror image (a small or face-on marker fits two tilts about equally well; the caller decides with
 * more markers or with the last frame).
 */
export function markerPoseCandidates(K: Intrinsics, corners: ArrayLike<number>, model: readonly ArrayLike<number>[] = MARKER_MODEL): Pose[] {
  const Hu = homographyFromCorners(corners);
  // marker (X, Y) → unit square (u, v): the inverse of the model's own unit-square homography
  const Hm = homographyFromCorners([model[0][0], model[0][1], model[1][0], model[1][1], model[2][0], model[2][1], model[3][0], model[3][1]]);
  const Hmi = invert3(Hm);
  if (!Hmi) return [];
  const H = new Array(9);
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) H[r * 3 + c] = Hu[r * 3] * Hmi[c] + Hu[r * 3 + 1] * Hmi[3 + c] + Hu[r * 3 + 2] * Hmi[6 + c];
  const col = (j: number): V3 => [(H[j] - K.cx * H[6 + j]) / K.f, (H[3 + j] - K.cy * H[6 + j]) / K.f, H[6 + j]];
  const a = col(0), b = col(1), c = col(2);
  const na = Math.hypot(...a), nb = Math.hypot(...b);
  if (!(na > 1e-12 && nb > 1e-12)) return [];
  let s = 2 / (na + nb);
  if (c[2] * s < 0) s = -s;
  const r1 = a.map((x) => x * s) as V3, r2 = b.map((x) => x * s) as V3;
  const r3 = cross(r1, r2);
  const R0 = orthonormalize([r1[0], r2[0], r3[0], r1[1], r2[1], r3[1], r1[2], r2[2], r3[2]]);
  const t = c.map((x) => x * s) as V3;
  if (t[2] <= 0) return [];
  // the mirror tilt: turn the marker half way round its own normal, then half way round the line of sight
  const v = normalize(t);
  const Rv = [2 * v[0] * v[0] - 1, 2 * v[0] * v[1], 2 * v[0] * v[2], 2 * v[1] * v[0], 2 * v[1] * v[1] - 1, 2 * v[1] * v[2], 2 * v[2] * v[0], 2 * v[2] * v[1], 2 * v[2] * v[2] - 1];
  const R1 = mul(mul(Rv, R0), rotZ(Math.PI));
  return [{ R: R0, t }, { R: R1, t: [...t] as V3 }];
}

/**
 * The camera's pose in the world from one marker on the map alone (both tilts), whatever its learned shape.
 * `world`: its corners on the table.
 */
export function poseCandidatesFromMarker(K: Intrinsics, corners: ArrayLike<number>, world: readonly V3[]): Pose[] {
  // in the marker's own frame (centre, turn; true size), where the mirror tilt is about its centre
  const x = (world[0][0] + world[1][0] + world[2][0] + world[3][0]) / 4, y = (world[0][1] + world[1][1] + world[2][1] + world[3][1]) / 4;
  const th = Math.atan2(world[1][1] - world[0][1] + world[2][1] - world[3][1], world[1][0] - world[0][0] + world[2][0] - world[3][0]);
  const c = Math.cos(th), s = Math.sin(th);
  const local = world.map((p) => [c * (p[0] - x) + s * (p[1] - y), -s * (p[0] - x) + c * (p[1] - y)]);
  return markerPoseCandidates(K, corners, local).map((cm) => cameraFromMarker(cm, x, y, th));
}

/** Camera pose in the world, given the marker's pose in the camera and its place on the table (x, y, angle). */
export function cameraFromMarker(cm: Pose, mx: number, my: number, th: number): Pose {
  const R = mul(cm.R, transpose(rotZ(th)));
  const o = apply(R, [mx, my, 0]);
  return { R, t: [cm.t[0] - o[0], cm.t[1] - o[1], cm.t[2] - o[2]] };
}

/** Rotation angle between two poses, rad. */
export const angleBetween = (a: Pose, b: Pose) => Math.hypot(...logR(mul(a.R, transpose(b.R))));

/** World point → camera. */
export const toCamera = (p: Pose, X: ArrayLike<number>): V3 => add(apply(p.R, X), p.t);
