import { ensureGray, downsample2, bilinear, type Gray } from './image';
import type { Profiler } from './profiler';
import { QuadDetector, type QuadCandidate } from './detect';
import { EdgeTracker, type FitResult } from './edgeTracker';
import { sampleTemplate, ncc, TPL } from './template';
import { isConvexQuad, polygonArea, quadDiagonal, rotateCorners, meanCornerDist, bestRotationDist, metricAspect } from './geometry';

export type TrackState = 'searching' | 'tracking' | 'coasting';

export interface TrackerOutput {
  state: TrackState;
  /** Corners in processing-resolution px (TL,TR,BR,BL as acquired), or null when not tracking. */
  corners: Float64Array | null;
  confidence: number;
  inlierFrac: number;
  edgesSupported: number;
  ncc: number;
  rms: number;
  event: 'acquired' | 'reacquired' | 'snapped' | 'lost' | 'drift' | null;
  /** Detection candidates (level-0 px) — for debug drawing. */
  candidates: QuadCandidate[];
  detectLevel: number;
}

/**
 * State machine:
 *   searching ──strict quad stable N frames──▶ tracking ──fit fails──▶ coasting ──> coastMs──▶ searching
 *        ▲                                       ▲                         │
 *        └──────── relaxed quad + template NCC ──┴─────────────────────────┘ (re-acquisition)
 */
export class RectTracker {
  readonly detector = new QuadDetector();
  readonly edges = new EdgeTracker();
  params = {
    coastMs: 600,
    initFrames: 4,
    reacquireMs: 30000,
    /** For this long after a loss, a fresh (strict) acquisition must be consistent with the lost pose. */
    strictGateMs: 2000,
    /** Reject sliver quads: compactness 16·A/P² (1 = square, 0.22 ≈ 1:16) and min corner angle. */
    minCompactness: 0.22,
    minCornerDeg: 16,
    nccAccept: 0.45,
    priorWeight: 0.5,
    minInlierFrac: 0.25,
    /** Run detection to assist the edge tracker when its inlier fraction drops below this. */
    assistBelow: 0.85,
    /**
     * Accept a fit supported only by two parallel edges (the others blurred by motion across them);
     * the motion prior holds the unconstrained direction for a while.
     */
    allowOpposite: true,
    /** Assumed focal length as a fraction of image width (typical webcam ≈ 0.75–1.0). */
    focalFrac: 0.85,
    /**
     * Max change of the rectangle's metric aspect ratio vs. acquisition, used only to gate
     * re-acquisition. (Not a hard check while tracking: real paper bends and hand-drawn rectangles
     * aren't exact, so the 3D estimate is unreliable at steep tilts.)
     */
    aspectTol: 1.8,
    /**
     * A fresh rectangle is confirmed only once one of its edges has moved at least this far (px at 640
     * wide) from where it was first seen. The camera is taken to stand still: a card in a hand always drifts a
     * little (the stillest in the user's recordings moved 2.5 px in half a second), a picture frame or a
     * window in the background does not move at all (its corners wobble by noise only, a fraction of a pixel).
     */
    minMovePx: 0.8,
  };
  /** Metric aspect ratio measured at acquisition (paper roughly straight-on). */
  aspect0 = 0;
  /** Why the last tracking frame was rejected (null = accepted). For diagnostics. */
  failReason: string | null = null;

  state: TrackState = 'searching';
  readonly c = new Float64Array(8);
  /** Last pose confirmed by image evidence (the coasted pose `c` can drift). */
  private lastGood = new Float64Array(8);
  private vel = new Float64Array(8);
  private pred = new Float64Array(8);
  private hasModel = false;
  private template: Float32Array | null = null;
  private tplBuf = new Float32Array(TPL * TPL);
  private lastT = 0;
  private lastGoodT = -1e9;
  private stableCount = 0;
  private stableCorners: Float64Array | null = null;
  /** Where the stable candidate was first seen, and how far it has moved since (largest corner move). */
  private stableStart: Float64Array | null = null;
  private stableMoved = 0;
  private lines0 = new Float64Array(4);
  private lines = new Float64Array(4);

