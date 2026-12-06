/**
 * Estimates the camera's focal length from the tracked rectangle itself, so the 3D world's perspective
 * matches the camera's. Cameras differ a lot: the default guess (0.85 × image width) suits a laptop webcam,
 * but an iPhone used as a webcam measured ~1.17 × width; with the wrong value the world leans wrongly and
 * the pose fit breaks down at strong tilts.
 *
 * For a planar rectangle seen through a pinhole camera with the principal point at the image centre, its
 * two edge directions must be perpendicular in 3D. That fixes the focal length from a single homography:
 *   f² = −(h1x·h2x + h1y·h2y) / (h1z·h2z)      (columns centred on the principal point)
 * It is only well conditioned when the card is clearly tilted, and a hand-drawn rectangle is not exactly
 * square-cornered, so single estimates scatter; the median of many tilted views is robust. Until enough
 * views are in, the last value for this camera (stored in localStorage) or the default is used.
 */
export class FocalEstimator {
  /** Focal length as a fraction of the image width. */
  focalFrac: number;
  /** Number of well-conditioned views behind the current estimate (0 = stored or default value). */
  samples = 0;
  private views: number[] = [];
  private key = '';

  constructor(private fallback = 0.85, private minViews = 25, private maxViews = 400) {
    this.focalFrac = fallback;
  }

  /** Starts over for a camera (identified by e.g. its label), restoring what was learned for it before. */
  useCamera(id: string): void {
    this.key = 'rt-focal:' + id;
    this.views = [];
    this.samples = 0;
    let stored = NaN;
    try {
      stored = parseFloat(localStorage.getItem(this.key) ?? '');
    } catch { /* ignore */ }
    this.focalFrac = stored > 0.3 && stored < 3 ? stored : this.fallback;
  }

  /** Forgets what was learned for this camera (the default until enough views are in again). */
  forget(): void {
    try {
      if (this.key) localStorage.removeItem(this.key);
    } catch { /* ignore */ }
    this.views = [];
    this.samples = 0;
    this.focalFrac = this.fallback;
  }

  /** How far the estimate has come since it started over: 1 once enough views are in. */
  get progress(): number {
    return Math.min(1, this.views.length / this.minViews);
  }

  /**
   * Feed a well-tracked frame: `H` maps the unit square onto the rectangle in a `w` × `h` image. Returns
   * true when the estimate changed noticeably.
   */
  add(H: ArrayLike<number>, w: number, h: number): boolean {
    const cx = w / 2, cy = h / 2;
    const a = [H[0] - cx * H[6], H[3] - cy * H[6], H[6]];
    const b = [H[1] - cx * H[7], H[4] - cy * H[7], H[7]];
    const den = a[2] * b[2];
    if (!den) return false;
    // how much perspective there is: without tilt the formula is 0/0
    const cond = (Math.abs(den) * w * w) / (Math.hypot(a[0], a[1]) * Math.hypot(b[0], b[1]));
    if (cond < 0.15) return false;
    const f2 = -(a[0] * b[0] + a[1] * b[1]) / den;
    if (!(f2 > 0)) return false;
    const frac = Math.sqrt(f2) / w;
    if (frac < 0.3 || frac > 3) return false;
    this.views.push(frac);
    if (this.views.length > this.maxViews) this.views.shift();
    if (this.views.length < this.minViews) return false;
    const sorted = [...this.views].sort((x, y) => x - y);
    const med = sorted[sorted.length >> 1];
    this.samples = this.views.length;
    if (Math.abs(med - this.focalFrac) / this.focalFrac < 0.02) return false;
    this.focalFrac = med;
    try {
      if (this.key) localStorage.setItem(this.key, med.toFixed(4));
    } catch { /* ignore */ }
    return true;
  }
}
