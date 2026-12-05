import { bilinear, type Gray } from './image';
import type { Profiler } from './profiler';
import { homographyFromCorners, invert3 } from './geometry';

/**
 * Model-based edge tracker.
 *
 * The model is a homography (parameterised by its 4 image corners) mapping the unit square to the
 * drawn rectangle. Each pass:
 *   1. sample points along the 4 projected edges,
 *   2. search along each edge normal for the strongest DARK RIDGE (the pen stroke: lighter on both
 *      sides) — step edges such as fingers, the paper border or shadows give no response,
 *   3. robustly fit the 8 corner coordinates (Gauss-Newton, Tukey IRLS) to point-to-edge distances,
 *      with a weak prior towards the motion prediction so missing edges stay put.
 * Passes run coarse (half-res, wide search) → fine → refine (narrow search).
 * Corners never need to be visible; occluded samples simply drop out as outliers / misses.
 */

export const SAMPLES_PER_EDGE = 24;
/** Samples per paper-border edge. */
export const PAPER_SAMPLES = 16;
/** Ink (drawn line) samples come first, then the paper-border samples. */
export const N_INK = SAMPLES_PER_EDGE * 4;
const N = N_INK + PAPER_SAMPLES * 4;
const EDGE_DIR = [1, 0, 0, 1, -1, 0, 0, -1];
const EPS = 0.25;

export interface FitOptions {
  prior: Float64Array;
  priorWeight: number;
  rangeScale: number;
  coarse: boolean;
}

export interface FitResult {
  corners: Float64Array;
  inlierFrac: number;
  edgeSupport: Float64Array;
  edgesSupported: number;
  adjacentOk: boolean;
  rms: number;
  medianResponse: number;
  /** Paper-border edges with support ≥ 30% (0 when the paper model is off/unknown). */
  paperEdges: number;
}

/**
 * The paper border in the drawn rectangle's model coordinates (same plane → same homography).
 * Horizontal edges (0 top, 2 bottom): v = a + b·u. Vertical edges (1 right, 3 left): u = a + b·v.
 */
export interface PaperModel {
  known: Uint8Array;
  a: Float64Array;
  b: Float64Array;
  /** +1 when the paper is brighter than what lies beyond the border. */
  sign: Int8Array;
  contrast: Float64Array;
  miss: Uint8Array;
}

export class EdgeTracker {
  /** Half-width of the ridge detector (level-0 px); ~ half the stroke width + margin. */
  ridgeHalf = 3;
  /** Running estimate of the stroke contrast (gray levels). */
  lineContrast = 40;
  /** Response threshold = max(minThr, thrFrac × lineContrast). */
  thrFrac = 0.22;
  minThr = 6;
  /** Also search a 2× wider ridge (motion-blurred / out-of-focus lines). */
  multiScale = true;

  readonly u = new Float64Array(N);
  readonly v = new Float64Array(N);
  /** Model-space tangent (direction of travel along the edge, clockwise). */
  private tu = new Float64Array(N);
  private tv = new Float64Array(N);
  /** Paper samples: max search distance (level-0 px) so the search can't reach the drawn line. */
  private lim = new Float64Array(N);
  readonly edgeOf = new Uint8Array(N);
  readonly px = new Float64Array(N);
  readonly py = new Float64Array(N);
  readonly nx = new Float64Array(N);
  readonly ny = new Float64Array(N);
  readonly mx = new Float64Array(N);
  readonly my = new Float64Array(N);
  readonly resp = new Float64Array(N);
  readonly res = new Float64Array(N);
  readonly wt = new Float64Array(N);
  readonly valid = new Uint8Array(N);
  private A = new Float64Array(N * 8);
  private H = new Float64Array(9);
  private Hk = new Float64Array(9);
  private ck = new Float64Array(8);
  private c = new Float64Array(8);
  private M = new Float64Array(8 * 9);
  private delta = new Float64Array(8);
  private buf = new Float32Array(1024);
  private scratch = new Float64Array(N);
  private edgeSup = new Float64Array(4);
  private prior2 = new Float64Array(8);
  /** Tangential corner constraints from line endpoints: tx·c[2k]+ty·c[2k+1] ≈ target. */
  private endN = 0;
  private endK = new Int32Array(8);
  private endT = new Float64Array(8 * 3); // tx, ty, target
  /** Weight of one endpoint constraint (one edge sample has weight ≤ 1). */
  endWeight = 6;
  /**
   * Feature switches (for A/B testing on recordings). `useWide` (3× re-search of unsupported edges)
   * is off: it cost ~11 points on recording 1 and isn't needed on recording 2 once `useEnds` is on.
   */
  useWide = false;
  useEnds = true;
  /** Track the paper border as a second outline (learned from good frames). */
  usePaper = true;
  /** IRLS weight multiplier for paper samples (paper bends; the drawn line is the reference). */
  paperWeight = 0.7;
  readonly paper: PaperModel = {
    known: new Uint8Array(4), a: new Float64Array(4), b: new Float64Array(4),
    sign: new Int8Array(4), contrast: new Float64Array(4), miss: new Uint8Array(4),
  };
  /**
   * Search the paper border only on edges whose DRAWN line is unsupported after the coarse pass.
   * Off: on recording 1 it scored −15 / −7 / +2 points vs. ink-only across three settings, while
   * using the paper on all edges scored +8.5 / +1.8 / +5.9 (the paper also stabilises the coarse
   * pass, before anything is known to be weak).
   */
  paperBackupOnly = false;
  private paperMask = 15;
  private paperOn(): boolean {
    return this.usePaper && (this.paper.known[0] | this.paper.known[1] | this.paper.known[2] | this.paper.known[3]) !== 0;
  }
  anchorCoarse = true;
  /** When true, `trace` records corners/support after each stage of the last fit (debugging). */
  tracing = false;
  trace: string[] = [];
  private note(stage: string, c: Float64Array): void {
    if (!this.tracing) return;
    const sup = [0, 0, 0, 0];
    for (let i = 0; i < N; i++) if (this.valid[i] && this.wt[i] > 0.3) sup[this.edgeOf[i]]++;
    this.trace.push(`${stage}: c=${Array.from(c).map((v) => v.toFixed(0)).join(',')} sup=${sup.join('/')}`);
  }

