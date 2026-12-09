/**
 * Finds and follows the hand-drawn square markers (drawnMarker.ts) in a grey image.
 *
 * Full search (`detect`), run when nothing is followed and every few frames to find new markers:
 *   adaptive threshold (integral image) → dark 8-connected components → outline (leftmost and rightmost
 *   pixel per row) → convex hull → largest inscribed quad → sub-pixel edges → read the inside (drawnMarker.ts)
 *
 * Following (`follow`), every frame for each marker expected in view: the four outer edges of the black
 * outline are searched for near a predicted outline (the last frame's, or the one the camera pose
 * predicts), lines are fitted to them, and the inside is read again to confirm the id. Far cheaper than a
 * full search, and steadier: every corner comes from two fitted lines of ~20 edge points each, located to
 * a fraction of a pixel, rather than from single pixels.
 *
 * Corners come out in the marker's own order: the filled corner ("top-left"), then clockwise on screen.
 */
import type { Gray } from '../image';
import { bilinear } from '../image';
import { orderCorners, polygonArea, isConvexQuad } from '../geometry';
import { readDrawn, type ReadFail } from './drawnMarker';
import type { Appearance } from './appearance';

export interface MarkerObs {
  /** Followed by its outline alone: its inside could not be read this frame (contrast etc. are NaN). */
  outlineOnly?: boolean;
  /** Recognised by its learned look (appearance.ts), not by reading its dots. */
  byLook?: boolean;
  id: number;
  /** The filled corner (TL), then TR, BR, BL clockwise, px. */
  corners: Float64Array;
  /** Mean distance of the edge points from their fitted lines, px. */
  lineErr: number;
  /** Side length on screen, px (mean). */
  side: number;
  /** White minus black, grey levels. */
  contrast: number;
  /** Stroke width, share of the side. */
  stroke: number;
  /** How clearly the one corner is filled (0..1). */
  corner: number;
}

export interface DetectParams {
  /** Adaptive-threshold window radius as a fraction of the image's smaller side. */
  winFrac: number;
  /** A pixel this much darker than its neighbourhood's mean is dark. */
  offset: number;
  /** Least marker side, px. */
  minSide: number;
  /** Least white − black contrast, grey levels. */
  minContrast: number;
}

export class MarkerDetector {
  params: DetectParams = { winFrac: 1 / 10, offset: 7, minSide: 14, minContrast: 25 };
  /** Why candidates were rejected on the last full search (for the debug view). */
  rejects = { shape: 0, read: 0, code: 0 };
  /** The quads tried on the last full search (for the debug view). */
  candidates: Float64Array[] = [];
  /**
   * Outlines from the last full search that look like a marker but could not be read: too small (cells of a
   * pixel or two, far away) or smeared. The tracker can still place them against the map (relocalize).
   */
  unread: { corners: Float64Array; side: number }[] = [];
  /**
   * Outlines from the last full search, big enough to read, with straight sides and good contrast, that
   * still did not read as a marker: something in view that looks like one (or a badly drawn marker).
   */
  lookalikes: { corners: Float64Array; why: ReadFail }[] = [];
  /**
   * Outlines from the last full search that the image border cuts: each as the corners of it that are in
   * view (2 to 4, in outline order, the same turning sense as a marker's corners), found where its straight
   * sides meet. The tracker can put a mapped marker on them when lost (tableTracker.ts `pickUp`).
   */
  partial: { corners: Float64Array; size: number }[] = [];
  /** The markers' learned looks (appearance.ts), set by the tracker: recognises what the dots cannot. */
  appearance: Appearance | null = null;
  /** When set (the debug page), why each search candidate fell out: [bbox w, h, stage]. */
  trace: [number, number, string][] | null = null;
  private grid = new Float32Array(24 * 24);
  private lastFail: ReadFail | null = null;
  private W = 0;
  private H = 0;
  private ii = new Int32Array(0);
  private thr = new Float32Array(0);
  // dark runs: row, first and last column, and a union-find parent
  private ry = new Int32Array(0);
  private rx0 = new Int32Array(0);
  private rx1 = new Int32Array(0);
  private par = new Int32Array(0);

