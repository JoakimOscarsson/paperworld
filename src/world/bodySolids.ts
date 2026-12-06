/**
 * What is solid for the character's body, in slab space (the bridge surface), as signed distance functions:
 *  - the ground: what his feet stand on (terrain, or a raised top like the cabin's footing)
 *  - blocks: footprints extruded upwards (walls, the woodpile, the log by the fire, the chopping block,
 *    the fire's ring of stones), boxes (turned about y) or upright cylinders
 *  - trees: upright cylinders as wide as trunk and low branches are at his height
 *  - rocks: ellipsoids
 *
 * A distance field answers both questions the body asks: "how far is this point from anything, and which
 * way is out" (`push`: limbs are pushed out of whatever they went into), and "where does this ray hit
 * something" (`ray`, by sphere tracing: where a reaching hand lands). Shapes far from the body are skipped
 * (`focus` picks the ones near him once per frame).
 */
import * as THREE from 'three';

export type SolidShape =
  | { kind: 'box'; x: number; z: number; hx: number; hz: number; rot: number; y0: number; y1: number }
  | { kind: 'cyl'; x: number; z: number; r: number; y0: number; y1: number }
  | { kind: 'ell'; x: number; y: number; z: number; rx: number; ry: number; rz: number; rot: number };

/** How far (xz) a shape can be from the body's centre and still matter. */
const FOCUS = 0.16;

/** Side of the squares the fixed shapes are sorted into (land units): a few of them are near any one body. */
const BUCKET = 0.3;

const reachOf = (s: SolidShape) => (s.kind === 'box' ? Math.hypot(s.hx, s.hz) : s.kind === 'cyl' ? s.r : Math.max(s.rx, s.rz));

export class BodySolids {
  /** Shapes that move (the other villagers and the dog), refreshed every frame. */
  moving: SolidShape[] = [];
  private fixed: SolidShape[] = [];
  /** The fixed shapes by the squares they can matter in (a wide view holds a thousand trees). */
  private buckets = new Map<number, SolidShape[]>();
  private near: SolidShape[] = [];
  private e = new THREE.Vector3();

  constructor(public ground: (x: number, z: number) => number = () => 0) {}

  /** The shapes that stay where they are (set at layout). */
  get shapes(): SolidShape[] {
    return this.fixed;
  }
  set shapes(list: SolidShape[]) {
    this.fixed = list;
    this.buckets.clear();
    for (const s of list) {
      const reach = FOCUS + reachOf(s);
      for (let j = Math.floor((s.z - reach) / BUCKET); j <= Math.floor((s.z + reach) / BUCKET); j++)
        for (let i = Math.floor((s.x - reach) / BUCKET); i <= Math.floor((s.x + reach) / BUCKET); i++) {
          const k = j * 4096 + i, b = this.buckets.get(k);
          if (b) b.push(s);
          else this.buckets.set(k, [s]);
        }
    }
  }

  /** Picks the shapes near (x, z) for the following queries. */
  focus(x: number, z: number): void {
    const near = this.near;
    near.length = 0;
    const b = this.buckets.get(Math.floor(z / BUCKET) * 4096 + Math.floor(x / BUCKET));
    if (b) for (let i = 0; i < b.length; i++) if (Math.hypot(b[i].x - x, b[i].z - z) < FOCUS + reachOf(b[i])) near.push(b[i]);
    for (const s of this.moving) if (Math.hypot(s.x - x, s.z - z) < FOCUS + reachOf(s)) near.push(s);
  }

  /** Distance from p to the nearest solid surface (negative inside); `ground` false leaves the ground out. */
  dist(p: THREE.Vector3, ground = true): number {
    // the ground: height above it, a good enough distance where it is not steep
    let d = ground ? p.y - this.ground(p.x, p.z) : Infinity;
    for (const s of this.near) {
      const k = shapeDist(s, p.x, p.y, p.z);
      if (k < d) d = k;
    }
    return d;
  }

