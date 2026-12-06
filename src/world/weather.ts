/**
 * The weather by itself: cloud cover, rain, the wind's strength and direction, all drifting smoothly over
 * the days, with what each time of year is like.
 *
 * It is a function of the world's own time (hours since it began, seasons.ts) and a seed drawn when the world
 * is new: so every world has its own weather, and winding the clock back brings back the weather it had. Each
 * quantity is smooth noise (a few octaves of interpolated random values) around the season's mean:
 *
 * - cover: clear and fair in summer, cloudiest in late autumn; on summer afternoons fair-weather cumulus
 *   builds up and dies away in the evening
 * - rain: only under a fair amount of cloud (in summer under less: showers from single big clouds), wettest
 *   in autumn, showery in spring. Cold enough, it falls as snow (the world decides, from the season's cold)
 * - early winter always brings one snowfall: a stretch of heavy cloud and snow somewhere in it, every year
 * - wind: strongest in autumn (gales with the rain), lightest in summer, calmer at night; its direction
 *   wanders all the way round over the days with no side preferred
 * - a new world starts in fair weather: clear for its first hours, then the weather takes over
 */
import { DAYS_PER_YEAR } from './season';

/** Keyframes, one per half-season (at its middle), as in season.ts. */
type K8 = [number, number, number, number, number, number, number, number];
const KEYS = {
  //            e.spring l.spring e.summer l.summer e.autumn l.autumn e.winter l.winter
  cover: [0.45, 0.38, 0.18, 0.24, 0.45, 0.66, 0.52, 0.42] as K8,
  coverSwing: [0.42, 0.42, 0.34, 0.38, 0.42, 0.36, 0.42, 0.42] as K8,
  /** how ready the clouds are to rain (a bias on the rain noise) */
  wet: [0.1, 0.05, -0.12, -0.05, 0.08, 0.2, 0.05, 0.0] as K8,
  /** the cover from which it can rain at all: lower in summer (showers out of a few big clouds) */
  rainFrom: [0.45, 0.4, 0.28, 0.3, 0.45, 0.5, 0.5, 0.5] as K8,
  /** summer afternoons' cumulus */
  afternoon: [0.05, 0.12, 0.22, 0.2, 0.08, 0, 0, 0] as K8,
  wind: [0.3, 0.26, 0.2, 0.22, 0.38, 0.45, 0.32, 0.3] as K8,
  windSwing: [0.2, 0.18, 0.14, 0.16, 0.3, 0.34, 0.22, 0.2] as K8,
};

/** Hours in a year. */
const YEAR_H = 24 * DAYS_PER_YEAR;
/** The guaranteed early-winter snowfall: its full strength (hours) and the ramps either side. */
const SNOWFALL_H = 9, SNOWFALL_RAMP_H = 4;
/** A new world's fair start: clear for this many hours, then the weather comes in over the next. */
const FAIR_H = 3, FAIR_BLEND_H = 5;

export interface WeatherState {
  seed: number;
  /** Until when (world hours) a new world's fair weather holds. */
  fairUntil: number | null;
}

export interface WeatherNow {
  /** cloud cover 0..1 (World.setClouds) */
  cover: number;
  /** rain 0..1 (World.setRain): how rainy those clouds are */
  rain: number;
  /** wind strength 0..1 */
  wind: number;
  /** where the wind blows to, degrees (0: to the viewer's right, 90: towards the viewer) */
  heading: number;
}

const smooth = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};
const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
const ease = (t: number) => t * t * (3 - 2 * t);

function key(k: K8, t: number): number {
  const x = t * 8 - 0.5;
  const i0 = ((Math.floor(x) % 8) + 8) % 8, i1 = (i0 + 1) % 8;
  return k[i0] + (k[i1] - k[i0]) * ease(x - Math.floor(x));
}

export class Weather {
  seed = 0;
  fairUntil: number | null = null;

  constructor() {
    this.reseed();
  }

  /** A new world's weather: its own pattern. */
  reseed(): void {
    this.seed = (Math.random() * 0xffffffff) >>> 0;
    this.fairUntil = null;
  }

  /** Fair weather from world hour `now` for a few hours (a new world's first morning). */
  fairFrom(now: number): void {
    this.fairUntil = now + FAIR_H;
  }