  private alloc(W: number, H: number): void {
    if (W === this.W && H === this.H) return;
    this.W = W;
    this.H = H;
    this.ii = new Int32Array((Math.ceil(W / 4) + 1) * (Math.ceil(H / 4) + 1));
    this.thr = new Float32Array(Math.ceil(W / 4) * Math.ceil(H / 4));
    const maxRuns = ((W + 1) >> 1) * H;
    this.ry = new Int32Array(maxRuns);
    this.rx0 = new Int32Array(maxRuns);
    this.rx1 = new Int32Array(maxRuns);
    this.par = new Int32Array(maxRuns);
  }

  /**
   * The threshold: the mean over a window round each 4 × 4 block (summed per block, then over blocks), less
   * the offset. One pass over the pixels instead of a window sum for each of them.
   */
  private threshold(g: Gray): { thr: Float32Array; bw: number } {
    const { w: W, h: H, data } = g;
    this.alloc(W, H);
    const thr = this.thr;
    const B = 4, bw = Math.ceil(W / B), bh = Math.ceil(H / B), bw1 = bw + 1;
    const bs = this.ii; // block integral, (bw + 1) × (bh + 1)
    bs.fill(0, 0, bw1 * (bh + 1));
    for (let y = 0; y < H; y++) {
      const o = y * W, row = ((y >> 2) + 1) * bw1 + 1;
      for (let x = 0; x < W; x++) bs[row + (x >> 2)] += data[o + x];
    }
    for (let by = 1; by <= bh; by++) {
      let acc = 0;
      for (let bx = 1; bx <= bw; bx++) {
        acc += bs[by * bw1 + bx];
        bs[by * bw1 + bx] = bs[(by - 1) * bw1 + bx] + acc;
      }
    }
    const rb = Math.max(1, Math.round(Math.max(4, Math.min(W, H) * this.params.winFrac) / B));
    const off = this.params.offset;
    for (let by = 0; by < bh; by++) {
      const y0 = Math.max(0, by - rb), y1 = Math.min(bh, by + rb + 1);
      const py = Math.min(H, y1 * B) - y0 * B;
      for (let bx = 0; bx < bw; bx++) {
        const x0 = Math.max(0, bx - rb), x1 = Math.min(bw, bx + rb + 1);
        const sum = bs[y1 * bw1 + x1] - bs[y0 * bw1 + x1] - bs[y1 * bw1 + x0] + bs[y0 * bw1 + x0];
        thr[by * bw + bx] = sum / (py * (Math.min(W, x1 * B) - x0 * B)) - off;
      }
    }

    return { thr, bw };
  }

  /** Paints the threshold's verdict (dark pixels black, the rest white) into `out` (RGBA words), for the debug view. */
  thresholdView(g: Gray, out: Uint32Array): void {
    const { thr, bw } = this.threshold(g);
    const { w: W, h: H, data } = g;
    for (let y = 0; y < H; y++) {
      const o = y * W, tr = (y >> 2) * bw;
      for (let x = 0; x < W; x++) out[o + x] = data[o + x] < thr[tr + (x >> 2)] ? 0xff000000 : 0xffffffff;
    }
  }

