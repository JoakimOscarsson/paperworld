/**
 * The camera's focal length, learned from the markers (square, so their sides are perpendicular in 3D:
 * the same idea as src/focal.ts, which learns it from the drawn rectangle). Kept as a fraction of the
 * image's LONG side, so it holds whether the phone is upright or sideways, and stored per camera.
 *
 * A phone's main camera is about 26 mm (35 mm equivalent): about 0.78 × the long side for a 4:3 sensor,
 * a little less for 16:9 video cropped from it; the start value is that.
 */
export class TableFocal {
  frac: number;
  samples = 0;
  private views: number[] = [];
  private key = '';

  /** Phone cameras in video modes: focal length between these, as a share of the long side. */
  static readonly MIN = 0.55;
  static readonly MAX = 1.3;
  /** The usual one. */
  get typical(): number {
    return this.fallback;
  }

  constructor(private fallback = 0.8, private minViews = 30, private maxViews = 400) {
    this.frac = fallback;
  }

  useCamera(id: string): void {
    this.key = 'tbl-focal:' + id;
    this.views = [];
    this.samples = 0;
    let stored = NaN;
    try {
      stored = parseFloat(localStorage.getItem(this.key) ?? '');
    } catch { /* ignore */ }
    this.frac = stored >= TableFocal.MIN && stored <= TableFocal.MAX ? stored : this.fallback;
    if (this.frac !== this.fallback) (this.samples = 1), (this.progress = 1);
  }

  forget(): void {
    try {
      if (this.key) localStorage.removeItem(this.key);
    } catch { /* ignore */ }
    this.views = [];
    this.samples = 0;
    this.progress = 0;
    this.frac = this.fallback;
  }

  /** Share of the way to a learned value (0..1); set by whoever learns it. */
  progress = 0;

  /** A focal length learned elsewhere (shapeLearner.ts), as a fraction of the long side: used and stored. */
  set(frac: number): void {
    if (!(frac >= TableFocal.MIN && frac <= TableFocal.MAX)) return;
    this.frac = frac;
    this.samples = Math.max(1, this.samples);
    this.progress = 1;
    try {
      if (this.key) localStorage.setItem(this.key, frac.toFixed(4));
    } catch { /* ignore */ }
  }

  /** A marker's homography (unit square → px) in a `w` × `h` image. True if the estimate changed noticeably. */
  add(H: ArrayLike<number>, w: number, h: number): boolean {
    const cx = w / 2, cy = h / 2, L = Math.max(w, h);
    const a = [H[0] - cx * H[6], H[3] - cy * H[6], H[6]];
    const b = [H[1] - cx * H[7], H[4] - cy * H[7], H[7]];
    const den = a[2] * b[2];
    if (!den) return false;
    // without a clear tilt the formula is 0/0
    const cond = (Math.abs(den) * L * L) / (Math.hypot(a[0], a[1]) * Math.hypot(b[0], b[1]));
    if (cond < 0.15) return false;
    const f2 = -(a[0] * b[0] + a[1] * b[1]) / den;
    if (!(f2 > 0)) return false;
    const frac = Math.sqrt(f2) / L;
    if (frac < 0.3 || frac > 3) return false;
    this.views.push(frac);
    if (this.views.length > this.maxViews) this.views.shift();
    this.progress = Math.min(1, this.views.length / this.minViews);
    if (this.views.length < this.minViews) return false;
    const sorted = [...this.views].sort((x, y) => x - y);
    const med = sorted[sorted.length >> 1];
    this.samples = this.views.length;
    if (Math.abs(med - this.frac) / this.frac < 0.02) return false;
    this.frac = med;
    try {
      if (this.key) localStorage.setItem(this.key, med.toFixed(4));
    } catch { /* ignore */ }
    return true;
  }
}