  constructor() {
    for (let e = 0; e < 4; e++)
      for (let k = 0; k < SAMPLES_PER_EDGE; k++) {
        const s = 0.07 + (0.86 * (k + 0.5)) / SAMPLES_PER_EDGE;
        const i = e * SAMPLES_PER_EDGE + k;
        this.edgeOf[i] = e;
        if (e === 0) { this.u[i] = s; this.v[i] = 0; }
        else if (e === 1) { this.u[i] = 1; this.v[i] = s; }
        else if (e === 2) { this.u[i] = 1 - s; this.v[i] = 1; }
        else { this.u[i] = 0; this.v[i] = 1 - s; }
        this.tu[i] = EDGE_DIR[2 * e];
        this.tv[i] = EDGE_DIR[2 * e + 1];
      }
    for (let i = N_INK; i < N; i++) this.edgeOf[i] = ((i - N_INK) / PAPER_SAMPLES) | 0;
  }

  resetPaper(): void {
    const p = this.paper;
    p.known.fill(0); p.miss.fill(0); p.contrast.fill(0);
  }

  /** Place the paper samples on the current paper model (model space). */
  private layoutPaper(): void {
    const p = this.paper;
    for (let e = 0; e < 4; e++) {
      const a = p.a[e], b = p.b[e];
      for (let k = 0; k < PAPER_SAMPLES; k++) {
        const i = N_INK + e * PAPER_SAMPLES + k;
        const s = 0.05 + (0.9 * (k + 0.5)) / PAPER_SAMPLES;
        let u: number, v: number, tu: number, tv: number;
        if (e === 0) { u = s; v = a + b * u; tu = 1; tv = b; }
        else if (e === 1) { v = s; u = a + b * v; tu = b; tv = 1; }
        else if (e === 2) { u = 1 - s; v = a + b * u; tu = -1; tv = -b; }
        else { v = 1 - s; u = a + b * v; tu = -b; tv = -1; }
        this.u[i] = u; this.v[i] = v; this.tu[i] = tu; this.tv[i] = tv;
      }
    }
  }

  /** Project samples and compute unit edge normals for corners c. */
  private updateModel(c: Float64Array): void {
    const H = homographyFromCorners(c, this.H);
    for (let i = 0; i < N; i++) {
      const u = this.u[i], v = this.v[i];
      const w = H[6] * u + H[7] * v + H[8];
      const x = (H[0] * u + H[1] * v + H[2]) / w;
      const y = (H[3] * u + H[4] * v + H[5]) / w;
      const dxu = (H[0] - x * H[6]) / w, dyu = (H[3] - y * H[6]) / w;
      const dxv = (H[1] - x * H[7]) / w, dyv = (H[4] - y * H[7]) / w;
      const du = this.tu[i], dv = this.tv[i];
      const tx = du * dxu + dv * dxv, ty = du * dyu + dv * dyv;
      const len = Math.hypot(tx, ty) || 1;
      this.px[i] = x;
      this.py[i] = y;
      this.nx[i] = -ty / len;
      this.ny[i] = tx / len;
    }
    if (!this.paperOn()) return;
    for (let i = N_INK; i < N; i++) {
      // foot of the paper sample on the drawn edge → the search must stay well short of the ink
      const e = this.edgeOf[i];
      const fu = e === 1 ? 1 : e === 3 ? 0 : this.u[i], fv = e === 0 ? 0 : e === 2 ? 1 : this.v[i];
      const w = H[6] * fu + H[7] * fv + H[8];
      const fx = (H[0] * fu + H[1] * fv + H[2]) / w, fy = (H[3] * fu + H[4] * fv + H[5]) / w;
      this.lim[i] = 0.45 * Math.hypot(fx - this.px[i], fy - this.py[i]);
    }
  }

