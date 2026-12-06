import * as THREE from 'three';
import { easeOutCubic, segment } from './anim';
import { Builder, box, cyl, mat, xf } from './build';
import { BASE, DEPTH, INSET, Land, viewFor, type LandBox, type View } from './terrain';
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
/**
 * The drawn rectangle's lines become a frame of iron bars (radius, card units), lying on the paper exactly
 * over the drawn line; the chains hang from rings on the top bar.
 */
export const BAR_R = 0.014;
export const TOP_Y = 0.5;
/** The hinge: on the rectangle's bottom edge, just inside the drawn line. */
const HINGE_Y = -0.5 + INSET;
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
/** The frame starts out as the drawn line itself, so it is ink-dark and never paper-tinted. */
const frameIron = mat('#211f1d', { metalness: 0.45, roughness: 0.5, map: textures().stone, tile: 24 });
frameIron.userData.paperTint = true;
/**
 * Iron has nothing to mirror here (no surroundings are drawn), so it would be flat black: a sheen of the
 * sky's light where a bar or a link turns away from the eye and towards the sky makes it read as round,
 * worked metal. `ironSheen` fades it in as the frame rises out of the drawn line (at first it *is* the line).
 */
export const ironSheen = { value: 0 };
for (const m of [iron, frameIron]) {
  m.onBeforeCompile = (shader) => {
    shader.uniforms.uIronSheen = ironSheen;
    shader.fragmentShader = shader.fragmentShader
      .replace('void main() {', 'uniform float uIronSheen;\nvoid main() {')
      .replace(
        '#include <lights_fragment_end>',
        /* glsl */ `#include <lights_fragment_end>
	#if NUM_HEMI_LIGHTS > 0
	{
		float rim = 1.0 - saturate( dot( geometryNormal, geometryViewDir ) );
		float sky = 0.5 + 0.5 * dot( geometryNormal, hemisphereLights[ 0 ].direction );
		reflectedLight.indirectSpecular += hemisphereLights[ 0 ].skyColor * ( ( 0.035 + 0.5 * rim * rim * rim ) * sky * sky * uIronSheen );
	}
	#endif`,
      );
  };
  m.customProgramCacheKey = () => 'iron';
}
const planks = [mat('#7a6249', { map: textures().wood, tile: 6 }), mat('#6c5641', { map: textures().wood, tile: 6 })];

/**
 * A slab of landscape on a plank deck, hinged on the rectangle's bottom edge and held by two chains hanging
 * from the top bar of a frame of iron bars that rises out of the drawn rectangle's lines. Folded (p = 0) it
 * lies flat over the rectangle; open (p = 1) it sticks straight out of the card.
 *
 * Two layers: `surface` is the card's (card units: the deck, the soil block, and with them the frame and
 * chains), and `ground` inside it is the land's, scaled by the zoom as a whole (the one zoom transform).
 * Everything standing or living on the landscape goes into `ground`, in slab space (land units, y = 0 the
 * top of the soil block, see terrain.ts); none of it knows the zoom.
 */
export class Drawbridge {
  readonly group = new THREE.Group();
  /** Rotates about the hinge. +z points away from the card, y up from the soil top. */
  readonly surface = new THREE.Group();
  /** The land layer: slab space (land units), scaled by the zoom. */
  readonly ground = new THREE.Group();
  readonly land = new Land();
  /** The slab's width, card units. */
  width = 0;
  /** The window of the landscape on the slab (terrain.ts), and its magnification. */
  view: View = { x0: 0, z0: 0, width: 1, depth: 1, zoom: 1, pan: 0 };
  get zoom(): number {
    return this.view.zoom;
  }
  /** 0..1, how far the hills have risen out of the flat slab. */
  rise = 0;
  /** 0..1, the slab's thickness relative to its full size. */
  private thick = 1;
  private deck = new THREE.Group();
  private chains: THREE.InstancedMesh;
  /** The bars on the drawn lines, with the rings for the chains. */
  readonly frame = new THREE.Group();
  /** The rectangle's width / height the frame was built for. */
  aspect = 1;

