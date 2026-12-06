import type { Gray } from './image';
import type { Profiler } from './profiler';
import { homographyFromCorners, orderCorners, polygonArea } from './geometry';

/**
 * Finds hand-drawn rectangle outlines.
 *
 *   adaptive threshold (integral image) → morphological close →
 *   (a) ink components (8-conn) → convex hull → max-area inscribed quad → validation
 *   (b) enclosed background "holes" (4-conn) → same, giving the rectangle's interior
 *   → photometric check (dark line with similar paper on both sides) → de-duplicate
 *
 * Using components + convex hull (instead of contour tracing + approxPolyDP) sidesteps the
 * "two contours per pen stroke" problem and is tolerant to wobbly lines and small gaps.
 * Corners land on the OUTER edge of the stroke; the edge tracker snaps them to the stroke centre.
 */

export interface QuadCandidate {
  corners: Float64Array; // detection-level px, visual order TL,TR,BR,BL
  area: number;
  support: number; // min fraction of each edge covered by ink
  stroke: number; // estimated stroke width, px
  strict: boolean; // passes strict (initial-acquisition) checks
  score: number;
}

export class QuadDetector {
  params = {
    radiusFrac: 1 / 32, // adaptive-threshold window radius as a fraction of width
    offset: 8, // pixel must be this much darker than its neighbourhood mean
    minContrast: 20, // least contrast between the line and the paper on both sides (camcal.ts tunes it)
    close: true,
    minSideFrac: 0.1, // minimum rectangle side as a fraction of min(W,H)
    strictAngleDev: 22,
    relaxedAngleDev: 60,
  };
  /** When true, `reasons` records why each sizeable component was rejected (debugging). */
  trace = false;
  reasons: string[] = [];
  W = 0;
  H = 0;
  bin = new Uint8Array(0);
  private tmp = new Uint8Array(0);
  private tmp2 = new Uint8Array(0);
  private ii = new Int32Array(0);
  private lab = new Int32Array(0);
  private par = new Int32Array(0);
  private remap = new Int32Array(0);
  private cnt = new Int32Array(0);
  private bx0 = new Int32Array(0);
  private bx1 = new Int32Array(0);
  private by0 = new Int32Array(0);
  private by1 = new Int32Array(0);

  private alloc(W: number, H: number): void {
    if (W === this.W && H === this.H) return;
    this.W = W;
    this.H = H;
    const n = W * H;
    this.bin = new Uint8Array(n);
    this.tmp = new Uint8Array(n);
    this.tmp2 = new Uint8Array(n);
    this.ii = new Int32Array((W + 1) * (H + 1));
    this.lab = new Int32Array(n);
    this.par = new Int32Array((n >> 1) + 2);
    this.remap = new Int32Array((n >> 1) + 2);
  }

  detect(img: Gray, prof: Profiler): QuadCandidate[] {
    this.alloc(img.w, img.h);
    this.reasons.length = 0;
    prof.start('threshold');
    this.threshold(img);
    prof.end();
    if (this.params.close) {
      prof.start('morph');
      this.morph(this.bin, this.tmp2, true);
      this.morph(this.tmp2, this.bin, false);
      prof.end();
    }
    const out: QuadCandidate[] = [];
    // (a) ink components → outer hull. Works with small gaps in the outline.
    prof.start('label-ink');
    let n = this.label(1, true);
    prof.end();
    prof.start('quads-ink');
    this.extract(img, n, false, out);
    prof.end();
    // (b) enclosed non-ink regions ("holes") → the rectangle's interior. Immune to fingers or
    //     other clutter touching the OUTSIDE of the stroke.
    prof.start('label-holes');
    n = this.label(0, false);
    prof.end();
    prof.start('quads-holes');
    this.extract(img, n, true, out);
    prof.end();
    out.sort((a, b) => b.score - a.score);
    // de-duplicate: inner and outer quad of the same drawing
    const keep: QuadCandidate[] = [];
    for (const q of out) {
      const cx = (q.corners[0] + q.corners[2] + q.corners[4] + q.corners[6]) / 4;
      const cy = (q.corners[1] + q.corners[3] + q.corners[5] + q.corners[7]) / 4;
      const dup = keep.some((k) => {
        const kx = (k.corners[0] + k.corners[2] + k.corners[4] + k.corners[6]) / 4;
        const ky = (k.corners[1] + k.corners[3] + k.corners[5] + k.corners[7]) / 4;
        const r = Math.min(k.area, q.area) / Math.max(k.area, q.area);
        return r > 0.5 && Math.hypot(kx - cx, ky - cy) < 0.15 * Math.sqrt(Math.max(k.area, q.area));
      });
      if (!dup) keep.push(q);
    }
    return keep;
  }

