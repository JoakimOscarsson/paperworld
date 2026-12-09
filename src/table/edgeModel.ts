/**
 * Model-based edge sampling: with a camera pose to start from, every marker on the map is drawn where that
 * pose puts it, and its outline's straight edges (outer and inner, from its learned corners and stroke) are
 * searched for across where they should be. The points found, each with its world edge point and the search direction, feed
 * fitPoseEdges (poseSolve.ts).
 *
 * Unlike following a marker by its corners, this needs neither the whole marker in view (a close-up where
 * the frame cuts it, a hand over part of it) nor a marker big enough to read (far away, a few pixels per
 * cell): its place on the map says what it is. It also gives the pose fit far more measurements, from every
 * mapped marker in view at once, which steadies the pose and settles which way a lone marker is tilted.
 */
import type { Gray } from '../image';
import { bilinear } from '../image';
import { type Intrinsics, type Pose, type V3 } from './math';
import { BLOB_REACH } from './drawnMarker';
import type { TableMap } from './tableMap';

export interface EdgeSet {
  world: number[];
  image: number[];
  normal: number[];
  /** marker id of each point */
  marker: number[];
  /** the model line each point lies on (unique per marker, direction and offset) */
  line: number[];
  /** 0: the line runs along the marker's x, 1: along its y */
  dir: number[];
  /** sample points searched (in the picture): a right pose finds most of them */
  tried: number;
  /** some marker was big enough for its cell edges to be searched too */
  inner: boolean;
}

export interface EdgeOptions {
  /** How far from the predicted outline to search, px (capped at under half a cell). */
  search: number;
  /** Least edge step, grey levels per 2 px. */
  minGrad: number;
}

/** A straight dark-to-light boundary of a marker on the table: from A to B, light towards `light`. */
interface Seg {
  ax: number;
  ay: number;
  bx: number;
  by: number;
  /** a point on the light side */
  lx: number;
  ly: number;
  /** sample between these shares of its length */
  t0: number;
  t1: number;
  outer: boolean;
  line: number;
  dir: number;
}

/**
 * A drawn marker's straight edges, from its corners on the table and its stroke: the outline's outer edge
 * (paper outside) and inner edge (paper inside). Near the filled corner the inner edge is skipped.
 */
export function markerSegments(c: readonly V3[], stroke: number): Seg[] {
  const segs: Seg[] = [];
  const cx = (c[0][0] + c[1][0] + c[2][0] + c[3][0]) / 4, cy = (c[0][1] + c[1][1] + c[2][1] + c[3][1]) / 4;
  const bil = (u: number, v: number): [number, number] => [
    (1 - u) * (1 - v) * c[0][0] + u * (1 - v) * c[1][0] + u * v * c[2][0] + (1 - u) * v * c[3][0],
    (1 - u) * (1 - v) * c[0][1] + u * (1 - v) * c[1][1] + u * v * c[2][1] + (1 - u) * v * c[3][1],
  ];
  const s = Math.max(0.03, Math.min(0.3, stroke));
  const inner = [bil(s, s), bil(1 - s, s), bil(1 - s, 1 - s), bil(s, 1 - s)];
  const tb = Math.max(0.12, Math.min(0.7, (BLOB_REACH - s) / (1 - 2 * s)));
  for (let k = 0; k < 4; k++) {
    const A = c[k], B = c[(k + 1) % 4];
    const mx = (A[0] + B[0]) / 2, my = (A[1] + B[1]) / 2;
    // outer: paper outside (away from the centre)
    segs.push({ ax: A[0], ay: A[1], bx: B[0], by: B[1], lx: mx + (mx - cx) * 0.2, ly: my + (my - cy) * 0.2, t0: 0.12, t1: 0.88, outer: true, line: k, dir: k & 1 });
    const P = inner[k], Q = inner[(k + 1) % 4];
    const nx = (P[0] + Q[0]) / 2, ny = (P[1] + Q[1]) / 2;
    // inner: paper inside (towards the centre); edge 0 starts and edge 3 ends at the filled corner
    segs.push({ ax: P[0], ay: P[1], bx: Q[0], by: Q[1], lx: nx + (cx - nx) * 0.2, ly: ny + (cy - ny) * 0.2, t0: k === 0 ? tb : 0.12, t1: k === 3 ? 1 - tb : 0.88, outer: false, line: 4 + k, dir: k & 1 });
  }
  return segs;
}

