import * as THREE from 'three';
import { easeOutCubic, segment } from './anim';
import { Builder, box, cyl, mat, xf } from './build';
import { BASE, DEPTH, INSET, Land, type View } from './terrain';
import { textures } from './textures';

/** Plank deck under the soil. */
export const DECK = 0.022;
/** Slab width = rectangle width minus this on each side, so folded up the slab and its eyelets stay clear of the drawn line. */
const SIDE_INSET = 0.045;
/** The slab is rebuilt only when its width moves by a step, not on every tiny aspect update. */
const WIDTH_STEP = 0.02;
/** Chain link spacing and the most links one chain can need. */
const PITCH = 0.03;
const MAX_LINKS = 64;
/** Winches sit on the paper just above the rectangle, clear of its drawn line. */
const ANCHOR_Y = 0.56;
/** The hinge: on the rectangle's bottom edge, just inside the drawn line. */
const HINGE_Y = -0.5 + INSET;
/** Where a chain leaves its winch drum, relative to the winch. */
const DRUM_EXIT: [number, number] = [-0.013, 0.03];
/** Chain eyelets: just outside the slab's sides, near the front, level with the deck. */
const EYE_OUT = 0.013;
const EYE_Y = -BASE - DECK / 2;
const EYE_Z = DEPTH - 0.035;

/**
 * Drawbridge lowering: it falls ever faster as gravity's lever arm grows, then the chains catch it with a
 * jolt and a small rebound.
 */
function lower(t: number): number {
  if (t <= 0) return 0;
  const k = 0.72;
  if (t < k) return (t / k) ** 2;
  const u = (t - k) / (1 - k);
  return 1 - 0.06 * Math.abs(Math.sin(u * Math.PI * 2)) * (1 - u) ** 2;
}

const iron = mat('#34312e', { metalness: 0.5, roughness: 0.55, map: textures().stone, tile: 20 });
const planks = [mat('#7a6249', { map: textures().wood, tile: 6 }), mat('#6c5641', { map: textures().wood, tile: 6 })];

/**
 * A slab of landscape on a plank deck, hinged on the rectangle's bottom edge and held by two chains running
 * up to winches on the paper. Folded (p = 0) it lies flat over the rectangle; open (p = 1) it sticks straight
 * out of the card. Things standing on the landscape go into `surface` (y = 0 is the top of the soil base).
 */
export class Drawbridge {
  readonly group = new THREE.Group();
  /** Rotates about the hinge. +z points away from the card, y up from the soil top. */
  readonly surface = new THREE.Group();
  readonly land = new Land();
  width = 0;
  /** 0..1, how far the hills have risen out of the flat slab. */
  rise = 0;
  /** 0..1, the slab's thickness relative to its full size. */
  private thick = 1;
  private deck = new THREE.Group();
  private chains: THREE.InstancedMesh;
  private anchors: THREE.Group[] = [];

  constructor() {
    this.surface.position.y = HINGE_Y;
    this.surface.add(this.land.group, this.land.base, this.deck);
    this.group.add(this.surface);

    // oval links, long axis along y
    const link = new THREE.TorusGeometry(0.0105, 0.003, 6, 12);
    link.scale(1, 1.5, 1);
    this.chains = new THREE.InstancedMesh(link, iron, 2 * MAX_LINKS);
    this.chains.castShadow = true;
    this.chains.frustumCulled = false;
    this.group.add(this.chains);

    const winch = this.winch();
    for (let s = 0; s < 2; s++) {
      const a = s ? winch.clone() : winch;
      this.anchors.push(a);
      this.group.add(a);
    }
  }

  /** Iron winch on the paper: back plate, two cheeks and a drum with chain wound on it. */
  private winch(): THREE.Group {
    const b = new Builder();
    b.add(box(0.064, 0.072, 0.006), iron, xf([0, 0, 0.003]));
    for (const s of [-1, 1]) {
      b.add(box(0.007, 0.042, 0.04), iron, xf([s * 0.022, 0, 0.022]));
      for (const t of [-1, 1]) b.add(new THREE.SphereGeometry(0.0045, 6, 4), iron, xf([s * 0.025, t * 0.029, 0.006]));
    }
    b.add(cyl(0.015, 0.015, 0.034, 12), planks[0], xf([0, 0, 0.026], [0, 0, Math.PI / 2]));
    b.add(cyl(0.0175, 0.0175, 0.026, 10), iron, xf([0, 0, 0.026], [0, 0, Math.PI / 2]));
    const g = b.build();
    g.position.y = ANCHOR_Y;
    return g;
  }

