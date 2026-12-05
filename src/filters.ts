/** One Euro filter (Casiez et al. 2012): low jitter when still, low lag when moving. */
export class OneEuro {
  private y = 0;
  private dy = 0;
  private lastT = -1;
  constructor(
    public minCutoff = 1.5,
    public beta = 0.02,
    public dCutoff = 1,
  ) {}

  reset(): void {
    this.lastT = -1;
  }

  filter(x: number, tSec: number): number {
    if (this.lastT < 0) {
      this.lastT = tSec;
      this.y = x;
      this.dy = 0;
      return x;
    }
    const dt = Math.max(1e-3, tSec - this.lastT);
    this.lastT = tSec;
    const d = (x - this.y) / dt;
    const ad = alpha(dt, this.dCutoff);
    this.dy = ad * d + (1 - ad) * this.dy;
    const a = alpha(dt, this.minCutoff + this.beta * Math.abs(this.dy));
    this.y = a * x + (1 - a) * this.y;
    return this.y;
  }
}

function alpha(dt: number, fc: number): number {
  return 1 / (1 + 1 / (2 * Math.PI * fc * dt));
}
