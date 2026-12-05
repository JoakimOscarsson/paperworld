/**
 * Hosts the 3D world on top of the camera view: a transparent WebGL canvas over the stage, a camera
 * matching the tracker's pinhole model, and the world's root placed at the card pose every frame.
 */
import * as THREE from 'three';
import { createWorld, setupRenderer, type World } from '../world';
import { poseFromHomography } from './pose';
import { PoseTracker } from './poseTracker';
import type { ContentTarget } from '../content';

/** Fold progress after which the world's aspect is frozen (the flap is still paper-coloured until then). */
const ASPECT_LOCK_AT = 0.3;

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
    this.warmUp();
  }

  /** Render the fully open world once off to the side so shaders (incl. shadows) compile now, not on first unfold. */
  private warmUp(): void {
    this.world.scrub(1);
    this.world.update(0);
    this.anchor.matrix.makeTranslation(0, 0, -3);
    this.renderer.render(this.scene, this.camera);
    this.renderer.clear();
    this.world.scrub(null);
    this.world.update(0);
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
        if (!this.haveAspect || this.world.progress < ASPECT_LOCK_AT) {
          if (!this.haveAspect) this.aspectSamples.length = 0;
          this.aspectSamples.push(pose.aspect);
          const sorted = [...this.aspectSamples].sort((a, b) => a - b);
          this.aspect = sorted[sorted.length >> 1];
          this.haveAspect = true;
          this.world.setAspect(this.aspect);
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
    // The drawing buffer follows the on-screen size so the 3D stays crisp, but never has more pixels than the
    // camera image under it (on a Retina screen a 1080p stage would otherwise be ~4 Mpx of shading).
    const cw = this.canvas.clientWidth, ch = this.canvas.clientHeight;
    const dpr = Math.min(devicePixelRatio, 2, Math.max(1, this.frameW / cw));
    if (cw && ch && (this.canvas.width !== Math.round(cw * dpr) || this.canvas.height !== Math.round(ch * dpr))) {
      this.renderer.setPixelRatio(dpr);
      this.renderer.setSize(cw, ch, false);
    }
    this.renderer.render(this.scene, this.camera);
  }
}
