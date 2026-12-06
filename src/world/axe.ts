/**
 * The villager's axe. It is wherever he left it: stuck in the chopping block, in his hands (chopping, or
 * carried in one hand), or loose. It only comes loose when he loses his footing while holding it: then it
 * is a thing of its own, a stick from grip to head (two points, Verlet) under real gravity, tumbling,
 * landing on whatever is solid (bodySolids.ts) and sliding if the ground is steep enough. It lies where it
 * lands until he comes for it. If it goes over the slab's edge it falls on, fades away and is gone; there
 * is a spare in the cabin.
 *
 * Built along +y from the grip end (0) to the head (LEN), the blade towards +x.
 */
import * as THREE from 'three';
import { box, cyl, mat } from './build';
import { HEIGHT } from './body';
import type { BodySolids } from './bodySolids';

export type AxeState = 'block' | 'held' | 'loose' | 'gone' | 'house';
/** Whoever holds it (a villager, or the dog with a stick in its mouth). */
export type Holder = object;

export const AXE_LEN = 0.38 * HEIGHT;
const G = 0.44;
const MU = 0.5;
const R_GRIP = 0.0013;
const R_HEAD = 0.0035;
/** Seconds to fade once it has gone over the edge. */
const FADE_S = 0.8;

export class Axe {
  readonly object = new THREE.Group();
  state: AxeState = 'block';
  /** Who has it, while held. */
  holder: Holder | null = null;
  /** Length, grip end to head. */
  readonly len: number;
  /** Grip end and head (slab space), while loose. */
  readonly grip = new THREE.Vector3();
  readonly head = new THREE.Vector3();
  private gripPrev = new THREE.Vector3();
  private headPrev = new THREE.Vector3();
  private fade = 1;
  private mats: THREE.MeshStandardMaterial[];
  private tmp = new THREE.Vector3();
  private n = new THREE.Vector3();
  private side = new THREE.Vector3(1, 0, 0);

  /** An axe, or (`stick`) a stick from the woodpile to throw for the dog. */
  constructor(readonly kind: 'axe' | 'stick' = 'axe') {
    const wood = mat(kind === 'axe' ? '#8a6a48' : '#6f5a40'), iron = mat('#5a5753', { metalness: 0.5, roughness: 0.5 });
    this.mats = [wood, iron];
    for (const m of this.mats) m.transparent = true; // for fading; set once (changing it recompiles)
    this.len = kind === 'axe' ? AXE_LEN : 0.3 * HEIGHT;
    const L = this.len;
    const handle = new THREE.Mesh(cyl(0.0012, kind === 'axe' ? 0.0012 : 0.0009, L, 6).translate(0, L / 2, 0), wood);
    handle.castShadow = true;
    this.object.add(handle);
    if (kind === 'axe') {
      const blade = new THREE.Mesh(box(0.004, 0.009, 0.0015).translate(0.002, 0.36 * HEIGHT, 0), iron);
      blade.castShadow = true;
      this.object.add(blade);
    } else {
      // a twig off its side
      const twig = new THREE.Mesh(cyl(0.0006, 0.0004, 0.06 * HEIGHT, 5).translate(0, 0.03 * HEIGHT, 0).rotateZ(-0.7).translate(0, 0.62 * L, 0), wood);
      this.object.add(twig);
    }
    this.rHead = kind === 'axe' ? R_HEAD : R_GRIP;
  }
  private rHead: number;

  /** Where it lies (its middle), while loose. */
  get middle(): THREE.Vector3 {
    return new THREE.Vector3().lerpVectors(this.grip, this.head, 0.5);
  }

