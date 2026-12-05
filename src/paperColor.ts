/**
 * Estimates the colour of the paper inside the tracked rectangle, as it appears in the video, so the 3D
 * world can start out in exactly that colour and seem to fold out of the paper.
 *
 * Every few frames the source is drawn into a tiny canvas, a grid of points inside the rectangle (clear of
 * the drawn lines) is read through the homography, and the brighter samples are averaged: ink and shadows
 * are darker than the paper. The result is smoothed over time.
 */
export class PaperColorSampler {
  private canvas = document.createElement('canvas');
  private ctx = this.canvas.getContext('2d', { willReadFrequently: true })!;
  private frame = 0;
  private color: [number, number, number] | null = null;

  constructor(private every = 6, private w = 64) {}

  /** Clears the estimate (new rectangle). */
  reset(): void {
    this.color = null;
    this.frame = 0;
  }

  /**
   * `src` is the frame, `sw` × `sh` its size in the homography's pixel space; `H` (row-major 3×3) maps the
   * unit square onto the rectangle. With `rgba` (the frame already read at any smaller size, e.g. by the
   * capture), it is sampled directly instead of drawing and reading the frame again, which costs ~4 ms on
   * 1080p input. Returns the current estimate (sRGB, 0..1), or null before the first.
   */
  sample(src: CanvasImageSource, sw: number, sh: number, H: ArrayLike<number>, rgba?: ImageData | null): [number, number, number] | null {
    if (this.frame++ % this.every !== 0 && this.color) return this.color;
    let data: Uint8ClampedArray, w: number, h: number;
    if (rgba) {
      ({ data, width: w, height: h } = rgba);
    } else {
      w = this.w;
      h = Math.max(1, Math.round((w * sh) / sw));
      if (this.canvas.width !== w || this.canvas.height !== h) {
        this.canvas.width = w;
        this.canvas.height = h;
      }
      this.ctx.drawImage(src, 0, 0, w, h);
      data = this.ctx.getImageData(0, 0, w, h).data;
    }
    const kx = w / sw, ky = h / sh;
    const samples: [number, number, number, number][] = [];
    const n = 6;
    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        const u = 0.15 + (0.7 * i) / (n - 1), v = 0.15 + (0.7 * j) / (n - 1);
        const d = H[6] * u + H[7] * v + H[8];
        const x = Math.round(((H[0] * u + H[1] * v + H[2]) / d) * kx);
        const y = Math.round(((H[3] * u + H[4] * v + H[5]) / d) * ky);
        if (x < 0 || y < 0 || x >= w || y >= h) continue;
        const k = (y * w + x) * 4;
        const r = data[k] / 255, g = data[k + 1] / 255, b = data[k + 2] / 255;
        samples.push([0.2126 * r + 0.7152 * g + 0.0722 * b, r, g, b]);
      }
    }
    if (samples.length < 4) return this.color;
    // the brighter half is paper; the rest may be ink, fingers or shadow
    samples.sort((a, b) => b[0] - a[0]);
    const top = samples.slice(1, Math.max(2, samples.length >> 1));
    const avg = [1, 2, 3].map((c) => top.reduce((s, x) => s + x[c], 0) / top.length) as [number, number, number];
    if (!this.color) this.color = avg;
    else for (let c = 0; c < 3; c++) this.color[c] += (avg[c] - this.color[c]) * 0.35;
    return this.color;
  }
}
