import type { Pt } from './geometry';
import type { TrackState } from './tracker';
import type { ArLayer } from './ar/arLayer';

export { homographyToCssMatrix3d } from './geometry';

/** Everything content needs to attach itself to the tracked rectangle. */
export interface ContentTarget {
  /** Corners in overlay-canvas px: model corners (0,0),(1,0),(1,1),(0,1) — TL,TR,BR,BL as first acquired. */
  corners: Pt[];
  /**
   * 3×3 row-major homography mapping the unit square (u,v ∈ [0,1]) onto the rectangle in
   * overlay-canvas px. Use `homographyToCssMatrix3d(H, w, h)` to pin a DOM element onto it.
   */
  homography: Float64Array;
  /** Overlay-canvas size in px (the image the homography lives in). */
  width: number;
  height: number;
  /** Assumed camera focal length in overlay px (principal point at the image centre). */
  focal: number;
  confidence: number;
  /** Colour of the paper inside the rectangle as seen in the video (sRGB, 0..1), if sampled. */
  paperColor?: [number, number, number] | null;
  state: TrackState;
  /** ms, same clock as performance.now(). */
  time: number;
}

/** A full day-night cycle takes this many seconds when the cycle runs. */
const DAY_S = 90;
const DAY_HOURS_PER_S = 24 / DAY_S;

/**
 * Glue between the tracking app and the 3D world (src/world). The AR layer and Three.js are loaded
 * on first use, so the tracker starts without waiting for them.
 */
export class ContentHost {
  private layer: ArLayer | null = null;
  private loading = false;
  private visible = true;
  private hours = 14;
  private wind = 0.3;
  private windDir = 20;
  private rain = 0;
  private clouds = 0.3;
  private cycle = false;
  private lastTime: number | null = null;
  /** Called with the new time of day while the day cycle runs, so a slider can follow it. */
  onTimeOfDay: ((hours: number) => void) | null = null;

  constructor(private stage: HTMLElement) {}

  /** Call once per processed frame; `target` is null while nothing is tracked. */
  update(target: ContentTarget | null, time: number): void {
    const dt = this.lastTime === null ? 0 : Math.min(0.1, Math.max(0, (time - this.lastTime) / 1000));
    this.lastTime = time;
    if (this.cycle && dt > 0) {
      this.hours = (this.hours + dt * DAY_HOURS_PER_S) % 24;
      this.onTimeOfDay?.(this.hours);
    }
    if (!this.layer) {
      this.load();
      return;
    }
    this.layer.world.setTimeOfDay(this.hours);
    this.layer.world.setWind(this.wind);
    if (this.layer.world.windDirection !== this.windDir) this.layer.world.setWindDirection(this.windDir);
    this.layer.world.setRain(this.rain);
    this.layer.world.setClouds(this.clouds);
    this.layer.update(target, time);
  }

  /** Fair-weather cloud cover, 0..1. */
  setClouds(cover: number): void {
    this.clouds = cover;
  }

  /** Rain, 0 (dry) .. 1 (a downpour). */
  setRain(amount: number): void {
    this.rain = amount;
  }

  /** Wind, 0 (still) .. 1 (a stiff breeze). */
  setWind(strength: number): void {
    this.wind = strength;
  }

  /** Wind direction, degrees (0: to the viewer's right, 90: towards the viewer). */
  setWindDirection(deg: number): void {
    this.windDir = deg;
  }

  /** Time of day in hours (0..24); with `cycle` the day runs on by itself, a full day in DAY_S seconds. */
  setTimeOfDay(hours: number, cycle = this.cycle): void {
    this.hours = hours;
    this.cycle = cycle;
  }

  setVisible(v: boolean): void {
    this.visible = v;
    this.layer?.setVisible(v);
  }

  /** The AR layer's record of the last frame (pose estimates, solver decisions), for the debug recorder. */
  get debug(): Record<string, unknown> | null {
    return this.layer?.lastDebug ?? null;
  }

  /** The AR layer's canvas, once loaded (the debug recorder composites it into its view video). */
  get canvas(): HTMLCanvasElement | null {
    return this.layer?.canvas ?? null;
  }

  /** The world, for poking at from the console (`__rt.content.world`). */
  get world() {
    return this.layer?.world ?? null;
  }

  private load(): void {
    if (this.loading) return;
    this.loading = true;
    import('./ar/arLayer').then(({ ArLayer }) => {
      this.layer = new ArLayer(this.stage);
      this.layer.setVisible(this.visible);
    });
  }
}