  private threshold(img: Gray): void {
    const W = img.w, H = img.h, d = img.data, ii = this.ii, W1 = W + 1;
    for (let x = 0; x <= W; x++) ii[x] = 0;
    for (let y = 0; y < H; y++) {
      let row = 0;
      const o = (y + 1) * W1, p = y * W1, r = y * W;
      ii[o] = 0;
      for (let x = 0; x < W; x++) {
        row += d[r + x];
        ii[o + x + 1] = ii[p + x + 1] + row;
      }
    }
    const rad = Math.max(3, Math.round(W * this.params.radiusFrac));
    const C = this.params.offset, bin = this.bin;
    for (let y = 0; y < H; y++) {
      const y0 = y - rad < 0 ? 0 : y - rad, y1 = y + rad >= H ? H - 1 : y + rad;
      const top = y0 * W1, bot = (y1 + 1) * W1, hh = y1 - y0 + 1, r = y * W;
      for (let x = 0; x < W; x++) {
        const x0 = x - rad < 0 ? 0 : x - rad, x1 = x + rad >= W ? W - 1 : x + rad;
        const area = (x1 - x0 + 1) * hh;
        const sum = ii[bot + x1 + 1] - ii[top + x1 + 1] - ii[bot + x0] + ii[top + x0];
        bin[r + x] = (d[r + x] + C) * area < sum ? 1 : 0;
      }
    }
  }

  /** 3x3 binary dilate (max) or erode (min), separable. */
  private morph(src: Uint8Array, dst: Uint8Array, dilate: boolean): void {
    const W = this.W, H = this.H, t = this.tmp;
    for (let y = 0; y < H; y++) {
      const r = y * W;
      for (let x = 0; x < W; x++) {
        const b = src[r + x];
        const a = x > 0 ? src[r + x - 1] : b;
        const c = x < W - 1 ? src[r + x + 1] : b;
        t[r + x] = dilate ? a | b | c : a & b & c;
      }
    }
    for (let y = 0; y < H; y++) {
      const r = y * W, up = y > 0 ? r - W : r, dn = y < H - 1 ? r + W : r;
      for (let x = 0; x < W; x++) {
        const a = t[up + x], b = t[r + x], c = t[dn + x];
        dst[r + x] = dilate ? a | b | c : a & b & c;
      }
    }
  }

  private find(a: number): number {
    const p = this.par;
    while (p[a] !== a) {
      p[a] = p[p[a]];
      a = p[a];
    }
    return a;
  }

  private union(a: number, b: number): number {
    const ra = this.find(a), rb = this.find(b);
    if (ra === rb) return ra;
    if (ra < rb) {
      this.par[rb] = ra;
      return ra;
    }
    this.par[ra] = rb;
    return rb;
  }

