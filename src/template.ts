import type { Gray } from './image';
import { homographyFromCorners } from './geometry';

/** Size of the rectified appearance template (TPL×TPL). */
export const TPL = 32;
const H = new Float64Array(9);

/**
 * Warp the quad region (slightly enlarged so the drawn border is included) to a TPL×TPL
 * straight-on patch, zero-mean / unit-norm. Returns false if mostly out of frame or flat.
 */
export function sampleTemplate(img: Gray, c: Float64Array, out: Float32Array): boolean {
  homographyFromCorners(c, H);
  const W = img.w, Hh = img.h, d = img.data;
  let n = 0, sum = 0, oob = 0;
  for (let y = 0; y < TPL; y++) {
    const v = -0.06 + (1.12 * (y + 0.5)) / TPL;
    for (let x = 0; x < TPL; x++) {
      const u = -0.06 + (1.12 * (x + 0.5)) / TPL;
      const w = H[6] * u + H[7] * v + H[8];
      const sx = (H[0] * u + H[1] * v + H[2]) / w, sy = (H[3] * u + H[4] * v + H[5]) / w;
      let val = NaN;
      if (sx >= 0 && sy >= 0 && sx < W - 1 && sy < Hh - 1) {
        const xi = sx | 0, yi = sy | 0, fx = sx - xi, fy = sy - yi, j = yi * W + xi;
        const a = d[j] + (d[j + 1] - d[j]) * fx;
        const b = d[j + W] + (d[j + W + 1] - d[j + W]) * fx;
        val = a + (b - a) * fy;
        sum += val;
        n++;
      } else oob++;
      out[y * TPL + x] = val;
    }
  }
  if (oob > 0.25 * TPL * TPL || n === 0) return false;
  const mean = sum / n;
  let ss = 0;
  for (let i = 0; i < TPL * TPL; i++) {
    const v = Number.isNaN(out[i]) ? 0 : out[i] - mean;
    out[i] = v;
    ss += v * v;
  }
  const norm = Math.sqrt(ss);
  if (norm < 1e-3 * TPL * TPL) return false;
  for (let i = 0; i < TPL * TPL; i++) out[i] /= norm;
  return true;
}

export function ncc(a: Float32Array, b: Float32Array): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}
