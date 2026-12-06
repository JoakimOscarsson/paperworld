/**
 * Leaves and petals coming down: in autumn from the birches, the bushes and the cherry tree, in late spring
 * the cherry's petals. Each is a little card that flutters down along real gravity, drifting with the wind
 * and tumbling as it goes; it settles flat on the ground and lies there a while before it withers away.
 * Off the slab's edge they fall on and fade out. One instanced mesh, a fixed pool.
 */
import * as THREE from 'three';
import { mat } from './build';

const POOL = 320;
/** How long one lies on the ground (s), and how long it takes to wither away. */
const LIE_S = 30;
const WITHER_S = 4;

/** Where they come from: a crown (slab space) and what it sheds. */
export interface LeafSource {
  x: number;
  z: number;
  /** crown middle height, and its radius */
  y: number;
  r: number;
  kind: 'birch' | 'bush' | 'cherry';
}

interface Leaf {
  live: boolean;
  resting: boolean;
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  phase: number;
  spin: THREE.Vector3;
  angle: number;
  yaw: number;
  age: number;
  size: number;
  off: boolean;
}

export class FallingLeaves {
  readonly object: THREE.InstancedMesh;
  sources: LeafSource[] = [];
  private leaves: Leaf[] = [];
  private acc = { birch: 0, bush: 0, cherry: 0, petal: 0 };
  private m = new THREE.Matrix4();
  private q = new THREE.Quaternion();
  private q2 = new THREE.Quaternion();
  private s = new THREE.Vector3();
  private c = new THREE.Color();
  private tmp = new THREE.Vector3();
  private next = 0;
  private wasLive = true;

  constructor() {
    const geo = new THREE.PlaneGeometry(1, 0.7).rotateX(-Math.PI / 2);
    const m = mat('#ffffff', { side: THREE.DoubleSide, roughness: 0.8 });
    m.userData.porosity = 0.3;
    this.object = new THREE.InstancedMesh(geo, m, POOL);
    this.object.frustumCulled = false;
    this.object.castShadow = true;
    this.object.receiveShadow = true;
    for (let i = 0; i < POOL; i++) {
      this.leaves.push({ live: false, resting: false, pos: new THREE.Vector3(), vel: new THREE.Vector3(), phase: 0, spin: new THREE.Vector3(1, 0, 0), angle: 0, yaw: 0, age: 0, size: 0, off: false });
      this.object.setColorAt(i, this.c.set('#ffffff'));
      this.object.setMatrixAt(i, this.m.makeScale(0, 0, 0));
    }
  }

  clear(): void {
    for (const l of this.leaves) l.live = false;
  }