  /** A full search of the image. `skip`: outlines of markers already found this frame (their area is not searched). */
  detect(g: Gray, skip: Float64Array[] = []): MarkerObs[] {
    const { w: W, h: H, data } = g;
    this.alloc(W, H);
    this.rejects = { shape: 0, read: 0, code: 0 };
    this.candidates = [];
    this.unread = [];
    this.lookalikes = [];
    this.partial = [];
    const { thr, bw } = this.threshold(g);

    // threshold row by row into runs of dark pixels, joining each run to the runs it touches in the row
    // above (8-connected): far fewer joins than pixel by pixel, and the runs' ends are the outlines. Runs up
    // to GAP px apart are joined too, in the row and from two rows up: a hand-drawn outline often has a
    // small gap where a stroke did not quite meet the next (and it would never be found whole otherwise)
    const { ry, rx0, rx1, par } = this;
    const find = (a: number) => {
      while (par[a] !== a) a = par[a] = par[par[a]];
      return a;
    };
    const join = (a: number, b: number) => {
      a = find(a);
      b = find(b);
      if (a !== b) a < b ? (par[b] = a) : (par[a] = b);
    };
    const GAP = 2;
    let nr = 0, prevStart = 0, prevEnd = 0, ppStart = 0, ppEnd = 0;
    for (let y = 0; y < H; y++) {
      const o = y * W, tr = (y >> 2) * bw;
      const rowStart = nr;
      let runFrom = -1, kp = prevStart, kpp = ppStart;
      for (let x = 0; x <= W; x++) {
        const dark = x < W && data[o + x] < thr[tr + (x >> 2)];
        if (dark) {
          if (runFrom < 0) runFrom = x;
        } else if (runFrom >= 0) {
          ry[nr] = y;
          rx0[nr] = runFrom;
          rx1[nr] = x - 1;
          par[nr] = nr;
          // the run before it in this row, if the gap is small
          if (nr > rowStart && runFrom - rx1[nr - 1] - 1 <= GAP) join(nr - 1, nr);
          // runs above that overlap this one or come within GAP of it (one row up), and two rows up
          while (kp < prevEnd && rx1[kp] < runFrom - 1 - GAP) kp++;
          for (let k = kp; k < prevEnd && rx0[k] <= x + GAP; k++) join(k, nr);
          while (kpp < ppEnd && rx1[kpp] < runFrom - 1 - GAP) kpp++;
          for (let k = kpp; k < ppEnd && rx0[k] <= x + GAP; k++) join(k, nr);
          nr++;
          runFrom = -1;
        }
      }
      ppStart = prevStart;
      ppEnd = prevEnd;
      prevStart = rowStart;
      prevEnd = nr;
    }

    // per component (its root run): pixel count and bounding box
    const cnt = new Int32Array(nr), bx0 = new Int32Array(nr), bx1 = new Int32Array(nr), by0 = new Int32Array(nr), by1 = new Int32Array(nr);
    for (let k = 0; k < nr; k++) {
      const l = (par[k] = find(k));
      if (l === k) (bx0[l] = rx0[k]), (bx1[l] = rx1[k]), (by0[l] = ry[k]);
      cnt[l] += rx1[k] - rx0[k] + 1;
      if (rx0[k] < bx0[l]) bx0[l] = rx0[k];
      if (rx1[k] > bx1[l]) bx1[l] = rx1[k];
      by1[l] = ry[k];
    }

    // outlines down to QUAD_MIN px are kept (for relocalizing); only those of minSide and up are read
    const minSide = Math.min(QUAD_MIN, this.params.minSide), readSide = this.params.minSide, maxSide = Math.max(W, H);
    const found: MarkerObs[] = [];
    const taken = skip.slice();
    const cand: number[] = [];
    const cut: number[] = [];
    for (let l = 0; l < nr; l++) {
      if (par[l] !== l) continue;
      const bw = bx1[l] - bx0[l] + 1, bh = by1[l] - by0[l] + 1;
      if (Math.max(bw, bh) < minSide || Math.min(bw, bh) < 0.5 * minSide || bw > maxSide || bh > maxSide) continue;
      if (bw > 10 * bh || bh > 10 * bw) continue;
      const fill = cnt[l] / (bw * bh);
      // (a thin outline turned and foreshortened fills as little as a tenth of its box)
      if (fill < 0.08 || fill > 0.95) continue;
      // touching the image border: its outline is cut (kept apart, if big enough to show two corners)
      if (bx0[l] === 0 || by0[l] === 0 || bx1[l] === W - 1 || by1[l] === H - 1) {
        if (Math.max(bw, bh) >= 24 && Math.max(bw, bh) < 0.9 * maxSide) cut.push(l);
        continue;
      }
      const cx = (bx0[l] + bx1[l]) / 2, cy = (by0[l] + by1[l]) / 2;
      if (taken.some((q) => inside(q, cx, cy))) continue;
      cand.push(l);
    }
    // outlines: the ends of each candidate's runs
    const outline = new Map<number, number[]>([...cand, ...cut].map((l) => [l, []]));
    if (cand.length || cut.length)
      for (let k = 0; k < nr; k++) {
        const pts = outline.get(par[k]);
        if (pts) pts.push(rx0[k], ry[k], rx1[k], ry[k]);
      }

    for (const l of cand) {
      const pts = outline.get(l)!;
      let hull = convexHull(pts);
      if (hull.length < 8) continue;
      const hullArea = Math.abs(polygonArea(hull));
      if (hull.length > 48) hull = simplifyPolygon(hull, 24);
      const q = maxAreaQuad(hull);
      if (!q) continue;
      const quad = orderCorners(q);
      const qa = Math.abs(polygonArea(quad));
      // (hand-drawn: rounded corners and bowed sides make the hull bulge past any quad)
      if (qa < 0.75 * hullArea || !isConvexQuad(quad) || !sidesOk(quad, minSide)) {
        this.trace?.push([bx1[l] - bx0[l] + 1, by1[l] - by0[l] + 1, `quad ${(qa / hullArea).toFixed(2)}`]);
        this.rejects.shape++;
        continue;
      }
      this.candidates.push(quad);
      // the hull runs through outline pixel centres: the true edge is about half a pixel further out
      const refined = refineEdges(g, quad, 3, 0.5);
      if (!refined) {
        this.trace?.push([bx1[l] - bx0[l] + 1, by1[l] - by0[l] + 1, 'edges']);
        this.rejects.shape++;
        continue;
      }
      const side = sideLen(refined.corners);
      let obs = sidesOk(refined.corners, readSide) ? this.read(g, refined.corners, refined.err) : null;
      const ap = this.appearance;
      // read, but not looking like the marker it reads as: a misread
      if (obs && ap?.known(obs.id) && ap.score(g, obs.id, obs.corners) < 0.45) {
        this.rejects.code++;
        this.lastFail = 'dots';
        obs = null;
      }
      // not readable (too small, blurred, a hatched corner): known by its learned look (the caller checks
      // it is where that marker is expected: when small, the dots are what tells markers apart)
      if (!obs && ap && side >= 12 && refined.err < 1.5) {
        const m = ap.match(g, refined.corners);
        if (m) {
          const c = new Float64Array(8);
          for (let j = 0; j < 4; j++) (c[2 * j] = refined.corners[2 * ((j + m.turn) % 4)]), (c[2 * j + 1] = refined.corners[2 * ((j + m.turn) % 4) + 1]);
          obs = { id: m.id, corners: c, lineErr: refined.err, side, contrast: NaN, stroke: NaN, corner: NaN, outlineOnly: true, byLook: true };
        }
      }
      this.trace?.push([bx1[l] - bx0[l] + 1, by1[l] - by0[l] + 1, obs ? `read ${obs.id}` : `fail ${this.lastFail} err ${refined.err.toFixed(2)}`]);
      if (!obs) {
        if (refined.err < 1.5) this.unread.push({ corners: refined.corners, side });
        if (refined.err < 1.2 && side >= 2 * readSide && this.lastFail && this.lastFail !== 'outside' && this.lastFail !== 'contrast')
          this.lookalikes.push({ corners: refined.corners, why: this.lastFail });
        continue;
      }
      found.push(obs);
      taken.push(obs.corners);
    }
    // cut outlines: the corners in view, biggest first
    for (const l of cut) {
      const hull = convexHull(outline.get(l)!);
      if (hull.length < 8) continue;
      this.trace?.push([bx1[l] - bx0[l] + 1, by1[l] - by0[l] + 1, 'cut ' + hull.map((v) => Math.round(v)).join(',')]);
      for (const c of cutCorners(hull, W, H)) this.partial.push(c);
    }
    this.partial.sort((a, b) => b.size - a.size);
    if (this.partial.length > 6) this.partial.length = 6;
    return found;
  }

