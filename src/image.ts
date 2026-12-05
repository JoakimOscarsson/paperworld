/** 8-bit grayscale image. */
export interface Gray {
  w: number;
  h: number;
  data: Uint8Array;
}

export function ensureGray(g: Gray | null | undefined, w: number, h: number): Gray {
  if (g && g.w === w && g.h === h) return g;
  return { w, h, data: new Uint8Array(w * h) };
}

/** 2x2 box downsample into dst (dst must be src.w>>1 × src.h>>1). */
export function downsample2(src: Gray, dst: Gray): void {
  const W = dst.w, H = dst.h, sw = src.w, s = src.data, d = dst.data;
  for (let y = 0; y < H; y++) {
    const r0 = 2 * y * sw, r1 = r0 + sw, o = y * W;
    for (let x = 0; x < W; x++) {
      const i = 2 * x;
      d[o + x] = (s[r0 + i] + s[r0 + i + 1] + s[r1 + i] + s[r1 + i + 1] + 2) >> 2;
    }
  }
}

/** Bilinear sample; returns -1 when outside the image. */
export function bilinear(img: Gray, x: number, y: number): number {
  if (x < 0 || y < 0 || x >= img.w - 1 || y >= img.h - 1) return -1;
  const xi = x | 0, yi = y | 0, fx = x - xi, fy = y - yi, W = img.w, d = img.data;
  const i = yi * W + xi;
  const a = d[i] + (d[i + 1] - d[i]) * fx;
  const b = d[i + W] + (d[i + W + 1] - d[i + W]) * fx;
  return a + (b - a) * fy;
}
