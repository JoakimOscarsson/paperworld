/**
 * How well the table is tracked, as one of four levels for a small coloured dot (green, yellow, orange,
 * red), and what would make it better, as short tips for when the dot is tapped.
 *
 * The level comes from the last two and a half seconds of frames: how many were tracked, how well the pose
 * fitted, how many markers and how big. The tips come from what was seen over a longer while, each marker
 * on its own (so a tip can name a marker that is not in view right now): its contrast, how straight its
 * sides are, how thick its outline is, how clearly its corner is filled in; and from the picture as a
 * whole: too dark, glare, things that look like a marker but are not, too far, too close, moving too fast.
 */
import type { Gray } from '../image';
import { MAIN_ID } from './drawnMarker';
import { angleBetween } from './poseSolve';
import type { TableFrame, TableTracker } from './tableTracker';

export type QualityLevel = 0 | 1 | 2 | 3;
export const LEVEL_COLOURS = ['#3ddc84', '#ffd23f', '#ff9f1c', '#ff4d4d'] as const;
export const LEVEL_NAMES = ['Good', 'Fair', 'Weak', 'Not tracking'] as const;

export interface Tip {
  /** 0: worth fixing first … 2: minor */
  rank: number;
  text: string;
  /** the marker it is about, if any */
  marker?: number;
}

/** A marker's name as the user knows it: by its dots. */
export function markerName(id: number): string {
  return id === MAIN_ID ? 'the main marker (no dots)' : `the marker with ${id} dot${id === 1 ? '' : 's'}`;
}

interface MarkerStats {
  n: number;
  contrast: number;
  lineErr: number;
  stroke: number;
  corner: number;
  side: number;
  lastT: number;
}

interface Sample {
  t: number;
  tracked: boolean;
  rms: number;
  used: number;
  edge: number;
  maxSide: number;
}

const ema = (old: number, v: number, n: number) => (n === 0 ? v : old + (v - old) / Math.min(n + 1, 20));

export class TrackingQuality {
  level: QualityLevel = 3;
  private samples: Sample[] = [];
  private markers = new Map<number, MarkerStats>();
  private light = { mean: 128, bright: 0, n: 0 };
  private lookalike = 0;
  private lostFast = 0;
  private lastPose: { pose: TableFrame['pose']; t: number } | null = null;
  private speed = 0;
  private frameNo = 0;

  reset(): void {
    this.samples = [];
    this.markers.clear();
    this.light = { mean: 128, bright: 0, n: 0 };
    this.lookalike = 0;
    this.lostFast = 0;
    this.lastPose = null;
    this.speed = 0;
    this.level = 3;
  }

  update(f: TableFrame, tracker: TableTracker, g: Gray, t: number): void {
    this.frameNo++;
    const tracked = f.state === 'tracking' && !!f.pose;
    let maxSide = 0;
    for (const m of f.markers) maxSide = Math.max(maxSide, m.side);
    this.samples.push({ t, tracked, rms: f.rms, used: f.used, edge: f.edgePoints, maxSide });
    while (this.samples.length && t - this.samples[0].t > 2500) this.samples.shift();

    // each marker, as read (the found ones: a followed one carries its first reading)
    for (const m of f.markers) {
      let s = this.markers.get(m.id);
      if (!s) this.markers.set(m.id, (s = { n: 0, contrast: 0, lineErr: 0, stroke: 0, corner: 0, side: 0, lastT: t }));
      if (m.side < 24 || m.outlineOnly) continue; // too small (or too blurred) to judge the drawing by
      s.contrast = ema(s.contrast, m.contrast, s.n);
      s.lineErr = ema(s.lineErr, m.lineErr, s.n);
      s.stroke = ema(s.stroke, m.stroke, s.n);
      s.corner = ema(s.corner, m.corner, s.n);
      s.side = ema(s.side, m.side, s.n);
      s.n++;
      s.lastT = t;
    }

    // the light, every few frames from a coarse grid of the picture
    if (this.frameNo % 6 === 0) {
      let sum = 0, bright = 0, n = 0;
      for (let y = 4; y < g.h; y += 8)
        for (let x = 4; x < g.w; x += 8) {
          const v = g.data[y * g.w + x];
          sum += v;
          if (v >= 250) bright++;
          n++;
        }
      const l = this.light;
      l.mean = ema(l.mean, sum / n, l.n);
      l.bright = ema(l.bright, bright / n, l.n);
      l.n++;
    }

    // things that look like a marker but are not one
    this.lookalike = this.lookalike * 0.97 + (tracker.detector.lookalikes.length ? 0.03 : 0);

    // how fast the view turns; and losing the table while it turned fast
    if (f.pose) {
      if (this.lastPose?.pose && t - this.lastPose.t < 200) {
        const w = angleBetween(f.pose, this.lastPose.pose) / ((t - this.lastPose.t) / 1000);
        this.speed = this.speed * 0.8 + w * 0.2;
      }
      this.lastPose = { pose: f.pose, t };
    } else if (this.lastPose && t - this.lastPose.t < 100 && this.speed > 1.2) this.lostFast = 1;
    this.lostFast *= 0.995;

    this.level = this.judge();
  }