  /**
   * Follows marker `id` from a predicted outline (TL, TR, BR, BL in marker order). `search`: how far from
   * the prediction (px) its edges may be. Null if it is not there (covered, blurred, out of view).
   */
  follow(g: Gray, id: number, predicted: ArrayLike<number>, search: number): MarkerObs | null {
    const pred = Float64Array.from(predicted);
    if (!isConvexQuad(pred) || polygonArea(pred) <= 0 || !sidesOk(pred, this.params.minSide)) return null;
    // all four corners in view (with a margin for the edge search)
    for (let k = 0; k < 4; k++) {
      const x = pred[2 * k], y = pred[2 * k + 1];
      if (x < 2 || y < 2 || x > g.w - 3 || y > g.h - 3) return null;
    }
    let ref = refineEdges(g, pred, search, 0);
    if (!ref) return null;
    // a second pass from the found outline, with a short search: sharper when the prediction was off
    ref = refineEdges(g, ref.corners, 2, 0) ?? ref;
    const obs = this.read(g, ref.corners, ref.err, id);
    const ap = this.appearance;
    if (ap?.known(id)) {
      // its look decides: the dots may be unreadable (or misread) and the outline still the marker's
      if (obs && obs.id !== id) return null;
      // read: its corners are in marker order (the outline's own may be a turn off)
      const sc = ap.score(g, id, obs ? obs.corners : ref.corners);
      if (!(sc >= (obs ? 0.45 : 0.55))) return null;
      return obs ? obs : { id, corners: Float64Array.from(ref.corners), lineErr: ref.err, side: sideLen(ref.corners), contrast: NaN, stroke: NaN, corner: NaN, outlineOnly: true, byLook: true };
    }
    return obs && obs.id === id ? obs : null;
  }

