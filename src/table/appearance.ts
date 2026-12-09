/**
 * What each marker actually looks like, learned while it is seen clearly: the picture of it, straightened
 * out to its own square (through the homography of its outline), on a small grid, as an average over many
 * views. Every user draws the markers a little differently (the pen, the stroke, where the dots went, a
 * corner filled solid or hatched); once a marker's look is learned it is recognised by that look:
 *
 * - an outline too small or too blurred to count its dots is still known by its look (`match`);
 * - a marker followed by its outline alone must still look like itself (`score`);
 * - a reading of the dots that does not look like the marker it claims to be is a misread.
 *
 * Looks are compared by normalised cross-correlation (NCC), so brightness and contrast do not matter.
 */
import type { Gray } from '../image';
import { bilinear } from '../image';
import { homographyFromCorners, invert3 } from '../geometry';

/** Grid side; the picture spans the outline plus a margin of paper: u, v ∈ [−M, 1 + M]. */
const G = 20;
const M = 0.08;

export interface Look {
  /** running mean of the normalised samples */
  mean: Float32Array;
  /** views averaged in (capped: the mean keeps adapting slowly) */
  n: number;
}

/**
 * Samples the marker inside `corners` (marker order: filled corner first, clockwise) into `out`,
 * normalised to zero mean and unit length. False if it leaves the picture or is flat.
 */
export function sampleLook(g: Gray, corners: ArrayLike<number>, out: Float32Array): boolean {
  const H = homographyFromCorners(corners);
  let s = 0;
  for (let r = 0; r < G; r++)
    for (let c = 0; c < G; c++) {
      const u = -M + ((c + 0.5) / G) * (1 + 2 * M), v = -M + ((r + 0.5) / G) * (1 + 2 * M);
      const w = H[6] * u + H[7] * v + H[8];
      const x = bilinear(g, (H[0] * u + H[1] * v + H[2]) / w, (H[3] * u + H[4] * v + H[5]) / w);
      if (x < 0) return false;
      out[r * G + c] = x;
      s += x;
    }
  const mean = s / (G * G);
  let ss = 0;
  for (let i = 0; i < G * G; i++) {
    out[i] -= mean;
    ss += out[i] * out[i];
  }
  if (ss < G * G * 25) return false; // no contrast (std under 5 grey levels)
  const k = 1 / Math.sqrt(ss);
  for (let i = 0; i < G * G; i++) out[i] *= k;
  return true;
}

const ncc = (a: Float32Array, b: Float32Array) => {
  let d = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) (d += a[i] * b[i]), (na += a[i] * a[i]), (nb += b[i] * b[i]);
  return d / Math.sqrt(na * nb || 1);
};

export class Appearance {
  readonly looks = new Map<number, Look>();
  private buf = new Float32Array(G * G);
  private rot = new Float64Array(8);

  constructor(
    /** views before a look is trusted for recognising */
    public minViews = 8,
    private maxViews = 40,
  ) {}

  reset(): void {
    this.looks.clear();
  }

  /** Puts back a saved look (calibrationWalk.ts). */
  restore(id: number, mean: ArrayLike<number>, n: number): void {
    if (mean.length !== G * G) return;
    this.looks.set(id, { mean: Float32Array.from(mean), n });
  }

  /** A look learned well enough to recognise the marker by. */
  known(id: number): boolean {
    return (this.looks.get(id)?.n ?? 0) >= this.minViews;
  }

  get knownIds(): number[] {
    return [...this.looks.keys()].filter((id) => this.known(id));
  }

  /** Adds a clear view of marker `id` (corners in marker order). */
  learn(g: Gray, id: number, corners: ArrayLike<number>): void {
    if (!sampleLook(g, corners, this.buf)) return;
    let L = this.looks.get(id);
    if (!L) this.looks.set(id, (L = { mean: new Float32Array(G * G), n: 0 }));
    // a view that does not look like the rest (a misread, a hand over it) is left out
    if (L.n >= this.minViews && ncc(L.mean, this.buf) < 0.5) return;
    const a = 1 / Math.min(L.n + 1, this.maxViews);
    for (let i = 0; i < G * G; i++) L.mean[i] += (this.buf[i] - L.mean[i]) * a;
    L.n++;
  }

  /** How much the outline `corners` (marker order) looks like marker `id`: NCC, or NaN if not known. */
  score(g: Gray, id: number, corners: ArrayLike<number>): number {
    const L = this.looks.get(id);
    if (!L || L.n < this.minViews || !sampleLook(g, corners, this.buf)) return NaN;
    return ncc(L.mean, this.buf);
  }