  /** Lays the bridge out for a rectangle of this aspect. Returns true if the slab was rebuilt. */
  layout(aspect: number, view: View): boolean {
    const w = Math.round(Math.max(0.3, aspect - 2 * SIDE_INSET) / WIDTH_STEP) * WIDTH_STEP;
    if (w === this.width) return false;
    this.width = w;
    this.land.build(w, view);
    this.buildDeck(w);
    const xa = w / 2 + EYE_OUT;
    this.anchors[0].position.x = -xa;
    this.anchors[1].position.x = xa;
    return true;
  }

  private buildDeck(w: number): void {
    this.deck.traverse((o) => (o as THREE.Mesh).geometry?.dispose());
    this.deck.clear();
    const b = new Builder();
    const n = Math.max(6, Math.round(w / 0.085));
    const pw = w / n;
    for (let i = 0; i < n; i++) {
      b.add(box(pw - 0.003, DECK, DEPTH), planks[i % 2], xf([-w / 2 + pw * (i + 0.5), -BASE - DECK / 2, DEPTH / 2]));
    }
    // iron bands wrapped round the deck
    for (const z of [0.1, DEPTH - 0.1]) b.add(box(w + 0.006, DECK + 0.006, 0.026), iron, xf([0, -BASE - DECK / 2, z]));
    for (const s of [-1, 1]) {
      // eyelet bracket on the side near the front, a ring for the chain
      b.add(box(0.006, 0.032, 0.05), iron, xf([s * (w / 2 + 0.003), EYE_Y, EYE_Z]));
      b.add(box(EYE_OUT - 0.006, 0.008, 0.008), iron, xf([s * (w / 2 + EYE_OUT / 2), EYE_Y, EYE_Z]));
      b.add(new THREE.TorusGeometry(0.009, 0.0026, 5, 10), iron, xf([s * (w / 2 + EYE_OUT), EYE_Y, EYE_Z], [0, Math.PI / 2, 0]));
    }
    this.deck.add(b.build());
  }

  /** p in 0..1 drives the fold: the bridge lowers first, then the hills rise out of it. */
  apply(p: number): void {
    const b = lower(segment(p, 0, 0.42));
    this.surface.rotation.x = (-Math.PI / 2) * (1 - b);
    // folded, the bridge is a flat flap of paper; it gains its thickness as it swings out, and the winches
    // rise out of the paper
    this.thick = 0.02 + 0.98 * easeOutCubic(segment(p, 0, 0.3));
    this.surface.scale.y = this.thick;
    const w = 0.02 + 0.98 * easeOutCubic(segment(p, 0, 0.16));
    for (const a of this.anchors) a.scale.z = w;
    this.linkScale.setScalar(w);
    this.rise = easeOutCubic(segment(p, 0.38, 0.24));
    this.land.group.scale.y = Math.max(1e-3, this.rise);
    this.land.group.visible = this.rise > 0.002;
    this.updateChains();
    this.group.visible = p > 0;
  }

  private m = new THREE.Matrix4();
  private q = new THREE.Quaternion();
  private q2 = new THREE.Quaternion();
  private turn = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI / 2);
  private up = new THREE.Vector3(0, 1, 0);
  /** Chain links grow out of the paper along with the winches. */
  private linkScale = new THREE.Vector3(1, 1, 1);
  private zero = new THREE.Matrix4().makeScale(0, 0, 0);
  private e = new THREE.Vector3();
  private a = new THREE.Vector3();
  private d = new THREE.Vector3();
  private p = new THREE.Vector3();

  /** Each chain runs taut from its eyelet to the winch; links are paid out from the winch as the bridge lowers. */
  private updateChains(): void {
    const th = this.surface.rotation.x, c = Math.cos(th), s = Math.sin(th);
    const xa = this.width / 2 + EYE_OUT;
    for (let side = 0; side < 2; side++) {
      const x = side ? xa : -xa;
      const ey = EYE_Y * this.thick;
      this.e.set(x, ey * c - EYE_Z * s + HINGE_Y, ey * s + EYE_Z * c);
      this.a.set(x, ANCHOR_Y + DRUM_EXIT[0], DRUM_EXIT[1]);
      this.d.subVectors(this.a, this.e);
      const len = this.d.length();
      this.d.divideScalar(len || 1);
      this.q.setFromUnitVectors(this.up, this.d);
      for (let k = 0; k < MAX_LINKS; k++) {
        const i = side * MAX_LINKS + k;
        const dist = 0.008 + k * PITCH;
        if (dist > len - 0.012) {
          this.chains.setMatrixAt(i, this.zero);
          continue;
        }
        this.p.copy(this.e).addScaledVector(this.d, dist);
        this.q2.copy(this.q);
        if (k % 2) this.q2.multiply(this.turn);
        this.m.compose(this.p, this.q2, this.linkScale);
        this.chains.setMatrixAt(i, this.m);
      }
    }
    this.chains.instanceMatrix.needsUpdate = true;
  }
}
