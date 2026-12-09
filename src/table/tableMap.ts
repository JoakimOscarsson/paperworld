/**
 * Where the markers lie on the table, learned while looking around.
 *
 * The MAIN marker (drawnMarker.ts: no dots) is the origin, and its size is the unit: the world is measured
 * in main-marker sides, x and y on the table, z up. Its own drawn shape is learned by shapeLearner.ts. Every
 * other marker (a helper) is placed by looking at it while the camera's pose is known from markers already
 * placed: the rays through its four corners are cut with the table plane (z = 0), which gives its four
 * corners on the table, so its real shape and size too (they are drawn by hand: no two are alike). These
 * readings are averaged, weighted by how well the marker was seen (its size on screen, how steeply the
 * camera looked at it, how well the camera's pose fitted). After enough of them it counts as placed and
 * helps find the camera's pose from then on, so the table can be walked round with only a helper in view.
 *
 * A placed helper whose corners keep missing where the map says (it was moved) is forgotten and learned
 * again from its new place.
 */
import { apply, transpose, cameraCentre, type Intrinsics, type Pose, type V3 } from './math';
import { MAIN_ID } from './drawnMarker';

export interface MapMarker {
  id: number;
  /** Its corners on the table: the filled corner (TL), TR, BR, BL (clockwise seen from above). */
  corners: V3[];
  /** Centre, and turn on the table, rad (TL→TR runs along (cos, sin)); from the corners. */
  x: number;
  y: number;
  th: number;
  /** Mean side, world units (1 for the main marker). */
  size: number;
  /** Stroke width of its outline, share of its side. */
  stroke: number;
  /** Sum of the readings' weights. */
  weight: number;
  readings: number;
  /** Used to find the camera's pose. */
  placed: boolean;
  /** Frames in a row its corners missed the map. */
  misses: number;
  /** Readings in a row that agreed with the rest (within `agreeErr`). */
  agree?: number;
  /** A placed helper's readings that keep disagreeing with its place but agree with each other (see `observe`). */
  moveTo?: { c: Float64Array; w: number; n: number };
}

export interface MapParams {
  /** Weight (and readings) after which a marker counts as placed. */
  placeWeight: number;
  placeReadings: number;
  /** The most weight kept, so a placed marker still takes in new readings, slowly. */
  maxWeight: number;
  /** A reading whose corners are further than this from the marker's learned ones (share of its side, RMS) is dropped. */
  maxShapeErr: number;
  /** Frames in a row of missing the map (as judged by the caller) before a marker is forgotten. */
  forgetAfter: number;
  /** Readings in a row within `agreeErr` (share of its side, RMS) that also place a marker. */
  placeAgree: number;
  agreeErr: number;
  /** Readings in a row, agreeing with each other, that move a placed helper whose place they miss. */
  moveAfter: number;
}

/** The unit square the main marker starts as, until its drawn shape is learned. */
export const UNIT_CORNERS: readonly V3[] = cornersAt(0, 0, 0);

export class TableMap {
  params: MapParams = { placeWeight: 4, placeReadings: 6, maxWeight: 40, maxShapeErr: 0.08, forgetAfter: 12, placeAgree: 7, agreeErr: 0.12, moveAfter: 6 };
  readonly markers = new Map<number, MapMarker>();
  anchor: number | null = null;
  /** Running weighted sums of each helper's corners (8) and stroke. */
  private sums = new Map<number, { c: Float64Array; stroke: number }>();
  /** Bumped whenever a marker is placed, moved noticeably or forgotten (for whoever draws the map). */
  version = 0;

  reset(): void {
    this.markers.clear();
    this.sums.clear();
    this.anchor = null;
    this.version++;
  }

  get placedCount(): number {
    let n = 0;
    for (const m of this.markers.values()) n += m.placed ? 1 : 0;
    return n;
  }

  /** Starts the map with the main marker at the origin, as a unit square until its shape is learned. */
  start(id = MAIN_ID, stroke = 0.12): void {
    this.reset();
    this.anchor = id;
    const m: MapMarker = { id, corners: UNIT_CORNERS.map((c) => [...c] as V3), x: 0, y: 0, th: 0, size: 1, stroke, weight: Infinity, readings: 1, placed: true, misses: 0 };
    this.markers.set(id, m);
  }

  /**
   * Sets a marker's corners from the map's refinement (shapeLearner.ts). Readings after this average in
   * from there, as if the refined corners had been read with the marker's weight so far.
   */
  setShape(id: number, corners: V3[]): void {
    const m = this.markers.get(id);
    if (!m) return;
    m.corners = corners.map((c) => [c[0], c[1], 0] as V3);
    const s = this.sums.get(id);
    if (s && isFinite(m.weight)) for (let k = 0; k < 4; k++) (s.c[2 * k] = m.corners[k][0] * m.weight), (s.c[2 * k + 1] = m.corners[k][1] * m.weight);
    derive(m);
    this.version++;
  }