  /**
   * Reads the cells inside an outline given in screen order (TL first, clockwise), or in marker order when
   * `expect` (an id) is given; returns the observation in marker order.
   */
  private read(g: Gray, corners: Float64Array, lineErr: number, expect = -1): MarkerObs | null {
    // followed: its id is known, so dots too small to count are fine; found: they must be countable
    const r = readDrawn(g, corners, this.params.minContrast, this.grid, expect >= 0 ? 0 : 2.4);
    if (typeof r === 'string') {
      // followed, its outline found where it was expected, but its inside not readable (motion blur smears
      // the dots and the filled corner first): it is still the same marker
      if (expect >= 0 && r !== 'outside' && r !== 'contrast' && lineErr < 1.2)
        return { id: expect, corners: Float64Array.from(corners), lineErr, side: sideLen(corners), contrast: NaN, stroke: NaN, corner: NaN, outlineOnly: true };
      this.rejects[r === 'outside' || r === 'contrast' ? 'read' : 'code']++;
      this.lastFail = r;
      return null;
    }
    if (expect >= 0 && (r.id !== expect || r.turn !== 0)) {
      this.rejects.code++;
      this.lastFail = 'dots';
      return null;
    }
    // the filled corner is screen corner `turn`
    const out = new Float64Array(8);
    for (let j = 0; j < 4; j++) {
      const s = (j + r.turn) % 4;
      out[2 * j] = corners[2 * s];
      out[2 * j + 1] = corners[2 * s + 1];
    }
    return { id: r.id, corners: out, lineErr, side: sideLen(out), contrast: r.contrast, stroke: r.stroke, corner: r.corner };
  }

}

/** Below this, an outline is too small to be anything (px). */
const QUAD_MIN = 7;

function sideLen(q: ArrayLike<number>): number {
  let s = 0;
  for (let k = 0; k < 4; k++) s += Math.hypot(q[(2 * k + 2) % 8] - q[2 * k], q[(2 * k + 3) % 8] - q[2 * k + 1]) / 4;
  return s;
}

function sidesOk(q: ArrayLike<number>, minSide: number): boolean {
  let lo = Infinity, hi = 0;
  for (let k = 0; k < 4; k++) {
    const s = Math.hypot(q[2 * ((k + 1) % 4)] - q[2 * k], q[2 * ((k + 1) % 4) + 1] - q[2 * k + 1]);
    lo = Math.min(lo, s);
    hi = Math.max(hi, s);
  }
  return lo >= minSide * 0.5 && hi >= minSide && hi < 12 * lo;
}

function inside(q: ArrayLike<number>, x: number, y: number): boolean {
  let s = 0;
  for (let k = 0; k < 4; k++) {
    const ax = q[2 * k], ay = q[2 * k + 1], bx = q[2 * ((k + 1) % 4)], by = q[2 * ((k + 1) % 4) + 1];
    const c = (bx - ax) * (y - ay) - (by - ay) * (x - ax);
    if (c !== 0) {
      if (s === 0) s = Math.sign(c);
      else if (Math.sign(c) !== s) return false;
    }
  }
  return true;
}

/**
 * Sub-pixel outline: along each edge of `quad` (clockwise on screen) samples the brightness across it and
 * finds where it steps from the black border (inside) to the white margin (outside), within `search` px of
 * the edge moved `bias` px outwards; fits a line to those points (dropping strays) and intersects
 * neighbouring lines. Null if an edge is not found well enough.
 */
/** Why the last refineEdges call gave up (for the debug page). */
export const refineWhy = { why: '' };