  /** 1-D ridge search along each normal on image `img` (which is level0 * scale). */
  private search(img: Gray, scale: number, range: number, half: number, thr: number, edgeMask = 15): number {
    const W = img.w, Hh = img.h, d = img.data, buf = this.buf;
    const half2 = this.multiScale ? half * 2 : half;
    const L = range + half2;
    let found = 0;
    for (let i = 0; i < N_INK; i++) {
      if (!((edgeMask >> this.edgeOf[i]) & 1)) continue; // keep this edge's previous matches
      const x0 = this.px[i] * scale, y0 = this.py[i] * scale, nx = this.nx[i], ny = this.ny[i];
      for (let k = 0; k <= 2 * L; k++) {
        const t = k - L, x = x0 + t * nx, y = y0 + t * ny;
        if (x < 0 || y < 0 || x >= W - 1 || y >= Hh - 1) {
          buf[k] = -1;
          continue;
        }
        const xi = x | 0, yi = y | 0, fx = x - xi, fy = y - yi, j = yi * W + xi;
        const a = d[j] + (d[j + 1] - d[j]) * fx;
        const b = d[j + W] + (d[j + W + 1] - d[j + W]) * fx;
        buf[k] = a + (b - a) * fy;
      }
      let best = -1e9, bk = -1, br = 0, bh = half;
      for (let k = L - range; k <= L + range; k++) {
        const c = buf[k];
        if (c < 0) continue;
        const tt = (k - L) / range, pen = 1 - 0.3 * tt * tt;
        const a = buf[k - half], b = buf[k + half];
        if (a >= 0 && b >= 0) {
          const r = (a < b ? a : b) - c;
          if (r * pen > best) { best = r * pen; bk = k; br = r; bh = half; }
        }
        if (half2 !== half) {
          // wide ridge: centre = mean of a small window (robust to a blurred, flat-bottomed band)
          const a2 = buf[k - half2], b2 = buf[k + half2];
          if (a2 >= 0 && b2 >= 0) {
            const cm = (buf[k - 1] + c + buf[k + 1]) / 3;
            const r = (a2 < b2 ? a2 : b2) - cm;
            if (r * pen * 0.9 > best) { best = r * pen * 0.9; bk = k; br = r; bh = half2; }
          }
        }
      }
      if (bk < 0 || br < thr) {
        this.valid[i] = 0;
        continue;
      }
      let off = 0;
      if (bh === half && bk - 1 >= half && bk + 1 <= 2 * L - half) {
        const rm = Math.min(buf[bk - 1 - half], buf[bk - 1 + half]) - buf[bk - 1];
        const rp = Math.min(buf[bk + 1 - half], buf[bk + 1 + half]) - buf[bk + 1];
        const den = rm - 2 * br + rp;
        if (den < 0 && buf[bk - 1 - half] >= 0 && buf[bk + 1 + half] >= 0) off = Math.max(-0.5, Math.min(0.5, (0.5 * (rm - rp)) / den));
      }
      const t = bk - L + off;
      this.mx[i] = (x0 + t * nx) / scale;
      this.my[i] = (y0 + t * ny) / scale;
      this.resp[i] = br;
      this.valid[i] = 1;
      found++;
    }
    if (edgeMask === 15) found += this.searchPaper(img, scale, range);
    return found;
  }