  /**
   * Where the drawn line is, edge by edge, across fixed points along the quad `c`: at 8 points along each
   * edge, the centre of the darkness in a short section across it (±6 px), averaged; in px along the edge's
   * normal. Compared with the same points' first reading it tells how far each edge has moved since, to a
   * fraction of a pixel (a line that has left the section reads as moved by as much as it can).
   */
  private edgeLines(g: Gray, c: ArrayLike<number>, out: Float64Array): void {
    const R = 6, STEP = 0.5, N = (2 * R) / STEP + 1;
    for (let e = 0; e < 4; e++) {
      const ax = c[2 * e], ay = c[2 * e + 1], bx = c[(2 * e + 2) % 8], by = c[(2 * e + 3) % 8];
      const len = Math.hypot(bx - ax, by - ay) || 1, nx = -(by - ay) / len, ny = (bx - ax) / len;
      let sum = 0;
      for (let p = 0; p < 8; p++) {
        const f = 0.15 + (0.7 * p) / 7, px = ax + (bx - ax) * f, py = ay + (by - ay) * f;
        // the paper's level: the brightest sample; darkness below it, weighted by where it is
        let hi = 0;
        for (let i = 0; i < N; i++) hi = Math.max(hi, bilinear(g, px + nx * (i * STEP - R), py + ny * (i * STEP - R)));
        let w = 0, m = 0;
        for (let i = 0; i < N; i++) {
          const u = i * STEP - R, v = bilinear(g, px + nx * u, py + ny * u);
          // (off the picture: nothing)
          const d = v < 0 ? 0 : hi - v;
          w += d;
          m += d * u;
        }
        sum += w > 0 ? m / w : 0;
      }
      out[e] = sum / 8;
    }
  }
  private lowNcc = 0;
  private lastTplT = 0;
  private lastPaperT = -1e9;
  /** Re-learn the paper border at most this often (ms), from well-supported fits only. */
  paperLearnMs = 300;
  private pyrBuf: Gray[] = [];
  pyr: Gray[] = [];
  detectLevel = 0;
  lastFit: FitResult | null = null;

  reset(): void {
    this.state = 'searching';
    this.hasModel = false;
    this.template = null;
    this.stableCount = 0;
    this.stableCorners = null;
    this.stableStart = null;
    this.lastGoodT = -1e9;
    this.lastFit = null;
    this.vel.fill(0);
    this.edges.resetPaper();
    this.lastPaperT = -1e9;
  }

  private buildPyramid(g: Gray): void {
    this.pyr.length = 0;
    this.pyr.push(g);
    this.detectLevel = g.w > 800 ? 2 : g.w > 400 ? 1 : 0;
    const levels = Math.max(1, this.detectLevel);
    for (let L = 1; L <= levels; L++) {
      const prev = this.pyr[L - 1];
      const b = ensureGray(this.pyrBuf[L], prev.w >> 1, prev.h >> 1);
      this.pyrBuf[L] = b;
      downsample2(prev, b);
      this.pyr.push(b);
    }
  }