export function refineEdges(g: Gray, quad: ArrayLike<number>, search: number, bias: number): { corners: Float64Array; err: number } | null {
  const lines: number[][] = [];
  let errSum = 0;
  const R = Math.max(2, Math.ceil(search)) + 1;
  const prof = new Float64Array(2 * R + 1);
  for (let k = 0; k < 4; k++) {
    const ax = quad[2 * k], ay = quad[2 * k + 1], bx = quad[2 * ((k + 1) % 4)], by = quad[2 * ((k + 1) % 4) + 1];
    const L = Math.hypot(bx - ax, by - ay);
    if (L < 4) return null;
    const dx = (bx - ax) / L, dy = (by - ay) / L;
    const nx = dy, ny = -dx; // outward for a clockwise (y-down) outline
    const N = Math.max(6, Math.min(24, Math.round(L / 3)));
    const px: number[] = [], py: number[] = [], pw: number[] = [];
    for (let i = 0; i < N; i++) {
      // stay clear of the corners, where the edges meet and blur into each other
      const t = 0.12 + (0.76 * (i + 0.5)) / N;
      const sx = ax + (bx - ax) * t + nx * bias, sy = ay + (by - ay) * t + ny * bias;
      let ok = true;
      for (let s = -R; s <= R; s++) {
        const v = bilinear(g, sx + nx * s, sy + ny * s);
        if (v < 0) {
          ok = false;
          break;
        }
        prof[s + R] = v;
      }
      if (!ok) continue;
      // steepest rise going outward
      let best = 0, bi = -1;
      for (let s = 1; s < 2 * R; s++) {
        const d = prof[s + 1] - prof[s - 1];
        if (d > best && Math.abs(s - R) <= search) (best = d), (bi = s);
      }
      if (bi < 0 || best < 8) continue;
      // parabola through the gradients at bi − 1, bi, bi + 1 for the sub-pixel peak
      let sub = 0;
      const g0 = bi >= 2 ? prof[bi] - prof[bi - 2] : best, g2 = bi + 2 <= 2 * R ? prof[bi + 2] - prof[bi] : best;
      const c2 = g0 - 2 * best + g2;
      if (c2 < 0) sub = Math.max(-0.5, Math.min(0.5, (0.5 * (g0 - g2)) / c2));
      const s = bi - R + sub;
      px.push(sx + nx * s);
      py.push(sy + ny * s);
      pw.push(best);
    }
    if (px.length < Math.max(4, N * 0.5)) return (refineWhy.why = `side ${k}: ${px.length}/${N} points`), null;
    const line = fitLine(px, py, pw);
    if (!line) return (refineWhy.why = `side ${k}: no line`), null;
    lines.push(line.l);
    errSum += line.err;
  }
  const out = new Float64Array(8);
  for (let k = 0; k < 4; k++) {
    const a = lines[(k + 3) % 4], b = lines[k];
    const det = a[0] * b[1] - a[1] * b[0];
    if (Math.abs(det) < 1e-6) return null;
    out[2 * k] = (a[2] * b[1] - b[2] * a[1]) / det;
    out[2 * k + 1] = (a[0] * b[2] - b[0] * a[2]) / det;
  }
  // the refined outline must still be close to the start (rounded hand-drawn corners: the sides' lines
  // meet further out than the outline's own corner, by up to about a tenth of the side)
  const tol = search * 2 + 3 + 0.12 * Math.sqrt(Math.abs(polygonArea(quad)));
  for (let k = 0; k < 8; k++) if (Math.abs(out[k] - quad[k]) > tol) return (refineWhy.why = `moved ${(out[k] - quad[k]).toFixed(1)} > ${tol.toFixed(1)}`), null;
  if (!isConvexQuad(out) || polygonArea(out) <= 0) return null;
  return { corners: out, err: errSum / 4 };
}

