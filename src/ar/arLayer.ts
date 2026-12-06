/**
 * Hosts the 3D world on top of the camera view: a transparent WebGL canvas over the stage, a camera
 * matching the tracker's pinhole model, and the world's root placed at the card pose every frame.
 */
import * as THREE from 'three';
import { createWorld, setupRenderer, type World, type WorldState } from '../world';
import { poseFromHomography } from './pose';
import { PoseTracker } from './poseTracker';
import type { ContentTarget } from '../content';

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
 * The time the page was closed is lived through on load up to this long (the world's own limit, see
 * LIVE_UNSEEN_S in world/index.ts); away longer, only the clock and the year have gone on.
 */
const CATCH_UP_S = 60;
/** Closed longer than this, the world opens at the start of the next season. */
const NEW_SEASON_AFTER_S = 300;
/** …in the morning, at this hour. */
const MORNING = 8;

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
    this.renderer = new THREE.WebGLRenderer({ canvas: this.canvas, alpha: true, antialias: true });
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
  async prepare(state: WorldState | null, report: (f: number) => void = () => {}, hoursPerSecond = 0): Promise<{ newSeason: boolean }> {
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
          W.setTimeOfDay(MORNING);
          W.setSeason(((Math.floor(state.season * 4) + 1) / 4) % 1);
        } else if (hoursPerSecond > 0 && state.hours !== undefined) {
          W.setTimeOfDay(state.hours);
          W.passTime(awayS * hoursPerSecond);
        }
      } catch (e) {
        console.warn('saved world not restored', e);
      }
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
    this.renderer.clear();
    W.scrub(null);
    W.update(0);
    report(1);
    return { newSeason };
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
        if (!this.haveAspect || this.world.progress < ASPECT_LOCK_AT) {
          if (!this.haveAspect) this.aspectSamples.length = 0;
          this.aspectSamples.push(pose.aspect);
          const sorted = [...this.aspectSamples].sort((a, b) => a - b);
          const median = sorted[sorted.length >> 1];
          this.haveAspect = true;
          const have = this.world.aspect;
          if (!this.relayout && (!(have > 0) || (this.aspectSamples.length >= RELAYOUT_SAMPLES && Math.abs(median / have - 1) > RELAYOUT_OVER)))
            this.relayout = this.world.layoutSteps(median);
          this.aspect = this.world.aspect;
        }
        // the decomposition above only measures the aspect; the pose itself is fitted to the corners
        target.corners.forEach((c, k) => {
          this.corners[2 * k] = c.x;
          this.corners[2 * k + 1] = c.y;
        });
        const fit = this.poseTracker.update(this.corners, this.aspect, target.width, target.height, target.focal, target.homography);
        this.anchor.matrix.fromArray(fit?.matrix ?? pose.matrix);
        this.lastDebug = {
          decomposed: { matrix: pose.matrix, aspect: pose.aspect },
          fit: fit ? { matrix: fit.matrix, error: fit.error } : null,
          solver: this.poseTracker.last ? { ...this.poseTracker.last } : null,
          aspect: this.aspect,
          aspectSamples: this.aspectSamples.length,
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