  constructor() {
    this.surface.position.y = HINGE_Y;
    this.ground.add(this.land.group);
    this.surface.add(this.ground, this.land.base, this.deck);
    this.group.add(this.surface);

    // oval links, long axis along y
    const link = new THREE.TorusGeometry(0.0105, 0.003, 6, 12);
    link.scale(1, 1.5, 1);
    // hanging from the frame, the chains start as specks on the drawn line: dark like it, never paper-tinted
    this.chains = new THREE.InstancedMesh(link, frameIron, 2 * MAX_LINKS);
    this.chains.castShadow = true;
    this.chains.frustumCulled = false;
    this.group.add(this.chains);

    this.group.add(this.frame);
  }

  /** Iron bars along the drawn rectangle (corner to corner, joints at the corners) and the chain rings. */
  private buildFrame(aspect: number, w: number): void {
    this.frame.traverse((o) => (o as THREE.Mesh).geometry?.dispose());
    this.frame.clear();
    this.aspect = aspect;
    const b = new Builder();
    const a = aspect / 2;
    const bar = cyl(BAR_R, BAR_R, 1, 10);
    for (const y of [-0.5, TOP_Y]) b.add(bar, frameIron, xf([0, y, BAR_R], [0, 0, Math.PI / 2], [1, aspect, 1]));
    for (const x of [-a, a]) b.add(bar, frameIron, xf([x, 0, BAR_R], [0, 0, 0], [1, 1, 1]));
    for (const x of [-a, a]) for (const y of [-0.5, TOP_Y]) b.add(new THREE.SphereGeometry(BAR_R * 1.25, 12, 8), frameIron, xf([x, y, BAR_R]));
    // a ring round the top bar for each chain
    const ring = new THREE.TorusGeometry(BAR_R + 0.007, 0.0035, 6, 14);
    for (const s of [-1, 1]) b.add(ring, frameIron, xf([s * (w / 2 + EYE_OUT), TOP_Y, BAR_R], [0, Math.PI / 2, 0]));
    this.frame.add(b.build());
  }

  /** The slab's width (card units) for a rectangle of this aspect. */
  widthFor(aspect: number): number {
    return Math.round(Math.max(0.3, aspect - 2 * SIDE_INSET) / WIDTH_STEP) * WIDTH_STEP;
  }

  /**
   * Lays the bridge out for a rectangle of this aspect, showing the land at this zoom with `keep` on it
   * (terrain.ts `viewFor`), panned or not. Returns true if the slab was rebuilt.
   */
  layout(aspect: number, zoom: number, keep: LandBox, pan = 0): boolean {
    const w = this.widthFor(aspect);
    if (w === this.width && zoom === this.view.zoom && Math.min(1, Math.max(-1, pan)) === this.view.pan) return false;
    this.view = viewFor(w, zoom, keep, pan);
    this.ground.scale.setScalar(zoom);
    this.land.build(w, this.view);
    if (w !== this.width) {
      this.width = w;
      this.buildDeck(w);
      this.buildFrame(aspect, w);
    }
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
    // folded, the bridge is a flat flap of paper; it gains its thickness as it swings out, and the frame
    // rises out of the drawn lines (flat and ink-dark at first, so it is the line)
    this.thick = 0.02 + 0.98 * easeOutCubic(segment(p, 0, 0.3));
    this.surface.scale.y = this.thick;
    const w = 0.02 + 0.98 * easeOutCubic(segment(p, 0, 0.16));
    this.frame.scale.z = w;
    ironSheen.value = segment(p, 0.12, 0.3);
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
  /** Chain links grow out of the paper along with the frame. */
  private linkScale = new THREE.Vector3(1, 1, 1);
  private zero = new THREE.Matrix4().makeScale(0, 0, 0);
  private e = new THREE.Vector3();
  private a = new THREE.Vector3();
  private d = new THREE.Vector3();
  private p = new THREE.Vector3();

  /** Each chain runs taut from its eyelet up to its ring on the top bar, paying out through the ring as the bridge lowers. */
  private updateChains(): void {
    const th = this.surface.rotation.x, c = Math.cos(th), s = Math.sin(th);
    const xa = this.width / 2 + EYE_OUT;
    for (let side = 0; side < 2; side++) {
      const x = side ? xa : -xa;
      const ey = EYE_Y * this.thick;
      this.e.set(x, ey * c - EYE_Z * s + HINGE_Y, ey * s + EYE_Z * c);
      this.a.set(x, TOP_Y, BAR_R * this.frame.scale.z);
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
