/**
 * The path from a camera frame to the 3D world, shared by the app (app.ts) and the debug page (main.ts):
 * the frame grabbed as a grey image, the camera's thresholds and focal length learned as it goes, the
 * rectangle tracked and its corners smoothed, the hinge turned so whatever edge is down unfolds, a filled
 * circle read while a card is taken in, and the world (content.ts) given the result.
 *
 * The debug page draws its overlays, records and profiles around it; the app only shows the camera and
 * the world.
 */
import type { Profiler } from './profiler';
import { RectTracker, type TrackerOutput } from './tracker';
import { CanvasCapture, VideoFrameCapture, type CaptureMode } from './capture';
import { OneEuro } from './filters';
import { ContentHost } from './content';
import { PaperColorSampler } from './paperColor';
import { CircleDetector, type CircleReading } from './circle';
import { FocalEstimator } from './focal';
import { PhotometricCalibrator } from './camcal';
import { homographyFromCorners, metricAspect } from './geometry';
import type { Gray } from './image';

export interface PipelineOptions {
  /** Width the frame is processed at (0: the frame's own). */
  procW: number;
  capture: CaptureMode;
  /** Tune the thresholds to the camera's noise and contrast (camcal.ts). */
  autoCal: boolean;
  /** Smooth the corners that drive the world. */
  smooth: boolean;
  /** Drive the 3D world. */
  content: boolean;
  /** Learn the focal length from well-tracked frames (not for the synthetic scene, whose focal is known). */
  learnFocal: boolean;
}

/** The corners with corner i taken from corner (i + turn) mod 4. */
function turnCorners(c: ArrayLike<number>, turn: number): Float64Array {
  const o = new Float64Array(8);
  for (let i = 0; i < 4; i++) {
    const j = (i + turn) % 4;
    o[2 * i] = c[2 * j];
    o[2 * i + 1] = c[2 * j + 1];
  }
  return o;
}

/** How far to turn the corners so the lowest edge (largest image y at its middle) comes 3rd → 4th. */
function lowestEdgeTurn(c: ArrayLike<number>): number {
  let best = 0, by = -Infinity;
  for (let k = 0; k < 4; k++) {
    const y = c[2 * k + 1] + c[2 * ((k + 1) % 4) + 1];
    if (y > by) (by = y), (best = k);
  }
  return (best + 2) % 4;
}

export class CardPipeline {
  readonly tracker = new RectTracker();
  readonly captures = { cpu: new CanvasCapture('cpu'), gpu: new CanvasCapture('gpu') };
  readonly vfCapture = new VideoFrameCapture();
  readonly content: ContentHost;
  readonly paperColor = new PaperColorSampler();
  readonly circles = new CircleDetector();
  /** Learns the camera's focal length from the tracked rectangle (see focal.ts). */
  readonly focal: FocalEstimator;
  /** Learns the camera's noise and contrast and tunes the thresholds to them (see camcal.ts). */
  readonly photo = new PhotometricCalibrator();
  readonly defaultFocal: number;
  private readonly defaultPhoto: { offset: number; minContrast: number; minThr: number };
  private photoFrame = 0;
  // Smoothing runs in processing px (so it behaves the same at any video resolution). beta 0.3 keeps
  // the lag while moving to ~3 px on recording 1 (was ~11 px, up to 45 px, with beta 0.02 in video px).
  private smoothers = Array.from({ length: 8 }, () => new OneEuro(1.5, 0.3));
  private disp = new Float64Array(8);
  private resetSmoothing = true;
  /**
   * The world unfolds from the edge between the rectangle's 3rd and 4th corners (TL, TR, BR, BL as the 3D
   * expects them). The tracker keeps the order the corners had when the card was first found, so a card first
   * seen turned would unfold sideways. Each time the world is about to unfold, the corners are turned so the
   * edge lowest in the image (the camera is taken to be level) is that one: whatever is down is the hinge.
   */
  hingeTurn = 0;

  /** The last frame's results. */
  lastOut: TrackerOutput | null = null;
  lastGray: Gray | null = null;
  /** The smoothed corners in source px (null while nothing is tracked). */
  dispCorners: Float64Array | null = null;
  /** The last circle reading. */
  lastCircle: CircleReading | null = null;
  /** The homography and paper colour last handed to the world. */
  lastH: Float64Array | null = null;
  lastPaper: [number, number, number] | null = null;

  constructor(stage: HTMLElement) {
    this.content = new ContentHost(stage);
    this.defaultFocal = this.tracker.params.focalFrac;
    this.focal = new FocalEstimator(this.defaultFocal);
    const T = this.tracker;
    this.defaultPhoto = { offset: T.detector.params.offset, minContrast: T.detector.params.minContrast, minThr: T.edges.minThr };
  }

  /** Switches the focal and threshold estimates to this camera / file, restoring what was learned for it before. */
  useCamera(id: string): void {
    this.focal.useCamera(id);
    this.photo.useCamera(id);
    this.tracker.params.focalFrac = this.focal.focalFrac;
  }

  /** The default focal length (the synthetic scene's). */
  useDefaultFocal(): void {
    this.tracker.params.focalFrac = this.defaultFocal;
  }

  /** Forgets what was learned for the present camera and starts learning it again. */
  recalibrate(): void {
    this.focal.forget();
    this.photo.forget();
    this.tracker.params.focalFrac = this.focal.focalFrac;
  }