  saveState(): WeatherState {
    return { seed: this.seed, fairUntil: this.fairUntil };
  }

  loadState(s: WeatherState | undefined): void {
    if (!s || !Number.isFinite(s.seed)) return;
    this.seed = s.seed >>> 0;
    this.fairUntil = s.fairUntil ?? null;
  }

  /** A random value -1..1 for whole number `i` of channel `ch`. */
  private hash(i: number, ch: number): number {
    let h = Math.imul(i | 0, 0x27d4eb2d) ^ Math.imul(ch + 1, 0x165667b1) ^ this.seed;
    h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
    h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
    h ^= h >>> 16;
    return ((h >>> 0) / 0xffffffff) * 2 - 1;
  }

  /** Smooth noise -1..1 (values at whole numbers, eased in between, C2), channel `ch`. */
  private noise(x: number, ch: number): number {
    const i = Math.floor(x), f = x - i;
    const k = f * f * f * (f * (f * 6 - 15) + 10);
    return this.hash(i, ch) * (1 - k) + this.hash(i + 1, ch) * k;
  }

  /**
   * The weather at world hour `h` (hours since the world began) when the clock shows `hourOfDay`; `out` is
   * filled and returned.
   */
  at(h: number, hourOfDay: number, out: WeatherNow = { cover: 0, rain: 0, wind: 0, heading: 0 }): WeatherNow {
    const t = (((h / YEAR_H) % 1) + 1) % 1;
    const n = (x: number, ch: number) => this.noise(x, ch);
    // cloud cover: weather systems over a day or two, and changes within the day
    const swing = 0.8 * n(h / 11, 1) + 0.35 * n(h / 3.2, 2);
    const afternoon = key(KEYS.afternoon, t) * smooth(10, 14, hourOfDay) * (1 - smooth(17, 21, hourOfDay));
    let cover = clamp01(key(KEYS.cover, t) + key(KEYS.coverSwing, t) * swing + afternoon);
    // rain: from clouds enough of them, more or less ready to rain
    const from = key(KEYS.rainFrom, t);
    let rain = clamp01((0.55 * n(h / 6, 3) + 0.25 * n(h / 1.7, 4) + key(KEYS.wet, t)) * 1.6) * smooth(from, from + 0.3, cover);
    // early winter's snowfall: somewhere in the middle of it, every year
    const year = Math.floor(h / YEAR_H);
    for (const y of [year - 1, year]) {
      const at = (y + 0.75 + 0.125 * (0.2 + 0.6 * (0.5 + 0.5 * this.hash(y, 9)))) * YEAR_H;
      const d = Math.abs(h - at);
      const k = 1 - smooth(SNOWFALL_H / 2, SNOWFALL_H / 2 + SNOWFALL_RAMP_H, d);
      if (k > 0) {
        cover = Math.max(cover, 0.92 * k);
        rain = Math.max(rain, 0.62 * smooth(0.2, 0.8, k));
      }
    }
    // wind: autumn's gales come with the rain; calmer at night
    const night = 1 - smooth(6, 9, hourOfDay) * (1 - smooth(19, 23, hourOfDay));
    let wind = key(KEYS.wind, t) + key(KEYS.windSwing, t) * (0.8 * n(h / 7, 5) + 0.35 * n(h / 2.1, 6)) + 0.3 * rain * cover;
    wind = clamp01(wind * (1 - 0.25 * night));
    // the direction: all the way round and back over the days, from where this world's wind began
    const heading = 360 * (0.5 + 0.5 * this.hash(0, 7)) + 360 * (1.7 * n(h / 26, 8) + 0.35 * n(h / 7, 10));
    // a new world's first morning: fair
    if (this.fairUntil !== null) {
      const k = smooth(this.fairUntil, this.fairUntil + FAIR_BLEND_H, h);
      if (h > this.fairUntil + FAIR_BLEND_H) this.fairUntil = null;
      cover = 0.06 + (cover - 0.06) * k;
      rain *= k;
      wind = 0.2 + (wind - 0.2) * k;
    }
    out.cover = cover;
    out.rain = rain;
    out.wind = wind;
    out.heading = ((heading % 360) + 360) % 360;
    return out;
  }
}