/** Weighted total-least-squares line a·x + b·y = c (a² + b² = 1), refitted once without points > 1 px off. */
function fitLine(x: number[], y: number[], w: number[]): { l: number[]; err: number } | null {
  const use = x.map(() => 1);
  let l: number[] | null = null;
  for (let pass = 0; pass < 2; pass++) {
    let sw = 0, mx = 0, my = 0;
    for (let i = 0; i < x.length; i++) if (use[i]) (sw += w[i]), (mx += w[i] * x[i]), (my += w[i] * y[i]);
    if (sw <= 0) return null;
    mx /= sw;
    my /= sw;
    let sxx = 0, sxy = 0, syy = 0;
    for (let i = 0; i < x.length; i++) {
      if (!use[i]) continue;
      const ex = x[i] - mx, ey = y[i] - my;
      sxx += w[i] * ex * ex;
      sxy += w[i] * ex * ey;
      syy += w[i] * ey * ey;
    }
    // normal = eigenvector of the smaller eigenvalue
    const th = 0.5 * Math.atan2(2 * sxy, sxx - syy);
    const a = -Math.sin(th), b = Math.cos(th);
    l = [a, b, a * mx + b * my];
    if (pass === 0) {
      // keep the points near the line: within 1 px for a ruled edge, more for a hand-drawn one that bows a
      // little (2.5 × the points' median distance, at most 2.5 px)
      const d = x.map((_, i) => Math.abs(a * x[i] + b * y[i] - l![2]));
      const med = d.slice().sort((p, q) => p - q)[d.length >> 1];
      const band = Math.min(2.5, Math.max(1, 2.5 * med));
      let kept = 0;
      for (let i = 0; i < x.length; i++) {
        use[i] = d[i] <= band ? 1 : 0;
        kept += use[i];
      }
      if (kept < Math.max(4, x.length * 0.5)) return null;
    }
  }
  let e = 0, n = 0;
  for (let i = 0; i < x.length; i++) if (use[i]) (e += Math.abs(l![0] * x[i] + l![1] * y[i] - l![2])), n++;
  return { l: l!, err: e / Math.max(1, n) };
}

function convexHull(p: number[]): number[] {
  const n = p.length >> 1;
  if (n < 3) return [];
  const idx = Array.from({ length: n }, (_, i) => i).sort((a, b) => p[2 * a] - p[2 * b] || p[2 * a + 1] - p[2 * b + 1]);
  const cross = (o: number, a: number, b: number) => (p[2 * a] - p[2 * o]) * (p[2 * b + 1] - p[2 * o + 1]) - (p[2 * a + 1] - p[2 * o + 1]) * (p[2 * b] - p[2 * o]);
  const lower: number[] = [];
  for (const i of idx) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], i) <= 0) lower.pop();
    lower.push(i);
  }
  const upper: number[] = [];
  for (let j = idx.length - 1; j >= 0; j--) {
    const i = idx[j];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], i) <= 0) upper.pop();
    upper.push(i);
  }
  upper.pop();
  lower.pop();
  const out: number[] = [];
  for (const i of lower.concat(upper)) out.push(p[2 * i], p[2 * i + 1]);
  return out;
}

/** Visvalingam–Whyatt: drop the least significant vertices until at most maxN remain. */
function simplifyPolygon(h: number[], maxN: number): number[] {
  const pts = h.slice();
  while (pts.length / 2 > maxN) {
    const n = pts.length / 2;
    let best = Infinity, bi = 0;
    for (let i = 0; i < n; i++) {
      const a = (i + n - 1) % n, c = (i + 1) % n;
      const ar = Math.abs((pts[2 * i] - pts[2 * a]) * (pts[2 * c + 1] - pts[2 * a + 1]) - (pts[2 * i + 1] - pts[2 * a + 1]) * (pts[2 * c] - pts[2 * a]));
      if (ar < best) (best = ar), (bi = i);
    }
    pts.splice(2 * bi, 2);
  }
  return pts;
}

/** Largest quadrilateral with its vertices on the convex polygon. */
function maxAreaQuad(h: number[]): Float64Array | null {
  const n = h.length >> 1;
  if (n < 4) return null;
  const tri = (a: number, b: number, c: number) => Math.abs((h[2 * b] - h[2 * a]) * (h[2 * c + 1] - h[2 * a + 1]) - (h[2 * b + 1] - h[2 * a + 1]) * (h[2 * c] - h[2 * a]));
  let best = -1, bi = 0, bj = 0, bk = 0, bl = 0;
  for (let i = 0; i < n; i++)
    for (let k = i + 2; k - i <= n - 2; k++) {
      let ma = -1, mj = -1;
      for (let j = i + 1; j < k; j++) {
        const a = tri(i, j % n, k % n);
        if (a > ma) (ma = a), (mj = j % n);
      }
      let mb = -1, ml = -1;
      for (let l = k + 1; l < i + n; l++) {
        const b = tri(k % n, l % n, i);
        if (b > mb) (mb = b), (ml = l % n);
      }
      if (ma + mb > best) (best = ma + mb), (bi = i), (bj = mj), (bk = k % n), (bl = ml);
    }
  if (best <= 0) return null;
  return Float64Array.from([h[2 * bi], h[2 * bi + 1], h[2 * bj], h[2 * bj + 1], h[2 * bk], h[2 * bk + 1], h[2 * bl], h[2 * bl + 1]]);
}

