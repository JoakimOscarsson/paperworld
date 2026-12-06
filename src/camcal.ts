/**
 * Photometric auto-calibration: tunes the tracker's grey-level thresholds to the camera.
 *
 * Cameras differ in sensor noise, contrast (how far apart paper white and marker black end up), and
 * exposure. The detector and edge tracker were tuned on one webcam with fixed thresholds in grey levels:
 * on a noisier camera speckle passes as ink and edges jitter; on a flat, dim one the drawn line is fainter
 * than the thresholds expect and the rectangle is missed or lost.
 *
 * Every few frames this measures, on a sparse grid of the grey image:
 *  - noise: the median absolute difference between a pixel and the mean of its four neighbours (in
 *    flat areas this is sensor noise; the median ignores edges), scaled to a standard deviation
 *  - contrast: the spread between the darkest and brightest few percent
 *  - brightness: the median
 * and smooths them. From them it sets the detector's adaptive-threshold offset and minimum line contrast,
 * and the edge tracker's minimum edge response: higher on noisy cameras, lower on flat ones. With the
 * reference camera's numbers (noise ≈ 2.5, spread ≈ 150) the values come out at the tracker's defaults.
 * What it learned is kept per camera (localStorage), like the focal length (focal.ts).
 */
import type { Gray } from './image';

export interface PhotoParams {
  /** detector: how much darker than its neighbourhood a pixel must be to count as ink */
  offset: number;
  /** detector: least contrast between the line and the paper either side */
  minContrast: number;
  /** edge tracker: least edge response */
  minThr: number;
}

export class PhotometricCalibrator {
  noise = 2.5;
  spread = 150;
  brightness = 128;
  /** Frames measured since the camera was chosen (0: using the stored or default values). */
  samples = 0;
  private key = '';
  private hist = new Uint32Array(256);
  private diffs: number[] = [];

  /** Starts over for a camera, restoring what was learned for it before. */
  useCamera(id: string): void {
    this.key = 'rt-photo:' + id;
    this.samples = 0;
    this.noise = 2.5;
    this.spread = 150;
    this.brightness = 128;
    try {
      const s = JSON.parse(localStorage.getItem(this.key) ?? 'null');
      if (s && s.noise > 0 && s.spread > 0) Object.assign(this, { noise: s.noise, spread: s.spread, brightness: s.brightness ?? 128 });
    } catch { /* ignore */ }
  }

  /** Forgets what was learned for this camera and starts measuring it again. */
  forget(): void {
    try {
      if (this.key) localStorage.removeItem(this.key);
    } catch { /* ignore */ }
    const key = this.key;
    this.useCamera('');
    this.key = key;
  }

  /** Measures one frame (cheap: a sparse grid). */
  add(g: Gray): void {
    const { w, h, data } = g;
    const step = Math.max(2, Math.round(w / 160));
    this.hist.fill(0);
    this.diffs.length = 0;
    let n = 0;
    for (let y = step; y < h - step; y += step) {
      const r = y * w;
      for (let x = step; x < w - step; x += step) {
        const v = data[r + x];
        this.hist[v]++;
        n++;
        const m = (data[r + x - 1] + data[r + x + 1] + data[r - w + x] + data[r + w + x]) * 0.25;
        this.diffs.push(Math.abs(v - m));
      }
    }
    if (n < 100) return;
    const pct = (p: number) => {
      let acc = 0;
      for (let i = 0; i < 256; i++) if ((acc += this.hist[i]) >= p * n) return i;
      return 255;
    };
    const lo = pct(0.03), hi = pct(0.97), med = pct(0.5);
    this.diffs.sort((a, b) => a - b);
    // a pixel minus the mean of four neighbours has 1.25 × the noise's σ; the median of |·| is 0.67 σ'
    const noise = this.diffs[this.diffs.length >> 1] / (0.6745 * 1.118);
    const k = this.samples < 20 ? 0.3 : 0.05;
    this.noise += (noise - this.noise) * k;
    this.spread += (Math.max(20, hi - lo) - this.spread) * k;
    this.brightness += (med - this.brightness) * k;
    this.samples++;
    if (this.key && this.samples % 60 === 0) {
      try {
        localStorage.setItem(this.key, JSON.stringify({ noise: +this.noise.toFixed(2), spread: +this.spread.toFixed(1), brightness: +this.brightness.toFixed(1) }));
      } catch { /* ignore */ }
    }
  }

  /** The thresholds for this camera. */
  get params(): PhotoParams {
    const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));
    return {
      offset: clamp(2.1 * this.noise + 0.02 * this.spread, 4, 22),
      minContrast: clamp(0.13 * this.spread, 8, 26),
      minThr: clamp(1.8 * this.noise + 0.01 * this.spread, 3, 12),
    };
  }
}