  /**
   * Two-pass labeling with union-find of pixels where bin === fg.
   * Ink uses 8-connectivity, background 4-connectivity (the dual, so thin diagonal strokes still seal holes).
   */
  private label(fg: number, eight: boolean): number {
    const W = this.W, H = this.H, bin = this.bin, lab = this.lab, par = this.par;
    let next = 1;
    for (let y = 0; y < H; y++) {
      const r = y * W;
      for (let x = 0; x < W; x++) {
        const i = r + x;
        if (bin[i] !== fg) {
          lab[i] = 0;
          continue;
        }
        let l = 0;
        if (x > 0 && lab[i - 1]) l = lab[i - 1];
        if (y > 0) {
          const up = i - W;
          if (eight && x > 0) {
            const a = lab[up - 1];
            if (a) l = l ? this.union(l, a) : a;
          }
          const b = lab[up];
          if (b) l = l ? this.union(l, b) : b;
          if (eight && x < W - 1) {
            const c = lab[up + 1];
            if (c) l = l ? this.union(l, c) : c;
          }
        }
        if (!l) {
          if (next >= par.length - 1) {
            lab[i] = 0;
            continue;
          }
          l = next++;
          par[l] = l;
        }
        lab[i] = l;
      }
    }
    const remap = this.remap;
    let n = 0;
    for (let l = 1; l < next; l++) {
      const root = this.find(l);
      remap[l] = root === l ? ++n : remap[root];
    }
    if (this.cnt.length < n + 1) {
      const m = Math.max(n + 1, this.cnt.length * 2);
      this.cnt = new Int32Array(m);
      this.bx0 = new Int32Array(m);
      this.bx1 = new Int32Array(m);
      this.by0 = new Int32Array(m);
      this.by1 = new Int32Array(m);
    }
    const { cnt, bx0, bx1, by0, by1 } = this;
    for (let k = 1; k <= n; k++) {
      cnt[k] = 0;
      bx0[k] = W;
      bx1[k] = -1;
      by0[k] = H;
      by1[k] = -1;
    }
    for (let y = 0; y < H; y++) {
      const r = y * W;
      for (let x = 0; x < W; x++) {
        const l = lab[r + x];
        if (!l) continue;
        const k = remap[l];
        lab[r + x] = k;
        cnt[k]++;
        if (x < bx0[k]) bx0[k] = x;
        if (x > bx1[k]) bx1[k] = x;
        if (y < by0[k]) by0[k] = y;
        if (y > by1[k]) by1[k] = y;
      }
    }
    return n;
  }

  private extract(img: Gray, n: number, hole: boolean, out: QuadCandidate[]): void {
    const { W, H } = this;
    const minSide = Math.max(10, this.params.minSideFrac * Math.min(W, H));
    for (let k = 1; k <= n; k++) {
      const x0 = this.bx0[k], x1 = this.bx1[k], y0 = this.by0[k], y1 = this.by1[k];
      const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
      if (bw < minSide * 0.8 || bh < minSide * 0.8) continue;
      if (x0 <= 0 || y0 <= 0 || x1 >= W - 1 || y1 >= H - 1) { this.reject(hole, -1, k); continue; } // touches border
      if (bw * bh > 0.9 * W * H) { this.reject(hole, -3, k); continue; }
      const c = this.cnt[k];
      if (hole) {
        if (c < 0.35 * bw * bh) { this.reject(hole, -2, k); continue; } // a rectangle's interior fills its bbox
      } else if (c < 2 * minSide || c > 0.55 * bw * bh) { this.reject(hole, -2, k); continue; } // too sparse / filled blob
      const q = this.fitQuad(img, k, x0, x1, y0, y1, minSide, hole);
      if (q) out.push(q);
    }
  }

  private reject(hole: boolean, code: number, k: number): null {
    if (this.trace)
      this.reasons.push(`${hole ? 'hole' : 'ink'} #${k} bbox ${this.bx0[k]},${this.by0[k]}-${this.bx1[k]},${this.by1[k]} cnt ${this.cnt[k]} → check ${code}`);
    return null;
  }