  /**
   * Step-edge search for the paper border: along the inward normal the intensity changes from the
   * background to paper with the learned polarity. The window is capped so it can't reach the ink.
   */
  private searchPaper(img: Gray, scale: number, range: number): number {
    const p = this.paper, on = this.paperOn();
    if (!on) {
      for (let i = N_INK; i < N; i++) this.valid[i] = 0;
      return 0;
    }
    const W = img.w, Hh = img.h, d = img.data, buf = this.buf;
    const h = scale < 1 ? 2 : 3, h2 = this.multiScale ? 2 * h : h;
    let found = 0;
    for (let i = N_INK; i < N; i++) {
      const e = this.edgeOf[i];
      this.valid[i] = 0;
      if (!p.known[e] || !((this.paperMask >> e) & 1)) continue;
      const R = Math.min(range, Math.floor(this.lim[i] * scale));
      if (R < 2) continue;
      const L = R + h2 + 1;
      const x0 = this.px[i] * scale, y0 = this.py[i] * scale, nx = this.nx[i], ny = this.ny[i];
      let oob = false;
      for (let k = 0; k <= 2 * L; k++) {
        const t = k - L, x = x0 + t * nx, y = y0 + t * ny;
        if (x < 0 || y < 0 || x >= W - 1 || y >= Hh - 1) { buf[k] = -1; oob = true; continue; }
        const xi = x | 0, yi = y | 0, fx = x - xi, fy = y - yi, j = yi * W + xi;
        const a = d[j] + (d[j + 1] - d[j]) * fx;
        const b = d[j + W] + (d[j + W + 1] - d[j + W]) * fx;
        buf[k] = a + (b - a) * fy;
      }
      const sg = p.sign[e];
      let best = -1e9, bk = -1, br = 0;
      const resp = (k: number, hh: number): number => {
        let ins = 0, out = 0;
        for (let q = 1; q <= hh; q++) {
          const a = buf[k + q], b = buf[k - q];
          if (oob && (a < 0 || b < 0)) return -1e9;
          ins += a; out += b;
        }
        return (sg * (ins - out)) / hh;
      };
      for (let k = L - R; k <= L + R; k++) {
        const tt = (k - L) / R, pen = 1 - 0.3 * tt * tt;
        let r = resp(k, h);
        if (r * pen > best) { best = r * pen; bk = k; br = r; }
        if (h2 !== h) {
          r = resp(k, h2);
          if (r * pen * 0.9 > best) { best = r * pen * 0.9; bk = k; br = r; }
        }
      }
      const thr = Math.max(this.minThr * 1.5, 0.35 * p.contrast[e]);
      if (bk < 0 || br < thr) continue;
      let off = 0;
      if (bk > L - R && bk < L + R) {
        const rm = resp(bk - 1, h), r0 = resp(bk, h), rp = resp(bk + 1, h);
        const den = rm - 2 * r0 + rp;
        if (den < 0 && rm > -1e8 && rp > -1e8) off = Math.max(-0.5, Math.min(0.5, (0.5 * (rm - rp)) / den));
      }
      const t = bk - L + off;
      this.mx[i] = (x0 + t * nx) / scale;
      this.my[i] = (y0 + t * ny) / scale;
      this.resp[i] = br;
      this.valid[i] = 1;
      found++;
    }
    return found;
  }

  /**
   * Learn (or refresh) the paper border from a well-supported pose: walk outward from each drawn
   * edge over uniform paper until the intensity leaves the paper level, map the exits into model
   * space and fit a robust line per edge. Edges not found repeatedly are forgotten.
   */
  learnPaper(img: Gray, c: Float64Array): number {
    const p = this.paper;
    const H = homographyFromCorners(c, new Float64Array(9));
    const Hi = invert3(H);
    if (!Hi) return 0;
    const K = 24, start = 2 * Math.max(2, this.ridgeHalf) + 2;
    const pu = new Float64Array(K), pv = new Float64Array(K), pc = new Float64Array(K), ps = new Int8Array(K);
    const prof = new Float64Array(512);
    const cxq = (c[0] + c[2] + c[4] + c[6]) / 4, cyq = (c[1] + c[3] + c[5] + c[7]) / 4;
    let learned = 0;
    for (let e = 0; e < 4; e++) {
      const a = e, b = (e + 1) % 4, n2 = (e + 2) % 4;
      const ax = c[2 * a], ay = c[2 * a + 1], bx = c[2 * b], by = c[2 * b + 1];
      const len = Math.hypot(bx - ax, by - ay);
      const side = Math.hypot(c[2 * n2] - bx, c[2 * n2 + 1] - by); // adjacent edge length
      if (len < 20) { this.paperMiss(e); continue; }
      let n = 0;
      for (let k = 0; k < K; k++) {
        const s = 0.08 + (0.84 * (k + 0.5)) / K;
        const x0 = ax + s * (bx - ax), y0 = ay + s * (by - ay);
        let ox = -(by - ay) / len, oy = (bx - ax) / len;
        if (ox * (x0 - cxq) + oy * (y0 - cyq) < 0) { ox = -ox; oy = -oy; } // outward
        const tmax = Math.min(prof.length - 1, Math.floor(Math.min(0.8 * side, 0.4 * img.w)));
        let m = 0;
        for (let t = 0; t <= tmax; t++) {
          const v = bilinear(img, x0 + t * ox, y0 + t * oy);
          if (v < 0) break;
          prof[m++] = v;
        }
        if (m < start + 8) continue;
        // paper level just outside the ink
        let ref = 0;
        for (let t = start; t < start + 4; t++) ref += prof[t];
        ref /= 4;
        const tol = Math.max(18, 0.18 * ref);
        let exit = -1;
        for (let t = start + 4; t < m - 3; t++) {
          if (Math.abs(prof[t] - ref) > tol && Math.abs(prof[t + 1] - ref) > tol && Math.abs(prof[t + 2] - ref) > tol) { exit = t; break; }
          ref = 0.95 * ref + 0.05 * prof[t]; // follow slow shading
        }
        if (exit < 0) continue;
        let bt = exit, bg = 0;
        for (let t = Math.max(start + 1, exit - 4); t <= Math.min(m - 2, exit + 1); t++) {
          const g = Math.abs(prof[t + 1] - prof[t - 1]);
          if (g > bg) { bg = g; bt = t; }
        }
        let beyond = 0;
        for (let t = exit + 2; t < exit + 6 && t < m; t++) beyond += prof[t];
        beyond /= Math.max(1, Math.min(4, m - exit - 2));
        const X = x0 + bt * ox, Y = y0 + bt * oy;
        const w = Hi[6] * X + Hi[7] * Y + Hi[8];
        pu[n] = (Hi[0] * X + Hi[1] * Y + Hi[2]) / w;
        pv[n] = (Hi[3] * X + Hi[4] * Y + Hi[5]) / w;
        pc[n] = Math.abs(ref - beyond);
        ps[n] = ref > beyond ? 1 : -1;
        n++;
      }
      const fitL = this.fitPaperLine(e, pu, pv, pc, ps, n, side);
      if (!fitL) { this.paperMiss(e); continue; }
      if (p.known[e]) {
        p.a[e] = 0.7 * p.a[e] + 0.3 * fitL.a;
        p.b[e] = 0.7 * p.b[e] + 0.3 * fitL.b;
        p.contrast[e] = 0.7 * p.contrast[e] + 0.3 * fitL.contrast;
        if (fitL.sign !== p.sign[e]) { this.paperMiss(e); continue; }
      } else {
        p.a[e] = fitL.a; p.b[e] = fitL.b; p.contrast[e] = fitL.contrast; p.sign[e] = fitL.sign;
        p.known[e] = 1;
      }
      p.miss[e] = 0;
      learned++;
    }
    this.layoutPaper();
    return learned;
  }