  /**
   * Puts a saved helper back on the map (after `start`), placed at once, with a modest weight: new
   * readings still move it, and `judge` forgets it if it is no longer there.
   */
  restore(id: number, corners: readonly V3[], stroke: number, weight = 8): void {
    if (id === this.anchor || corners.length !== 4) return;
    const m: MapMarker = { id, corners: corners.map((c) => [c[0], c[1], 0] as V3), x: 0, y: 0, th: 0, size: 1, stroke, weight, readings: this.params.placeReadings, placed: true, misses: 0 };
    derive(m);
    const s = { c: new Float64Array(8), stroke: stroke * weight };
    for (let k = 0; k < 4; k++) (s.c[2 * k] = m.corners[k][0] * weight), (s.c[2 * k + 1] = m.corners[k][1] * weight);
    this.markers.set(id, m);
    this.sums.set(id, s);
    this.version++;
  }

  /** The marker's corners in the world (TL, TR, BR, BL), or null if it is not on the map. */
  corners(id: number): V3[] | null {
    return this.markers.get(id)?.corners ?? null;
  }

  /**
   * A reading of marker `id`'s place from its outline (`corners`, px) seen by a camera at `pose`.
   * `quality` (0..1) scales the reading's weight; `stroke` is its outline's stroke as read. Returns the
   * reading's shape error (share of the side), or null if it could not be taken.
   */
  observe(id: number, corners: ArrayLike<number>, K: Intrinsics, pose: Pose, quality: number, stroke: number, canMove = false): number | null {
    if (id === this.anchor) return 0;
    const r = intersectTable(corners, K, pose);
    if (!r) return null;
    const p = r.pts;
    const size = (Math.hypot(p[2] - p[0], p[3] - p[1]) + Math.hypot(p[4] - p[2], p[5] - p[3]) + Math.hypot(p[6] - p[4], p[7] - p[5]) + Math.hypot(p[0] - p[6], p[1] - p[7])) / 4;
    if (!(size > 0.15 && size < 8)) return null;
    let m = this.markers.get(id);
    let s = this.sums.get(id);
    // the same marker as before? (a reading far off its learned shape is a bad one; one far off its place
    // is caught by `judge`)
    let err = 0;
    if (m) {
      for (let k = 0; k < 4; k++) err += (p[2 * k] - m.corners[k][0]) ** 2 + (p[2 * k + 1] - m.corners[k][1]) ** 2;
      err = Math.sqrt(err / 4) / m.size;
      if (m.placed && err > this.params.maxShapeErr) {
        // a placed helper that clear, steep views through a pose the other markers settle keep putting
        // somewhere else, the same place each time: it was placed through poor views (grazing, far) and is
        // moved there. Readings that do not agree with each other (a misread, a hand) start the count over.
        if (canMove && id !== this.anchor && r.steep > 0.55) this.moveTowards(m, p, quality * r.steep * r.steep);
        return err;
      }
      m.moveTo = undefined;
    }
    const w = quality * r.steep * r.steep;
    if (!(w > 0)) return err;
    if (!m || !s) {
      m = { id, corners: [], x: 0, y: 0, th: 0, size, stroke, weight: 0, readings: 0, placed: false, misses: 0 };
      s = { c: new Float64Array(8), stroke: 0 };
      this.markers.set(id, m);
      this.sums.set(id, s);
    }
    // keep the weight capped: older readings fade, so a placed marker still settles as it is seen better
    if (m.weight + w > this.params.maxWeight) {
      const k = (this.params.maxWeight - w) / m.weight;
      for (let i = 0; i < 8; i++) s.c[i] *= k;
      s.stroke *= k;
      m.weight *= k;
    }
    for (let i = 0; i < 8; i++) s.c[i] += w * p[i];
    s.stroke += w * stroke;
    m.weight += w;
    m.readings++;
    m.agree = m.readings > 1 && err < this.params.agreeErr ? (m.agree ?? 0) + 1 : 0;
    m.corners = [0, 1, 2, 3].map((k) => [s!.c[2 * k] / m!.weight, s!.c[2 * k + 1] / m!.weight, 0] as V3);
    m.stroke = s.stroke / m.weight;
    derive(m);
    // placed by weight, or (seen at a grazing angle: each reading weighs little) by many readings in a row
    // that agree with each other; the map refinement then settles it
    const agreed = (m.agree ?? 0) >= this.params.placeAgree && m.weight >= 0.15 * this.params.placeWeight;
    if (!m.placed && ((m.weight >= this.params.placeWeight && m.readings >= this.params.placeReadings) || agreed)) {
      m.placed = true;
      this.version++;
    }
    return err;
  }

