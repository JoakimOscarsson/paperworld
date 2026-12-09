/**
 * A made-up table with hand-drawn markers (drawnMarker.ts), seen by a camera walked around it, rendered as
 * a grey image with the true camera pose. For trying the tracker without a phone, and for measuring it:
 * how far the drawn content is from where it should be, and how much it jitters.
 *
 * The markers are drawn as a person would: not quite square, not all the same size, a stroke of uneven
 * width with slightly wavy sides, grey marker-pen ink. Units: about a marker side (60 mm: the table below
 * is about 1.4 × 1 m).
 */
import { ensureGray, type Gray } from '../image';
import { homographyFromCorners, invert3 } from '../geometry';
import { DESIGN, dotLayout } from './drawnMarker';
import { frameOf } from './tableMap';
import { apply, cross, normalize, rotZ, sub, mul, transpose, expR, type Intrinsics, type Pose, type V3 } from './math';

export interface SynthMarker {
  id: number;
  x: number;
  y: number;
  th: number;
  /** side, table units */
  size: number;
  /** its true corners on the table: filled corner (TL), TR, BR, BL */
  corners: V3[];
  stroke: number;
}

function drawn(id: number, x: number, y: number, th: number, size: number, stroke: number): SynthMarker {
  // each corner off by up to ~4 % of the side, the same every run
  let seed = 7 + id * 101;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296) * 2 - 1;
  const c = Math.cos(th), s = Math.sin(th);
  const corners = [
    [-0.5, 0.5],
    [0.5, 0.5],
    [0.5, -0.5],
    [-0.5, -0.5],
  ].map(([u, v]) => {
    const U = (u + 0.04 * rnd()) * size, V = (v + 0.04 * rnd()) * size;
    return [x + c * U - s * V, y + s * U + c * V, 0] as V3;
  });
  return { id, x, y, th, size, corners, stroke };
}

export const SYNTH_MARKERS: SynthMarker[] = [
  drawn(0, 0, 0, 0, 1, 0.13),
  drawn(1, 7, 1.5, 0.5, 1.15, 0.11),
  drawn(2, -6, 3, -1.2, 0.85, 0.14),
  drawn(3, 1.5, -5.5, 2.8, 1.0, 0.1),
  drawn(4, -4, -4, 0.9, 1.25, 0.12),
];

export interface SynthOptions {
  /** Image noise, grey levels (standard deviation). */
  noise: number;
  /** A hand passes over the table now and then. */
  hand: boolean;
  /** Camera shake, rad. */
  shake: number;
  /** How fast the camera walks round (1: once in 50 s). */
  speed: number;
  /** Exposure time, ms: motion blur (averaged over a few instants). */
  exposure: number;
  /**
   * How the camera moves: `orbit` round the table at arm's length; `far` round it from 1.5–2 m (60 mm
   * markers about 15–25 px); `close` hovering 10–20 cm over the markers, which fill and overflow the frame;
   * `sweep` from close to far and back.
   */
  path: 'orbit' | 'far' | 'close' | 'sweep';
  /** Uneven light: a gradient across the table, darker corners, and less contrast. */
  light: boolean;
}

export class SyntheticTable {
  opts: SynthOptions = { noise: 3, hand: true, shake: 0.004, speed: 1, exposure: 0, path: 'orbit', light: false };
  private acc = new Float32Array(0);
  readonly focalFrac = 0.8;
  /** per marker: table (X, Y) → its own (u, v), and its dots */
  private inv = SYNTH_MARKERS.map((m) => invert3(homographyFromCorners(m.corners.flatMap((p) => [p[0], p[1]])))!);
  private dots = SYNTH_MARKERS.map((m) => dotLayout(m.id).map(([u, v], k) => [u + 0.03 * Math.sin(m.id * 3 + k), v + 0.03 * Math.cos(m.id * 5 + k)]));
  private gray: Gray | null = null;
  private seed = 1;

  constructor(readonly w = 360, readonly h = 640) {}

  intrinsics(): Intrinsics {
    return { f: this.focalFrac * Math.max(this.w, this.h), cx: this.w / 2, cy: this.h / 2 };
  }