  private paperMiss(e: number): void {
    if (++this.paper.miss[e] >= 4) this.paper.known[e] = 0;
  }

  /** Robust line through the exits of edge e (model space); null if not a clean, parallel border. */
  private fitPaperLine(e: number, pu: Float64Array, pv: Float64Array, pc: Float64Array, ps: Int8Array, n: number, side: number) {
    if (n < 10) return null;
    const horiz = e === 0 || e === 2;
    const X = horiz ? pu : pv, Y = horiz ? pv : pu; // Y = a + b·X
    const inl = new Uint8Array(n).fill(1);
    let a = 0, b = 0, cnt = 0;
    const res: number[] = [];
    for (let it = 0; it < 3; it++) {
      let sx = 0, sy = 0, sxx = 0, sxy = 0;
      cnt = 0;
      for (let k = 0; k < n; k++) if (inl[k]) { sx += X[k]; sy += Y[k]; sxx += X[k] * X[k]; sxy += X[k] * Y[k]; cnt++; }
      if (cnt < 10) return null;
      const den = cnt * sxx - sx * sx;
      b = Math.abs(den) > 1e-12 ? (cnt * sxy - sx * sy) / den : 0;
      a = (sy - b * sx) / cnt;
      res.length = 0;
      for (let k = 0; k < n; k++) res.push(Math.abs(Y[k] - a - b * X[k]));
      const sorted = res.filter((_, k) => inl[k]).sort((p, q) => p - q);
      const mad = 1.4826 * sorted[sorted.length >> 1];
      const cut = Math.max(2.5 * mad, 1.5 / Math.max(20, side)); // ≥ 1.5 px
      for (let k = 0; k < n; k++) inl[k] = res[k] <= cut ? 1 : 0;
    }
    // quality: enough inliers, tight in pixels, nearly parallel to the drawn edge, outside it
    let ss = 0, sgn = 0, con = 0;
    cnt = 0;
    for (let k = 0; k < n; k++) if (inl[k]) { ss += res[k] * res[k]; sgn += ps[k]; con += pc[k]; cnt++; }
    if (cnt < 10) return null;
    const rmsPx = Math.sqrt(ss / cnt) * side;
    if (rmsPx > 2.5 || Math.abs(b) > 0.25 || Math.abs(sgn) < 0.8 * cnt) return null;
    const y0 = a, y1 = a + b; // at X = 0 and 1
    const outside = e === 0 || e === 3 ? Math.max(y0, y1) < -0.01 : Math.min(y0, y1) > 1.01;
    if (!outside) return null;
    return { a, b, sign: sgn > 0 ? 1 : -1, contrast: con / cnt };
  }