/**
 * The corners in view of an outline the image border cuts (`hull`: its convex hull): where its long straight
 * sides meet, in runs of 2 to 4 corners joined by sides, in hull order. A hand-drawn corner is rounded, so
 * the hull bends there in a few short steps: the corner is where the two long sides' lines cross.
 */
export function cutCorners(hull: number[], W: number, H: number): { corners: Float64Array; size: number }[] {
  const h = hull.length > 40 ? simplifyPolygon(hull, 20) : hull;
  const n = h.length >> 1;
  const onBorder = (i: number) => h[2 * i] <= 1.5 || h[2 * i + 1] <= 1.5 || h[2 * i] >= W - 2.5 || h[2 * i + 1] >= H - 2.5;
  // the sides: long, and not along the border (a cut)
  type Side = { a: number; len: number; dx: number; dy: number; x: number; y: number; border: boolean };
  const sides: Side[] = [];
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n, dx = h[2 * j] - h[2 * i], dy = h[2 * j + 1] - h[2 * i + 1], len = Math.hypot(dx, dy);
    sides.push({ a: i, len, dx: dx / (len || 1), dy: dy / (len || 1), x: h[2 * i], y: h[2 * i + 1], border: onBorder(i) && onBorder(j) });
  }
  // start just after a cut, so a run never wraps round it
  const start0 = sides.findIndex((s) => s.border);
  if (start0 < 0) return [];
  // pieces of one straight side (the hull steps along a drawn side in a few nearly straight pieces): merged
  {
    const merged: Side[] = [];
    for (let k = 0; k < n; k++) {
      const s = sides[(start0 + k) % n];
      const p = merged[merged.length - 1];
      if (p && !p.border && !s.border && s.len >= 4 && p.len >= 4 && p.dx * s.dx + p.dy * s.dy > Math.cos(0.3)) {
        const ex = s.x + s.dx * s.len, ey = s.y + s.dy * s.len, dx = ex - p.x, dy = ey - p.y, len = Math.hypot(dx, dy);
        merged[merged.length - 1] = { ...p, len, dx: dx / len, dy: dy / len };
      } else merged.push({ ...s });
    }
    sides.length = 0;
    sides.push(...merged);
  }
  const start = 0;
  const out: { corners: Float64Array; size: number }[] = [];
  let run: number[] = [], prev: Side | null = null, gap = 0;
  const flush = () => {
    if (run.length >= 4) {
      const c = Float64Array.from(run);
      let size = 0;
      for (let k = 2; k < run.length; k += 2) size = Math.max(size, Math.hypot(run[k] - run[0], run[k + 1] - run[1]));
      out.push({ corners: c, size });
    }
    run = [];
  };
  for (let k = 1; k <= sides.length; k++) {
    const s = sides[(start + k) % sides.length];
    if (s.border) {
      flush();
      prev = null;
      continue;
    }
    if (s.len < 10) {
      gap += s.len;
      continue;
    }
    if (prev) {
      // a corner between two long sides that turn by 25°–155° (foreshortened, a square's corners look sharp or
      // blunt), with little hull between them
      const cross = prev.dx * s.dy - prev.dy * s.dx, dot = prev.dx * s.dx + prev.dy * s.dy;
      const turn = Math.abs(Math.atan2(cross, dot));
      const det = prev.dx * s.dy - prev.dy * s.dx;
      if (gap < 0.35 * Math.min(prev.len, s.len) && turn > 0.44 && turn < 2.7 && Math.abs(det) > 1e-6) {
        const tt = ((s.x - prev.x) * s.dy - (s.y - prev.y) * s.dx) / det;
        const cx = prev.x + prev.dx * tt, cy = prev.y + prev.dy * tt;
        if (cx > 2 && cy > 2 && cx < W - 3 && cy < H - 3) run.push(cx, cy);
        else flush();
      } else flush();
    }
    prev = s;
    gap = 0;
  }
  flush();
  return out;
}