  /** The camera's true pose (table frame) at time `t` ms. */
  poseAt(t: number): Pose {
    const s = (t / 1000) * this.opts.speed;
    const a = (s / 50) * 2 * Math.PI - Math.PI / 2;
    let C: V3, look: V3;
    const path = this.opts.path;
    if (path === 'close') {
      // hovering over the table, drifting from marker to marker, turning round
      look = [5 * Math.sin(s * 0.21), 4 * Math.sin(s * 0.17 + 1), 0];
      const r = 2.2 + 0.8 * Math.sin(s * 0.43), b = s * 0.3;
      C = [look[0] + r * Math.cos(b), look[1] + r * Math.sin(b), 2 + 0.9 * Math.sin(s * 0.37 + 2)];
    } else {
      // walk round the table once in 50 s, nearer and further, higher and lower, looking about
      const r =
        path === 'far' ? 27 + 5 * Math.sin(s * 0.37) : path === 'sweep' ? 3.5 + 26 * (0.5 + 0.5 * Math.sin(s * 0.25 - Math.PI / 2)) : 15 + 4 * Math.sin(s * 0.37);
      const hgt = path === 'far' ? 16 + 4 * Math.sin(s * 0.23 + 1) : path === 'sweep' ? 1.5 + 0.6 * r : 11 + 3 * Math.sin(s * 0.23 + 1);
      C = [r * Math.cos(a), r * Math.sin(a), hgt];
      const w = path === 'sweep' ? Math.min(1, r / 15) : 1;
      look = [2.5 * w * Math.sin(s * 0.31), 2 * w * Math.sin(s * 0.19 + 2), 0];
    }
    const fwd = normalize(sub(look, C));
    const right = normalize(cross(fwd, [0, 0, 1]));
    const down = cross(fwd, right);
    // camera axes (x right, y down, z forward) as rows: world → camera
    let R = [...right, ...down, ...fwd];
    // the hand shakes a little
    const k = this.opts.shake;
    R = mul(expR([k * Math.sin(s * 7.1) + k * 0.5 * Math.sin(s * 13.7), k * Math.sin(s * 5.3 + 1), k * 0.5 * Math.sin(s * 9.9 + 2)]), R);
    const t3 = apply(R, C).map((v) => -v) as V3;
    return { R, t: t3 };
  }

  /** Renders the view at time `t` ms (the middle of the exposure). */
  render(t: number): Gray {
    const { w, h } = this;
    const g = (this.gray = ensureGray(this.gray, w, h));
    const n = this.opts.exposure > 0 ? 4 : 1;
    if (this.acc.length !== w * h) this.acc = new Float32Array(w * h);
    this.acc.fill(0);
    for (let i = 0; i < n; i++) this.renderInstant(n > 1 ? t + this.opts.exposure * ((i + 0.5) / n - 0.5) : t, t);
    const d = g.data;
    for (let i = 0; i < w * h; i++) d[i] = Math.max(0, Math.min(255, Math.round(this.acc[i] / n + this.opts.noise * this.gauss())));
    return g;
  }

