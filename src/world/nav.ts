/**
 * Where the character can walk, and how he gets from A to B.
 *
 * The slab is covered by a grid of small cells (CELL). Each cell has a cost per unit of distance: blocked
 * (Infinity) under buildings, trees, rocks and near the slab's edges or on ground too steep, otherwise 1,
 * more on slopes and less on the footpath, so he prefers the path and goes around hills.
 *
 * A route is found in three steps:
 *  1. A* over the grid (8 neighbours, no cutting corners past blocked cells). This finds the cheapest route,
 *     but as a staircase of grid moves.
 *  2. String pulling: from each waypoint, jump straight to the farthest later waypoint that is in clear
 *     line of sight *and* not noticeably more costly than the grid route between them. The staircase
 *     becomes a few straight legs at any angle, and the path is still followed where it pays.
 *  3. The walker (character.ts) does not follow the corners exactly: it steers towards a point a little
 *     way ahead along the route, with a limited turn rate, which rounds the corners into curves.
 *
 * All coordinates are slab space (x across, z from the hinge, in land units).
 */

export const CELL = 0.01;
/** Keep this far from the slab's edges. */
const EDGE = 0.03;
/** Slope (rise over run) above which ground is too steep to walk on. */
const MAX_SLOPE = 1;
/** Line of sight may cost this much more than the grid route it replaces. */
const SHORTCUT = 1.06;

/** Something in the way, in slab space: a circle, or a box turned by `rot` about y (like Object3D.rotation.y). */
export type Obstacle = { x: number; z: number; r: number } | { x: number; z: number; hx: number; hz: number; rot: number };

export interface Route {
  /** The grid route (cell centres), flat [x0, z0, x1, z1, ...]. */
  raw: number[];
  /** After string pulling: the corners to walk along, from start to goal. */
  path: number[];
}

export class NavGrid {
  nx = 1;
  nz = 1;
  width = 1;
  depth = 1;
  /** Cost per unit of distance for each cell; Infinity where blocked. */
  cost = new Float32Array(1);
  /** Bumped on every rebuild (for debug views that cache the grid). */
  version = 0;
  private minCost = 1;

  get x0(): number {
    return -this.width / 2;
  }

  /**
   * `height(x, z)` the terrain, `path(x, z)` 0..1 how much (x, z) is on the footpath, `radius` how far the
   * walker's body reaches from his centre.
   */
  build(width: number, depth: number, height: (x: number, z: number) => number, path: (x: number, z: number) => number, obstacles: Obstacle[], radius: number): void {
    this.width = width;
    this.depth = depth;
    this.nx = Math.max(4, Math.round(width / CELL));
    this.nz = Math.max(4, Math.round(depth / CELL));
    this.cost = new Float32Array(this.nx * this.nz);
    const cx = width / this.nx, cz = depth / this.nz;
    let min = Infinity;
    for (let j = 0; j < this.nz; j++) {
      for (let i = 0; i < this.nx; i++) {
        const x = this.x0 + (i + 0.5) * cx, z = (j + 0.5) * cz;
        let c = 1;
        if (Math.abs(x) > width / 2 - EDGE || z < EDGE || z > depth - EDGE) c = Infinity;
        else if (obstacles.some((o) => inside(o, x, z, radius))) c = Infinity;
        else {
          const sx = (height(x + cx, z) - height(x - cx, z)) / (2 * cx);
          const sz = (height(x, z + cz) - height(x, z - cz)) / (2 * cz);
          const slope = Math.hypot(sx, sz);
          if (slope > MAX_SLOPE) c = Infinity;
          else c = (1 + 3 * slope * slope) * (1 - 0.4 * path(x, z));
        }
        this.cost[j * this.nx + i] = c;
        if (c < min) min = c;
      }
    }
    this.minCost = Number.isFinite(min) ? min : 1;
    this.version++;
  }

  cellAt(x: number, z: number): number {
    const i = Math.floor(((x - this.x0) / this.width) * this.nx), j = Math.floor((z / this.depth) * this.nz);
    if (i < 0 || j < 0 || i >= this.nx || j >= this.nz) return -1;
    return j * this.nx + i;
  }

