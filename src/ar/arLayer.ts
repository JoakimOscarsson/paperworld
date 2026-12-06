/**
 * Hosts the 3D world on top of the camera view: a transparent WebGL canvas over the stage, a camera
 * matching the tracker's pinhole model, and the world's root placed at the card pose every frame.
 */
import * as THREE from 'three';
import { createWorld, setupRenderer, type World, type WorldState } from '../world';
import { poseFromHomography } from './pose';
import { PoseTracker } from './poseTracker';
import type { ContentTarget } from '../content';
import { NEW_SEASON_AFTER_S, MORNING } from '../away';

/** Fold progress after which the world's aspect is frozen (the flap is still paper-coloured until then). */
const ASPECT_LOCK_AT = 0.3;
/**
 * A new layout takes ~60-80 ms and throws the GPU buffers away, so the world is laid out anew only when the
 * card's aspect differs from the one it has by more than this (a different card, not a new estimate of the
 * same one), and only once a few estimates agree.
 */
const RELAYOUT_OVER = 0.025;
const RELAYOUT_SAMPLES = 5;
/**
 * The world's zoom is chosen once per card, as it is found, from how far away it is held, measured in card
 * heights: the card's height is the depth of the world that folds out of it, its width only how far the view
 * reaches to the sides. Two cards of the same height held as far away show the same land at the same size;
 * the wider one shows more of it to the sides. (A camera alone cannot tell a tall card far away from a short
 * one near: a card that really is taller counts as nearer.) From the pose, whose unit is the card's height,
 * so it depends neither on the camera's resolution nor its lens.
 *
 * Calibrated on the user's recordings of 2026-12-06 (two cards, aspect ~1.15 and ~1.4, at each of three
 * distances, measured over the frames before the unfold):
 *  - as close as can be (the card all but filling the picture): 1.24 and 1.47 → `ZOOM_NEAR`: `World.maxZoom`,
 *    the cabin as large as it can be and still whole
 *  - held as usual: 2.79 and 2.33 → `ZOOM_TYPICAL` (between them, by ratio): zoom 1, the world as it was
 *    before there were zoom levels
 *  - far away: 8.24 and ~5 → `ZOOM_FAR` or beyond: `World.minZoom`, three fifths of the landscape's width
 * Between, the zoom goes evenly with the distance's ratio (log-linear: each step by the same factor in
 * distance changes the zoom by the same factor). Outside the range the distance is clamped, not refused:
 * whatever card the tracker holds gets a world.
 */
export const ZOOM_NEAR = 1.5;
export const ZOOM_TYPICAL = 2.55;
export const ZOOM_FAR = 6.4;
/** The zoom at the usual distance: the world as it was before zoom levels. */
const TYPICAL_ZOOM = 1;
/**
 * Like `RELAYOUT_OVER`, for the zoom: the world is laid out anew only when the zoom for this card's distance
 * differs from the one it has by more than this, so the same card held about as far away keeps its world
 * untouched. The zoom changes about as distance^-1.2 beyond the usual distance and distance^-1.4 nearer, so
 * 18 % of zoom is ~13-15 % of distance.
 */
const RELAYOUT_ZOOM_OVER = 0.18;
/**
 * The pose of the first few frames after a card is found is still settling (it reads near), and the zoom is
 * steep in the distance: those frames' distances are left out, and the zoom waits for this many after them.
 */
const DISTANCE_SETTLE = 5;
const ZOOM_SAMPLES = 6;

/** The zoom for a card `distance` card heights away, in a world that allows `minZoom` .. `maxZoom`. */
export function zoomForDistance(distance: number, minZoom: number, maxZoom: number): number {
  const typical = Math.min(maxZoom, Math.max(minZoom, TYPICAL_ZOOM));
  const clamp01 = (t: number) => Math.min(1, Math.max(0, t));
  if (distance <= ZOOM_TYPICAL) return typical * Math.pow(maxZoom / typical, clamp01(Math.log(ZOOM_TYPICAL / distance) / Math.log(ZOOM_TYPICAL / ZOOM_NEAR)));
  return typical * Math.pow(minZoom / typical, clamp01(Math.log(distance / ZOOM_TYPICAL) / Math.log(ZOOM_FAR / ZOOM_TYPICAL)));
}