  private renderInstant(t: number, tFrame: number): void {
    const { w, h } = this;
    const K = this.intrinsics();
    const P = this.poseAt(t);
    const Rt = transpose(P.R);
    const C = apply(Rt, P.t).map((v) => -v) as V3;
    const ms = SYNTH_MARKERS;
    const s = tFrame / 1000;
    // the hand: an ellipse on screen sweeping across now and then
    const handOn = this.opts.hand && Math.sin(s * 0.5) > 0.6;
    const hx = w * (0.5 + 0.6 * Math.sin(s * 1.3)), hy = h * (0.55 + 0.3 * Math.sin(s * 0.9)), hr = 0.22 * w;
    // pixel x covers x ± ½ (its centre at x), as the detector samples it
    const sub2 = [-0.25, 0.25];
    const out = this.acc;
    // ray directions in the world for the image's corner and steps, so each sample is a few adds
    const dir = (u: number, v: number) => apply(Rt, [(u - K.cx) / K.f, (v - K.cy) / K.f, 1]);
    const d00 = dir(0, 0), dx = sub(dir(1, 0), d00), dy = sub(dir(0, 1), d00);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let acc = 0;
        for (const oy of sub2)
          for (const ox of sub2) {
            const u = x + ox, v = y + oy;
            const rx = d00[0] + dx[0] * u + dy[0] * v, ry = d00[1] + dx[1] * u + dy[1] * v, rz = d00[2] + dx[2] * u + dy[2] * v;
            acc += this.shade(C, rx, ry, rz, ms);
          }
        let val = acc / 4;
        if (this.opts.light) {
          // darker towards the corners of the picture
          const ex = (x - w / 2) / w, ey = (y - h / 2) / h;
          val *= 1 - 0.9 * (ex * ex + ey * ey);
        }
        if (handOn) {
          const e = ((x - hx) / hr) ** 2 + ((y - hy) / (hr * 1.6)) ** 2;
          if (e < 1) val = 150 + 20 * (1 - e);
        }
        out[y * w + x] += val;
      }
    }
  }

  private shade(C: V3, rx: number, ry: number, rz: number, ms: SynthMarker[]): number {
    if (rz >= -1e-6) return 70; // above the horizon: the room
    const k = -C[2] / rz;
    const X = C[0] + k * rx, Y = C[1] + k * ry;
    if (Math.abs(X) > 13 || Math.abs(Y) > 9) return 45; // the floor beyond the table
    const lit = this.opts.light;
    // uneven light: a slow gradient across the table, and greyer paper and ink
    const L = lit ? 0.55 + 0.45 * (0.5 + 0.5 * Math.sin(0.18 * X + 0.11 * Y + 0.6)) : 1;
    const paper = lit ? 200 : 215, ink = lit ? 70 : 50;
    for (let i = 0; i < ms.length; i++) {
      const m = ms[i];
      if (Math.abs(X - m.x) > m.size * 1.2 || Math.abs(Y - m.y) > m.size * 1.2) continue;
      const H = this.inv[i];
      const w = H[6] * X + H[7] * Y + H[8];
      let u = (H[0] * X + H[1] * Y + H[2]) / w, v = (H[3] * X + H[4] * Y + H[5]) / w;
      if (u < -0.3 || u > 1.3 || v < -0.3 || v > 1.3) continue;
      if (u < 0 || u > 1 || v < 0 || v > 1) {
        // the paper round it; the pen's line is not quite straight
        if (u > -0.01 && u < 1.01 && v > -0.01 && v < 1.01) {
          const uu = u + 0.004 * Math.sin(23 * v + i), vv = v + 0.004 * Math.sin(19 * u + 2 * i);
          if (uu >= 0 && uu <= 1 && vv >= 0 && vv <= 1) return ink * L;
        }
        return paper * L;
      }
      u += 0.004 * Math.sin(23 * v + i);
      v += 0.004 * Math.sin(19 * u + 2 * i);
      if (u < 0 || u > 1 || v < 0 || v > 1) return paper * L;
      // the stroke, a little uneven
      const sw = m.stroke * (1 + 0.12 * Math.sin(9 * (u + v) + i));
      const tone = ink * (1 + 0.08 * Math.sin(31 * u + 17 * v));
      if (u < sw || v < sw || u > 1 - sw || v > 1 - sw) return tone * L;
      // the filled corner: a rounded patch in the inner top-left corner
      if (Math.hypot(u - sw, v - sw) < DESIGN.blob * 1.05) return tone * L;
      for (const [du, dv] of this.dots[i]) if (Math.hypot(u - du, v - dv) < DESIGN.dot / 2) return tone * L;
      return paper * L;
    }
    // wood: soft streaks along x
    return (125 + 14 * Math.sin(Y * 3.1 + Math.sin(X * 0.7) * 1.5) + 6 * Math.sin(Y * 11.3 + X * 0.2)) * L;
  }

  private gauss(): number {
    // sum of three uniforms, from a small fast generator
    let s = 0;
    for (let i = 0; i < 3; i++) {
      this.seed = (this.seed * 1664525 + 1013904223) >>> 0;
      s += this.seed / 4294967296;
    }
    return (s - 1.5) * 2;
  }
}

/**
 * The true camera pose in marker `id`'s own frame: centre, turn and mean side from its true corners
 * (tableMap.ts `frameOf`). When `id` is the main marker, that is the tracker's world: same origin, same unit.
 */
export function poseInMarkerFrame(P: Pose, id: number): Pose | null {
  const m = SYNTH_MARKERS.find((q) => q.id === id);
  if (!m) return null;
  const f = frameOf(m.corners);
  // world = (f.x, f.y) + s · Rz(th) · frame; camera = R · world + t, scaled by 1/s (the picture is the same)
  const R = mul(P.R, rotZ(f.th));
  const o = apply(P.R, [f.x, f.y, 0]);
  return { R, t: [(P.t[0] + o[0]) / f.s, (P.t[1] + o[1]) / f.s, (P.t[2] + o[2]) / f.s] };
}

/** A table point in marker `id`'s own frame (see poseInMarkerFrame). */
export function pointInMarkerFrame(X: ArrayLike<number>, id: number): V3 {
  const m = SYNTH_MARKERS.find((q) => q.id === id)!;
  const f = frameOf(m.corners);
  const c = Math.cos(f.th), s = Math.sin(f.th), dx = X[0] - f.x, dy = X[1] - f.y;
  return [(c * dx + s * dy) / f.s, (-s * dx + c * dy) / f.s, (X[2] ?? 0) / f.s];
}