  private judge(): QualityLevel {
    const s = this.samples;
    if (!s.length) return 3;
    const tracked = s.filter((x) => x.tracked);
    const share = tracked.length / s.length;
    if (share < 0.4) return 3;
    const mean = (k: (x: Sample) => number) => tracked.reduce((a, x) => a + k(x), 0) / tracked.length;
    const rms = mean((x) => (isFinite(x.rms) ? x.rms : 2));
    const multi = mean((x) => (x.used >= 2 ? 1 : 0));
    const big = mean((x) => (x.maxSide >= 40 ? 1 : 0));
    if (share < 0.75 || rms > 1.5) return 2;
    if (share < 0.93 || rms > 1.0 || (multi < 0.5 && big < 0.5)) return 1;
    return 0;
  }

  /** What would help, most useful first. */
  tips(tracker: TableTracker, t: number): Tip[] {
    const tips: Tip[] = [];
    const map = tracker.map;
    // starting
    if (map.anchor === null) {
      if (tracker.startHint === 'closer') tips.push({ rank: 0, text: 'Come a little closer to the main marker (the one without dots), so its shape is clear.', marker: MAIN_ID });
      else tips.push({ rank: 0, text: 'Point the camera at the main marker (the one without dots) to start.', marker: MAIN_ID });
    }
    // the light
    const l = this.light;
    if (l.n > 3 && l.mean < 55) tips.push({ rank: 0, text: 'It is quite dark: turn on a light, or move nearer a window.' });
    else if (l.n > 3 && l.mean < 80) tips.push({ rank: 1, text: 'A little more light would help.' });
    if (l.n > 3 && l.bright > 0.04) tips.push({ rank: 1, text: 'There is glare on the table: tilt the phone, or move the lamp, so the light does not shine back at the camera.' });
    // each marker's drawing
    for (const [id, s] of [...this.markers].sort((a, b) => a[0] - b[0])) {
      if (s.n < 5) continue;
      const name = markerName(id);
      const Name = name[0].toUpperCase() + name.slice(1);
      if (s.contrast < 45) tips.push({ rank: 0, text: `${Name} is too faint: go over it with a darker, thicker pen.`, marker: id });
      else if (s.contrast < 70) tips.push({ rank: 1, text: `${Name} could be darker: a black marker pen on white paper works best.`, marker: id });
      if (s.lineErr > 1.3) tips.push({ rank: 0, text: `${Name} has wobbly sides: redraw its outline along a ruler.`, marker: id });
      else if (s.lineErr > 0.9) tips.push({ rank: 2, text: `${Name}'s sides could be straighter (a ruler helps).`, marker: id });
      if (s.stroke < 0.07) tips.push({ rank: 1, text: `${Name}'s outline is thin: make it about an eighth of the side thick.`, marker: id });
      if (s.corner < 0.5) tips.push({ rank: 1, text: `${Name}'s filled corner is unclear: fill that corner in solid, and keep the other three corners empty.`, marker: id });
    }
    // helpers not on the map yet
    for (const m of map.markers.values())
      if (!m.placed && m.id !== MAIN_ID && m.readings > 0)
        tips.push({ rank: 2, text: `Still placing ${markerName(m.id)}: look at it together with a marker already found.`, marker: m.id });
    // calibration: placed markers whose look is not learned yet (seen up close and clearly, from a few sides)
    const unlearned = [...map.markers.values()].filter((m) => m.placed && !tracker.appearance.known(m.id)).map((m) => markerName(m.id));
    if (unlearned.length && map.placedCount)
      tips.push({ rank: 2, text: `Still learning how ${unlearned.join(', ')} ${unlearned.length > 1 ? 'look' : 'looks'}: walk round the table once, passing close to each marker.` });
    // lookalikes
    if (this.lookalike > 0.3) tips.push({ rank: 1, text: 'Something in view looks like a marker (a dark square outline): move it out of view, or away from the markers.' });
    // distance
    const recent = this.samples.filter((x) => x.tracked && x.maxSide > 0);
    if (recent.length > 5) {
      const side = recent.reduce((a, x) => a + x.maxSide, 0) / recent.length;
      if (side < 28) tips.push({ rank: 1, text: 'The markers look small: come closer, or draw bigger markers.' });
    }
    // motion
    if (this.lostFast > 0.3 || this.speed > 1.5) tips.push({ rank: 1, text: 'Moving fast: slow down a little, the picture smears.' });
    // the lens
    if (tracker.fixedFocal === null && tracker.focal.progress < 1 && map.anchor !== null)
      tips.push({ rank: 2, text: 'Still learning the camera lens: walk slowly part of the way round the table.' });
    // lost, nothing else to say
    if (this.level === 3 && map.anchor !== null && !tips.some((x) => x.rank === 0))
      tips.push({ rank: 0, text: 'Point the camera at any of the markers.' });
    if (!tips.length) tips.push({ rank: 2, text: 'All good.' });
    void t;
    return tips.sort((a, b) => a.rank - b.rank);
  }
}