  /**
   * How much the part of marker `id` that is in view looks like it (the frame cuts it): NCC over the cells
   * inside the image only. NaN if its look is not known or under `minShare` of it is in view.
   */
  scorePartial(g: Gray, id: number, corners: ArrayLike<number>, minShare = 0.4): number {
    const L = this.looks.get(id);
    if (!L || L.n < this.minViews) return NaN;
    const H = homographyFromCorners(corners);
    const v = this.buf, ok: number[] = [];
    for (let r = 0; r < G; r++)
      for (let c = 0; c < G; c++) {
        const u = -M + ((c + 0.5) / G) * (1 + 2 * M), w0 = -M + ((r + 0.5) / G) * (1 + 2 * M);
        const w = H[6] * u + H[7] * w0 + H[8];
        const x = w > 0 ? bilinear(g, (H[0] * u + H[1] * w0 + H[2]) / w, (H[3] * u + H[4] * w0 + H[5]) / w) : -1;
        if (x >= 0) (v[r * G + c] = x), ok.push(r * G + c);
      }
    if (ok.length < minShare * G * G) return NaN;
    let ma = 0, mb = 0;
    for (const i of ok) (ma += L.mean[i]), (mb += v[i]);
    ma /= ok.length;
    mb /= ok.length;
    let d = 0, na = 0, nb = 0;
    for (const i of ok) {
      const a = L.mean[i] - ma, b = v[i] - mb;
      d += a * b;
      na += a * a;
      nb += b * b;
    }
    // no contrast in view (bare paper): says nothing
    if (nb < ok.length * 25) return NaN;
    return d / Math.sqrt(na * nb || 1);
  }

  /**
   * How alike the learned looks of marker `a` (on the outline `ca`) and marker `b` (on `cb`, the same
   * outline in some turn) are over the part of it in view: NCC of the two looks there. Near 1, the part in
   * view cannot tell them apart (half a marker without its dots, say). NaN if either look is not known.
   */
  alikeInView(g: Gray, a: number, ca: ArrayLike<number>, b: number, cb: ArrayLike<number>): number {
    const La = this.looks.get(a), Lb = this.looks.get(b);
    if (!La || !Lb || La.n < this.minViews || Lb.n < this.minViews) return NaN;
    const Ha = homographyFromCorners(ca), Hb = invert3(homographyFromCorners(cb));
    if (!Hb) return NaN;
    const xs: number[] = [], ys: number[] = [];
    for (let r = 0; r < G; r++)
      for (let c = 0; c < G; c++) {
        const u = -M + ((c + 0.5) / G) * (1 + 2 * M), v = -M + ((r + 0.5) / G) * (1 + 2 * M);
        const w = Ha[6] * u + Ha[7] * v + Ha[8];
        if (!(w > 0)) continue;
        const x = (Ha[0] * u + Ha[1] * v + Ha[2]) / w, y = (Ha[3] * u + Ha[4] * v + Ha[5]) / w;
        if (x < 0 || y < 0 || x > g.w - 1 || y > g.h - 1) continue;
        // the same point in b's own square
        const wb = Hb[6] * x + Hb[7] * y + Hb[8];
        const ub = (Hb[0] * x + Hb[1] * y + Hb[2]) / wb, vb = (Hb[3] * x + Hb[4] * y + Hb[5]) / wb;
        const cb2 = Math.floor(((ub + M) / (1 + 2 * M)) * G), rb = Math.floor(((vb + M) / (1 + 2 * M)) * G);
        if (cb2 < 0 || rb < 0 || cb2 >= G || rb >= G) continue;
        xs.push(La.mean[r * G + c]);
        ys.push(Lb.mean[rb * G + cb2]);
      }
    if (xs.length < 0.2 * G * G) return NaN;
    let mx = 0, my = 0;
    for (let i = 0; i < xs.length; i++) (mx += xs[i]), (my += ys[i]);
    mx /= xs.length;
    my /= xs.length;
    let d = 0, nx = 0, ny = 0;
    for (let i = 0; i < xs.length; i++) {
      const p = xs[i] - mx, q = ys[i] - my;
      d += p * q;
      nx += p * p;
      ny += q * q;
    }
    return d / Math.sqrt(nx * ny || 1);
  }

  /**
   * Which known marker, in which turn, the outline `corners` (screen order, clockwise) looks like.
   * `turn`: the screen corner that is the marker's filled corner. Null unless one clearly wins.
   */
  match(g: Gray, corners: ArrayLike<number>, minScore = 0.72, margin = 0.1): { id: number; turn: number; score: number } | null {
    let best = -1, second = -1, bid = -1, bturn = 0;
    for (let turn = 0; turn < 4; turn++) {
      for (let j = 0; j < 4; j++) (this.rot[2 * j] = corners[2 * ((j + turn) % 4)]), (this.rot[2 * j + 1] = corners[2 * ((j + turn) % 4) + 1]);
      if (!sampleLook(g, this.rot, this.buf)) return null;
      for (const [id, L] of this.looks) {
        if (L.n < this.minViews) continue;
        const s = ncc(L.mean, this.buf);
        if (s > best) (second = best), (best = s), (bid = id), (bturn = turn);
        else if (s > second) second = s;
      }
    }
    if (bid < 0 || best < minScore || best - second < margin) return null;
    return { id: bid, turn: bturn, score: best };
  }
}