  /** Outward direction at p (the distance field's gradient). */
  normal(p: THREE.Vector3, out: THREE.Vector3, ground = true): THREE.Vector3 {
    const h = 0.0008, e = this.e;
    const dx = this.dist(e.set(p.x + h, p.y, p.z), ground) - this.dist(e.set(p.x - h, p.y, p.z), ground);
    const dy = this.dist(e.set(p.x, p.y + h, p.z), ground) - this.dist(e.set(p.x, p.y - h, p.z), ground);
    const dz = this.dist(e.set(p.x, p.y, p.z + h), ground) - this.dist(e.set(p.x, p.y, p.z - h), ground);
    out.set(dx, dy, dz);
    return out.lengthSq() > 1e-12 ? out.normalize() : out.set(0, 1, 0);
  }

  /** Pushes a ball of radius r at p out of anything it is in; returns how far it moved (0 if it was clear). */
  push(p: THREE.Vector3, r: number, n = new THREE.Vector3()): number {
    // in small steps: deep inside, the distances are only estimates and a full step would overshoot
    let moved = 0;
    for (let i = 0; i < 8; i++) {
      const d = this.dist(p) - r;
      if (d >= -0.0002) break;
      this.normal(p, n);
      const step = Math.max(-d * 0.6, 0.0003);
      p.addScaledVector(n, step);
      moved += step;
    }
    return moved;
  }

  /**
   * Where a ball of radius r moving from `from` along `dir` (unit) first touches something, within `max`;
   * writes the ball's centre there into `hit` and returns the distance, or null if nothing is in the way.
   */
  ray(from: THREE.Vector3, dir: THREE.Vector3, max: number, r: number, hit: THREE.Vector3): number | null {
    let t = 0;
    for (let i = 0; i < 48 && t <= max; i++) {
      hit.copy(from).addScaledVector(dir, t);
      const d = this.dist(hit) - r;
      if (d < 0.0004) return t;
      // the ground term is only a bound on slopes: step conservatively
      t += Math.max(0.0006, d * 0.8);
    }
    return null;
  }
}

function shapeDist(s: SolidShape, x: number, y: number, z: number): number {
  switch (s.kind) {
    case 'box': {
      const dx0 = x - s.x, dz0 = z - s.z, c = Math.cos(s.rot), sn = Math.sin(s.rot);
      const lx = dx0 * c - dz0 * sn, lz = dx0 * sn + dz0 * c;
      const qx = Math.abs(lx) - s.hx, qz = Math.abs(lz) - s.hz;
      const hy = (s.y1 - s.y0) / 2, qy = Math.abs(y - (s.y0 + hy)) - hy;
      const ox = Math.max(qx, 0), oy = Math.max(qy, 0), oz = Math.max(qz, 0);
      return Math.hypot(ox, oy, oz) + Math.min(Math.max(qx, qy, qz), 0);
    }
    case 'cyl': {
      const qr = Math.hypot(x - s.x, z - s.z) - s.r;
      const hy = (s.y1 - s.y0) / 2, qy = Math.abs(y - (s.y0 + hy)) - hy;
      return Math.hypot(Math.max(qr, 0), Math.max(qy, 0)) + Math.min(Math.max(qr, qy), 0);
    }
    case 'ell': {
      // a bound on the distance to an ellipsoid (good near its surface)
      const dx0 = x - s.x, dz0 = z - s.z, c = Math.cos(s.rot), sn = Math.sin(s.rot);
      const lx = dx0 * c - dz0 * sn, ly = y - s.y, lz = dx0 * sn + dz0 * c;
      const k0 = Math.hypot(lx / s.rx, ly / s.ry, lz / s.rz);
      const k1 = Math.hypot(lx / (s.rx * s.rx), ly / (s.ry * s.ry), lz / (s.rz * s.rz));
      return k1 > 1e-9 ? (k0 * (k0 - 1)) / k1 : -Math.min(s.rx, s.ry, s.rz);
    }
  }
}