  /** Robust Gauss-Newton on the 8 corner coordinates. */
  private solve(c: Float64Array, iters: number, sigmaFloor: number, prior: Float64Array, lambda: number): void {
    const { A, M, delta, res, wt, valid, scratch } = this;
    for (let it = 0; it < iters; it++) {
      this.updateModel(c);
      let nv = 0;
      for (let i = 0; i < N; i++) {
        if (!valid[i]) { wt[i] = 0; continue; }
        const r = this.nx[i] * (this.mx[i] - this.px[i]) + this.ny[i] * (this.my[i] - this.py[i]);
        res[i] = r;
        scratch[nv++] = Math.abs(r);
      }
      if (nv < 8) return;
      const sorted = scratch.subarray(0, nv).sort();
      const med = sorted[nv >> 1];
      const cT = 4.685 * Math.max(sigmaFloor, 1.4826 * med);

      // Jacobian of each sample's projected position w.r.t. corner coords, dotted with the normal
      const Hk = this.Hk, ck = this.ck;
      for (let k = 0; k < 8; k++) {
        ck.set(c);
        ck[k] += EPS;
        homographyFromCorners(ck, Hk);
        for (let i = 0; i < N; i++) {
          if (!valid[i]) continue;
          const u = this.u[i], v = this.v[i];
          const w = Hk[6] * u + Hk[7] * v + Hk[8];
          const dx = ((Hk[0] * u + Hk[1] * v + Hk[2]) / w - this.px[i]) / EPS;
          const dy = ((Hk[3] * u + Hk[4] * v + Hk[5]) / w - this.py[i]) / EPS;
          A[i * 8 + k] = this.nx[i] * dx + this.ny[i] * dy;
        }
      }

      M.fill(0);
      for (let i = 0; i < N; i++) {
        if (!valid[i]) continue;
        const r = res[i];
        const q = r / cT;
        const w = (q * q < 1 ? (1 - q * q) * (1 - q * q) : 0) * (i >= N_INK ? this.paperWeight : 1);
        wt[i] = w;
        if (!w) continue;
        const o = i * 8;
        for (let a = 0; a < 8; a++) {
          const va = A[o + a] * w;
          M[a * 9 + 8] += va * r;
          for (let b = a; b < 8; b++) M[a * 9 + b] += va * A[o + b];
        }
      }
      for (let a = 0; a < 8; a++) {
        for (let b = 0; b < a; b++) M[a * 9 + b] = M[b * 9 + a];
        M[a * 9 + a] += lambda;
        M[a * 9 + 8] += lambda * (prior[a] - c[a]);
      }
      for (let j = 0; j < this.endN; j++) {
        const ix = 2 * this.endK[j], iy = ix + 1, tx = this.endT[3 * j], ty = this.endT[3 * j + 1], w = this.endWeight;
        const r = this.endT[3 * j + 2] - (tx * c[ix] + ty * c[iy]);
        M[ix * 9 + ix] += w * tx * tx;
        M[ix * 9 + iy] += w * tx * ty;
        M[iy * 9 + ix] += w * tx * ty;
        M[iy * 9 + iy] += w * ty * ty;
        M[ix * 9 + 8] += w * tx * r;
        M[iy * 9 + 8] += w * ty * r;
      }
      if (!solve8(M, delta)) return;
      let mx = 0;
      for (let a = 0; a < 8; a++) {
        c[a] += delta[a];
        mx = Math.max(mx, Math.abs(delta[a]));
      }
      if (mx < 0.02) break;
    }
  }

