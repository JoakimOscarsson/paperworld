/**
 * Geometry helpers. Quads are stored flat as Float64Array(8):
 *   [x0,y0, x1,y1, x2,y2, x3,y3]  = model corners (u,v) = (0,0),(1,0),(1,1),(0,1)
 * At acquisition they are ordered visually TL, TR, BR, BL (clockwise on screen).
 */

export interface Pt {
  x: number;
  y: number;
}

/** Homography mapping the unit square onto the quad (Heckbert). Row-major 3x3. */
export function homographyFromCorners(c: ArrayLike<number>, H: Float64Array = new Float64Array(9)): Float64Array {
  const x0 = c[0], y0 = c[1], x1 = c[2], y1 = c[3], x2 = c[4], y2 = c[5], x3 = c[6], y3 = c[7];
  const dx1 = x1 - x2, dx2 = x3 - x2, dx3 = x0 - x1 + x2 - x3;
  const dy1 = y1 - y2, dy2 = y3 - y2, dy3 = y0 - y1 + y2 - y3;
  const den = dx1 * dy2 - dx2 * dy1;
  const g = den !== 0 ? (dx3 * dy2 - dx2 * dy3) / den : 0;
  const h = den !== 0 ? (dx1 * dy3 - dx3 * dy1) / den : 0;
  H[0] = x1 - x0 + g * x1; H[1] = x3 - x0 + h * x3; H[2] = x0;
  H[3] = y1 - y0 + g * y1; H[4] = y3 - y0 + h * y3; H[5] = y0;
  H[6] = g; H[7] = h; H[8] = 1;
  return H;
}

export function project(H: ArrayLike<number>, u: number, v: number, out: Pt): Pt {
  const w = H[6] * u + H[7] * v + H[8];
  out.x = (H[0] * u + H[1] * v + H[2]) / w;
  out.y = (H[3] * u + H[4] * v + H[5]) / w;
  return out;
}

export function invert3(m: ArrayLike<number>, out: Float64Array = new Float64Array(9)): Float64Array | null {
  const a = m[0], b = m[1], c = m[2], d = m[3], e = m[4], f = m[5], g = m[6], h = m[7], i = m[8];
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  if (Math.abs(det) < 1e-12) return null;
  const k = 1 / det;
  out[0] = A * k; out[1] = -(b * i - c * h) * k; out[2] = (b * f - c * e) * k;
  out[3] = B * k; out[4] = (a * i - c * g) * k; out[5] = -(a * f - c * d) * k;
  out[6] = C * k; out[7] = -(a * h - b * g) * k; out[8] = (a * e - b * d) * k;
  return out;
}

/** Signed shoelace area. */
export function polygonArea(c: ArrayLike<number>): number {
  const n = c.length >> 1;
  let s = 0;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    s += c[2 * i] * c[2 * j + 1] - c[2 * j] * c[2 * i + 1];
  }
  return s / 2;
}

export function isConvexQuad(c: ArrayLike<number>): boolean {
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = i, b = (i + 1) % 4, d = (i + 2) % 4;
    const cr =
      (c[2 * b] - c[2 * a]) * (c[2 * d + 1] - c[2 * b + 1]) -
      (c[2 * b + 1] - c[2 * a + 1]) * (c[2 * d] - c[2 * b]);
    if (Math.abs(cr) < 1e-6) return false;
    const s = cr > 0 ? 1 : -1;
    if (sign === 0) sign = s;
    else if (s !== sign) return false;
  }
  return true;
}

/** Order 4 points clockwise on screen (y down), starting with the one closest to top-left. */
export function orderCorners(p: ArrayLike<number>): Float64Array {
  const cx = (p[0] + p[2] + p[4] + p[6]) / 4;
  const cy = (p[1] + p[3] + p[5] + p[7]) / 4;
  const idx = [0, 1, 2, 3].sort(
    (a, b) => Math.atan2(p[2 * a + 1] - cy, p[2 * a] - cx) - Math.atan2(p[2 * b + 1] - cy, p[2 * b] - cx),
  );
  let start = 0, best = Infinity;
  for (let k = 0; k < 4; k++) {
    const s = p[2 * idx[k]] + p[2 * idx[k] + 1];
    if (s < best) { best = s; start = k; }
  }
  const out = new Float64Array(8);
  for (let k = 0; k < 4; k++) {
    const i = idx[(start + k) % 4];
    out[2 * k] = p[2 * i];
    out[2 * k + 1] = p[2 * i + 1];
  }
  return out;
}

/** Cyclic shift so that corner r becomes corner 0. */
export function rotateCorners(c: ArrayLike<number>, r: number, out: Float64Array = new Float64Array(8)): Float64Array {
  for (let k = 0; k < 4; k++) {
    const s = (k + r) % 4;
    out[2 * k] = c[2 * s];
    out[2 * k + 1] = c[2 * s + 1];
  }
  return out;
}

export function meanCornerDist(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let s = 0;
  for (let k = 0; k < 4; k++) s += Math.hypot(a[2 * k] - b[2 * k], a[2 * k + 1] - b[2 * k + 1]);
  return s / 4;
}

/** Mean corner distance minimised over the 4 cyclic labelings. */
export function bestRotationDist(a: ArrayLike<number>, b: ArrayLike<number>): { dist: number; rot: number } {
  const tmp = new Float64Array(8);
  let best = Infinity, rot = 0;
  for (let r = 0; r < 4; r++) {
    const d = meanCornerDist(rotateCorners(a, r, tmp), b);
    if (d < best) { best = d; rot = r; }
  }
  return { dist: best, rot };
}

export function quadDiagonal(c: ArrayLike<number>): number {
  return Math.max(Math.hypot(c[4] - c[0], c[5] - c[1]), Math.hypot(c[6] - c[2], c[7] - c[3]));
}

/**
 * CSS matrix3d that maps an element of size elW×elH (transform-origin: 0 0)
 * onto the quad described by H (unit square → px).
 */
export function homographyToCssMatrix3d(H: ArrayLike<number>, elW: number, elH: number): string {
  const a = H[0] / elW, b = H[1] / elH, c = H[2];
  const d = H[3] / elW, e = H[4] / elH, f = H[5];
  const g = H[6] / elW, h = H[7] / elH, i = H[8];
  return `matrix3d(${a},${d},0,${g},${b},${e},0,${h},0,0,1,0,${c},${f},0,${i})`;
}

/**
 * Metric aspect ratio (width/height, i.e. u-extent / v-extent) of the physical rectangle behind
 * a quad, recovered from the homography H = K [r1·A  r2·B  t] with K = focal f, centre (cx,cy).
 * Invariant while tracking a rigid rectangle, so it catches fits that latched onto the wrong lines.
 */
export function metricAspect(c: ArrayLike<number>, cx: number, cy: number, f: number): number {
  const H = homographyFromCorners(c);
  const a0 = (H[0] - cx * H[6]) / f, a1 = (H[3] - cy * H[6]) / f, a2 = H[6];
  const b0 = (H[1] - cx * H[7]) / f, b1 = (H[4] - cy * H[7]) / f, b2 = H[7];
  return Math.hypot(a0, a1, a2) / Math.max(1e-12, Math.hypot(b0, b1, b2));
}