export function sampleMapEdges(g: Gray, K: Intrinsics, pose: Pose, map: TableMap, o: EdgeOptions): EdgeSet {
  const out: EdgeSet = { world: [], image: [], normal: [], marker: [], line: [], dir: [], tried: 0, inner: false };
  const W = g.w, H = g.h;
  const proj = (x: number, y: number): [number, number] | null => {
    const R = pose.R;
    const Z = R[6] * x + R[7] * y + pose.t[2];
    if (Z < 0.05) return null;
    return [(K.f * (R[0] * x + R[1] * y + pose.t[0])) / Z + K.cx, (K.f * (R[3] * x + R[4] * y + pose.t[1])) / Z + K.cy];
  };
  const prof = new Float64Array(64);
  const px: number[] = [], py: number[] = [], pn: number[] = [], pw: number[] = [];
  for (const m of map.markers.values()) {
    if (!m.placed) continue;
    // roughly in view, and how big
    const pc: [number, number][] = [];
    for (const X of m.corners) {
      const p = proj(X[0], X[1]);
      if (p) pc.push(p);
    }
    if (pc.length < 4) continue;
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, side = 0;
    for (let k = 0; k < 4; k++) {
      x0 = Math.min(x0, pc[k][0]);
      x1 = Math.max(x1, pc[k][0]);
      y0 = Math.min(y0, pc[k][1]);
      y1 = Math.max(y1, pc[k][1]);
      side += Math.hypot(pc[(k + 1) % 4][0] - pc[k][0], pc[(k + 1) % 4][1] - pc[k][1]) / 4;
    }
    if (x1 < 0 || y1 < 0 || x0 > W || y0 > H || side < 5) continue;
    // the stroke's inner edge only where the stroke is wide enough on screen to tell its two edges apart
    const inner = m.stroke * side >= 3;
    if (inner) out.inner = true;
    // never search as far as the next edge of the same kind (a dot, the paper's own edge)
    const R = Math.max(1, Math.min(o.search, 0.2 * side));
    const Ri = Math.ceil(R) + 1;
    for (const sg of markerSegments(m.corners, m.stroke)) {
      if (!inner && !sg.outer) continue;
      const pa = proj(sg.ax, sg.ay), pb = proj(sg.bx, sg.by), pl = proj(sg.lx, sg.ly);
      if (!pa || !pb || !pl) continue;
      const L = Math.hypot(pb[0] - pa[0], pb[1] - pa[1]);
      const N = Math.max(2, Math.min(16, Math.round(((sg.t1 - sg.t0) * L) / 4)));
      // the edge's image direction, and the normal across it towards the light side
      const ex = (pb[0] - pa[0]) / (L || 1), ey = (pb[1] - pa[1]) / (L || 1);
      let nx = -ey, ny = ex;
      if (nx * (pl[0] - pa[0]) + ny * (pl[1] - pa[1]) < 0) (nx = -nx), (ny = -ny);
      px.length = py.length = pn.length = pw.length = 0;
      let tried = 0;
      for (let i = 0; i < N; i++) {
        const t = sg.t0 + ((sg.t1 - sg.t0) * i) / (N - 1);
        const X = sg.ax + (sg.bx - sg.ax) * t, Y = sg.ay + (sg.by - sg.ay) * t;
        const p = proj(X, Y);
        if (!p) continue;
        if (p[0] < Ri + 1 || p[1] < Ri + 1 || p[0] > W - Ri - 2 || p[1] > H - Ri - 2) continue;
        tried++;
        for (let k = -Ri; k <= Ri; k++) prof[k + Ri] = bilinear(g, p[0] + nx * k, p[1] + ny * k);
        let best = 0, bi = -1;
        for (let k = 1; k < 2 * Ri; k++) {
          if (Math.abs(k - Ri) > R) continue;
          const d = prof[k + 1] - prof[k - 1];
          if (d > best) (best = d), (bi = k);
        }
        if (bi < 0 || best < o.minGrad) continue;
        let sub = 0;
        const g0 = bi >= 2 ? prof[bi] - prof[bi - 2] : best, g2 = bi + 2 <= 2 * Ri ? prof[bi + 2] - prof[bi] : best;
        const c2 = g0 - 2 * best + g2;
        if (c2 < 0) sub = Math.max(-0.5, Math.min(0.5, (0.5 * (g0 - g2)) / c2));
        const k = bi - Ri + sub;
        px.push(p[0] + nx * k);
        py.push(p[1] + ny * k);
        pn.push(nx, ny);
        pw.push(t);
      }
      out.tried += tried;
      if (!px.length || px.length < 0.5 * tried) continue;
      // three points or more must lie on a line: drop strays more than a pixel off it
      const keep = px.length >= 3 ? straight(px, py) : px.map((_, i) => i);
      if (!keep) continue;
      for (const i of keep) {
        const t = pw[i];
        out.world.push(sg.ax + (sg.bx - sg.ax) * t, sg.ay + (sg.by - sg.ay) * t, 0);
        out.image.push(px[i], py[i]);
        out.normal.push(pn[2 * i], pn[2 * i + 1]);
        out.marker.push(m.id);
        out.line.push(m.id * 1000 + sg.line);
        out.dir.push(sg.dir);
      }
    }
  }
  return out;
}

/** How well the points found pin the pose: distinct model lines in each of the two directions. */
export function lineCounts(es: EdgeSet, inlier: (i: number) => boolean): [number, number] {
  const seen = [new Set<number>(), new Set<number>()];
  for (let i = 0; i < es.line.length; i++) if (inlier(i)) seen[es.dir[i]].add(es.line[i]);
  return [seen[0].size, seen[1].size];
}
/** Indices of the points within 1 px of their least-squares line (null if fewer than 3, or under 60 %, remain). */
function straight(x: number[], y: number[]): number[] | null {
  const n = x.length;
  let mx = 0, my = 0;
  for (let i = 0; i < n; i++) (mx += x[i]), (my += y[i]);
  mx /= n;
  my /= n;
  let sxx = 0, sxy = 0, syy = 0;
  for (let i = 0; i < n; i++) {
    const ex = x[i] - mx, ey = y[i] - my;
    sxx += ex * ex;
    sxy += ex * ey;
    syy += ey * ey;
  }
  const th = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  const a = -Math.sin(th), b = Math.cos(th), c = a * mx + b * my;
  const keep: number[] = [];
  for (let i = 0; i < n; i++) if (Math.abs(a * x[i] + b * y[i] - c) <= 1) keep.push(i);
  return keep.length >= 3 && keep.length >= 0.6 * n ? keep : null;
}