  private fitQuad(img: Gray, k: number, x0: number, x1: number, y0: number, y1: number, minSide: number, hole: boolean): QuadCandidate | null {
    const { W, lab, bin } = this;
    const pts: number[] = [];
    for (let y = y0; y <= y1; y++) {
      const r = y * W;
      let l = -1, rr = -1;
      for (let x = x0; x <= x1; x++) if (lab[r + x] === k) { l = x; break; }
      if (l < 0) continue;
      for (let x = x1; x >= l; x--) if (lab[r + x] === k) { rr = x; break; }
      pts.push(l, y);
      if (rr !== l) pts.push(rr, y);
    }
    let hull = convexHull(pts);
    if (hull.length < 8) return this.reject(hole, 1, k);
    const hullArea = Math.abs(polygonArea(hull));
    hull = simplifyPolygon(hull, 40);
    const quad = maxAreaQuad(hull);
    if (!quad) return this.reject(hole, 2, k);
    const c = orderCorners(quad);

    const area = Math.abs(polygonArea(c));
    if (area < minSide * minSide * (hole ? 0.6 : 1)) return this.reject(hole, 3, k);
    const fill = area / Math.max(1, hullArea);
    if (fill < 0.8) return this.reject(hole, 4, k);
    // a hole must be (nearly) solid inside its quad; a finger poking in makes a notch
    if (hole && this.cnt[k] < 0.8 * area) return this.reject(hole, 12, k);

    let minLen = Infinity, perim = 0, maxDev = 0;
    for (let e = 0; e < 4; e++) {
      const p = (e + 3) % 4, nx = (e + 1) % 4;
      const ax = c[2 * e], ay = c[2 * e + 1];
      const len = Math.hypot(c[2 * nx] - ax, c[2 * nx + 1] - ay);
      perim += len;
      minLen = Math.min(minLen, len);
      const v1x = c[2 * p] - ax, v1y = c[2 * p + 1] - ay, v2x = c[2 * nx] - ax, v2y = c[2 * nx + 1] - ay;
      const cos = (v1x * v2x + v1y * v2y) / (Math.hypot(v1x, v1y) * Math.hypot(v2x, v2y) + 1e-9);
      const ang = (Math.acos(Math.max(-1, Math.min(1, cos))) * 180) / Math.PI;
      maxDev = Math.max(maxDev, Math.abs(ang - 90));
    }
    if (minLen < 0.5 * minSide) return this.reject(hole, 5, k);
    if (maxDev > this.params.relaxedAngleDev) return this.reject(hole, 6, k);

    const W1 = this.W, H1 = this.H;
    const isInk = (x: number, y: number) => {
      const xi = Math.round(x), yi = Math.round(y);
      return xi >= 0 && yi >= 0 && xi < W1 && yi < H1 && bin[yi * W1 + xi] === 1;
    };
    // Unit normal pointing from the quad boundary INTO the stroke:
    // ink components: hull is the stroke's outer edge → ink lies inward.
    // holes: quad is the stroke's inner edge → ink lies outward.
    const sgn = hole ? -1 : 1;
    const normal = (e: number) => {
      const n2 = (e + 1) % 4;
      const dx = c[2 * n2] - c[2 * e], dy = c[2 * n2 + 1] - c[2 * e + 1];
      const len = Math.hypot(dx, dy);
      return [(sgn * -dy) / len, (sgn * dx) / len];
    };

    let stroke: number;
    if (hole) {
      // measure the ink run length outward from the hole boundary
      const runs: number[] = [];
      for (let e = 0; e < 4; e++) {
        const [ix, iy] = normal(e), n2 = (e + 1) % 4;
        for (let s = 0; s < 8; s++) {
          const t = 0.15 + (0.7 * (s + 0.5)) / 8;
          const px = c[2 * e] + (c[2 * n2] - c[2 * e]) * t, py = c[2 * e + 1] + (c[2 * n2 + 1] - c[2 * e + 1]) * t;
          let d0 = 99;
          for (let d = -1; d <= 3; d++) if (isInk(px + ix * d, py + iy * d)) { d0 = d; break; }
          if (d0 === 99) continue;
          let len = 0;
          while (len < 25 && isInk(px + ix * (d0 + len), py + iy * (d0 + len))) len++;
          runs.push(len);
        }
      }
      if (runs.length < 12) return this.reject(hole, 13, k);
      runs.sort((a, b) => a - b);
      stroke = runs[runs.length >> 1];
      if (stroke >= 25) return this.reject(hole, 14, k);
    } else {
      stroke = this.cnt[k] / perim;
      if (stroke < 0.6 || stroke > Math.max(5, 0.2 * minLen)) return this.reject(hole, 7, k);
    }
    const reach = Math.ceil(stroke) + 2;

    // edge support: ink must run along each side
    let minSup = 1;
    const S = 20;
    for (let e = 0; e < 4; e++) {
      const [ix, iy] = normal(e), n2 = (e + 1) % 4;
      let hits = 0;
      for (let s = 0; s < S; s++) {
        const t = 0.1 + (0.8 * (s + 0.5)) / S;
        const px = c[2 * e] + (c[2 * n2] - c[2 * e]) * t, py = c[2 * e + 1] + (c[2 * n2 + 1] - c[2 * e + 1]) * t;
        for (let d = -1; d <= reach; d++)
          if (isInk(px + ix * d, py + iy * d)) {
            hits++;
            break;
          }
      }
      minSup = Math.min(minSup, hits / S);
    }
    if (minSup < 0.6) return this.reject(hole, 8, k);

    if (!hole) {
      // hollow: the middle shouldn't be solid ink (rejects filled shapes)
      const Hm = homographyFromCorners(c);
      let ink = 0;
      for (let a = 0; a < 5; a++)
        for (let b = 0; b < 5; b++) {
          const u = 0.3 + 0.1 * a, v = 0.3 + 0.1 * b;
          const w = Hm[6] * u + Hm[7] * v + 1;
          if (isInk((Hm[0] * u + Hm[1] * v + Hm[2]) / w, (Hm[3] * u + Hm[4] * v + Hm[5]) / w)) ink++;
        }
      if (ink > 9) return this.reject(hole, 9, k);
    }

    // Photometry: a pen line on paper is darker than BOTH sides, and the paper on one side of the
    // line looks like the paper on the other. A monitor bezel / window frame fails (dark inside).
    const gd = img.data;
    const near: number[] = [], far: number[] = [], lines: number[] = [];
    const at = (x: number, y: number) => {
      const xi = Math.round(x), yi = Math.round(y);
      return xi >= 0 && yi >= 0 && xi < W1 && yi < H1 ? gd[yi * W1 + xi] : -1;
    };
    for (let e = 0; e < 4; e++) {
      const [ix, iy] = normal(e), n2 = (e + 1) % 4;
      for (let s = 0; s < 8; s++) {
        const t = 0.15 + (0.7 * (s + 0.5)) / 8;
        const px = c[2 * e] + (c[2 * n2] - c[2 * e]) * t, py = c[2 * e + 1] + (c[2 * n2 + 1] - c[2 * e + 1]) * t;
        let mn = 255;
        for (let d = -1; d <= reach; d++) {
          const v = at(px + ix * d, py + iy * d);
          if (v >= 0 && v < mn) mn = v;
        }
        const a = at(px - ix * 3, py - iy * 3), b = at(px + ix * (reach + 3), py + iy * (reach + 3));
        if (a < 0 || b < 0) continue;
        lines.push(mn);
        near.push(a);
        far.push(b);
      }
    }
    if (lines.length < 12) return this.reject(hole, 10, k);
    const med = (a: number[]) => a.sort((p, q) => p - q)[a.length >> 1];
    const mLine = med(lines), mA = med(near), mB = med(far);
    const contrast = Math.min(mA, mB) - mLine;
    if (contrast < this.params.minContrast) return this.reject(hole, 11, k);
    const balance = Math.min(mA, mB) / Math.max(1, Math.max(mA, mB));

    const strict = maxDev <= this.params.strictAngleDev && minSup >= 0.85 && fill >= 0.88 && balance >= 0.7;
    // compare holes and ink quads on the same footing: score by the stroke-centre area
    const grow = hole ? stroke / 2 : -stroke / 2;
    const centreArea = area * Math.pow(1 + (2 * grow) / Math.sqrt(area), 2);
    const score = centreArea * minSup * fill * Math.min(1, contrast / 80) * balance;
    return { corners: c, area: centreArea, support: minSup, stroke, strict, score };
  }
}