  private moveTowards(m: MapMarker, p: number[], w: number): void {
    const a = m.moveTo;
    let d = Infinity;
    if (a) {
      d = 0;
      for (let k = 0; k < 4; k++) d += (p[2 * k] - a.c[2 * k] / a.w) ** 2 + (p[2 * k + 1] - a.c[2 * k + 1] / a.w) ** 2;
      d = Math.sqrt(d / 4) / m.size;
    }
    // more than a side off from where the map has it and from the run so far: a misread, left out
    if (a && d > 1) return;
    if (!a || d > this.params.agreeErr) {
      m.moveTo = { c: Float64Array.from(p, (v) => v * w), w, n: 1 };
      return;
    }
    for (let i = 0; i < 8; i++) a.c[i] += p[i] * w;
    a.w += w;
    a.n++;
    if (a.n < this.params.moveAfter) return;
    // moved: its readings so far are replaced by the new ones, at no more than the weight that places a marker
    const k = Math.min(1, this.params.placeWeight / a.w);
    const s = this.sums.get(m.id)!;
    for (let i = 0; i < 8; i++) s.c[i] = a.c[i] * k;
    s.stroke = m.stroke * a.w * k;
    m.weight = a.w * k;
    m.corners = [0, 1, 2, 3].map((j) => [a.c[2 * j] / a.w, a.c[2 * j + 1] / a.w, 0] as V3);
    m.misses = 0;
    m.moveTo = undefined;
    derive(m);
    this.version++;
    this.moves++;
  }

  /** Helpers moved by `observe` so far (debug). */
  moves = 0;

  /** The caller's verdict on a placed marker this frame: did its corners miss where the map has it? */
  judge(id: number, miss: boolean): void {
    const m = this.markers.get(id);
    if (!m || !m.placed || id === this.anchor) return;
    m.misses = miss ? m.misses + 1 : 0;
    if (m.misses >= this.params.forgetAfter) this.forget(id);
  }

  forget(id: number): void {
    if (id === this.anchor) return;
    this.markers.delete(id);
    this.sums.delete(id);
    this.version++;
  }
}

/** Centre, turn and size from a marker's corners. */
function derive(m: MapMarker): void {
  const f = frameOf(m.corners);
  m.x = f.x;
  m.y = f.y;
  m.th = f.th;
  m.size = f.s;
}

/**
 * A marker's own frame from its corners: centre, turn (of its top and bottom edges, TL→TR and BL→BR,
 * together) and mean side. The main marker's frame is the world's.
 */
export function frameOf(c: ArrayLike<ArrayLike<number>>): { x: number; y: number; th: number; s: number } {
  const x = (c[0][0] + c[1][0] + c[2][0] + c[3][0]) / 4, y = (c[0][1] + c[1][1] + c[2][1] + c[3][1]) / 4;
  const dx = c[1][0] - c[0][0] + c[2][0] - c[3][0], dy = c[1][1] - c[0][1] + c[2][1] - c[3][1];
  let s = 0;
  for (let k = 0; k < 4; k++) s += Math.hypot(c[(k + 1) % 4][0] - c[k][0], c[(k + 1) % 4][1] - c[k][1]) / 4;
  return { x, y, th: Math.atan2(dy, dx), s };
}

/** Points in `frame` (from frameOf) → that frame's own coordinates (centre 0, top edge along x, mean side 1). */
export function toFrame(f: { x: number; y: number; th: number; s: number }, X: ArrayLike<number>): V3 {
  const c = Math.cos(f.th), s = Math.sin(f.th), dx = X[0] - f.x, dy = X[1] - f.y;
  return [(c * dx + s * dy) / f.s, (-s * dx + c * dy) / f.s, (X[2] ?? 0) / f.s];
}

export function cornersAt(x: number, y: number, th: number): V3[] {
  const c = Math.cos(th), s = Math.sin(th);
  return [
    [-0.5, 0.5],
    [0.5, 0.5],
    [0.5, -0.5],
    [-0.5, -0.5],
  ].map(([u, v]) => [x + c * u - s * v, y + s * u + c * v, 0] as V3);
}

/** Cuts the rays through the four corners with the table (z = 0). Null if a ray runs too flat or away. */
export function intersectTable(corners: ArrayLike<number>, K: Intrinsics, pose: Pose): { pts: number[]; steep: number } | null {
  const Rt = transpose(pose.R);
  const C = cameraCentre(pose);
  if (C[2] <= 0) return null;
  const pts: number[] = [];
  let steep = 1;
  for (let k = 0; k < 4; k++) {
    const d = apply(Rt, [(corners[2 * k] - K.cx) / K.f, (corners[2 * k + 1] - K.cy) / K.f, 1]);
    const n = Math.hypot(d[0], d[1], d[2]);
    const sinE = -d[2] / n; // sine of the ray's angle below the table's horizon
    if (sinE < 0.15) return null;
    steep = Math.min(steep, sinE);
    const s = -C[2] / d[2];
    pts.push(C[0] + s * d[0], C[1] + s * d[1]);
  }
  return { pts, steep };
}

