/**
 * What a villager wears through the year (season.ts):
 *  - spring: a flat wool cap, the everyday tunic
 *  - summer: wilderness clothes: a wide-brimmed felt hat, a light linen shirt, a leather belt pouch
 *  - autumn: the cap again, and a long wool scarf
 *  - winter: a knitted hat with a bobble, a thick wool coat (body and arms fuller), and the scarf
 *
 * The scarf is simulated: two tails hanging from a loop round the neck, each a chain of points (Verlet)
 * under real gravity, dragged by the wind, swinging with every step and turn (they hang from the moving
 * neck), and kept out of his body (a capsule along the spine). So it streams out behind him in a gale,
 * hangs straight down when it is still, and flaps as he walks or falls.
 *
 * Everything is in slab space (the scarf), or rides on the head (hats).
 */
import * as THREE from 'three';
import { mat } from './build';
import { DIMS, HEIGHT, Segment, type Body, type Look } from './body';

const H = HEIGHT;
const NODES = 7;
const SEG = 0.048 * H;
const G = 0.44;

type Kind = 'spring' | 'summer' | 'autumn' | 'winter';

/** Per villager: the colours of their seasonal things. */
export interface Wardrobe {
  scarf: string;
  coat: string;
  shirt: string;
  hat: string;
}
export const WARDROBES: Wardrobe[] = [
  { scarf: '#a8382a', coat: '#5a4030', shirt: '#c9b48e', hat: '#6b5338' },
  { scarf: '#d1a63c', coat: '#3c4c5e', shirt: '#d8cfb4', hat: '#5d6b4a' },
];

export class Outfit {
  /** The scarf's tails (slab space; add with the body). */
  readonly object = new THREE.Group();
  /** Materials of everything here (to clip, shade and wet with the body). */
  readonly materials: THREE.MeshStandardMaterial[] = [];
  /** The tunic's colour this season (the body's own, or the coat, or the linen shirt). */
  readonly tunic = new THREE.Color();
  kind: Kind = 'spring';
  private hats: Record<'cap' | 'brim' | 'beanie', THREE.Object3D>;
  private ring: THREE.Mesh;
  private tails: { p: THREE.Vector3[]; q: THREE.Vector3[]; segs: Segment[] }[] = [];
  private scarfOn = false;
  private fresh = true;
  private tmp = new THREE.Vector3();
  private tmp2 = new THREE.Vector3();
  /** scratch, so the simulation makes nothing new each frame */
  private s1 = new THREE.Vector3();
  private s2 = new THREE.Vector3();
  private s3 = new THREE.Vector3();
  private s4 = new THREE.Vector3();
  private anchor = new THREE.Vector3();
  private zAxis = new THREE.Vector3(0, 0, 1);

  constructor(private body: Body, private look: Look, private wear: Wardrobe) {
    const R = DIMS.HEAD_R;
    const m = (c: string) => {
      const x = mat(c, { roughness: 0.95 });
      this.materials.push(x);
      return x;
    };
    const hatMat = m(wear.hat), wool = m(wear.scarf), straw = m('#b89a62'), band = m('#3b2f25');
    // a flat cap with a short peak
    const cap = new THREE.Group();
    cap.add(new THREE.Mesh(new THREE.SphereGeometry(R * 1.12, 12, 6, 0, Math.PI * 2, 0, Math.PI * 0.45).scale(1, 0.7, 1.08).translate(0, R * 0.3, 0), hatMat));
    cap.add(new THREE.Mesh(new THREE.CylinderGeometry(R * 0.7, R * 0.7, R * 0.08, 10, 1, false, -Math.PI / 2, Math.PI).scale(1, 1, 0.75).translate(0, R * 0.45, R * 0.55), hatMat));
    // a wide-brimmed hat
    const brim = new THREE.Group();
    brim.add(new THREE.Mesh(new THREE.CylinderGeometry(R * 2, R * 2, R * 0.08, 16).translate(0, R * 0.55, 0), straw));
    brim.add(new THREE.Mesh(new THREE.CylinderGeometry(R * 0.8, R * 0.95, R * 0.8, 12).translate(0, R * 0.95, 0), straw));
    brim.add(new THREE.Mesh(new THREE.CylinderGeometry(R * 0.97, R * 0.97, R * 0.18, 12).translate(0, R * 0.66, 0), band));
    // a knitted hat with a folded band and a bobble
    const beanie = new THREE.Group();
    beanie.add(new THREE.Mesh(new THREE.SphereGeometry(R * 1.13, 12, 8, 0, Math.PI * 2, 0, Math.PI * 0.55).translate(0, R * 0.2, -R * 0.03), wool));
    beanie.add(new THREE.Mesh(new THREE.TorusGeometry(R * 1.04, R * 0.16, 6, 14).rotateX(Math.PI / 2).translate(0, R * 0.15, -R * 0.03), wool));
    beanie.add(new THREE.Mesh(new THREE.SphereGeometry(R * 0.33, 8, 6).translate(0, R * 1.32, -R * 0.03), m('#efe9dc')));
    this.hats = { cap, brim, beanie };
    for (const h of Object.values(this.hats)) {
      h.traverse((o) => ((o as THREE.Mesh).castShadow = false));
      h.visible = false;
      body.headObject.add(h);
    }
    // the scarf: a loop round the neck and two tails
    this.ring = new THREE.Mesh(new THREE.TorusGeometry(0.07 * H, 0.025 * H, 6, 12), wool);
    this.ring.castShadow = false;
    this.object.add(this.ring);
    for (let t = 0; t < 2; t++) {
      const segs: Segment[] = [];
      for (let i = 0; i < NODES - 1; i++) {
        const s = new Segment(SEG * 0.7, 0.022 * H, wool, 0.45);
        s.mesh.castShadow = false;
        segs.push(s);
        this.object.add(s.mesh);
      }
      this.tails.push({ p: Array.from({ length: NODES }, () => new THREE.Vector3()), q: Array.from({ length: NODES }, () => new THREE.Vector3()), segs });
    }
    this.object.visible = false;
    this.tunic.set(look.tunic);
  }