  /** Puts it with its grip end at `at`, pointing along `dir` (unit), the blade turned towards `side`. */
  place(at: THREE.Vector3, dir: THREE.Vector3, side: THREE.Vector3): void {
    const y = dir;
    const x = this.tmp.copy(side).addScaledVector(y, -side.dot(y));
    if (x.lengthSq() < 1e-8) x.set(1, 0, 0).addScaledVector(y, -y.x);
    x.normalize();
    const z = new THREE.Vector3().crossVectors(x, y);
    this.object.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(x, y, z));
    this.object.position.copy(at);
    this.side.copy(x);
  }

  /** It flies out of his hands: from where it is now, moving with `vel` (card units / s), spinning a little. */
  drop(vel: THREE.Vector3): void {
    this.state = 'loose';
    this.holder = null;
    const dir = new THREE.Vector3(0, 1, 0).applyQuaternion(this.object.quaternion);
    this.grip.copy(this.object.position);
    this.head.copy(this.grip).addScaledVector(dir, this.len);
    const dt = 1 / 60;
    // the head end flung a little harder than the grip: it turns over as it goes
    const spin = new THREE.Vector3(Math.random() - 0.5, 0.5, Math.random() - 0.5).multiplyScalar(0.08);
    this.gripPrev.copy(this.grip).addScaledVector(vel, -dt);
    this.headPrev.copy(this.head).addScaledVector(vel, -dt).addScaledVector(spin, -dt);
  }

  /** Physics while loose, fading once gone. `up` is real-world up in slab space; `width` and `depth` the slab's. */
  update(dt: number, up: THREE.Vector3, solids: BodySolids, width: number, depth: number): void {
    if (this.state === 'gone') {
      this.fade = Math.max(0, this.fade - dt / FADE_S);
      for (const m of this.mats) m.opacity = this.fade;
      this.fall(dt, up, solids, width, depth);
      if (this.fade <= 0) {
        // there is a spare in the cabin
        this.state = 'house';
        this.fade = 1;
        for (const m of this.mats) m.opacity = 1;
      }
    } else if (this.state === 'loose') {
      this.fall(dt, up, solids, width, depth);
      // over the edge: it falls on, out of the world
      const m = this.middle;
      if (Math.abs(m.x) > width / 2 + 0.004 || m.z < -0.004 || m.z > depth + 0.004) this.state = 'gone';
    }
    this.object.visible = this.state !== 'house';
  }

  /** Whether it has come to rest (lying still where it landed). */
  get still(): boolean {
    return this.state === 'loose' && this.grip.distanceTo(this.gripPrev) + this.head.distanceTo(this.headPrev) < 1e-5;
  }

  /** Lost for good (e.g. where he can not get to it): it fades and the spare in the cabin is used. */
  lose(): void {
    if (this.state === 'loose') this.state = 'gone';
  }

  private fall(dt: number, up: THREE.Vector3, solids: BodySolids, width: number, depth: number): void {
    const g = this.tmp.copy(up).multiplyScalar(-G * dt * dt);
    for (const [p, q] of [[this.grip, this.gripPrev], [this.head, this.headPrev]] as const) {
      const v = new THREE.Vector3().subVectors(p, q);
      q.copy(p);
      p.add(v.multiplyScalar(0.998)).add(g);
    }
    const m = this.middle;
    solids.focus(m.x, m.z);
    // the ground holds it only over the slab
    const onSlab = (p: THREE.Vector3) => Math.abs(p.x) < width / 2 && p.z > 0 && p.z < depth;
    for (let it = 0; it < 4; it++) {
      // rigid
      const d = new THREE.Vector3().subVectors(this.head, this.grip);
      const l = d.length() || 1e-9;
      const c = (l - this.len) / l / 2;
      this.grip.addScaledVector(d, c);
      this.head.addScaledVector(d, -c);
      for (const [p, q, r] of [[this.grip, this.gripPrev, R_GRIP], [this.head, this.headPrev, this.rHead]] as const) {
        const ground = onSlab(p);
        for (let k = 0; k < 4; k++) {
          const dist = solids.dist(p, ground) - r;
          if (dist >= 0) break;
          solids.normal(p, this.n, ground);
          p.addScaledVector(this.n, -dist);
          // friction against it (static up to MU), no bounce
          const v = new THREE.Vector3().subVectors(p, q);
          const vn = v.dot(this.n);
          if (vn < 0) v.addScaledVector(this.n, -vn);
          const press = Math.max(0, up.dot(this.n)) * G * dt * dt;
          const vt = v.length();
          if (vt <= MU * press * 2) v.set(0, 0, 0);
          else v.multiplyScalar(1 - (MU * press * 2) / vt);
          q.copy(p).sub(v);
        }
      }
    }
    // draw it where the points are
    const dir = new THREE.Vector3().subVectors(this.head, this.grip).normalize();
    this.place(this.grip, dir, this.side);
  }
}