/**
 * A filled circle drawn in the rectangle places the cabin across the slab (World.setPan): where the circle is
 * across the rectangle, 0 (the left edge) .. 1 (the right), the cabin is across the window, so a circle on
 * the left leaves the land to the cabin's right in view and one on the right the land to its left. It is
 * read frame by frame while the card is taken in (circle.ts) and decided like the aspect and the zoom: once a
 * few frames are in, if this share of them at least found a circle, the median of where they found it is the
 * card's; if as many found none, the cabin is centred; without such agreement the world keeps the pan it
 * has, so a card that is hard to read does not flip the world back and forth.
 *
 * A circle cannot sit on the drawn line: one `CIRCLE_EDGE` of the rectangle's width from a side edge already
 * puts the cabin all the way at that side.
 */
const CIRCLE_AGREE = 0.6;
const CIRCLE_EDGE = 0.2;
/** The world's pan (-1 .. 1) for a circle at `at` across the rectangle. */
export const panForCircle = (at: number): number => Math.min(1, Math.max(-1, (0.5 - at) / (0.5 - CIRCLE_EDGE)));
/**
 * Like `RELAYOUT_ZOOM_OVER`, for the pan: the world is laid out anew only when the pan for this card's circle
 * differs from the one it has by more than this (of the pan's range of 2: 4.5 % of the rectangle's width in
 * where the circle is; the reading itself is steady to well under 1 %).
 */
const RELAYOUT_PAN_OVER = 0.15;

const median = (v: number[]): number => [...v].sort((a, b) => a - b)[v.length >> 1];
/**
 * The time the page was closed is lived through on load up to this long (the world's own limit, see
 * LIVE_UNSEEN_S in world/index.ts); away longer, only the clock and the year have gone on.
 */
const CATCH_UP_S = 60;

/**
 * Lets the page paint (the loading bar) between steps. A timeout, not an animation frame: a page loading in a
 * background tab gets no frames and would wait until it is shown.
 */
const breathe = () => new Promise<void>((r) => setTimeout(r, 0));

export class ArLayer {
  readonly canvas: HTMLCanvasElement;
  readonly world: World;
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera = new THREE.PerspectiveCamera(50, 4 / 3, 0.02, 200);
  private anchor = new THREE.Group();
  private lastTime: number | null = null;
  private haveAspect = false;
  private aspectSamples: number[] = [];
  /** The card's distance from the camera in card heights, frame by frame while it is being measured. */
  private distanceSamples: number[] = [];
  /** Dev readout: the card's measured distance (card heights) and the zoom that is for; null before any card. */
  zoomInfo: { distance: number; zoom: number } | null = null;
  /** The circle readings of the frames while the card is being measured: where it was found, and how often not. */
  private circleAt: number[] = [];
  private circleNone = 0;
  /** Dev readout: how many of those frames found a circle and how many none, where (their median; null without one) and how sure the last reading was. */
  circleInfo: { found: number; none: number; at: number | null; confidence: number } = { found: 0, none: 0, at: null, confidence: 0 };

  /** Whether a card is being measured now (or none is held): its aspect, distance and arrow are still open. */
  get measuring(): boolean {
    return !this.haveAspect || this.world.progress < ASPECT_LOCK_AT;
  }
  private aspect = 1.4;
  private hasPose = false;
  /** A new layout under way (World.layoutSteps). */
  private relayout: Iterator<void> | null = null;
  private orient = new THREE.Quaternion();
  /** Width of the camera image, px: the 3D is never rendered with more pixels than it. */
  private frameW = 1920;
  private rot = new THREE.Matrix4();
  private corners: number[] = new Array(8).fill(0);
  /** Fits the pose to the tracked corners frame by frame, steadily (see poseTracker.ts). */
  readonly poseTracker = new PoseTracker();
  /** What happened on the last frame, for the debug recorder. */
  lastDebug: Record<string, unknown> | null = null;