  /**
   * `year` 0..1 (season.ts), `cold` 0..1, `wind` the wind in slab space; `shown` false while he is not
   * drawn (indoors): the scarf starts hanging again when he comes out.
   */
  update(dt: number, year: number, cold: number, wind: THREE.Vector3, shown: boolean): void {
    const q = Math.floor((((year % 1) + 1) % 1) * 8);
    const kind: Kind = q < 2 ? 'spring' : q < 4 ? 'summer' : q < 6 ? 'autumn' : 'winter';
    this.kind = kind;
    this.hats.cap.visible = kind === 'spring' || kind === 'autumn';
    this.hats.brim.visible = kind === 'summer';
    this.hats.beanie.visible = kind === 'winter';
    // the coat makes him fuller; the shirt is light linen
    const thick = kind === 'winter' ? 1 : 0;
    const C = this.body.clothMeshes;
    C.torso.scale.set(1 + 0.2 * thick, 1, 1 + 0.25 * thick);
    for (const u of C.upper) u.scale.set(1 + 0.35 * thick, 1, 1 + 0.35 * thick);
    for (const f of C.fore) f.scale.set(1 + 0.25 * thick, 1, 1 + 0.25 * thick);
    this.tunic.set(kind === 'winter' ? this.wear.coat : kind === 'summer' ? this.wear.shirt : this.look.tunic);
    // the scarf when it is chilly, never in summer
    this.scarfOn = kind !== 'summer' && (kind !== 'spring' || cold > 0.3);
    this.object.visible = this.scarfOn && shown;
    if (!this.object.visible) {
      this.fresh = true;
      return;
    }
    this.simulate(Math.min(dt, 1 / 20), wind);
  }

  private simulate(dt: number, wind: THREE.Vector3): void {
    const b = this.body, spine = b.spine, fwd = b.forward, right = b.right;
    // the loop round the neck
    const neck = this.tmp.copy(b.neck).addScaledVector(spine, -0.035 * H);
    this.ring.position.copy(neck);
    this.ring.quaternion.setFromUnitVectors(this.zAxis, spine);
    const down = this.tmp2.copy(b.gravityUp).multiplyScalar(-G);
    for (let t = 0; t < 2; t++) {
      const T = this.tails[t];
      // hanging from the front of the loop, a little to one side
      const anchor = this.anchor.copy(neck).addScaledVector(fwd, 0.06 * H).addScaledVector(right, (t ? 1 : -1) * 0.025 * H);
      if (this.fresh) {
        for (let i = 0; i < NODES; i++) {
          T.p[i].copy(anchor).addScaledVector(b.gravityUp, -SEG * i);
          T.q[i].copy(T.p[i]);
        }
      }
      // Verlet: inertia, gravity, the wind dragging it (relative to how it moves already)
      for (let i = 1; i < NODES; i++) {
        const p = T.p[i], prev = T.q[i];
        const v = this.s1.subVectors(p, prev).divideScalar(dt);
        const drag = this.s2.copy(wind).multiplyScalar(0.9 + 0.25 * Math.sin(i * 1.7 + performance.now() * 0.004 + t)).sub(v).multiplyScalar(1.6);
        prev.copy(p);
        p.addScaledVector(v, dt * 0.985).addScaledVector(down, dt * dt).addScaledVector(drag, dt * dt);
      }
      T.p[0].copy(anchor);
      T.q[0].copy(anchor);
      for (let it = 0; it < 4; it++) {
        for (let i = 1; i < NODES; i++) {
          const a = T.p[i - 1], c = T.p[i];
          const d = this.s1.subVectors(c, a);
          const l = d.length() || 1e-9;
          c.copy(a).addScaledVector(d, SEG / l);
        }
        // out of his body: a capsule along the spine, a bit fuller than the chest
        for (let i = 1; i < NODES; i++) {
          const c = T.p[i];
          const rel = this.s1.subVectors(c, b.pelvis);
          const along = THREE.MathUtils.clamp(rel.dot(spine), 0, b.neck.distanceTo(b.pelvis));
          const axis = this.s3.copy(b.pelvis).addScaledVector(spine, along);
          const off = this.s4.subVectors(c, axis);
          const r = 0.12 * H, dl = off.length();
          if (dl < r) c.copy(axis).addScaledVector(dl > 1e-6 ? off.divideScalar(dl) : fwd, r);
        }
      }
      for (let i = 0; i < NODES - 1; i++) T.segs[i].set(T.p[i], T.p[i + 1], fwd);
    }
    this.fresh = false;
  }
}
