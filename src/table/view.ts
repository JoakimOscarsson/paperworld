/**
 * Draws what the tracker sees and the test content over the camera picture (2D canvas, no 3D engine yet):
 *  - the table grid and the world's axes, with the smoothed pose: they should sit still on the table
 *  - a wire cube standing on the origin marker, the stand-in for content
 *  - debug: each marker's outline (green followed, cyan just found, orange not on the map yet) and its id,
 *    and where the map puts each placed marker (yellow): if the map is right, they lie on the real ones
 */
import { project, type Intrinsics, type Pose, type V3 } from './math';
import type { TableFrame } from './tableTracker';
import type { TableMap } from './tableMap';
import { SECTORS } from './calibrationWalk';

export interface ViewOptions {
  /** the grid, axes and cube */
  content: boolean;
  /** each marker's outline and id */
  markers: boolean;
  /** where the map puts each placed marker */
  map: boolean;
  /** draw the content with the fitted pose instead of the smoothed one */
  raw?: boolean;
  /** quads tried by the last full search (red) */
  candidates?: Float64Array[] | null;
  /** the edge points the pose was fitted to (magenta dots) */
  edges?: boolean;
  /** the calibration walk's ring of sectors round the table (calibrationWalk.ts) */
  walk?: WalkRing | null;
}

export interface WalkRing {
  centre: [number, number];
  radius: number;
  /** how much of each sector is seen, 0–1 */
  sectors: ArrayLike<number>;
  /** the sector the camera is over, −1 if none */
  current: number;
}

/** Maps processing px to canvas px. */
export interface ToCanvas {
  s: number;
  ox: number;
  oy: number;
}

