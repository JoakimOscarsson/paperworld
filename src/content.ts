import type { Pt } from './geometry';
import type { TrackState } from './tracker';
import type { ArLayer } from './ar/arLayer';
import type { WorldState } from './world';
import { LIVE_UNSEEN_S, NEW_SEASON_AFTER_S, MORNING } from './away';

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
  /**
   * This frame's reading of a filled circle drawn in the rectangle (circle.ts): whether one was found, where
   * across the rectangle (0 the left edge .. 1 the right) and how sure; null or absent when it was not read
   * (it is only wanted while `ContentHost.wantsCircle`).
   */
  circle?: { found: boolean; at: number; confidence: number } | null;
  state: TrackState;
  /** ms, same clock as performance.now(). */
  time: number;
}

/** Where the world is kept between visits, and how often it is saved. */
const STATE_KEY = 'rt-world-state';
const SAVE_EVERY_MS = 15000;


/** A full day-night cycle takes this many seconds when the cycle runs (a year is 16 days: about an hour). */
const DAY_S = 240;
const DAY_HOURS_PER_S = 24 / DAY_S;
/**
 * Winding the clock with the arrow keys (while the world is open): hours a second, at first and once held
 * for a couple of seconds.
 */
const WIND_HOURS_PER_S = [1.2, 5];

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
  /** The clock runs by itself (production; the dev bar can stop it). */
  private cycle = true;
  /** The world makes its own weather (production; the dev bar can take it over). */
  private autoWeather = true;
  /** The land beyond the paper (a setting). */
  private farLand = true;
  /** Winding the clock: -1 back, 1 on, 0 not; and for how long (s). */
  private winding = 0;
  private windingFor = 0;
  private lastTime: number | null = null;
  /** Called with the new time of day while the day cycle runs, so a slider can follow it. */
  onTimeOfDay: ((hours: number) => void) | null = null;
  /** Called now and then with the world's own weather while it makes it, so sliders can follow it. */
  onWeather: ((w: { wind: number; windDir: number; clouds: number; rain: number }) => void) | null = null;
  private weatherShownAt = -1e9;

  constructor(private stage: HTMLElement) {}

  /** Call once per processed frame; `target` is null while nothing is tracked. */
  update(target: ContentTarget | null, time: number): void {
    // real time since the last frame: long after a hidden tab (the frames stop), when the clock and the year
    // still go on but the rest of the world stood still
    const gap = this.lastTime === null ? 0 : Math.max(0, (time - this.lastTime) / 1000);
    this.lastTime = time;
    const W = this.layer?.world;
    // folded away: since when, and at what time of year
    if (W) {
      if (W.progress > 0) this.foldedAt = null;
      else if (this.foldedAt === null) (this.foldedAt = time), (this.foldedSeason = W.season);
    }
    let jumped = false;
    if (W && gap > NEW_SEASON_AFTER_S) {
      // a hidden tab, long: the morning of the next season
      this.newSeason(W.season);
      jumped = true;
    } else if (W && target && this.foldedAt !== null && (time - this.foldedAt) / 1000 > NEW_SEASON_AFTER_S) {
      // the card back after a long time folded away: the same, before it unfolds
      this.newSeason(this.foldedSeason);
      jumped = true;
    } else if (W && gap > LIVE_UNSEEN_S) W.settle();
    if (this.cycle && gap > 0 && !jumped) {
      const h = gap * DAY_HOURS_PER_S;
      // a big jump: the world moves the clock and the season on together
      if (W && h > 6) {
        W.passTime(h);
        this.hours = W.timeOfDay;
      } else this.hours = (this.hours + h) % 24;
      this.onTimeOfDay?.(this.hours);
    }
    // the arrow keys wind the clock on or back, faster the longer they are held; only with the world open
    if (this.winding && W && W.progress >= 0.97 && !jumped) {
      // (a stall is not held time)
      const dt = Math.min(gap, 0.25);
      this.windingFor += dt;
      const k = Math.min(1, this.windingFor / 2);
      const rate = WIND_HOURS_PER_S[0] + (WIND_HOURS_PER_S[1] - WIND_HOURS_PER_S[0]) * k * k;
      this.hours = (((this.hours + this.winding * rate * dt) % 24) + 24) % 24;
      this.onTimeOfDay?.(this.hours);
    }
    if (!this.layer) {
      this.load();
      return;
    }
    const world = this.layer.world;
    world.setTimeOfDay(this.hours);
    if (world.autoWeather !== this.autoWeather) world.setAutoWeather(this.autoWeather);
    if (world.farLand !== this.farLand) world.setFarLand(this.farLand);
    if (!this.autoWeather) {
      world.setWind(this.wind);
      if (world.windDirection !== this.windDir) world.setWindDirection(this.windDir);
      world.setRain(this.rain);
      world.setClouds(this.clouds);
    } else if (this.onWeather && time - this.weatherShownAt > 250) {
      this.weatherShownAt = time;
      this.onWeather({ wind: world.windStrength, windDir: world.windDirection, clouds: world.cloudCover, rain: world.rainAmount });
    }
    this.layer.update(target, time);
  }

  /** When the world was folded away (ms, the frames' clock) and the time of year then; null while open. */
  private foldedAt: number | null = null;
  private foldedSeason = 0;

  /** After a long time away: everyone at home, the fire out, the morning of the next season's first day. */
  private newSeason(from: number): void {
    const W = this.layer!.world;
    W.settle();
    W.startNextSeason(from);
    this.foldedAt = null;
    this.hours = W.morning(MORNING);
    W.setTimeOfDay(this.hours);
    this.onTimeOfDay?.(this.hours);
  }

  /**
   * Winds the clock while the world is open: -1 back, 1 on (faster the longer it is held), 0 stops. The
   * time of year and the weather go with it.
   */
  windClock(dir: -1 | 0 | 1): void {
    if (dir !== this.winding) this.windingFor = 0;
    this.winding = dir;
  }

  /** The world makes its own weather (on), or the setters below set it (off: dev). */
  setAutoWeather(on: boolean): void {
    this.autoWeather = on;
  }

  /** The land beyond the paper, seen through the frame: on, or off (the plain paper, and none of its cost). */
  setFarLand(on: boolean): void {
    this.farLand = on;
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

  /** Dev readout: the card's distance (card heights) as measured when it was found, the zoom for that, the zoom the world has, and the circle read in the rectangle with the pan the world has (see arLayer.ts). */
  get zoomInfo(): { distance: number; wanted: number; zoom: number; min: number; max: number; circle: { found: number; none: number; at: number | null; confidence: number }; pan: number } | null {
    const L = this.layer, z = L?.zoomInfo;
    return L && z ? { distance: z.distance, wanted: z.zoom, zoom: L.world.zoom, min: L.world.minZoom(), max: L.world.maxZoom(), circle: { ...L.circleInfo }, pan: L.world.pan } : null;
  }

  /** Whether a card is being taken in (found, the world not yet unfolding): the frames whose circle reading is wanted. */
  get wantsCircle(): boolean {
    return this.visible && (this.layer?.measuring ?? false);
  }

  private loaded: Promise<void> | null = null;

  /**
   * Loads the AR layer and the world and gets them ready (a saved world put back and caught up, shaders
   * compiled, buffers uploaded) before the first rectangle. `report` gets 0..1 as it goes.
   */
  preload(report: (f: number) => void = () => {}): Promise<void> {
    if (this.loaded) return this.loaded;
    this.loading = true;
    this.loaded = (async () => {
      report(0.02);
      const { ArLayer } = await import('./ar/arLayer');
      report(0.1);
      await new Promise((r) => setTimeout(r, 0));
      const layer = new ArLayer(this.stage);
      report(0.2);
      const state = this.readState();
      layer.world.setAutoWeather(this.autoWeather);
      const { newSeason, fresh } = await layer.prepare(state, (f) => report(0.2 + 0.8 * f), this.cycle ? DAY_HOURS_PER_S : 0);
      // with the day cycle on, the clock carries on from where it was (plus the time away); after a long time
      // away, or in a brand-new world, it is morning, with the cycle or without
      if (newSeason || fresh || (this.cycle && state?.hours !== undefined)) {
        this.hours = layer.world.timeOfDay;
        this.onTimeOfDay?.(this.hours);
      }
      layer.world.setTimeOfDay(this.hours);
      layer.setVisible(this.visible);
      this.layer = layer;
      // kept between visits: now and then, and when the page goes away
      setInterval(() => this.saveState(), SAVE_EVERY_MS);
      addEventListener('pagehide', () => this.saveState());
      document.addEventListener('visibilitychange', () => document.visibilityState === 'hidden' && this.saveState());
    })();
    return this.loaded;
  }

  private readState(): WorldState | null {
    try {
      return JSON.parse(localStorage.getItem(STATE_KEY) ?? 'null');
    } catch {
      return null;
    }
  }

  /** Keeps the world as it is now (localStorage), to carry on from on the next visit. */
  saveState(): void {
    if (!this.layer) return;
    try {
      localStorage.setItem(STATE_KEY, JSON.stringify(this.layer.world.saveState()));
    } catch {
      /* full or blocked: the next visit starts afresh */
    }
  }

  /** Dev: forget the saved world and start a fresh one (reloads the page). */
  resetWorld(): void {
    // (saving is off from here: the page-hide save sees no layer)
    this.layer = null;
    try {
      localStorage.removeItem(STATE_KEY);
    } catch {
      /* ignore */
    }
    location.reload();
  }

  private load(): void {
    if (this.loading) return;
    void this.preload();
  }
}