  process(gray: Gray, t: number, prof: Profiler): TrackerOutput {
    prof.start('pyramid');
    this.buildPyramid(gray);
    prof.end();

    const dt = this.lastT ? Math.min(200, Math.max(1, t - this.lastT)) : 33;
    this.lastT = t;
    let event: TrackerOutput['event'] = null;
    let nccVal = NaN;
    let fit: FitResult | null = null;
    let candidates: QuadCandidate[] = [];
    const W = gray.w;
    const prevC = Float64Array.from(this.c);
    let wasGood = false;

    if (this.hasModel && this.state !== 'searching') {
      const pred = this.pred;
      for (let k = 0; k < 8; k++) pred[k] = this.c[k] + this.vel[k] * dt;

      prof.start('track');
      fit = this.edges.fit(
        this.pyr,
        pred,
        { prior: pred, priorWeight: this.params.priorWeight, rangeScale: this.state === 'coasting' ? 1.6 : 1, coarse: true },
        prof,
      );
      prof.end();

      prof.start('validate');
      const why = this.sane(fit.corners, pred, gray) ??
        (fit.edgesSupported < 2
          ? 'edges<2'
          : !fit.adjacentOk && !(this.params.allowOpposite && fit.inlierFrac >= 0.4)
            ? 'opposite-edges'
            : fit.inlierFrac < this.params.minInlierFrac
              ? 'inliers'
              : null);
      this.failReason = why;
      const good = why === null;
      wasGood = good;
      prof.end();

      if (good) {
        for (let k = 0; k < 8; k++) {
          const v = (fit.corners[k] - this.c[k]) / dt;
          this.vel[k] = 0.6 * this.vel[k] + 0.4 * v;
        }
        this.c.set(fit.corners);
        this.lastGood.set(fit.corners);
        this.lastGoodT = t;
        this.state = 'tracking';
        if (fit.inlierFrac > 0.5 && fit.medianResponse > 0)
          this.edges.lineContrast = 0.9 * this.edges.lineContrast + 0.1 * fit.medianResponse;
        if (this.edges.usePaper && t - this.lastPaperT > this.paperLearnMs && fit.edgeSupport.every((v) => v >= 0.6)) {
          prof.start('paper-learn');
          this.edges.learnPaper(gray, this.c);
          this.lastPaperT = t;
          prof.end();
        }
      } else {
        this.c.set(pred);
        for (let k = 0; k < 8; k++) this.vel[k] *= 0.8;
        this.state = 'coasting';
        if (t - this.lastGoodT > this.params.coastMs) {
          this.state = 'searching';
          event = 'lost';
        }
      }

      if (this.template && this.state !== 'searching') {
        prof.start('template');
        if (sampleTemplate(gray, this.c, this.tplBuf)) {
          nccVal = ncc(this.template, this.tplBuf);
          // Slowly adapt appearance (lighting, distance, blur change) — only from excellent fits
          // that still resemble the template, so it can't drift onto something else.
          if (good && fit.inlierFrac >= 0.9 && fit.edgesSupported === 4 && nccVal >= 0.6 && t - this.lastTplT > 250) {
            const tp = this.template;
            let ss = 0;
            for (let i = 0; i < tp.length; i++) {
              tp[i] = 0.8 * tp[i] + 0.2 * this.tplBuf[i];
              ss += tp[i] * tp[i];
            }
            const nrm = Math.sqrt(ss) || 1;
            for (let i = 0; i < tp.length; i++) tp[i] /= nrm;
            this.lastTplT = t;
          }
        }
        prof.end();
        // Long-lasting appearance mismatch while "tracking" → we latched onto something else.
        if (this.state === 'tracking' && !Number.isNaN(nccVal) && nccVal < 0.15) this.lowNcc++;
        else this.lowNcc = 0;
        if (this.lowNcc > 20) {
          this.state = 'searching';
          this.lowNcc = 0;
          event = 'drift';
        }
      }
    }

    // Detection runs when not tracking, and also as an ASSIST when the edge fit is degraded
    // (fast rotation / blur can drag the local edge search onto a wrong optimum).
    const degraded = fit !== null && this.state !== 'searching' && (!wasGood || fit.inlierFrac < this.params.assistBelow);
    if (this.state !== 'tracking' || degraded) {
      prof.start('detect');
      const lvl = this.pyr[this.detectLevel];
      const raw = this.detector.detect(lvl, prof);
      prof.end();
      const s = 1 << this.detectLevel;
      candidates = raw.map((q) => ({ ...q, corners: q.corners.map((v) => v * s), stroke: q.stroke * s, area: q.area * s * s }));
    }
    if (degraded && candidates.length) {
      prof.start('assist');
      const snap = this.assist(candidates, fit!, wasGood, gray, prof);
      prof.end();
      if (snap) {
        for (let k = 0; k < 8; k++) this.vel[k] = 0.5 * this.vel[k] + 0.5 * ((snap.corners[k] - prevC[k]) / dt);
        this.c.set(snap.corners);
        this.lastGood.set(snap.corners);
        this.lastGoodT = t;
        this.state = 'tracking';
        this.failReason = null;
        fit = snap;
        event = 'snapped';
      }
    }

    if (this.state !== 'tracking') {
      prof.start('acquire');
      let adopted = false;
      // 1) Re-acquisition: relaxed quads (tilted OK) that match the stored template.
      if (this.template && t - this.lastGoodT < this.params.reacquireMs) {
        let best: { c: Float64Array; ncc: number } | null = null;
        const rot = new Float64Array(8);
        for (const cand of candidates.slice(0, 6)) {
          if (!this.continuous(cand, W, t)) continue;
          for (let r = 0; r < 4; r++) {
            rotateCorners(cand.corners, r, rot);
            if (!sampleTemplate(gray, rot, this.tplBuf)) continue;
            const v = ncc(this.template, this.tplBuf);
            // tie-break toward the labeling closest to the last known pose
            const score = v - 0.02 * (meanCornerDist(rot, this.lastGood) / Math.max(1, quadDiagonal(this.lastGood)));
            if (v >= this.params.nccAccept && (!best || score > best.ncc)) best = { c: Float64Array.from(rot), ncc: score };
          }
        }
        if (best) {
          this.adopt(best.c, t, null, prof);
          event = 'reacquired';
          adopted = true;
        }
      }
      // 2) Fresh acquisition: a strict (straight-on, clean) quad, stable for N frames.
      if (!adopted && this.state === 'searching') {
        // Within the re-acquire window only accept a rectangle consistent with the lost one, so a
        // different rectangle in the background can't steal the lock while the paper is covered.
        const inGate = this.template !== null && t - this.lastGoodT < this.params.strictGateMs;
        const cand = candidates.find((q) => q.strict && (!inGate || this.continuous(q, W, t)));
        if (cand) {
          if (this.stableCorners && meanCornerDist(cand.corners, this.stableCorners) < 0.03 * quadDiagonal(cand.corners))
            this.stableCount++;
          else this.stableCount = 1;
          this.stableCorners = cand.corners;
          // and it must move: something that stands perfectly still is the background, not a card in a hand.
          // (Measured on the image along its edges as first seen, to a fraction of a pixel: the candidates'
          // own corners come from a coarser level and jump by whole steps on noise alone.)
          if (this.stableCount === 1 || !this.stableStart) {
            this.stableStart = Float64Array.from(cand.corners);
            this.stableMoved = 0;
            this.edgeLines(gray, this.stableStart, this.lines0);
          } else {
            this.edgeLines(gray, this.stableStart, this.lines);
            for (let k = 0; k < 4; k++) this.stableMoved = Math.max(this.stableMoved, Math.abs(this.lines[k] - this.lines0[k]));
          }
          const moved = this.stableMoved >= (this.params.minMovePx * W) / 640;
          if (this.stableCount >= this.params.initFrames && !moved) this.failReason = 'still';
          if (this.stableCount >= this.params.initFrames && moved) {
            const same = this.template !== null && t - this.lastGoodT < this.params.reacquireMs ? this.sameAsLost(cand, gray, W, t) : null;
            if (same) {
              // the same rectangle coming back: keep corner identity and template
              this.adopt(same, t, null, prof);
              event = 'reacquired';
            } else {
              this.adopt(cand.corners, t, cand, prof);
              event = 'acquired';
            }
          }
        } else {
          this.stableCount = 0;
          this.stableCorners = null;
        }
      }
      prof.end();
    }

    if (fit) this.lastFit = fit;
    const tracking = this.state !== 'searching' && this.hasModel;
    let confidence = 0;
    if (this.state === 'tracking' && fit)
      confidence = Math.min(1, fit.inlierFrac * 1.25) * Math.sqrt(fit.edgesSupported / 4);
    else if (this.state === 'tracking') confidence = 0.8;
    else if (this.state === 'coasting') confidence = 0.3 * Math.max(0, 1 - (t - this.lastGoodT) / this.params.coastMs);

    return {
      state: this.state,
      corners: tracking ? this.c : null,
      confidence,
      inlierFrac: fit?.inlierFrac ?? 0,
      edgesSupported: fit?.edgesSupported ?? 0,
      ncc: nccVal,
      rms: fit?.rms ?? NaN,
      event,
      candidates,
      detectLevel: this.detectLevel,
    };
  }