  centre(k: number): [number, number] {
    const i = k % this.nx, j = (k - i) / this.nx;
    return [this.x0 + ((i + 0.5) * this.width) / this.nx, ((j + 0.5) * this.depth) / this.nz];
  }

  costAt(x: number, z: number): number {
    const k = this.cellAt(x, z);
    return k < 0 ? Infinity : this.cost[k];
  }

  free(x: number, z: number): boolean {
    return Number.isFinite(this.costAt(x, z));
  }

  /** The nearest walkable cell centre to (x, z) (searching outwards), or null if there is none nearby. */
  nearestFree(x: number, z: number, maxDist = 0.25): [number, number] | null {
    if (this.free(x, z)) return [x, z];
    const r = Math.ceil(maxDist / CELL);
    let best: [number, number] | null = null, bd = Infinity;
    const i0 = Math.floor(((x - this.x0) / this.width) * this.nx), j0 = Math.floor((z / this.depth) * this.nz);
    for (let dj = -r; dj <= r; dj++) {
      for (let di = -r; di <= r; di++) {
        const i = i0 + di, j = j0 + dj;
        if (i < 0 || j < 0 || i >= this.nx || j >= this.nz || !Number.isFinite(this.cost[j * this.nx + i])) continue;
        const [cx, cz] = this.centre(j * this.nx + i);
        const d = Math.hypot(cx - x, cz - z);
        if (d < bd) {
          bd = d;
          best = [cx, cz];
        }
      }
    }
    return bd <= maxDist ? best : null;
  }

  /** Cost of walking straight from a to b (Infinity if anything blocked is crossed). */
  segmentCost(ax: number, az: number, bx: number, bz: number): number {
    const len = Math.hypot(bx - ax, bz - az);
    const n = Math.max(1, Math.ceil(len / (CELL * 0.4)));
    let sum = 0;
    for (let s = 0; s <= n; s++) {
      const t = s / n;
      const c = this.costAt(ax + (bx - ax) * t, az + (bz - az) * t);
      if (!Number.isFinite(c)) return Infinity;
      sum += c * (s === 0 || s === n ? 0.5 : 1);
    }
    return (sum / n) * len;
  }

  /** A route from a to b, or null if b cannot be reached. Start and goal are moved onto walkable ground. */
  findPath(ax: number, az: number, bx: number, bz: number): Route | null {
    const a = this.nearestFree(ax, az), b = this.nearestFree(bx, bz);
    if (!a || !b) return null;
    const start = this.cellAt(a[0], a[1]), goal = this.cellAt(b[0], b[1]);
    const cells = this.astar(start, goal);
    if (!cells) return null;
    const raw: number[] = [ax, az];
    for (let k = 1; k < cells.length - 1; k++) raw.push(...this.centre(cells[k]));
    raw.push(b[0], b[1]);
    return { raw, path: this.pull(raw) };
  }

  private sg = new Float32Array(0);
  private sfrom = new Int32Array(0);
  private sclosed = new Uint8Array(0);