  constructor(stage: HTMLElement) {
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'ar-layer';
    this.canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none';
    stage.appendChild(this.canvas);
    this.renderer = new THREE.WebGLRenderer({ canvas: this.canvas, alpha: true, antialias: true, stencil: true });
    this.renderer.setClearColor(0x000000, 0);
    setupRenderer(this.renderer);
    this.anchor.matrixAutoUpdate = false;
    this.scene.add(this.anchor);
    this.world = createWorld();
    this.anchor.add(this.world.root);
  }

  /**
   * Gets everything ready before the first rectangle, so finding it costs no more than any other frame:
   * puts back a saved world (laid out for that card's aspect), lives through the time it was away (which also
   * warms up the code), compiles every shader in parallel where the GPU allows (KHR_parallel_shader_compile)
   * and renders the open world once off to the side to upload the geometry, textures and shadow maps.
   * `report` gets 0..1 as it goes; the page can paint between steps.
   */
  async prepare(state: WorldState | null, report: (f: number) => void = () => {}, hoursPerSecond = 0): Promise<{ newSeason: boolean; fresh: boolean }> {
    const W = this.world;
    let newSeason = false;
    const awayS = state ? Math.max(0, (Date.now() - state.saved) / 1000) : 0;
    if (state) {
      try {
        W.loadState(state);
        // away a while, the clock (when it runs by itself) and the year have gone on by that time; away long,
        // it is the morning of the next season's first day (spring, summer, autumn, winter)
        newSeason = awayS > NEW_SEASON_AFTER_S;
        if (newSeason) {
          W.startNextSeason(state.season);
          W.setTimeOfDay(W.morning(MORNING));
        } else if (hoursPerSecond > 0 && state.hours !== undefined) {
          W.setTimeOfDay(state.hours);
          W.passTime(awayS * hoursPerSecond);
        }
      } catch (e) {
        console.warn('saved world not restored', e);
      }
    } else {
      // a brand-new world: its own weather, starting on a clear morning a little after sunrise
      W.beginFresh(MORNING);
    }
    report(0.15);
    await breathe();
    // the time it was away, lived through at 30 steps a second, a slice at a time; away longer than that,
    // they are at home again (loadState) and a couple of seconds warm the code up
    const away = awayS > CATCH_UP_S ? 2 : Math.max(2, awayS);
    const steps = Math.round(away * 30);
    for (let i = 0; i < steps; ) {
      const t0 = performance.now();
      while (i < steps && performance.now() - t0 < 30) (W.update(1 / 30), i++);
      report(0.15 + 0.45 * (i / steps));
      await breathe();
    }
    // the drawing buffer at its size now (resizing it on the first frame costs a frame); the camera image is
    // likely the stage's width
    this.frameW = this.canvas.clientWidth || this.frameW;
    this.fit();
    // the open world, off to the side: every material it can show, compiled now
    W.scrub(1);
    W.update(0);
    this.anchor.matrix.makeTranslation(0, 0, -3);
    this.anchor.matrixWorldNeedsUpdate = true;
    await this.renderer.compileAsync(this.scene, this.camera);
    report(0.85);
    await breathe();
    this.renderer.render(this.scene, this.camera);
    // …and the graphics card through with it, behind the loading screen: still busy with these uploads when
    // the screen lifts, it holds up the camera image's read-back for a quarter of a second
    await this.gpuDone();
    this.renderer.clear();
    W.scrub(null);
    W.update(0);
    report(1);
    return { newSeason, fresh: !state };
  }