  /**
   * Where does the drawn line along edge e actually start and end? Scans the ridge response along
   * the (fitted) edge line, extended past both corners. Returns positions in edge units (0 = start
   * corner, 1 = end corner); NaN for an end that runs out of the window or the image.
   */
  private lineExtent(img: Gray, c: Float64Array, e: number, half: number, thr: number) {
    const a = e, b = (e + 1) % 4;
    const ax = c[2 * a], ay = c[2 * a + 1], bx = c[2 * b], by = c[2 * b + 1];
    const len = Math.hypot(bx - ax, by - ay);
    if (len < 12) return null;
    const tx = (bx - ax) / len, ty = (by - ay) / len, nx = -ty, ny = tx;
    const lo = -0.6, hi = 1.6, step = 2 / len, n = Math.floor((hi - lo) / step) + 1;
    if (n > 2048) return null;
    const on = new Uint8Array(n), oob = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const s = lo + i * step, px = ax + s * (bx - ax), py = ay + s * (by - ay);
      let best = -1;
      let out = true;
      for (let d = -3; d <= 3; d++) {
        const x = px + d * nx, y = py + d * ny;
        const v = bilinear(img, x, y), v1 = bilinear(img, x - half * nx, y - half * ny), v2 = bilinear(img, x + half * nx, y + half * ny);
        if (v < 0 || v1 < 0 || v2 < 0) continue;
        out = false;
        best = Math.max(best, Math.min(v1, v2) - v);
      }
      oob[i] = out ? 1 : 0;
      on[i] = best >= thr ? 1 : 0;
    }
    // close small gaps (wobbly / faint stretches)
    const gap = 3;
    for (let i = 1; i < n - 1; i++) {
      if (on[i]) continue;
      let l = false, r = false;
      for (let k = 1; k <= gap; k++) {
        if (i - k >= 0 && on[i - k] === 1) l = true;
        if (i + k < n && on[i + k] === 1) r = true;
      }
      if (l && r) on[i] = 2;
    }
    // the run through the middle of the edge
    let mid = Math.round((0.5 - lo) / step);
    if (!on[mid]) {
      let found = -1;
      for (let k = 1; k * step < 0.25 && found < 0; k++) {
        if (on[mid - k]) found = mid - k;
        else if (on[mid + k]) found = mid + k;
      }
      if (found < 0) return null;
      mid = found;
    }
    let i0 = mid, i1 = mid;
    while (i0 > 0 && on[i0 - 1]) i0--;
    while (i1 < n - 1 && on[i1 + 1]) i1++;
    const s0 = i0 === 0 || oob[i0 - 1] ? NaN : lo + i0 * step;
    const s1 = i1 === n - 1 || oob[i1 + 1] ? NaN : lo + i1 * step;
    return { s0, s1, len, tx, ty };
  }

  /**
   * When two opposite edges are unsupported but the other two are well supported, the neighbours' line ENDPOINTS
   * say where its corners are (motion blur hides the line itself, but the lines along the motion
   * stay sharp). Adds tangential constraints when both neighbours agree.
   */
  private addEndConstraints(img: Gray, c: Float64Array, half: number, thr: number, weak: number): void {
    this.endN = 0;
    // Only the motion-blur signature: BOTH parallel lines gone while the other pair is sharp. A single
    // missing edge is usually an occluder (hand), which also truncates the neighbouring lines.
    if (weak !== 5 && weak !== 10) return;
    for (let w = 0; w < 4; w++) {
      if (!((weak >> w) & 1)) continue;
      const prev = (w + 3) % 4, next = (w + 1) % 4; // prev ends at corner w; next starts at corner w+1
      if ((weak >> prev) & 1 || (weak >> next) & 1) continue;
      const ep = this.lineExtent(img, c, prev, half, thr), en = this.lineExtent(img, c, next, half, thr);
      if (!ep || !en || Number.isNaN(ep.s1) || Number.isNaN(en.s0)) continue;
      // how far beyond its current corner each line continues (positive = past the corner)
      const shA = (ep.s1 - 1) * ep.len, shB = -en.s0 * en.len;
      if (Math.abs(shA - shB) > 0.15 * (ep.len + en.len) * 0.5 + 4) continue;
      const k0 = w, k1 = (w + 1) % 4;
      const j0 = this.endN++, j1 = this.endN++;
      this.endK[j0] = k0;
      this.endT.set([ep.tx, ep.ty, ep.tx * c[2 * k0] + ep.ty * c[2 * k0 + 1] + shA], 3 * j0);
      this.endK[j1] = k1;
      this.endT.set([en.tx, en.ty, en.tx * c[2 * k1] + en.ty * c[2 * k1 + 1] + en.s0 * en.len], 3 * j1);
    }
  }

  /** Bitmask of edges whose samples are mostly unmatched / rejected after the last solve. */
  private weakEdges(): number {
    let mask = 0;
    for (let e = 0; e < 4; e++) {
      let n = 0;
      for (let k = 0; k < SAMPLES_PER_EDGE; k++) {
        const i = e * SAMPLES_PER_EDGE + k;
        if (this.valid[i] && this.wt[i] > 0.3) n++;
      }
      if (n < 0.3 * SAMPLES_PER_EDGE) mask |= 1 << e;
    }
    return mask;
  }

  fit(levels: Gray[], init: Float64Array, opt: FitOptions, prof: Profiler): FitResult {
    const c = this.c;
    c.set(init);
    this.endN = 0;
    this.trace = [];
    for (let i = N_INK; i < N; i++) this.valid[i] = 0;
    this.paperMask = this.paperBackupOnly ? 0 : 15;
    this.note('init', c);
    const W0 = levels[0].w;
    const thr = Math.max(this.minThr, this.thrFrac * this.lineContrast);
    const half0 = Math.max(2, Math.round(this.ridgeHalf));

    if (opt.coarse && levels.length > 1) {
      prof.start('coarse');
      const range = Math.min(120, Math.round(0.022 * W0 * opt.rangeScale));
      const half1 = Math.max(1, Math.round(half0 / 2));
      this.updateModel(c);
      this.search(levels[1], 0.5, range, half1, thr * 0.6);
      this.solve(c, 3, 2.0, opt.prior, opt.priorWeight);
      this.note('coarse', c);
      if (this.paperBackupOnly && this.paperOn()) {
        const pm = this.weakEdges() & (this.paper.known[0] | (this.paper.known[1] << 1) | (this.paper.known[2] << 2) | (this.paper.known[3] << 3));
        if (pm) {
          prof.start('paper');
          this.paperMask = pm;
          this.updateModel(c);
          this.searchPaper(levels[1], 0.5, range);
          this.solve(c, 3, 2.0, opt.prior, opt.priorWeight);
          this.note(`paper(mask ${pm})`, c);
          prof.end();
        }
      }
      // Edges with no support (typically lines blurred by motion ALONG the supported edges, so
      // the prediction slid out of range): re-search only those, 3× wider.
      const weak = this.weakEdges();
      if (this.useWide && weak && weak !== 15) {
        prof.start('wide');
        const wide = Math.min(120, range * 3); // level-1 px
        this.updateModel(c);
        this.search(levels[1], 0.5, wide, half1, thr * 0.6, weak);
        // Graduated robustness: the supported edges fit perfectly, so a median-based outlier scale
        // would reject exactly the large corrections we're after. Start wide, then tighten.
        this.solve(c, 2, wide, opt.prior, opt.priorWeight);
        this.solve(c, 2, wide / 3, opt.prior, opt.priorWeight);
        this.solve(c, 2, 2.0, opt.prior, opt.priorWeight);
        this.note(`wide(mask ${weak})`, c);
        prof.end();
      }
      prof.end();
    }

    // Later stages anchor on the coarse estimate, not the original prediction: at full resolution
    // motion-blurred lines may fall below threshold, and the prior must not drag the pose back.
    if (this.useEnds && opt.coarse && levels.length > 1) {
      const weak = this.weakEdges();
      if (weak && weak !== 15) {
        prof.start('ends');
        this.addEndConstraints(levels[0], c, half0, thr, weak);
        if (this.endN) this.solve(c, 2, 1.0, this.c, 0.05); // constraints + current matches, light damping
        this.note(`ends(${this.endN})`, c);
        prof.end();
      }
    }
    const prior = this.anchorCoarse && opt.coarse && levels.length > 1 ? this.prior2 : opt.prior;
    if (prior === this.prior2) this.prior2.set(c);
    prof.start('fine');
    this.updateModel(c);
    this.search(levels[0], 1, Math.max(half0 + 2, Math.round(0.012 * W0 * opt.rangeScale)), half0, thr);
    this.solve(c, 3, 1.0, prior, opt.priorWeight);
    this.note('fine', c);
    prof.end();

    prof.start('refine');
    this.updateModel(c);
    this.search(levels[0], 1, 3, half0, thr);
    this.solve(c, 2, 0.6, prior, opt.priorWeight);
    this.note('refine', c);
    this.updateModel(c);
    prof.end();

    // stats
    const tol = Math.max(1.5, 0.5 * half0 + 1);
    const sup = this.edgeSup;
    sup.fill(0);
    const psup = [0, 0, 0, 0];
    let inl = 0, ss = 0, pinl = 0;
    const responses: number[] = [];
    for (let i = 0; i < N; i++) {
      if (!this.valid[i]) { this.wt[i] = 0; continue; }
      const r = this.nx[i] * (this.mx[i] - this.px[i]) + this.ny[i] * (this.my[i] - this.py[i]);
      this.res[i] = r;
      if (Math.abs(r) < (i < N_INK ? tol : 2.0) && this.wt[i] > 0.05) {
        if (i >= N_INK) { pinl++; psup[this.edgeOf[i]]++; continue; }
        inl++;
        ss += r * r;
        sup[this.edgeOf[i]]++;
        responses.push(this.resp[i]);
      } else {
        this.wt[i] = 0;
      }
    }
    let edgesSupported = 0, paperEdges = 0, nPaper = 0;
    const on: boolean[] = [];
    for (let e = 0; e < 4; e++) {
      sup[e] /= SAMPLES_PER_EDGE;
      const used = this.paperOn() && this.paper.known[e] === 1 && ((this.paperMask >> e) & 1) === 1;
      const pOn = used && psup[e] >= 0.3 * PAPER_SAMPLES;
      if (used) nPaper += PAPER_SAMPLES;
      if (pOn) paperEdges++;
      on[e] = sup[e] >= 0.3 || pOn; // a paper edge constrains the same direction as its drawn edge
      if (on[e]) edgesSupported++;
    }
    const inkFrac = inl / N_INK, allFrac = (inl + pinl) / (N_INK + nPaper);
    const adjacentOk = edgesSupported >= 3 || (edgesSupported === 2 && !((on[0] && on[2]) || (on[1] && on[3])));
    responses.sort((a, b) => a - b);
    return {
      corners: Float64Array.from(c),
      inlierFrac: Math.max(inkFrac, allFrac),
      paperEdges,
      edgeSupport: Float64Array.from(sup),
      edgesSupported,
      adjacentOk,
      rms: inl ? Math.sqrt(ss / inl) : NaN,
      medianResponse: responses.length ? responses[responses.length >> 1] : 0,
    };
  }
}

/** Solve 8x8 system stored as augmented 8x9 row-major. */
function solve8(M: Float64Array, x: Float64Array): boolean {
  const n = 8, s = 9;
  for (let col = 0; col < n; col++) {
    let piv = col, mv = Math.abs(M[col * s + col]);
    for (let r = col + 1; r < n; r++) {
      const v = Math.abs(M[r * s + col]);
      if (v > mv) { mv = v; piv = r; }
    }
    if (mv < 1e-12) return false;
    if (piv !== col)
      for (let k = col; k <= n; k++) {
        const t = M[col * s + k];
        M[col * s + k] = M[piv * s + k];
        M[piv * s + k] = t;
      }
    const d = M[col * s + col];
    for (let r = col + 1; r < n; r++) {
      const f = M[r * s + col] / d;
      if (!f) continue;
      for (let k = col; k <= n; k++) M[r * s + k] -= f * M[col * s + k];
    }
  }
  for (let r = n - 1; r >= 0; r--) {
    let v = M[r * s + n];
    for (let k = r + 1; k < n; k++) v -= M[r * s + k] * x[k];
    x[r] = v / M[r * s + r];
  }
  return true;
}