  /** Start (or resume) tracking from detected corners; `fresh` means a new model (new template). */
  private adopt(corners: Float64Array, t: number, fresh: QuadCandidate | null, prof: Profiler): void {
    if (fresh) {
      this.edges.ridgeHalf = Math.max(2, Math.min(10, Math.round(fresh.stroke * 0.5 + 1.5)));
      this.edges.lineContrast = 30;
      this.edges.resetPaper();
    }
    prof.start('refine');
    const fit = this.edges.fit(this.pyr, corners, { prior: corners, priorWeight: 0.2, rangeScale: 0.6, coarse: false }, prof);
    prof.end();
    const use = fit.edgesSupported >= 3 && isConvexQuad(fit.corners) ? fit.corners : corners;
    this.c.set(use);
    this.lastGood.set(use);
    this.vel.fill(0);
    this.hasModel = true;
    this.state = 'tracking';
    this.lastGoodT = t;
    this.lowNcc = 0;
    this.stableCount = 0;
    this.stableCorners = null;
    if (fresh) {
      this.aspect0 = this.aspectOf(this.c, this.pyr[0]);
      if (fit.medianResponse > 0) this.edges.lineContrast = fit.medianResponse;
      const tpl = new Float32Array(TPL * TPL);
      this.template = sampleTemplate(this.pyr[0], this.c, tpl) ? tpl : null;
      if (this.edges.usePaper) {
        prof.start('paper-learn');
        this.edges.learnPaper(this.pyr[0], this.c);
        this.lastPaperT = t;
        prof.end();
      }
    }
  }