  /** Resolves when the graphics card has done all it was given so far (or after two seconds). */
  private async gpuDone(): Promise<void> {
    const gl = this.renderer.getContext() as WebGL2RenderingContext;
    const sync = gl.fenceSync?.(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    if (!sync) return;
    gl.flush();
    for (let i = 0; i < 200; i++) {
      // (the fence's state only changes between tasks)
      await new Promise((r) => setTimeout(r, 10));
      if (gl.clientWaitSync(sync, 0, 0) !== gl.TIMEOUT_EXPIRED) break;
    }
    gl.deleteSync(sync);
  }

  /**
   * Call once per processed frame. `target` is null while nothing is tracked; the world then folds
   * back into the last known pose.
   */
  update(target: ContentTarget | null, time: number): void {
    const dt = this.lastTime === null ? 0 : Math.min(0.1, Math.max(0, (time - this.lastTime) / 1000));
    this.lastTime = time;

    if (target) {
      const pose = poseFromHomography(target.homography, target.width, target.height, target.focal);
      if (pose) {
        // The aspect is a property of the drawn rectangle, but each single estimate is skewed by the viewing
        // angle. Average the estimates while the world is still a flat paper flap, then hold it: a relayout
        // later would make things at the edges vanish and reappear.
        // The median, since an occasional bad frame gives a wildly wrong estimate.
        // The same card again (the usual case) keeps its layout and everything going on in it.
        const measuring = !this.haveAspect || this.world.progress < ASPECT_LOCK_AT;
        if (measuring) {
          if (!this.haveAspect) (this.aspectSamples.length = 0), (this.distanceSamples.length = 0), (this.circleAt.length = 0), (this.circleNone = 0);
          this.aspectSamples.push(pose.aspect);
          this.haveAspect = true;
          this.aspect = this.world.aspect;
        }
        // the decomposition above only measures the aspect; the pose itself is fitted to the corners
        target.corners.forEach((c, k) => {
          this.corners[2 * k] = c.x;
          this.corners[2 * k + 1] = c.y;
        });
        const fit = this.poseTracker.update(this.corners, this.aspect, target.width, target.height, target.focal, target.homography);
        this.anchor.matrix.fromArray(fit?.matrix ?? pose.matrix);
        if (measuring) {
          // The zoom is chosen in the same breath, from how far away the card is held: the pose's distance, in
          // card heights (the pose's unit). Also a median over these first frames, also held from then on:
          // the world never zooms while it is open.
          const e = this.anchor.matrix.elements;
          const a = median(this.aspectSamples);
          const d = Math.hypot(e[12], e[13], e[14]);
          if (d > 0 && Number.isFinite(d) && this.aspectSamples.length > DISTANCE_SETTLE) this.distanceSamples.push(d);
          const have = this.world.aspect, haveZoom = this.world.zoom;
          const enough = this.aspectSamples.length >= RELAYOUT_SAMPLES;
          // one layout for all that is new about this card (its aspect, distance and circle), once the
          // distance has its frames, or the flap is two thirds through its paper-coloured time (a slow camera)
          const settled = this.distanceSamples.length >= ZOOM_SAMPLES || this.world.progress > 0.2;
          // a different card, not a new estimate of the same one
          const aspect = !(have > 0) || (enough && Math.abs(a / have - 1) > RELAYOUT_OVER) ? a : have;
          let zoom = haveZoom;
          if (this.distanceSamples.length) {
            const distance = median(this.distanceSamples);
            const wanted = zoomForDistance(distance, this.world.minZoom(aspect), this.world.maxZoom(aspect));
            // …or the same card held nearer or farther than the world was laid out for
            if (settled && Math.abs(wanted / haveZoom - 1) > RELAYOUT_ZOOM_OVER) zoom = wanted;
            this.zoomInfo = { distance, zoom: wanted };
          }
          // …or with its circle somewhere else (or gone, or new): what most of these frames agree on
          const havePan = this.world.pan;
          let pan = havePan;
          const circle = target.circle;
          if (circle) {
            if (circle.found) this.circleAt.push(circle.at);
            else this.circleNone++;
            this.circleInfo.confidence = circle.confidence;
          }
          const found = this.circleAt.length, cast = found + this.circleNone;
          const at = found >= CIRCLE_AGREE * cast && found > 0 ? median(this.circleAt) : null;
          if (cast >= RELAYOUT_SAMPLES) {
            const wantedPan = at !== null ? panForCircle(at) : this.circleNone >= CIRCLE_AGREE * cast ? 0 : havePan;
            if (Math.abs(wantedPan - havePan) > RELAYOUT_PAN_OVER) pan = wantedPan;
          }
          this.circleInfo.found = found;
          this.circleInfo.none = this.circleNone;
          this.circleInfo.at = at;
          if (!this.relayout && (settled || !(have > 0)) && (aspect !== have || zoom !== haveZoom || pan !== havePan)) this.relayout = this.world.layoutSteps(aspect, zoom, pan);
        }
        this.lastDebug = {
          decomposed: { matrix: pose.matrix, aspect: pose.aspect },
          fit: fit ? { matrix: fit.matrix, error: fit.error } : null,
          solver: this.poseTracker.last ? { ...this.poseTracker.last } : null,
          aspect: this.aspect,
          aspectSamples: this.aspectSamples.length,
          distance: this.zoomInfo?.distance ?? null,
          zoom: this.world.zoom,
          circle: target.circle ?? null,
          circleVotes: { found: this.circleAt.length, none: this.circleNone, at: this.circleInfo.at },
          pan: this.world.pan,
          aspectLocked: this.world.progress >= ASPECT_LOCK_AT,
          progress: this.world.progress,
          camera: { fov: this.camera.fov, aspect: this.camera.aspect },
        };
        // real world = the camera's frame (camera assumed level); the world wants camera → card
        this.orient.setFromRotationMatrix(this.rot.extractRotation(this.anchor.matrix)).invert();
        this.world.setOrientation(this.orient);
        if (target.paperColor) this.world.setPaperColor(target.paperColor);
        this.anchor.matrixWorldNeedsUpdate = true;
        this.hasPose = true;
        this.setCamera(target.width, target.height, target.focal);
      }
    }
    if (!target) {
      this.poseTracker.reset();
      this.lastDebug = { progress: this.world.progress, lost: true };
    }
    // a new layout, a step a frame (the flap is still paper-coloured while it settles)
    if (this.relayout && this.relayout.next().done) this.relayout = null;
    this.world.setOpen(!!target && this.hasPose);
    if (!target && this.world.progress === 0) this.haveAspect = false;
    this.world.update(dt);
    this.render();
  }

  setVisible(v: boolean): void {
    this.canvas.hidden = !v;
    if (!v) {
      this.world.setOpen(false);
      this.world.scrub(null);
    }
  }

  private setCamera(w: number, h: number, f: number): void {
    this.frameW = w;
    const fov = THREE.MathUtils.radToDeg(2 * Math.atan(h / 2 / f));
    if (this.camera.fov !== fov || this.camera.aspect !== w / h) {
      this.camera.fov = fov;
      this.camera.aspect = w / h;
      this.camera.updateProjectionMatrix();
    }
  }

  private render(): void {
    if (this.world.progress === 0) {
      if (this.canvas.dataset.empty !== '1') {
        this.renderer.clear();
        this.canvas.dataset.empty = '1';
      }
      return;
    }
    this.canvas.dataset.empty = '0';
    this.fit();
    this.renderer.render(this.scene, this.camera);
  }

  /**
   * The drawing buffer follows the on-screen size so the 3D stays crisp, but never has more pixels than the
   * camera image under it (on a Retina screen a 1080p stage would otherwise be ~4 Mpx of shading).
   */
  private fit(): void {
    const cw = this.canvas.clientWidth, ch = this.canvas.clientHeight;
    const dpr = Math.min(devicePixelRatio, 2, Math.max(1, this.frameW / cw));
    if (cw && ch && (this.canvas.width !== Math.round(cw * dpr) || this.canvas.height !== Math.round(ch * dpr))) {
      this.renderer.setPixelRatio(dpr);
      this.renderer.setSize(cw, ch, false);
    }
  }
}