  private astar(start: number, goal: number): number[] | null {
    const N = this.nx * this.nz, nx = this.nx;
    // scratch arrays kept between searches (a search is often several a frame)
    if (this.sg.length !== N) (this.sg = new Float32Array(N)), (this.sfrom = new Int32Array(N)), (this.sclosed = new Uint8Array(N));
    const g = this.sg.fill(Infinity), from = this.sfrom.fill(-1), closed = this.sclosed.fill(0);
    const heap = new Heap();
    const gi = goal % nx, gj = (goal - gi) / nx;
    const cx = this.width / nx, cz = this.depth / this.nz;
    // octile distance at the cheapest cost, weighted a little (a slightly longer route is fine: string
    // pulling straightens it; the search is much quicker)
    const hk = this.minCost * 1.25;
    const h = (k: number) => {
      const i = k % nx, j = (k - i) / nx;
      const dx = Math.abs(i - gi) * cx, dz = Math.abs(j - gj) * cz;
      return (Math.max(dx, dz) + (Math.SQRT2 - 1) * Math.min(dx, dz)) * hk;
    };
    const step = this.width / this.nx;
    g[start] = 0;
    heap.push(start, h(start));
    while (heap.size) {
      const k = heap.pop();
      if (k === goal) break;
      if (closed[k]) continue;
      closed[k] = 1;
      const i = k % nx, j = (k - i) / nx;
      for (let dj = -1; dj <= 1; dj++) {
        for (let di = -1; di <= 1; di++) {
          if (!di && !dj) continue;
          const ii = i + di, jj = j + dj;
          if (ii < 0 || jj < 0 || ii >= nx || jj >= this.nz) continue;
          const n = jj * nx + ii;
          if (closed[n] || !Number.isFinite(this.cost[n])) continue;
          // no squeezing diagonally between two blocked cells, or round a blocked corner
          if (di && dj && (!Number.isFinite(this.cost[j * nx + ii]) || !Number.isFinite(this.cost[jj * nx + i]))) continue;
          const d = (di && dj ? Math.SQRT2 : 1) * step;
          const ng = g[k] + d * 0.5 * (this.cost[k] + this.cost[n]);
          if (ng < g[n]) {
            g[n] = ng;
            from[n] = k;
            heap.push(n, ng + h(n));
          }
        }
      }
    }
    if (!Number.isFinite(g[goal])) return null;
    const out: number[] = [];
    for (let k = goal; k !== -1; k = from[k]) out.push(k);
    return out.reverse();
  }

  /** String pulling: keep only the corners needed, taking straight shortcuts that cost no more than the grid route. */
  private pull(raw: number[]): number[] {
    const n = raw.length / 2;
    if (n <= 2) return raw.slice();
    // cost along the grid route up to each waypoint
    const acc = new Float64Array(n);
    for (let k = 1; k < n; k++) acc[k] = acc[k - 1] + this.segmentCost(raw[2 * k - 2], raw[2 * k - 1], raw[2 * k], raw[2 * k + 1]);
    const out = [raw[0], raw[1]];
    let i = 0;
    while (i < n - 1) {
      let best = i + 1, misses = 0;
      for (let j = i + 2; j < n && misses < 12; j++) {
        const c = this.segmentCost(raw[2 * i], raw[2 * i + 1], raw[2 * j], raw[2 * j + 1]);
        if (c <= (acc[j] - acc[i]) * SHORTCUT + 1e-6) {
          best = j;
          misses = 0;
        } else misses++;
      }
      out.push(raw[2 * best], raw[2 * best + 1]);
      i = best;
    }
    return out;
  }
}

function inside(o: Obstacle, x: number, z: number, pad: number): boolean {
  if ('r' in o) return (x - o.x) ** 2 + (z - o.z) ** 2 < (o.r + pad) ** 2;
  // into the box's own axes (the inverse of a rotation by rot about y)
  const dx = x - o.x, dz = z - o.z, c = Math.cos(o.rot), s = Math.sin(o.rot);
  const lx = dx * c - dz * s, lz = dx * s + dz * c;
  const qx = Math.max(0, Math.abs(lx) - o.hx), qz = Math.max(0, Math.abs(lz) - o.hz);
  return qx * qx + qz * qz < pad * pad;
}

/** Min-heap of cell indices by priority. */
class Heap {
  private k: number[] = [];
  private p: number[] = [];
  get size(): number {
    return this.k.length;
  }
  push(key: number, pri: number): void {
    const { k, p } = this;
    let i = k.length;
    k.push(key);
    p.push(pri);
    while (i > 0) {
      const up = (i - 1) >> 1;
      if (p[up] <= pri) break;
      k[i] = k[up];
      p[i] = p[up];
      i = up;
    }
    k[i] = key;
    p[i] = pri;
  }
  pop(): number {
    const { k, p } = this;
    const top = k[0];
    const lk = k.pop()!, lp = p.pop()!;
    if (k.length) {
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i, mp = lp;
        if (l < k.length && p[l] < mp) (m = l), (mp = p[l]);
        if (r < k.length && p[r] < mp) m = r;
        if (m === i) break;
        k[i] = k[m];
        p[i] = p[m];
        i = m;
      }
      k[i] = lk;
      p[i] = lp;
    }
    return top;
  }
}