function convexHull(p: number[]): number[] {
  const n = p.length >> 1;
  if (n < 3) return [];
  const idx = Array.from({ length: n }, (_, i) => i).sort((a, b) => p[2 * a] - p[2 * b] || p[2 * a + 1] - p[2 * b + 1]);
  const cross = (o: number, a: number, b: number) =>
    (p[2 * a] - p[2 * o]) * (p[2 * b + 1] - p[2 * o + 1]) - (p[2 * a + 1] - p[2 * o + 1]) * (p[2 * b] - p[2 * o]);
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
  const h = lower.concat(upper);
  const out: number[] = [];
  for (const i of h) out.push(p[2 * i], p[2 * i + 1]);
  return out;
}

/** Visvalingam–Whyatt: drop least-significant vertices until at most maxN remain. */
function simplifyPolygon(h: number[], maxN: number): number[] {
  const pts = h.slice();
  while (pts.length / 2 > maxN) {
    const n = pts.length / 2;
    let best = Infinity, bi = 0;
    for (let i = 0; i < n; i++) {
      const a = (i + n - 1) % n, c = (i + 1) % n;
      const ar = Math.abs(
        (pts[2 * i] - pts[2 * a]) * (pts[2 * c + 1] - pts[2 * a + 1]) -
          (pts[2 * i + 1] - pts[2 * a + 1]) * (pts[2 * c] - pts[2 * a]),
      );
      if (ar < best) { best = ar; bi = i; }
    }
    pts.splice(2 * bi, 2);
  }
  return pts;
}