  /** How far the camera's calibration has come since `recalibrate` (0..1). */
  get calibration(): number {
    return Math.min(this.focal.progress, Math.min(1, this.photo.samples / 30));
  }

  reset(): void {
    this.tracker.reset();
    this.resetSmoothing = true;
  }

  /** The rectangle's true width / height, from its corners in the processed image and the focal length (1.4 if it cannot be told). */
  cardAspect(corners: ArrayLike<number>, g: Gray): number {
    const a = metricAspect(corners, g.w / 2, g.h / 2, this.tracker.params.focalFrac * g.w);
    return a > 0.3 && a < 4 ? a : 1.4;
  }

  /** Reads the circle in the last processed frame, whether or not the world wants it now (tests). */
  readCircle(spreadFallback = 150, autoCal = true): CircleReading | null {
    const g = this.lastGray, c = this.lastOut?.corners;
    return g && c ? this.circles.read(g, c, this.tracker.detector.params.offset, autoCal ? this.photo.spread : spreadFallback, this.cardAspect(c, g)) : null;
  }

  /** One frame of `src` (`sw` × `sh`, at time `t` ms): tracked, and the world updated. */
  async process(src: HTMLVideoElement | HTMLCanvasElement, sw: number, sh: number, t: number, prof: Profiler, o: PipelineOptions): Promise<TrackerOutput> {
    const { tracker } = this;
    const pw = o.procW > 0 ? Math.min(o.procW, sw) : sw;
    const ph = Math.round((sh * pw) / sw);
    prof.start('capture');
    let gray: Gray | null = null;
    if (o.capture === 'videoframe' && src instanceof HTMLVideoElement && VideoFrameCapture.supported()) gray = await this.vfCapture.grab(src, pw, prof);
    if (!gray) gray = this.captures[o.capture === 'gpu' ? 'gpu' : 'cpu'].grab(src, pw, ph, prof);
    prof.end();

    // the thresholds follow the camera's noise and contrast (camcal.ts), measured every few frames
    const P = o.autoCal ? (this.photoFrame++ % 6 === 0 && this.photo.add(gray), this.photo.params) : this.defaultPhoto;
    tracker.detector.params.offset = P.offset;
    tracker.detector.params.minContrast = P.minContrast;
    tracker.edges.minThr = P.minThr;
    const out = tracker.process(gray, t, prof);
    this.lastGray = gray;
    this.lastOut = out;
    // learn the focal length from confidently tracked frames
    if (o.learnFocal && out.state === 'tracking' && !out.event && out.corners && out.confidence > 0.8 && out.inlierFrac > 0.9) {
      if (this.focal.add(homographyFromCorners(out.corners), gray.w, gray.h)) {
        tracker.params.focalFrac = this.focal.focalFrac;
        console.info(`focal length: ${this.focal.focalFrac.toFixed(3)} × width (${this.focal.samples} views)`);
      }
    }
    const sx = sw / gray.w, sy = sh / gray.h;
    this.dispCorners = null;
    if (out.corners) {
      if (out.event === 'acquired' || out.event === 'reacquired' || this.resetSmoothing) {
        this.smoothers.forEach((s) => s.reset());
        this.resetSmoothing = false;
      }
      const ts = t / 1000;
      for (let k = 0; k < 8; k++) {
        const v = out.corners[k];
        this.disp[k] = (o.smooth ? this.smoothers[k].filter(v, ts) : v) * (k & 1 ? sy : sx);
      }
      this.dispCorners = this.disp;
    } else this.resetSmoothing = true;

    if (o.content) {
      prof.start('content');
      const content = this.content;
      // whatever edge is down is the hinge: chosen while the world is folded flat, held while it is out
      if (out.corners && (content.world?.progress ?? 0) === 0) this.hingeTurn = lowestEdgeTurn(out.corners);
      const corners = out.corners ? turnCorners(out.corners, this.hingeTurn) : null;
      const disp = this.dispCorners ? turnCorners(this.dispCorners, this.hingeTurn) : null;
      const H = disp ? homographyFromCorners(disp) : null;
      this.lastH = H;
      if (out.event === 'acquired') this.paperColor.reset();
      // a filled circle drawn in the rectangle (circle.ts): read on the processed grey image, only while the
      // card is being taken in (across the card as the world will stand on it)
      this.lastCircle = corners && content.wantsCircle ? this.circles.read(gray, corners, tracker.detector.params.offset, o.autoCal ? this.photo.spread : 150, this.cardAspect(corners, gray)) : null;
      const rgba = o.capture === 'videoframe' ? null : this.captures[o.capture === 'gpu' ? 'gpu' : 'cpu'].lastRGBA;
      content.update(
        disp && H
          ? {
              corners: [0, 1, 2, 3].map((k) => ({ x: disp[2 * k], y: disp[2 * k + 1] })),
              homography: H,
              paperColor: (this.lastPaper = this.paperColor.sample(src, sw, sh, H, rgba)),
              width: sw,
              height: sh,
              focal: tracker.params.focalFrac * sw,
              confidence: out.confidence,
              circle: this.lastCircle,
              state: out.state,
              time: t,
            }
          : null,
        t,
      );
      prof.end();
    }
    return out;
  }
}