export function drawOverlay(ctx: CanvasRenderingContext2D, f: TableFrame, map: TableMap, tc: ToCanvas, o: ViewOptions, dpr: number): void {
  const P = o.raw ? f.pose : f.smooth;
  const K = f.K;
  const X = (x: number) => x * tc.s + tc.ox, Y = (y: number) => y * tc.s + tc.oy;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  if (P && o.content) {
    // grid over the mapped markers' area and a margin around it
    let x0 = -3, x1 = 3, y0 = -3, y1 = 3;
    for (const m of map.markers.values()) {
      if (!m.placed) continue;
      x0 = Math.min(x0, Math.floor(m.x - 3));
      x1 = Math.max(x1, Math.ceil(m.x + 3));
      y0 = Math.min(y0, Math.floor(m.y - 3));
      y1 = Math.max(y1, Math.ceil(m.y + 3));
    }
    ctx.lineWidth = 1 * dpr;
    ctx.strokeStyle = 'rgba(120, 220, 255, 0.35)';
    ctx.beginPath();
    for (let x = x0; x <= x1; x++) seg(ctx, K, P, [x, y0, 0], [x, y1, 0], X, Y);
    for (let y = y0; y <= y1; y++) seg(ctx, K, P, [x0, y, 0], [x1, y, 0], X, Y);
    ctx.stroke();

    // axes
    ctx.lineWidth = 3 * dpr;
    for (const [d, c] of [
      [[2, 0, 0], '#ff5a5a'],
      [[0, 2, 0], '#5aff7a'],
      [[0, 0, 2], '#5aa0ff'],
    ] as [V3, string][]) {
      ctx.strokeStyle = c;
      ctx.beginPath();
      seg(ctx, K, P, [0, 0, 0], d, X, Y);
      ctx.stroke();
    }

    // a cube on the origin, a little bigger than the marker
    const h = 0.75, z = 1.5;
    const v: V3[] = [
      [-h, -h, 0], [h, -h, 0], [h, h, 0], [-h, h, 0],
      [-h, -h, z], [h, -h, z], [h, h, z], [-h, h, z],
    ];
    ctx.lineWidth = 2.5 * dpr;
    ctx.strokeStyle = '#ffffff';
    ctx.shadowColor = 'rgba(0,0,0,0.6)';
    ctx.shadowBlur = 4 * dpr;
    ctx.beginPath();
    for (const [a, b] of [[0, 1], [1, 2], [2, 3], [3, 0], [4, 5], [5, 6], [6, 7], [7, 4], [0, 4], [1, 5], [2, 6], [3, 7]]) seg(ctx, K, P, v[a], v[b], X, Y);
    ctx.stroke();
    ctx.shadowBlur = 0;
  }

  if (P && o.walk) drawRing(ctx, K, P, o.walk, X, Y, dpr);

  if (o.candidates?.length) {
    ctx.lineWidth = 1 * dpr;
    ctx.strokeStyle = 'rgba(255, 70, 70, 0.9)';
    ctx.beginPath();
    for (const c of o.candidates) {
      ctx.moveTo(X(c[0]), Y(c[1]));
      for (let k = 1; k < 4; k++) ctx.lineTo(X(c[2 * k]), Y(c[2 * k + 1]));
      ctx.closePath();
    }
    ctx.stroke();
  }
  ctx.font = `${12 * dpr}px system-ui, sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  // where the map puts each placed marker
  if (f.pose && o.map) {
    ctx.lineWidth = 1.5 * dpr;
    ctx.strokeStyle = 'rgba(255, 220, 60, 0.9)';
    ctx.setLineDash([4 * dpr, 4 * dpr]);
    for (const m of map.markers.values()) {
      if (!m.placed) continue;
      const c = map.corners(m.id)!;
      ctx.beginPath();
      for (let k = 0; k < 4; k++) seg(ctx, K, f.pose, c[k], c[(k + 1) % 4], X, Y);
      ctx.stroke();
    }
    ctx.setLineDash([]);
  }
  for (const s of o.markers ? f.markers : []) {
    const c = s.corners;
    ctx.lineWidth = 2 * dpr;
    ctx.strokeStyle = !s.placed ? '#ffa040' : s.how === 'found' ? '#40e0ff' : '#40ff80';
    ctx.beginPath();
    ctx.moveTo(X(c[0]), Y(c[1]));
    for (let k = 1; k < 4; k++) ctx.lineTo(X(c[2 * k]), Y(c[2 * k + 1]));
    ctx.closePath();
    ctx.stroke();
    // the filled (top-left) corner
    ctx.fillStyle = ctx.strokeStyle;
    ctx.beginPath();
    ctx.arc(X(c[0]), Y(c[1]), 3 * dpr, 0, 2 * Math.PI);
    ctx.fill();
    const cx = (c[0] + c[2] + c[4] + c[6]) / 4, cy = (c[1] + c[3] + c[5] + c[7]) / 4;
    ctx.fillStyle = 'rgba(0,0,0,0.65)';
    ctx.fillRect(X(cx) - 11 * dpr, Y(cy) - 9 * dpr, 22 * dpr, 18 * dpr);
    ctx.fillStyle = '#fff';
    ctx.fillText(String(s.id), X(cx), Y(cy));
  }
  // on top of everything else
  if (o.edges && f.edgeImage.length) {
    ctx.fillStyle = 'rgba(255, 60, 220, 0.95)';
    const r = 1.5 * dpr;
    for (let i = 0; i < f.edgeImage.length; i += 2) ctx.fillRect(X(f.edgeImage[i]) - r, Y(f.edgeImage[i + 1]) - r, 2 * r, 2 * r);
  }
}

/** The walk's ring on the table: grey sectors still to see, filling in green; the camera's own one outlined. */
function drawRing(ctx: CanvasRenderingContext2D, K: Intrinsics, P: Pose, w: WalkRing, X: (x: number) => number, Y: (y: number) => number, dpr: number): void {
  const [cx, cy] = w.centre, r = w.radius, gap = 0.06, steps = 6;
  const arc = (i: number, from: number, to: number, rr: number) => {
    for (let k = 0; k < steps; k++) {
      const a0 = ((i + from + ((to - from) * k) / steps) / SECTORS) * 2 * Math.PI - Math.PI;
      const a1 = ((i + from + ((to - from) * (k + 1)) / steps) / SECTORS) * 2 * Math.PI - Math.PI;
      seg(ctx, K, P, [cx + rr * Math.cos(a0), cy + rr * Math.sin(a0), 0], [cx + rr * Math.cos(a1), cy + rr * Math.sin(a1), 0], X, Y);
    }
  };
  ctx.lineCap = 'butt';
  for (let i = 0; i < SECTORS; i++) {
    const v = Math.min(1, w.sectors[i]);
    ctx.lineWidth = 7 * dpr;
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.28)';
    ctx.beginPath();
    arc(i, gap, 1 - gap, r);
    ctx.stroke();
    if (v > 0) {
      ctx.strokeStyle = v >= 1 ? 'rgba(61, 220, 132, 0.95)' : 'rgba(255, 210, 63, 0.9)';
      ctx.beginPath();
      arc(i, gap, gap + (1 - 2 * gap) * v, r);
      ctx.stroke();
    }
  }
  if (w.current >= 0) {
    ctx.lineWidth = 2 * dpr;
    ctx.strokeStyle = '#ffffff';
    ctx.beginPath();
    arc(w.current, gap, 1 - gap, r + 0.18);
    arc(w.current, gap, 1 - gap, r - 0.18);
    ctx.stroke();
  }
  ctx.lineCap = 'round';
}

/** A world segment, cut to the part in front of the camera and drawn as a few pieces (it bends only by clipping). */
function seg(ctx: CanvasRenderingContext2D, K: Intrinsics, P: Pose, a: V3, b: V3, X: (x: number) => number, Y: (y: number) => number): void {
  const za = P.R[6] * a[0] + P.R[7] * a[1] + P.R[8] * a[2] + P.t[2];
  const zb = P.R[6] * b[0] + P.R[7] * b[1] + P.R[8] * b[2] + P.t[2];
  const near = 0.5;
  if (za < near && zb < near) return;
  let A = a, B = b;
  if (za < near) A = lerp(a, b, (near - za) / (zb - za));
  else if (zb < near) B = lerp(a, b, (za - near) / (za - zb));
  const p = project(K, P, A), q = project(K, P, B);
  if (!p || !q) return;
  ctx.moveTo(X(p[0]), Y(p[1]));
  ctx.lineTo(X(q[0]), Y(q[1]));
}

const lerp = (a: V3, b: V3, t: number): V3 => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