/** Max-area quadrilateral with vertices on the (convex) polygon. O(n^3), n ≤ 40. */
function maxAreaQuad(h: number[]): Float64Array | null {
  const n = h.length >> 1;
  if (n < 4) return null;
  const tri = (a: number, b: number, c: number) =>
    Math.abs((h[2 * b] - h[2 * a]) * (h[2 * c + 1] - h[2 * a + 1]) - (h[2 * b + 1] - h[2 * a + 1]) * (h[2 * c] - h[2 * a]));
  let best = -1, bi = 0, bj = 0, bk = 0, bl = 0;
  for (let i = 0; i < n; i++) {
    for (let k = i + 2; k - i <= n - 2; k++) {
      let ma = -1, mj = -1;
      for (let j = i + 1; j < k; j++) {
        const a = tri(i, j % n, k % n);
        if (a > ma) { ma = a; mj = j % n; }
      }
      let mb = -1, ml = -1;
      for (let l = k + 1; l < i + n; l++) {
        const b = tri(k % n, l % n, i);
        if (b > mb) { mb = b; ml = l % n; }
      }
      if (ma + mb > best) {
        best = ma + mb;
        bi = i; bj = mj; bk = k % n; bl = ml;
      }
    }
  }
  if (best <= 0) return null;
  return Float64Array.from([h[2 * bi], h[2 * bi + 1], h[2 * bj], h[2 * bj + 1], h[2 * bk], h[2 * bk + 1], h[2 * bl], h[2 * bl + 1]]);
}