  /** If `cand` looks like the lost rectangle (continuous, or matches the template), its corners
   * relabeled to the old identity; else null. */
  private sameAsLost(cand: QuadCandidate, gray: Gray, W: number, t: number): Float64Array | null {
    if (this.continuous(cand, W, t)) return rotateCorners(cand.corners, bestRotationDist(cand.corners, this.lastGood).rot);
    let best = -1, bestC: Float64Array | null = null;
    const rot = new Float64Array(8);
    for (let r = 0; r < 4; r++) {
      rotateCorners(cand.corners, r, rot);
      if (!sampleTemplate(gray, rot, this.tplBuf)) continue;
      const v = ncc(this.template!, this.tplBuf);
      if (v > best) { best = v; bestC = Float64Array.from(rot); }
    }
    return best >= this.params.nccAccept ? bestC : null;
  }

  /**
   * Detection-assisted correction: refit from detected quads that agree with the motion
   * prediction; take one if its own edge fit is clearly better supported than the tracker's.
   */
  private assist(cands: QuadCandidate[], cur: FitResult, wasGood: boolean, g: Gray, prof: Profiler): FitResult | null {
    const ref = this.state === 'tracking' ? this.c : this.pred;
    const diag = quadDiagonal(ref), areaRef = Math.abs(polygonArea(ref));
    const cxR = (ref[0] + ref[2] + ref[4] + ref[6]) / 4, cyR = (ref[1] + ref[3] + ref[5] + ref[7]) / 4;
    let best: FitResult | null = null;
    for (const cand of cands.slice(0, 4)) {
      const d = cand.corners;
      const cx = (d[0] + d[2] + d[4] + d[6]) / 4, cy = (d[1] + d[3] + d[5] + d[7]) / 4;
      if (Math.hypot(cx - cxR, cy - cyR) > 0.35 * diag + 0.03 * g.w) continue;
      const ratio = Math.abs(polygonArea(d)) / Math.max(1, areaRef);
      if (ratio < 0.6 || ratio > 1.65) continue;
      const { rot } = bestRotationDist(d, ref);
      const q = rotateCorners(d, rot);
      const f = this.edges.fit(this.pyr, q, { prior: q, priorWeight: 0.2, rangeScale: 0.6, coarse: false }, prof);
      if (f.edgesSupported < 3 || this.sane(f.corners, ref, g) !== null) continue;
      const need = wasGood ? cur.inlierFrac + 0.1 : 0.5;
      if (f.inlierFrac >= need && (!best || f.inlierFrac > best.inlierFrac)) best = f;
    }
    return best;
  }

