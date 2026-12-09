/**
 * Small 3D helpers for the table tracker. Rotations are row-major 3×3 arrays.
 *
 * Frames:
 *  - camera (OpenCV): x right, y down, z forward (into the scene); pixel = (f·x/z + cx, f·y/z + cy)
 *  - table / world: the table top is z = 0, z points up out of the table; x, y lie on the table
 *  - marker: like the world, centred on the marker, y towards the top (the filled corner is top-left), side length 1
 * A pose (R, t) takes world points into the camera: Xc = R·Xw + t.
 */
export type V3 = [number, number, number];
export type M3 = number[];

export interface Pose {
  R: M3;
  t: V3;
}

export interface Intrinsics {
  f: number;
  cx: number;
  cy: number;
}

export const I3 = (): M3 => [1, 0, 0, 0, 1, 0, 0, 0, 1];

export function mul(a: M3, b: M3): M3 {
  const o = new Array(9);
  for (let i = 0; i < 3; i++)
    for (let j = 0; j < 3; j++) o[3 * i + j] = a[3 * i] * b[j] + a[3 * i + 1] * b[3 + j] + a[3 * i + 2] * b[6 + j];
  return o;
}

export const transpose = (a: M3): M3 => [a[0], a[3], a[6], a[1], a[4], a[7], a[2], a[5], a[8]];
export const apply = (R: M3, v: ArrayLike<number>): V3 => [
  R[0] * v[0] + R[1] * v[1] + R[2] * v[2],
  R[3] * v[0] + R[4] * v[1] + R[5] * v[2],
  R[6] * v[0] + R[7] * v[1] + R[8] * v[2],
];
export const add = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const scale = (a: V3, s: number): V3 => [a[0] * s, a[1] * s, a[2] * s];
export const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const len = (a: V3) => Math.hypot(a[0], a[1], a[2]);
export const normalize = (a: V3): V3 => scale(a, 1 / (len(a) || 1));

/** Rotation by the axis-angle vector w (Rodrigues). */
export function expR(w: ArrayLike<number>): M3 {
  const th = Math.hypot(w[0], w[1], w[2]);
  if (th < 1e-12) return [1, -w[2], w[1], w[2], 1, -w[0], -w[1], w[0], 1];
  const x = w[0] / th, y = w[1] / th, z = w[2] / th;
  const c = Math.cos(th), s = Math.sin(th), C = 1 - c;
  return [c + x * x * C, x * y * C - z * s, x * z * C + y * s, y * x * C + z * s, c + y * y * C, y * z * C - x * s, z * x * C - y * s, z * y * C + x * s, c + z * z * C];
}

/** The axis-angle vector of a rotation. */
export function logR(R: M3): V3 {
  const c = Math.min(1, Math.max(-1, (R[0] + R[4] + R[8] - 1) / 2));
  const th = Math.acos(c);
  const v: V3 = [R[7] - R[5], R[2] - R[6], R[3] - R[1]];
  if (th < 1e-6) return scale(v, 0.5);
  if (Math.PI - th < 1e-4) {
    // near π: the axis from the diagonal
    const x = Math.sqrt(Math.max(0, (R[0] + 1) / 2)), y = Math.sqrt(Math.max(0, (R[4] + 1) / 2)), z = Math.sqrt(Math.max(0, (R[8] + 1) / 2));
    const ax: V3 = x >= y && x >= z ? [x, Math.sign(R[1] || 1) * y, Math.sign(R[2] || 1) * z] : y >= z ? [Math.sign(R[1] || 1) * x, y, Math.sign(R[5] || 1) * z] : [Math.sign(R[2] || 1) * x, Math.sign(R[5] || 1) * y, z];
    return scale(normalize(ax), th);
  }
  return scale(v, th / (2 * Math.sin(th)));
}

/** Nearest rotation to a 3×3 matrix (a few Newton steps of the polar decomposition). */
export function orthonormalize(M: M3): M3 {
  let R = M.slice();
  for (let k = 0; k < 6; k++) {
    const inv = inv3(transpose(R));
    if (!inv) break;
    R = R.map((v, i) => 0.5 * (v + inv[i]));
  }
  return R;
}

export function inv3(m: M3): M3 | null {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  if (Math.abs(det) < 1e-15) return null;
  const k = 1 / det;
  return [A * k, -(b * i - c * h) * k, (b * f - c * e) * k, B * k, (a * i - c * g) * k, -(a * f - c * d) * k, C * k, -(a * h - b * g) * k, (a * e - b * d) * k];
}

/** Rotation about z by angle a. */
export const rotZ = (a: number): M3 => [Math.cos(a), -Math.sin(a), 0, Math.sin(a), Math.cos(a), 0, 0, 0, 1];

export function project(K: Intrinsics, p: Pose, X: ArrayLike<number>, out: number[] = [0, 0]): number[] | null {
  const c = add(apply(p.R, X), p.t);
  if (c[2] <= 1e-6) return null;
  out[0] = (K.f * c[0]) / c[2] + K.cx;
  out[1] = (K.f * c[1]) / c[2] + K.cy;
  return out;
}

/** Camera centre in world coordinates. */
export const cameraCentre = (p: Pose): V3 => scale(apply(transpose(p.R), p.t), -1);

/** Solves the symmetric positive system A x = b in place (Cholesky, n ≤ 6). Returns null if singular. */
export function solveSPD(A: Float64Array, b: Float64Array, n: number): Float64Array | null {
  const L = new Float64Array(n * n);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j <= i; j++) {
      let s = A[i * n + j];
      for (let k = 0; k < j; k++) s -= L[i * n + k] * L[j * n + k];
      if (i === j) {
        if (s <= 1e-12) return null;
        L[i * n + i] = Math.sqrt(s);
      } else L[i * n + j] = s / L[j * n + j];
    }
  }
  const y = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let s = b[i];
    for (let k = 0; k < i; k++) s -= L[i * n + k] * y[k];
    y[i] = s / L[i * n + i];
  }
  const x = new Float64Array(n);
  for (let i = n - 1; i >= 0; i--) {
    let s = y[i];
    for (let k = i + 1; k < n; k++) s -= L[k * n + i] * x[k];
    x[i] = s / L[i * n + i];
  }
  return x;
}