  /**
   * `rates`: leaves per second per source of each kind (and petals per cherry), with their colours;
   * `up` real-world up and `wind` in slab space; `ground` the terrain height; `width`/`depth` the slab.
   */
  update(
    dt: number,
    rates: { birch: number; bush: number; cherry: number; petal: number },
    colors: { birch: THREE.Color; bush: THREE.Color; cherry: THREE.Color },
    up: THREE.Vector3,
    wind: THREE.Vector3,
    ground: (x: number, z: number) => number,
    width: number,
    depth: number,
    active: boolean,
  ): void {
    if (active) {
      for (const src of this.sources) {
        const kinds: ('birch' | 'bush' | 'cherry' | 'petal')[] = src.kind === 'cherry' ? ['cherry', 'petal'] : [src.kind];
        for (const k of kinds) {
          this.acc[k] += rates[k] * dt / Math.max(1, this.sources.filter((s) => s.kind === src.kind).length) * 1;
        }
      }
      for (const k of ['birch', 'bush', 'cherry', 'petal'] as const) {
        while (this.acc[k] >= 1) {
          this.acc[k] -= 1;
          const pool = this.sources.filter((s) => s.kind === (k === 'petal' ? 'cherry' : k));
          if (!pool.length) continue;
          const src = pool[Math.floor(Math.random() * pool.length)];
          const color = k === 'petal' ? this.c.setRGB(1, 0.86 + Math.random() * 0.08, 0.9 + Math.random() * 0.06) : this.c.copy(colors[k]).offsetHSL((Math.random() - 0.5) * 0.04, 0, (Math.random() - 0.5) * 0.12);
          this.spawn(src, color, k === 'petal' ? 0.0026 : k === 'bush' ? 0.003 : 0.0042);
        }
      }
    }
    const fall = 0.028, M = this.m;
    // nothing in the air or on the ground (and nothing was last frame): no work, no upload
    const live = this.leaves.some((l) => l.live);
    if (!live && !this.wasLive) return;
    this.wasLive = live;
    for (let i = 0; i < POOL; i++) {
      const l = this.leaves[i];
      if (!l.live) continue;
      l.age += dt;
      if (!l.resting) {
        // flutter down: a slow fall along gravity, swinging side to side, carried by the wind
        const sway = Math.sin(l.age * 3.1 + l.phase);
        const v = this.tmp.copy(up).multiplyScalar(-fall * (0.75 + 0.5 * Math.abs(sway)));
        v.addScaledVector(wind, 0.35);
        v.x += Math.cos(l.phase) * sway * 0.012;
        v.z += Math.sin(l.phase) * sway * 0.012;
        l.vel.lerp(v, Math.min(1, dt * 3));
        l.pos.addScaledVector(l.vel, dt);
        l.angle += dt * (2 + 3 * Math.abs(sway));
        const onSlab = Math.abs(l.pos.x) < width / 2 && l.pos.z > 0 && l.pos.z < depth;
        if (onSlab && !l.off) {
          const g = ground(l.pos.x, l.pos.z);
          if (l.pos.y <= g + 0.0006) {
            l.pos.y = g + 0.0006;
            l.resting = true;
            l.age = 0;
          }
        } else if (!onSlab) {
          // over the edge: it falls on, and fades
          if (!l.off) (l.off = true), (l.age = 0);
          if (l.age > 2.5) l.live = false;
        }
      } else if (l.age > LIE_S + WITHER_S) l.live = false;
      // size: shrinks as it withers on the ground or fades past the edge
      let k = l.size;
      if (l.resting) k *= 1 - THREE.MathUtils.smoothstep(l.age, LIE_S, LIE_S + WITHER_S);
      if (l.off) k *= 1 - THREE.MathUtils.smoothstep(l.age, 0.5, 2.5);
      if (l.resting) this.q.setFromAxisAngle(this.tmp.set(0, 1, 0), l.yaw);
      else this.q.setFromAxisAngle(l.spin, l.angle).premultiply(this.q2.setFromAxisAngle(this.tmp.set(0, 1, 0), l.yaw));
      M.compose(l.pos, this.q, this.s.set(k, k, k));
      this.object.setMatrixAt(i, M);
      if (!l.live) this.object.setMatrixAt(i, M.makeScale(0, 0, 0));
    }
    this.object.instanceMatrix.needsUpdate = true;
    if (this.object.instanceColor) this.object.instanceColor.needsUpdate = true;
  }

  private spawn(src: LeafSource, color: THREE.Color, size: number): void {
    // reuse the next free one, or the oldest lying one
    let i = -1;
    for (let k = 0; k < POOL; k++) {
      const j = (this.next + k) % POOL;
      if (!this.leaves[j].live) {
        i = j;
        break;
      }
    }
    if (i < 0) {
      let oldest = -1, age = -1;
      this.leaves.forEach((l, j) => l.resting && l.age > age && ((age = l.age), (oldest = j)));
      if (oldest < 0) return;
      i = oldest;
    }
    this.next = (i + 1) % POOL;
    const l = this.leaves[i];
    const a = Math.random() * Math.PI * 2, d = Math.sqrt(Math.random()) * src.r;
    l.pos.set(src.x + Math.cos(a) * d, src.y + (Math.random() - 0.3) * src.r * 0.8, src.z + Math.sin(a) * d);
    l.vel.set(0, 0, 0);
    l.phase = Math.random() * Math.PI * 2;
    l.spin.set(Math.random() - 0.5, Math.random() * 0.3, Math.random() - 0.5).normalize();
    l.angle = Math.random() * 6;
    l.yaw = Math.random() * 6.28;
    l.age = 0;
    l.size = size * (0.8 + Math.random() * 0.4);
    l.live = true;
    l.resting = false;
    l.off = false;
    this.object.setColorAt(i, color);
  }
}