  /**
   * Is a candidate plausibly the rectangle we lost? Compared against the last *confirmed* pose,
   * with tolerances that widen the longer it has been gone (the paper keeps moving meanwhile).
   */
  private continuous(q: QuadCandidate, W: number, t: number): boolean {
    const c = this.lastGood, d = q.corners;
    const gone = Math.max(0, t - this.lastGoodT) / 1000; // s
    const dx = (d[0] + d[2] + d[4] + d[6] - c[0] - c[2] - c[4] - c[6]) / 4;
    const dy = (d[1] + d[3] + d[5] + d[7] - c[1] - c[3] - c[5] - c[7]) / 4;
    // Tight right after a loss (a different rectangle mustn't steal the lock during a brief
    // occlusion); after strictGateMs the paper may reappear anywhere.
    const late = t - this.lastGoodT > this.params.strictGateMs;
    if (!late && Math.hypot(dx, dy) > W * (0.35 + 0.3 * gone)) return false;
    const grow = late ? 4 : 2.5 + 0.5 * gone;
    const ratio = Math.abs(polygonArea(d)) / Math.max(1, Math.abs(polygonArea(c)));
    if (!(ratio > 1 / grow && ratio < grow)) return false;
    if (!this.aspect0) return true;
    // aspect is labeling-dependent (w/h vs h/w): accept either orientation
    const a = this.aspectOf(d, this.pyr[0]), tol = this.params.aspectTol;
    const within = (x: number) => x < tol && x > 1 / tol;
    return within(a / this.aspect0) || within(a * this.aspect0);
  }


  private aspectOf(q: Float64Array, g: Gray): number {
    return metricAspect(q, g.w / 2, g.h / 2, this.params.focalFrac * g.w);
  }

  private sane(q: Float64Array, pred: Float64Array, g: Gray): string | null {
    if (!isConvexQuad(q)) return 'convex';
    const W = g.w, H = g.h;
    const a = Math.abs(polygonArea(q)), ap = Math.abs(polygonArea(this.c));
    if (a < (0.03 * W) ** 2) return 'small';
    // absolute shape: no slivers (compactness 16·A/P² is 1 for a square, 0.15 ≈ 1:25) or needle corners
    let per = 0, minCos = 1;
    for (let k = 0; k < 4; k++) {
      const n = (k + 1) % 4, p = (k + 3) % 4;
      per += Math.hypot(q[2 * n] - q[2 * k], q[2 * n + 1] - q[2 * k + 1]);
      const ax = q[2 * n] - q[2 * k], ay = q[2 * n + 1] - q[2 * k + 1], bx = q[2 * p] - q[2 * k], by = q[2 * p + 1] - q[2 * k + 1];
      minCos = Math.min(minCos, Math.sin(Math.acos(Math.max(-1, Math.min(1, (ax * bx + ay * by) / (Math.hypot(ax, ay) * Math.hypot(bx, by) + 1e-9))))));
    }
    if ((16 * a) / (per * per) < this.params.minCompactness || minCos < Math.sin((this.params.minCornerDeg * Math.PI) / 180)) return 'shape';
    if (ap > 0 && (a / ap < 0.6 || a / ap > 1.65)) return 'area-jump';
    const maxMove = 0.3 * quadDiagonal(pred) + 0.03 * W;
    for (let k = 0; k < 4; k++) {
      const x = q[2 * k], y = q[2 * k + 1];
      if (Math.hypot(x - pred[2 * k], y - pred[2 * k + 1]) > maxMove) return 'move';
      if (x < -0.5 * W || x > 1.5 * W || y < -0.5 * H || y > 1.5 * H) return 'off-image';
      const n = (k + 1) % 4;
      if (Math.hypot(q[2 * n] - x, q[2 * n + 1] - y) < 0.02 * W) return 'short-side';
    }
    return null;
  }
}
