/**
 * Everything standing on the landscape: the log cabin, a storehouse on stilts, the campfire, a woodpile,
 * and scattered pines, rocks and grass tufts. Single props are built with their base at y = 0, centred on
 * x = z = 0, front facing +z, in landscape units.
 */
import * as THREE from 'three';
import { mergeGeometries, mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import { easeOutBack, segment } from './anim';
import { Builder, box, cyl, mat, rng, xf } from './build';
import { DEPTH, SITES, ground, pathDist, toSlab, type View } from './terrain';
import { textures } from './textures';
import type { SeasonState } from './season';

/**
 * The solid outline of a building, in its own coordinates (base at y = 0, front +z), for things that must
 * not pass through it (smoke): walls inside |x| < halfX, |z| < halfZ, up to the eaves, then a gable roof
 * whose ridge runs along x.
 */
export interface Solid {
  halfX: number;
  halfZ: number;
  eave: number;
  ridge: number;
}

/**
 * The ground a prop takes up, in its own coordinates (the character walks around it): circles and boxes
 * (`rot` turns a box about y, as Object3D.rotation.y does).
 */
export type Footprint = { x: number; z: number; r: number } | { x: number; z: number; hx: number; hz: number; rot?: number };

/**
 * A solid block for the character's limbs to stay out of (and his hands to land on): a footprint extruded
 * from y0 (default 0) up to h, in the prop's own coordinates. Props list them in `userData.blocks`; without
 * that, their footprints are used, with `userData.blockHeight`.
 */
export type Block = Footprint & { h: number; y0?: number };

/** A flat raised top (in the prop's own coordinates, height y above its base) to walk on. */
export interface Surface {
  x: number;
  z: number;
  hx: number;
  hz: number;
  y: number;
}

/** What a prop's animation may react to. Vectors are in the prop's parent space (the bridge surface). */
export interface PropEnv {
  /** 0 by day, 1 at night */
  night: number;
  /** real-world up (unit) */
  up: THREE.Vector3;
  /** wind velocity, card units / s */
  wind: THREE.Vector3;
  /** the time of year's state (season.ts) */
  season?: SeasonState;
  /** how well the campfire burns, 0 out .. 1 (village.ts) */
  fire?: number;
}

export interface Prop {
  readonly object: THREE.Object3D;
  /** Idle animation; `t` is seconds since the world was created, `shown` is 0..1 how far it has popped in. */
  tick?(t: number, shown: number, env: PropEnv): void;
}

const T = textures();
/** The props' share of the palette: weathered spruce, grey shingles, field stone. */
const M = {
  log: mat('#8a6e52', { map: T.wood, tile: 10 }),
  log2: mat('#7c6249', { map: T.wood, tile: 10 }),
  core: Object.assign(mat('#1d1610'), { userData: { tile: 8, noWet: true } }),
  plank: mat('#866a4e', { map: T.wood, tile: 9 }),
  plank2: mat('#765d45', { map: T.wood, tile: 9 }),
  door: mat('#4f3c2b', { map: T.wood, tile: 12 }),
  roof: mat('#5f544b', { map: T.shingle, tile: 7 }),
  stone: mat('#8d8880', { map: T.stone, tile: 12 }),
  stone2: mat('#77736c', { map: T.stone, tile: 12 }),
  iron: mat('#33302d', { metalness: 0.5, roughness: 0.55 }),
  trim: mat('#a89678', { map: T.wood, tile: 14 }),
  bark: mat('#5a4636', { map: T.bark, tile: 14 }),
  ember: mat('#3a1d12', { emissive: '#ff4a10', emissiveIntensity: 0.8 }),
};

/** Gable roof with its ridge along x over walls `w` × `d` whose tops are at `top`. Returns the ridge height. */
function gableRoof(b: Builder, w: number, d: number, top: number, rise: number, gableMat: THREE.Material, over = 0.045): number {
  const tri = new THREE.Shape([new THREE.Vector2(-d / 2, 0), new THREE.Vector2(d / 2, 0), new THREE.Vector2(0, rise)]);
  const gable = new THREE.ExtrudeGeometry(tri, { depth: 0.02, bevelEnabled: false }).translate(0, 0, -0.01).rotateY(Math.PI / 2);
  for (const s of [-1, 1]) b.add(gable, gableMat, xf([s * (w / 2 - 0.006), top, 0]));
  const ridgeY = top + rise + 0.01;
  const a = Math.atan2(rise, d / 2);
  const L = (d / 2 + over) / Math.cos(a);
  const rw = w + 2 * over, th = 0.012;
  for (const s of [-1, 1]) {
    b.within(xf([0, ridgeY - (Math.sin(a) * L) / 2, (s * Math.cos(a) * L) / 2], [s * a, 0, 0]), () => {
      b.add(box(rw, th, L), M.roof);
      // barge boards along the gable edges
      for (const e of [-1, 1]) b.add(box(0.008, th + 0.012, L), M.plank2, xf([(e * rw) / 2, -0.003, 0]));
    });
  }
  b.add(box(rw + 0.004, 0.012, 0.022), M.plank2, xf([0, ridgeY + 0.004, 0], [Math.PI / 4, 0, 0]));
  return ridgeY;
}

export function cabin(): Prop {
  const b = new Builder();
  const W = 0.3, D = 0.22, r = 0.0115, rows = 6, f = 0.014;
  const H = f + rows * 2 * r; // top of the front and back walls; the side walls are a half log higher
  const logX = cyl(r, r, 1).rotateZ(Math.PI / 2);
  const logZ = cyl(r, r, 1).rotateX(Math.PI / 2);
  const R = rng(3);
  b.add(box(W + 0.035, f, D + 0.035), M.stone, xf([0, f / 2, 0]));
  // the doorway: an opening through the front wall's lower logs into a dark entry behind it
  const dx = -0.04, dw = 0.058, dh = 0.092, half = dw / 2 + 0.002;
  const cw = W - 0.01, cd = D - 0.01, ch = H + r - f, entry = 0.068;
  const coreBox = (x0: number, x1: number, z0: number, z1: number, y0: number, y1: number) =>
    b.add(box(x1 - x0, y1 - y0, z1 - z0), M.core, xf([(x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2]));
  coreBox(-cw / 2, dx - half, -cd / 2, cd / 2, f, f + ch);
  coreBox(dx + half, cw / 2, -cd / 2, cd / 2, f, f + ch);
  coreBox(dx - half, dx + half, -cd / 2, cd / 2 - entry, f, f + ch);
  coreBox(dx - half, dx + half, cd / 2 - entry, cd / 2, f + dh, f + ch);
  for (let i = 0; i < rows; i++) {
    for (const s of [-1, 1]) {
      // logs vary a little in thickness and length, like hewn timber
      const k = 0.94 + R() * 0.1;
      const x0 = (R() - 0.5) * 0.01, len = W + 0.045 + R() * 0.02, m = R() < 0.5 ? M.log : M.log2;
      const y = f + r + i * 2 * r;
      if (s > 0 && y - r < f + dh - 0.002) {
        // cut for the doorway
        const a = x0 - len / 2, e = x0 + len / 2;
        b.add(logX, m, xf([(a + dx - half) / 2, y, (s * D) / 2], [0, 0, 0], [dx - half - a, k, k]));
        b.add(logX, m, xf([(dx + half + e) / 2, y, (s * D) / 2], [0, 0, 0], [e - dx - half, k, k]));
      } else b.add(logX, m, xf([x0, y, (s * D) / 2], [0, 0, 0], [len, k, k]));
      b.add(logZ, R() < 0.5 ? M.log2 : M.log, xf([(s * W) / 2, f + 2 * r + i * 2 * r, (R() - 0.5) * 0.01], [0, 0, 0], [k, k, D + 0.045 + R() * 0.02]));
    }
  }
  const top = H + r;
  const ridgeY = gableRoof(b, W, D + 2 * r, top, 0.085, M.plank);

  // stone chimney through the back slope
  const chx = W / 2 - 0.075, chz = -0.035, chTop = ridgeY + 0.055;
  b.add(box(0.046, chTop - H, 0.046), M.stone, xf([chx, (chTop + H) / 2, chz]));
  b.add(box(0.054, 0.01, 0.054), M.stone2, xf([chx, chTop, chz]));

  // door with frame and handle, a window, a step stone
  const zf = D / 2 + r + 0.002;
  for (const s of [-1, 1]) b.add(box(0.008, 0.1, 0.01), M.trim, xf([dx + s * 0.033, f + 0.05, zf + 0.001]));
  b.add(box(0.074, 0.01, 0.01), M.trim, xf([dx, f + 0.1, zf + 0.001]));
  const glass = mat('#2a2622', { emissive: '#ffb35c', emissiveIntensity: 0, roughness: 0.3 });
  b.add(box(0.046, 0.038, 0.008), glass, xf([0.075, f + 0.08, zf]));
  b.add(box(0.05, 0.005, 0.01), M.trim, xf([0.075, f + 0.08, zf + 0.002]));
  b.add(box(0.005, 0.042, 0.01), M.trim, xf([0.075, f + 0.08, zf + 0.002]));
  b.add(box(0.056, 0.008, 0.016), M.trim, xf([0.075, f + 0.058, zf + 0.004]));
  b.add(box(0.075, 0.01, 0.035), M.stone, xf([dx, 0.005, D / 2 + 0.04]));

  const g = b.build();
  // the door leaf, hinged on its left edge in the middle of the wall; it swings inwards (rotation.y > 0)
  const hinge = new THREE.Group();
  hinge.position.set(dx - dw / 2, f, D / 2 + 0.002);
  const leaf = new THREE.Mesh(box(dw, dh, 0.008).translate(dw / 2, dh / 2, 0), M.door);
  const knob = new THREE.Mesh(new THREE.SphereGeometry(0.004, 8, 6), M.iron);
  knob.position.set(dw - 0.01, 0.045, 0.006);
  const knobIn = new THREE.Object3D();
  knobIn.position.set(dw - 0.01, 0.045, -0.006);
  leaf.add(knob, knobIn);
  leaf.castShadow = leaf.receiveShadow = knob.castShadow = true;
  hinge.add(leaf);
  g.add(hinge);
  g.userData.door = { hinge, knob, knobIn };
  g.userData.smokeFrom = new THREE.Vector3(chx, chTop + 0.006, chz);
  g.userData.solid = { halfX: W / 2 + 0.045, halfZ: (D + 2 * r) / 2 + 0.045, eave: top, ridge: ridgeY } satisfies Solid;
  g.userData.footprint = [{ x: 0, z: 0, hx: (W + 0.045) / 2, hz: (D + 2 * r + 0.02) / 2 }] satisfies Footprint[];
  // solid for his limbs: the walls with the doorway open, the dark entry behind it, the stone footing
  const wx = (W + 0.06) / 2, wz = D / 2 + r;
  g.userData.blocks = [
    { x: (-wx + dx - half) / 2, z: 0, hx: (dx - half + wx) / 2, hz: wz, h: top },
    { x: (wx + dx + half) / 2, z: 0, hx: (wx - dx - half) / 2, hz: wz, h: top },
    { x: dx, z: (-wz + cd / 2 - entry) / 2, hx: half, hz: (cd / 2 - entry + wz) / 2, h: top },
    { x: dx, z: (cd / 2 - entry + wz) / 2, hx: half, hz: (wz - cd / 2 + entry) / 2, y0: f + dh, h: top },
    { x: 0, z: 0, hx: (W + 0.035) / 2, hz: (D + 0.035) / 2, h: f },
    { x: dx, z: D / 2 + 0.04, hx: 0.0375, hz: 0.0175, h: 0.01 },
  ] satisfies Block[];
  // the door (its foot, on the front wall), and dry spots under the front eaves
  // raised ground he walks on: the stone footing (indoors) and the step stone
  g.userData.surfaces = [
    { x: 0, z: 0, hx: (W + 0.035) / 2, hz: (D + 0.035) / 2, y: f },
    { x: dx, z: D / 2 + 0.04, hx: 0.0375, hz: 0.0175, y: 0.01 },
  ] satisfies Surface[];
  g.userData.spots = { door: new THREE.Vector3(dx, 0, zf), inside: new THREE.Vector3(dx, 0, D / 2 - 0.04), eaves: [new THREE.Vector3(0.085, 0, zf + 0.032), new THREE.Vector3(-0.115, 0, zf + 0.032)] };
  return {
    object: g,
    tick(t, shown, { night }) {
      glass.emissiveIntensity = night * shown * (1.5 + 0.1 * Math.sin(t * 9) * Math.sin(t * 3.7));
    },
  };
}

/** Storehouse on stilts with flat stones on the posts against mice, a wider upper storey, and loose steps. */
export function storehouse(): Prop {
  const b = new Builder();
  const pw = 0.115, pd = 0.095, post = 0.05;
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      b.add(cyl(0.008, 0.009, post, 8), M.log2, xf([sx * 0.042, post / 2, sz * 0.032]));
      b.add(cyl(0.017, 0.019, 0.007, 9), M.stone, xf([sx * 0.042, post + 0.0035, sz * 0.032]));
    }
  }
  const y0 = post + 0.007, bh = 0.072;
  b.add(box(pw + 0.012, 0.012, pd + 0.012), M.log2, xf([0, y0 + 0.006, 0]));
  b.add(box(pw, bh, pd), M.core, xf([0, y0 + 0.012 + bh / 2, 0]));
  // vertical boards
  const n = 7;
  for (let i = 0; i < n; i++) {
    const x = -pw / 2 + (pw / n) * (i + 0.5);
    b.add(box(pw / n - 0.0015, bh, 0.006), i % 2 ? M.plank : M.plank2, xf([x, y0 + 0.012 + bh / 2, pd / 2]));
    b.add(box(pw / n - 0.0015, bh, 0.006), i % 2 ? M.plank2 : M.plank, xf([x, y0 + 0.012 + bh / 2, -pd / 2]));
  }
  for (const s of [-1, 1]) b.add(box(0.006, bh, pd), M.plank, xf([(s * pw) / 2, y0 + 0.012 + bh / 2, 0]));
  b.add(box(0.034, 0.056, 0.004), M.door, xf([0.02, y0 + 0.012 + 0.03, pd / 2 + 0.004]));
  const y1 = y0 + 0.012 + bh;
  b.add(box(pw + 0.03, 0.03, pd + 0.03), M.plank2, xf([0, y1 + 0.015, 0]));
  const ridge = gableRoof(b, pw + 0.03, pd + 0.03, y1 + 0.03, 0.055, M.plank2, 0.035);
  // steps that stop short of the door
  for (let k = 0; k < 3; k++) b.add(box(0.034, 0.007, 0.018), M.plank, xf([0.02, 0.012 + k * 0.019, pd / 2 + 0.075 - k * 0.018]));
  for (const s of [-1, 1]) b.add(box(0.005, 0.07, 0.006), M.log2, xf([0.02 + s * 0.019, 0.03, pd / 2 + 0.057], [-0.85, 0, 0]));
  const g = b.build();
  g.userData.solid = { halfX: (pw + 0.03) / 2 + 0.035, halfZ: (pd + 0.03) / 2 + 0.035, eave: y1 + 0.03, ridge } satisfies Solid;
  g.userData.footprint = [
    { x: 0, z: 0, hx: 0.06, hz: 0.05 },
    { x: 0.02, z: pd / 2 + 0.045, hx: 0.02, hz: 0.04 },
  ] satisfies Footprint[];
  g.userData.blocks = [
    { x: 0, z: 0, hx: (pw + 0.03) / 2, hz: (pd + 0.03) / 2, y0: y0, h: ridge },
    // the posts on their stones, and the steps
    ...[-1, 1].flatMap((sx) => [-1, 1].map((sz) => ({ x: sx * 0.042, z: sz * 0.032, r: 0.012, h: y0 }))),
    { x: 0.02, z: pd / 2 + 0.05, hx: 0.018, hz: 0.03, h: 0.045 },
  ] satisfies Block[];
  g.userData.spots = { eaves: [new THREE.Vector3(-0.035, 0, pd / 2 + 0.03), new THREE.Vector3(0, 0, -pd / 2 - 0.03)] };
  return { object: g };
}

let glowTex: THREE.Texture | null = null;
function glowTexture(): THREE.Texture {
  if (glowTex) return glowTex;
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d')!;
  const grad = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  grad.addColorStop(0, 'rgba(255,190,110,1)');
  grad.addColorStop(0.35, 'rgba(255,140,60,0.35)');
  grad.addColorStop(1, 'rgba(255,120,40,0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, 64, 64);
  glowTex = new THREE.CanvasTexture(c);
  glowTex.colorSpace = THREE.SRGBColorSpace;
  return glowTex;
}

const Y_AXIS = new THREE.Vector3(0, 1, 0);
const leanTo = new THREE.Vector3();

export function campfire(): Prop {
  const b = new Builder();
  for (let i = 0; i < 10; i++) {
    const a = (i / 10) * Math.PI * 2;
    b.add(new THREE.IcosahedronGeometry(0.011, 1), i % 2 ? M.stone : M.stone2, xf([Math.cos(a) * 0.034, 0.005, Math.sin(a) * 0.034], [i, i * 2, 0], [1, 0.7, 1.15]));
  }
  b.add(cyl(0.024, 0.026, 0.004, 14), M.ember, xf([0, 0.002, 0]));
  for (let k = 0; k < 4; k++) {
    const a = (k * Math.PI) / 2 + 0.4;
    b.within(xf([Math.cos(a) * 0.014, 0, Math.sin(a) * 0.014], [0, -a, 0]), () => b.add(cyl(0.0045, 0.0045, 0.055, 8), M.bark, xf([0, 0.022, 0], [0, 0, 0.45])));
  }
  // a log to sit on, lying across the line to the fire (so whoever sits on it faces the fire), and a stump
  const logRot = Math.atan2(-0.075, 0.025);
  b.add(cyl(0.011, 0.011, 0.075).rotateZ(Math.PI / 2), M.bark, xf([-0.075, 0.011, 0.025], [0, logRot, 0]));
  b.add(cyl(0.013, 0.014, 0.022), M.bark, xf([0.035, 0.011, -0.065]));
  const g = b.build();

  const flameMat = (color: string, opacity: number) =>
    new THREE.MeshBasicMaterial({ color, transparent: true, opacity, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false });
  const flame = new THREE.Group();
  flame.position.y = 0.012;
  const outer = new THREE.Mesh(new THREE.ConeGeometry(0.014, 0.05, 10, 1, true).translate(0, 0.025, 0), flameMat('#ff6a14', 0.6));
  const inner = new THREE.Mesh(new THREE.ConeGeometry(0.008, 0.032, 8, 1, true).translate(0, 0.016, 0), flameMat('#ffd27a', 0.8));
  const licks = [0, 1, 2].map((i) => {
    const m = new THREE.Mesh(new THREE.ConeGeometry(0.005, 0.026, 6, 1, true).translate(0, 0.013, 0), flameMat('#ff8a2a', 0.55));
    const a = (i / 3) * Math.PI * 2;
    m.position.set(Math.cos(a) * 0.011, 0, Math.sin(a) * 0.011);
    return m;
  });
  flame.add(outer, inner, ...licks);
  const glow = new THREE.Sprite(new THREE.SpriteMaterial({ map: glowTexture(), blending: THREE.AdditiveBlending, depthWrite: false, transparent: true, toneMapped: false }));
  glow.position.y = 0.03;
  const light = new THREE.PointLight('#ff9440', 0, 0.6, 1);
  light.position.y = 0.05;
  g.add(flame, glow, light);
  g.userData.smokeFrom = new THREE.Vector3(0, 0.07, 0);
  g.userData.footprint = [
    { x: 0, z: 0, r: 0.046 },
    { x: -0.075, z: 0.025, hx: 0.038, hz: 0.011, rot: logRot },
    { x: 0.035, z: -0.065, r: 0.014 },
  ] satisfies Footprint[];
  g.userData.blocks = [
    { x: 0, z: 0, r: 0.045, h: 0.012 },
    { x: -0.075, z: 0.025, hx: 0.0375, hz: 0.011, rot: logRot, h: 0.022 },
    { x: 0.035, z: -0.065, r: 0.013, h: 0.022 },
  ] satisfies Block[];
  // the top of the log, to sit on
  g.userData.spots = { seat: new THREE.Vector3(-0.075, 0.022, 0.025) };
  return {
    object: g,
    tick(t, shown, { night, up, wind, fire = 1 }) {
      // burning down, or out: smaller flames, less light, the embers dim
      flame.visible = fire > 0.02;
      flame.scale.setScalar(Math.max(0.001, 0.35 + 0.65 * fire));
      M.ember.emissiveIntensity = 0.12 + 0.7 * fire;
      shown *= fire;
      // flames rise against gravity and lean with the wind (the fire is not rotated, so these are its axes)
      leanTo.copy(up).addScaledVector(wind, 1.6).normalize();
      flame.quaternion.setFromUnitVectors(Y_AXIS, leanTo);
      const fl = 0.85 + 0.15 * Math.sin(t * 15) * Math.sin(t * 6.1 + 1);
      outer.scale.set(1, fl, 1);
      inner.scale.set(1, 0.9 + 0.1 * Math.sin(t * 21), 1);
      outer.rotation.y = t * 2;
      licks.forEach((l, i) => l.scale.set(1, 0.6 + 0.4 * Math.abs(Math.sin(t * (9 + i * 3) + i)), 1));
      glow.scale.setScalar((0.08 + 0.1 * night) * fl);
      glow.material.opacity = (0.25 + 0.6 * night) * shown;
      light.intensity = (0.05 + 0.4 * night) * fl * shown;
    },
  };
}

/**
 * A cherry tree for the meadow: a short trunk and spreading limbs under a round crown. Through the year
 * (season.ts, via `tick`): white-pink blossom in spring (its petals fall, leaves.ts), leaves, cherries
 * green then dark red in summer, red-orange leaves falling in autumn, bare limbs in winter. The crown sways
 * a little in the wind.
 */
export function cherry(): Prop {
  const R = rng(77);
  const b = new Builder();
  const trunkH = 0.075;
  b.add(cyl(0.0055, 0.009, trunkH, 8), M.bark, xf([0, trunkH / 2, 0]));
  for (let i = 0; i < 7; i++) {
    const a = i * 0.9 + R() * 0.5, up = 0.45 + R() * 0.45, len = 0.04 + R() * 0.025;
    b.within(xf([0, 0.06 + R() * 0.014, 0], [0, a, 0]), () => {
      b.add(cyl(0.0018, 0.0038, len, 6).translate(0, len / 2, 0), M.bark, xf([0, 0, 0], [0, 0, -up]));
      // a fork near its end
      const end = new THREE.Vector3(0, len * 0.75, 0).applyAxisAngle(new THREE.Vector3(0, 0, 1), -up);
      b.add(cyl(0.001, 0.0018, len * 0.5, 5).translate(0, len * 0.25, 0), M.bark, xf([end.x, end.y, end.z], [0, 0.6, -up + 0.5]));
    });
  }
  const g = b.build();
  // the crown: overlapping lumps (leaves, and the blossom just outside them)
  const lumps: THREE.BufferGeometry[] = [];
  const centres: [number, number, number, number][] = [];
  for (let i = 0; i < 10; i++) {
    const a = R() * 6.28, d = 0.012 + R() * 0.03, r = 0.027 + R() * 0.014;
    const c: [number, number, number, number] = [Math.cos(a) * d, 0.112 + R() * 0.035, Math.sin(a) * d, r];
    centres.push(c);
    const g = new THREE.IcosahedronGeometry(1, 2);
    // lumpy, not smooth balls
    const p = g.attributes.position;
    for (let k = 0; k < p.count; k++) {
      const v = new THREE.Vector3().fromBufferAttribute(p, k);
      v.multiplyScalar(0.85 + 0.3 * Math.abs(Math.sin(v.x * 7.1 + i) * Math.cos(v.y * 6.3 + v.z * 5.7)));
      p.setXYZ(k, v.x, v.y, v.z);
    }
    g.computeVertexNormals();
    lumps.push(g.scale(r, r * 0.8, r).translate(c[0], c[1], c[2]).toNonIndexed());
  }
  const leafGeo = mergeGeometries(lumps)!;
  const blossomGeo = leafGeo.clone().translate(0, -0.125, 0).scale(1.05, 1.05, 1.05).translate(0, 0.125, 0);
  const leafMat = mat('#5d8a3e', { map: T.grass, roughness: 0.9 });
  Object.assign(leafMat.userData, { season: 'cherry', leafCell: 420, porosity: 0.35, wetGloss: 0.7 });
  const blossomMat = mat('#f4cbd8', { map: T.grass, roughness: 0.8 });
  Object.assign(blossomMat.userData, { season: 'blossom', leafCell: 460, porosity: 0.2 });
  const crown = new THREE.Group();
  for (const [geo, m, kind, cell] of [[leafGeo, leafMat, 'cherry', 420], [blossomGeo, blossomMat, 'blossom', 460]] as const) {
    const mesh = new THREE.Mesh(geo, m);
    mesh.castShadow = mesh.receiveShadow = true;
    const depth = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
    Object.assign(depth.userData, { season: kind, leafCell: cell });
    mesh.customDepthMaterial = depth;
    crown.add(mesh);
  }
  // cherries hang under the crown in pairs
  const N = 40;
  const fruit = new THREE.InstancedMesh(new THREE.SphereGeometry(0.0021, 6, 4), mat('#ffffff', { roughness: 0.3 }), N);
  fruit.castShadow = true;
  fruit.frustumCulled = false;
  const spots: THREE.Vector3[] = [];
  for (let i = 0; i < N; i++) {
    const c = centres[Math.floor(R() * centres.length)];
    const dir = new THREE.Vector3(R() - 0.5, -0.2 - R() * 0.8, R() - 0.5).normalize();
    spots.push(new THREE.Vector3(c[0], c[1], c[2]).addScaledVector(dir, c[3] * 1.12));
    fruit.setColorAt(i, new THREE.Color('#ffffff'));
  }
  crown.add(fruit);
  g.add(crown);
  g.userData.footprint = [{ x: 0, z: 0, r: 0.013 }] satisfies Footprint[];
  g.userData.blocks = [{ x: 0, z: 0, r: 0.009, h: trunkH }] satisfies Block[];
  g.userData.crown = { y: 0.12, r: 0.05 };
  const m4 = new THREE.Matrix4(), col = new THREE.Color(), green = new THREE.Color('#8fae4a'), red = new THREE.Color('#7d0f1c');
  return {
    object: g,
    tick(t, _shown, env) {
      // swaying a little in the wind
      const w = env.wind;
      crown.rotation.set(w.z * 0.25 + Math.sin(t * 1.3) * 0.006 * (0.3 + Math.hypot(w.x, w.z) * 6), 0, -w.x * 0.25 + Math.sin(t * 1.1 + 1) * 0.006);
      const s = env.season;
      if (!s) return;
      const shown = Math.round(N * s.cherries);
      for (let i = 0; i < N; i++) {
        const k = i < shown ? 0.7 + 0.3 * s.cherryRipe : 0;
        fruit.setMatrixAt(i, m4.makeScale(k, k, k).setPosition(spots[i]));
        fruit.setColorAt(i, col.copy(green).lerp(red, s.cherryRipe));
      }
      fruit.instanceMatrix.needsUpdate = true;
      if (fruit.instanceColor) fruit.instanceColor.needsUpdate = true;
    },
  };
}

/**
 * The well: a ring of stones round dark water, two posts carrying a little roof and the windlass, its crank
 * at one end; a bucket on a rope. `userData.crank` turns about the axle (x), `userData.bucket` and
 * `userData.rope` are moved by whoever winds it (village.ts): `userData.wind(depth, angle)`.
 */
export function well(): Prop {
  const b = new Builder();
  const R = 0.022, wallH = 0.022;
  for (let i = 0; i < 14; i++) {
    const a = (i / 14) * Math.PI * 2;
    b.add(box(0.011, wallH, 0.007), i % 2 ? M.stone : M.stone2, xf([Math.cos(a) * R, wallH / 2, Math.sin(a) * R], [0, -a + Math.PI / 2, 0]));
  }
  b.add(cyl(R - 0.004, R - 0.004, 0.002, 14), M.core, xf([0, wallH - 0.008, 0]));
  const postH = 0.065;
  for (const s of [-1, 1]) b.add(box(0.004, postH, 0.004), M.plank2, xf([s * (R + 0.002), postH / 2, 0]));
  // a little roof over the windlass
  for (const s of [-1, 1]) b.add(box(2 * R + 0.02, 0.0025, 0.026), M.roof, xf([0, postH + 0.006, s * 0.011], [s * 0.5, 0, 0]));
  const g = b.build();
  const wood = M.plank, dark = M.iron;
  const crank = new THREE.Group();
  crank.position.set(0, 0.048, 0);
  const axle = new THREE.Mesh(cyl(0.004, 0.004, 2 * R + 0.012, 8).rotateZ(Math.PI / 2), wood);
  const arm = new THREE.Mesh(box(0.0018, 0.014, 0.0018).translate(0, 0.007, 0), dark);
  arm.position.x = R + 0.008;
  const grip = new THREE.Mesh(cyl(0.0012, 0.0012, 0.008, 6).rotateZ(Math.PI / 2).translate(0.004, 0.014, 0), wood);
  grip.position.x = R + 0.008;
  const handle = new THREE.Object3D();
  handle.position.set(R + 0.014, 0.014, 0);
  crank.add(axle, arm, grip, handle);
  const bucket = new THREE.Mesh(cyl(0.005, 0.004, 0.007, 8), wood);
  const rope = new THREE.Mesh(cyl(0.0006, 0.0006, 1, 4).translate(0, -0.5, 0), mat('#a08a64'));
  rope.position.set(0, 0.048, 0);
  for (const m of [axle, arm, grip, bucket, rope]) m.castShadow = true;
  g.add(crank, bucket, rope);
  const wind = (depth: number, angle: number) => {
    crank.rotation.x = angle;
    const drop = 0.012 + depth * 0.05;
    bucket.position.set(0, 0.048 - drop - 0.004, 0);
    rope.scale.set(1, drop, 1);
  };
  wind(0, 0);
  g.userData.crank = crank;
  g.userData.handle = handle;
  g.userData.wind = wind;
  g.userData.bucket = bucket;
  g.userData.footprint = [{ x: 0, z: 0, r: R + 0.006 }] satisfies Footprint[];
  g.userData.blocks = [{ x: 0, z: 0, r: R + 0.004, h: wallH }] satisfies Block[];
  g.userData.spots = { stand: new THREE.Vector3(R + 0.03, 0, 0.012) };
  return { object: g };
}

/** A rain barrel by the cabin: where the well water is poured. */
export function barrel(): Prop {
  const b = new Builder();
  b.add(cyl(0.011, 0.0095, 0.024, 12), M.plank2, xf([0, 0.012, 0]));
  for (const y of [0.005, 0.019]) b.add(cyl(0.0113, 0.0113, 0.0018, 12), M.iron, xf([0, y, 0]));
  b.add(cyl(0.0098, 0.0098, 0.0008, 12), M.core, xf([0, 0.022, 0]));
  const g = b.build();
  g.userData.footprint = [{ x: 0, z: 0, r: 0.013 }] satisfies Footprint[];
  g.userData.blocks = [{ x: 0, z: 0, r: 0.0112, h: 0.024 }] satisfies Block[];
  g.userData.spots = { top: new THREE.Vector3(0, 0.024, 0) };
  return { object: g };
}

/**
 * An old post mill: the whole mill house turns on its post to face the wind (slowly, as a miller would
 * push the tail pole round), and its four lattice sails turn with the wind's strength.
 */
export function windmill(): Prop {
  const base = new Builder();
  // the trestle: crossed beams on stone piers, and the post
  for (let i = 0; i < 4; i++) {
    const a = (i / 4) * Math.PI * 2 + Math.PI / 4;
    base.add(box(0.012, 0.008, 0.012), M.stone, xf([Math.cos(a) * 0.032, 0.004, Math.sin(a) * 0.032]));
    base.add(box(0.004, 0.004, 0.05), M.log2, xf([Math.cos(a) * 0.016, 0.02, Math.sin(a) * 0.016], [0.55, -a + Math.PI / 2, 0]));
  }
  base.add(box(0.07, 0.005, 0.005), M.log, xf([0, 0.01, 0], [0, Math.PI / 4, 0]));
  base.add(box(0.07, 0.005, 0.005), M.log, xf([0, 0.01, 0], [0, -Math.PI / 4, 0]));
  base.add(cyl(0.006, 0.007, 0.09, 8), M.log, xf([0, 0.045, 0]));
  const g = base.build();
  // the mill house (turns): a tall box with a curved-ish roof, a door and steps at the back, the tail pole
  const house = new Builder();
  const W = 0.055, D = 0.06, H0 = 0.078, H1 = 0.168;
  house.add(box(W, H1 - H0, D), M.plank, xf([0, (H0 + H1) / 2, 0]));
  for (const s of [-1, 1]) house.add(box(W + 0.008, 0.003, D * 0.6), M.roof, xf([0, H1 + 0.006, s * D * 0.22], [s * 0.45, 0, 0]));
  house.add(box(W + 0.006, 0.003, 0.012), M.roof, xf([0, H1 + 0.012, 0]));
  house.add(box(0.014, 0.024, 0.002), M.door, xf([0, H0 + 0.015, -D / 2 - 0.001]));
  for (let i = 0; i < 8; i++) house.add(box(0.016, 0.002, 0.005), M.plank2, xf([0, H0 - 0.004 - i * 0.009, -D / 2 - 0.008 - i * 0.006], [0.6, 0, 0]));
  house.add(box(0.003, 0.003, 0.09), M.log2, xf([0, 0.045, -D / 2 - 0.035], [0.75, 0, 0]));
  const top = house.build();
  // the sails: on a hub at the front, high up
  const hub = new THREE.Group();
  hub.position.set(0, 0.143, D / 2 + 0.006);
  const sails = new Builder();
  sails.add(cyl(0.005, 0.005, 0.012, 8).rotateX(Math.PI / 2), M.log2);
  for (let i = 0; i < 4; i++) {
    sails.within(xf([0, 0, 0.004], [0, 0, (i * Math.PI) / 2]), () => {
      sails.add(box(0.003, 0.115, 0.003).translate(0, 0.06, 0), M.log);
      // a lattice frame with the canvas on it
      sails.add(box(0.026, 0.08, 0.001).translate(0.015, 0.075, 0.001), M.trim);
      for (let k = 0; k < 5; k++) sails.add(box(0.026, 0.0015, 0.002).translate(0.015, 0.038 + k * 0.019, 0.002), M.log2);
    });
  }
  const sailMesh = sails.build();
  hub.add(sailMesh);
  top.add(hub);
  g.add(top);
  g.userData.footprint = [{ x: 0, z: 0, r: 0.042 }] satisfies Footprint[];
  g.userData.blocks = [
    { x: 0, z: 0, r: 0.04, h: 0.025 },
    { x: 0, z: 0, r: 0.008, h: 0.09 },
    { x: 0, z: 0, hx: W / 2, hz: D / 2, h: H1, y0: H0 },
  ] satisfies Block[];
  let yaw = 0, spin = 0, last = 0;
  return {
    object: g,
    tick(t, _shown, env) {
      const dt = THREE.MathUtils.clamp(t - last, 0, 0.1);
      last = t;
      // into the wind (its own frame: undo the mill's placement)
      const w = env.wind, speed = Math.hypot(w.x, w.z);
      if (speed > 0.01) {
        const want = Math.atan2(-w.x, -w.z) - g.rotation.y;
        const err = Math.atan2(Math.sin(want - yaw), Math.cos(want - yaw));
        yaw += THREE.MathUtils.clamp(err, -0.15 * dt, 0.15 * dt);
      }
      top.rotation.y = yaw;
      spin += dt * Math.min(3, speed * 9);
      hub.rotation.z = -spin;
    },
  };
}

/** The dog's kennel: plank walls, a shingle roof, an opening towards +z. */
export function kennel(): Prop {
  const b = new Builder();
  const w = 0.042, d = 0.064, wallH = 0.034, rise = 0.016, t = 0.003, ow = 0.024, oh = 0.026;
  b.add(box(w, t, d), M.plank2, xf([0, t / 2, 0]));
  for (const s of [-1, 1]) b.add(box(t, wallH, d), M.plank, xf([s * (w / 2 - t / 2), wallH / 2, 0]));
  b.add(box(w, wallH, t), M.plank, xf([0, wallH / 2, -d / 2 + t / 2]));
  const side = (w - ow) / 2;
  for (const s of [-1, 1]) b.add(box(side, wallH, t), M.plank, xf([s * (ow / 2 + side / 2), wallH / 2, d / 2 - t / 2]));
  b.add(box(ow, wallH - oh, t), M.plank, xf([0, oh + (wallH - oh) / 2, d / 2 - t / 2]));
  // dark inside
  b.add(box(w - 2 * t - 0.001, wallH - 0.001, 0.001), M.core, xf([0, wallH / 2, -d / 2 + t + 0.0008]));
  const tri = new THREE.Shape([new THREE.Vector2(-w / 2, 0), new THREE.Vector2(w / 2, 0), new THREE.Vector2(0, rise)]);
  const gable = new THREE.ExtrudeGeometry(tri, { depth: t, bevelEnabled: false }).translate(0, 0, -t / 2);
  for (const s of [-1, 1]) b.add(gable, M.plank2, xf([0, wallH, s * (d / 2 - t / 2)]));
  const over = 0.006, a = Math.atan2(rise, w / 2), L = (w / 2 + over) / Math.cos(a);
  for (const s of [-1, 1]) b.add(box(L, 0.0028, d + 0.012), M.roof, xf([(s * Math.cos(a) * L) / 2, wallH + rise + 0.0016 - (Math.sin(a) * L) / 2, 0], [0, 0, -s * a]));
  const g = b.build();
  g.userData.footprint = [{ x: 0, z: 0, hx: w / 2 + 0.002, hz: d / 2 + 0.002 }] satisfies Footprint[];
  g.userData.blocks = [{ x: 0, z: 0, hx: w / 2, hz: d / 2, h: wallH + rise * 0.6 }] satisfies Block[];
  g.userData.spots = { front: new THREE.Vector3(0, 0, d / 2 + 0.028), inside: new THREE.Vector3(0, 0, -0.006) };
  return { object: g };
}

export function woodpile(): Prop {
  const b = new Builder();
  const r = 0.0085;
  const log = cyl(r, r, 0.048, 10).rotateZ(Math.PI / 2);
  [5, 4, 3].forEach((n, row) => {
    for (let k = 0; k < n; k++) {
      const z = (k - (n - 1) / 2) * (2 * r + 0.001);
      b.add(log, (k + row) % 2 ? M.bark : M.log2, xf([Math.sin(k * 7 + row) * 0.004, r + row * 2 * r * 0.87, z]));
    }
  });
  // a chopping block beside the pile
  const block = { x: -0.045, z: 0.075, h: 0.016 };
  b.add(cyl(0.012, 0.013, block.h, 10), M.bark, xf([block.x, block.h / 2, block.z]));
  b.add(cyl(0.0118, 0.0118, 0.001, 10), M.log2, xf([block.x, block.h + 0.0003, block.z]));
  const g = b.build();
  g.userData.footprint = [
    { x: 0, z: 0, hx: 0.028, hz: 0.045 },
    { x: block.x, z: block.z, r: 0.013 },
  ] satisfies Footprint[];
  g.userData.blocks = [
    { x: 0, z: 0, hx: 0.026, hz: 0.043, h: 0.045 },
    { x: block.x, z: block.z, r: 0.0125, h: block.h },
  ] satisfies Block[];
  g.userData.spots = { block: new THREE.Vector3(block.x, block.h, block.z) };
  return { object: g };
}

// ── scattered things, drawn as instances

export interface ScatterItem {
  lx: number;
  lz: number;
  rot: number;
  /** optional tilt off vertical (radians, about x and z) */
  lean?: [number, number];
  s: [number, number, number];
  /** footprint radius (landscape units), for keeping it on the slab */
  r: number;
  appearAt: number;
  /** how far to sink it into the ground, as a fraction of its height */
  sink: number;
  color: THREE.Color;
}

/** Many copies of one shape, each placed on the terrain, growing in at its own time. */
export class Scatter {
  readonly object = new THREE.Group();
  /** The instanced meshes (one per part), e.g. to make them sway. */
  readonly meshes: THREE.InstancedMesh[];
  /** Where each item stands on the slab (from `layout`), and whether it fits on it. */
  readonly slab: { x: number; y: number; z: number; inside: boolean }[];
  /** View zoom from the last `layout` (item sizes are in landscape units). */
  zoom = 1;
  private lastP = -1;
  private lastRise = -1;
  private m = new THREE.Matrix4();
  private q = new THREE.Quaternion();
  private q2 = new THREE.Quaternion();
  private e = new THREE.Euler();
  private v = new THREE.Vector3();
  private sc = new THREE.Vector3();
  private zero = new THREE.Matrix4().makeScale(0, 0, 0);
  private yAxis = new THREE.Vector3(0, 1, 0);

  constructor(
    parts: { geo: THREE.BufferGeometry; mat: THREE.Material; shadow: boolean; color?: THREE.Color }[],
    readonly items: ScatterItem[],
    private grow = 0.2,
  ) {
    this.meshes = parts.map(({ geo, mat: material, shadow, color }) => {
      const im = new THREE.InstancedMesh(geo, material, Math.max(1, items.length));
      im.count = items.length;
      im.castShadow = shadow;
      im.receiveShadow = true;
      im.frustumCulled = false;
      items.forEach((it, i) => im.setColorAt(i, color ?? it.color));
      this.object.add(im);
      return im;
    });
    this.slab = items.map(() => ({ x: 0, y: 0, z: 0, inside: false }));
  }

  layout(view: View, width: number, heightAt: (x: number, z: number) => number): void {
    this.zoom = view.zoom;
    this.items.forEach((it, i) => {
      const [x, z] = toSlab(view, it.lx, it.lz);
      const r = it.r * view.zoom;
      const s = this.slab[i];
      s.inside = Math.abs(x) + r <= width / 2 && z - r >= 0 && z + r <= DEPTH;
      s.x = x;
      s.z = z;
      s.y = heightAt(x, z) - it.sink * it.s[1] * view.zoom;
    });
    this.lastP = -1;
  }

  apply(p: number, rise: number): void {
    if (p === this.lastP && rise === this.lastRise) return;
    this.lastP = p;
    this.lastRise = rise;
    this.items.forEach((it, i) => {
      const s = this.slab[i];
      const g = easeOutBack(segment(p, it.appearAt, this.grow), 1.2);
      if (!s.inside || g <= 1e-3) {
        for (const im of this.meshes) im.setMatrixAt(i, this.zero);
        return;
      }
      const k = g * this.zoom;
      this.m.compose(
        this.v.set(s.x, s.y * rise, s.z),
        this.q.setFromAxisAngle(this.yAxis, it.rot).premultiply(it.lean ? this.q2.setFromEuler(this.e.set(it.lean[0], 0, it.lean[1])) : this.q2.identity()),
        this.sc.set(it.s[0] * k, it.s[1] * k, it.s[2] * k),
      );
      for (const im of this.meshes) im.setMatrixAt(i, this.m);
    });
    for (const im of this.meshes) im.instanceMatrix.needsUpdate = true;
  }
}

const near = (x: number, z: number, p: { x: number; z: number }, d: number) => Math.hypot(x - p.x, z - p.z) < d;

type Rand = () => number;

/**
 * A spruce of unit height: tiers of branches whose rims are ragged and droop, darker towards the trunk and
 * the bottom. Each seed gives its own character: number and spacing of tiers, how high the bare trunk
 * goes, how wide and ragged it is, a crooked axis (tiers drift sideways as it grows), and sometimes a thin
 * spire top or sparse, gappy branches.
 */
function spruceCrown(seed: number): THREE.BufferGeometry {
  const R = rng(seed);
  const tiers = 7 + Math.floor(R() * 5);
  const base = 0.1 + R() * 0.16;
  const width = 0.85 + R() * 0.3;
  const droopK = 0.03 + R() * 0.05;
  const jagF = 5 + Math.floor(R() * 4), jagA = 0.14 + R() * 0.14;
  const sparse = R() < 0.3;
  const spire = R() < 0.35;
  const crook = 0.006 + R() * 0.012;
  let cx = 0, cz = 0, heading = R() * 6.28;
  const parts: THREE.BufferGeometry[] = [];
  for (let t = 0; t < tiers; t++) {
    const f = t / (tiers - 1);
    // a spire tapers the top third harder
    const taper = spire ? (1 - f) ** 1.25 : (1 - f) ** 0.9;
    const radius = (0.4 * taper + 0.04) * width * (0.9 + 0.2 * R());
    const h = (0.2 - 0.07 * f) * (sparse ? 0.72 : 1);
    const y = base + f * (0.9 - base);
    // the axis wanders a little as the tree grows
    heading += (R() - 0.5) * 1.2;
    cx += Math.cos(heading) * crook;
    cz += Math.sin(heading) * crook;
    const geo = new THREE.ConeGeometry(radius, h, 12, 1);
    const pos = geo.attributes.position;
    const s1 = R() * 6.28, s2 = R() * 6.28, s3 = R() * 6.28;
    const cols: number[] = [];
    for (let i = 0; i < pos.count; i++) {
      const vx = pos.getX(i), vy = pos.getY(i), vz = pos.getZ(i);
      const rim = (h / 2 - vy) / h; // 0 at the tip, 1 at the rim
      const a = Math.atan2(vz, vx);
      const jag = 1 + rim * (jagA * Math.sin(a * jagF + s1) + 0.08 * Math.sin(a * 3 + s2));
      const droop = -rim * rim * droopK * (0.6 + 0.4 * Math.sin(a * 5 + s3));
      pos.setXYZ(i, vx * jag, vy + droop, vz * jag);
      const l = (0.55 + 0.35 * f) * (0.75 + 0.35 * rim);
      cols.push(l, l, l);
    }
    geo.setAttribute('color', new THREE.Float32BufferAttribute(cols, 3));
    geo.rotateY(R() * 6.28);
    geo.translate(cx, y + h / 2, cz);
    parts.push(geo);
  }
  if (spire) {
    const tip = new THREE.ConeGeometry(0.035 * width, 0.14, 8, 1);
    tip.setAttribute('color', new THREE.Float32BufferAttribute(new Array(tip.attributes.position.count * 3).fill(0.95), 3));
    parts.push(tip.translate(cx, 0.93, cz));
  }
  const merged = mergeGeometries(parts);
  merged.computeVertexNormals();
  return merged;
}

/**
 * A crown made of soft, lumpy blobs (pine and birch foliage): darker underneath and inside, with UVs for
 * the leaf grain. `lumps` are [x, y, z, radius, vertical stretch] in unit-tree coordinates.
 */
function lumpCrown(R: Rand, lumps: [number, number, number, number, number][]): THREE.BufferGeometry {
  const parts = lumps.map(([x, y, z, r, sy]) => {
    let g: THREE.BufferGeometry = new THREE.IcosahedronGeometry(1, 1);
    g.deleteAttribute('normal');
    g.deleteAttribute('uv');
    g = mergeVertices(g);
    const pos = g.attributes.position;
    const s1 = R() * 6.28, s2 = R() * 6.28;
    const cols: number[] = [], uv: number[] = [];
    for (let i = 0; i < pos.count; i++) {
      const px = pos.getX(i), py = pos.getY(i), pz = pos.getZ(i);
      const k = 1 + 0.16 * Math.sin(px * 4 + s1) * Math.cos(pz * 4 + py * 2) + 0.08 * Math.sin(py * 7 + s2);
      pos.setXYZ(i, x + px * r * k, y + py * r * sy * k, z + pz * r * k);
      const l = 0.6 + 0.4 * (py * 0.5 + 0.5);
      cols.push(l, l, l);
      uv.push(Math.atan2(pz, px) * 0.8, py);
    }
    g.setAttribute('color', new THREE.Float32BufferAttribute(cols, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    return g;
  });
  const merged = mergeGeometries(parts);
  merged.computeVertexNormals();
  return merged;
}

/** Scots pine: a tall, bare, slightly ruddy trunk and a flattish, clumpy crown at the top. */
function pineCrown(seed: number): THREE.BufferGeometry {
  const R = rng(seed);
  const n = 6 + Math.floor(R() * 3);
  const lumps: [number, number, number, number, number][] = [];
  for (let i = 0; i < n; i++) {
    // clumps spread wide and over the upper third of the trunk, the highest near the middle
    const a = R() * 6.28, d = 0.05 + R() * 0.16;
    lumps.push([Math.cos(a) * d, 0.66 + R() * 0.24 + (0.17 - d) * 0.4, Math.sin(a) * d, 0.12 + R() * 0.07, 0.55 + R() * 0.15]);
  }
  return lumpCrown(R, lumps);
}

/** Birch: a light, rounded, open crown on a thin pale trunk. */
function birchCrown(seed: number): THREE.BufferGeometry {
  const R = rng(seed);
  const n = 7 + Math.floor(R() * 3);
  const lumps: [number, number, number, number, number][] = [];
  for (let i = 0; i < n; i++) {
    const f = i / (n - 1);
    // big overlapping blobs, widest a little below the middle of the crown
    const a = R() * 6.28, d = 0.03 + R() * 0.1 * (1 - Math.abs(f - 0.4));
    lumps.push([Math.cos(a) * d, 0.4 + f * 0.46, Math.sin(a) * d, (0.12 + R() * 0.07) * (1 - 0.35 * f), 1.05 + R() * 0.25]);
  }
  return lumpCrown(R, lumps);
}

/** A birch's trunk and the branches that show in winter, when its leaves are gone (unit tree). */
function birchWood(): THREE.BufferGeometry {
  const R = rng(31);
  const parts: THREE.BufferGeometry[] = [cyl(0.016, 0.03, 0.75, 8).translate(0, 0.375, 0)];
  for (let i = 0; i < 9; i++) {
    const y = 0.36 + (i / 8) * 0.42, a = i * 2.4 + R() * 0.6, len = 0.16 + R() * 0.12 - (i / 8) * 0.06;
    const up = 0.55 + R() * 0.35;
    const g = cyl(0.004, 0.008, len, 5).translate(0, len / 2, 0).rotateZ(-up).rotateY(a).translate(0, y, 0);
    parts.push(g);
    // a twig off it
    const t = cyl(0.002, 0.004, len * 0.5, 4).translate(0, len * 0.25, 0).rotateZ(-up + 0.6).rotateY(a + 0.5);
    const tip = new THREE.Vector3(0, len * 0.6, 0).applyAxisAngle(new THREE.Vector3(0, 0, 1), -up).applyAxisAngle(new THREE.Vector3(0, 1, 0), a);
    parts.push(t.translate(tip.x, y + tip.y, tip.z));
  }
  return mergeGeometries(parts.map((g) => g.toNonIndexed()))!;
}

/** Which species a scattered tree is (so they can sway differently). */
export type TreeKind = 'conifer' | 'birch';

/**
 * The woods: mostly spruces in six shape variants, a few Scots pines, and birches towards the meadow's
 * edge. Every tree also gets its own slight lean and shade of green. One instanced set per shape variant.
 */
export function forest(): (Scatter & { kind: TreeKind })[] {
  const R = rng(7);
  const shades = {
    spruce: ['#3d5a35', '#355030', '#44633b', '#2f4a2c'],
    pine: ['#3e5638', '#46603d', '#384f33'],
    birch: ['#7f9a4a', '#8ca552', '#93a95a', '#76924a'],
  };
  const regions = [
    { x0: -1.3, x1: 1.3, z0: -0.38, z1: -0.17, n: 70 },
    { x0: 0.26, x1: 0.72, z0: -0.3, z1: 0.02, n: 18 },
    { x0: -1.2, x1: -0.55, z0: -0.25, z1: 0.3, n: 22 },
    { x0: 0.62, x1: 1.3, z0: -0.25, z1: 0.35, n: 22 },
  ];
  type Species = keyof typeof shades;
  const SPRUCES = 6, PINES = 2, BIRCHES = 2;
  const items: (ScatterItem & { species: Species; variant: number })[] = [];
  for (const g of regions) {
    for (let t = 0; t < g.n; t++) {
      const lx = g.x0 + R() * (g.x1 - g.x0), lz = g.z0 + R() * (g.z1 - g.z0);
      if (near(lx, lz, { x: 0.03, z: 0.05 }, 0.25) || near(lx, lz, SITES.store, 0.13) || near(lx, lz, SITES.mill, 0.16) || pathDist(lx, lz) < 0.06) continue;
      if (items.some((o) => Math.hypot(o.lx - lx, o.lz - lz) < 0.065)) continue;
      // birches like the open edge of the woods, pines are scattered among the spruces
      const roll = R();
      const species: Species = roll < (lz > -0.2 ? 0.25 : 0.04) ? 'birch' : roll > 0.88 ? 'pine' : 'spruce';
      const [h, wr, foot, lean] =
        species === 'pine' ? [0.24 + R() * 0.1, 0.7, 0.25, 0.1] : species === 'birch' ? [0.17 + R() * 0.09, 0.75, 0.25, 0.12] : [0.16 + R() * 0.15, 0.48 + R() * 0.14, 0.4, 0.06];
      const w = h * wr;
      const d = Math.hypot(lx, lz);
      const color = new THREE.Color(shades[species][Math.floor(R() * shades[species].length)]);
      color.offsetHSL((R() - 0.5) * 0.03, (R() - 0.5) * 0.12, (R() - 0.5) * 0.07);
      items.push({
        lx, lz, rot: R() * 6.28, lean: [(R() - 0.5) * lean, (R() - 0.5) * lean], s: [w, h, w], r: w * foot,
        appearAt: 0.5 + 0.3 * Math.min(1, d / 1.1) + R() * 0.04,
        sink: 0.03, color, species,
        variant: Math.floor(R() * (species === 'spruce' ? SPRUCES : species === 'pine' ? PINES : BIRCHES)),
      });
    }
  }
  const crownMat = mat('#ffffff', { vertexColors: true, map: T.grass, roughness: 0.95 });
  Object.assign(crownMat.userData, { porosity: 0.35, wetGloss: 0.7 });
  // birch leaves come and go with the seasons (season.ts): their own material
  const birchLeaves = mat('#ffffff', { vertexColors: true, map: T.grass, roughness: 0.95 });
  Object.assign(birchLeaves.userData, { porosity: 0.35, wetGloss: 0.7, season: 'birch' });
  // own materials (not the shared bark): trees bend in their shader, the cabin's logs must not
  const trunks = {
    spruce: { geo: cyl(0.03, 0.055, 0.4, 8).translate(0, 0.2, 0), mat: mat('#5a4636', { map: T.bark, tile: 14 }) },
    pine: { geo: cyl(0.022, 0.042, 0.8, 8).translate(0, 0.4, 0), mat: mat('#7d4f36', { map: T.bark, tile: 14 }) },
    birch: { geo: birchWood(), mat: mat('#d8d3c6', { map: T.bark, tile: 18 }) },
  };
  const crowns: Record<Species, (seed: number) => THREE.BufferGeometry> = { spruce: spruceCrown, pine: pineCrown, birch: birchCrown };
  const counts: Record<Species, number> = { spruce: SPRUCES, pine: PINES, birch: BIRCHES };
  const white = new THREE.Color('#ffffff');
  const out: (Scatter & { kind: TreeKind })[] = [];
  (Object.keys(counts) as Species[]).forEach((sp, si) => {
    for (let v = 0; v < counts[sp]; v++) {
      const mine = items.filter((it) => it.species === sp && it.variant === v);
      if (!mine.length) continue;
      const sc = new Scatter(
        [
          { geo: trunks[sp].geo, mat: trunks[sp].mat, shadow: true, color: white },
          { geo: crowns[sp](101 + si * 37 + v * 13), mat: sp === 'birch' ? birchLeaves : crownMat, shadow: true },
        ],
        mine,
      );
      out.push(Object.assign(sc, { kind: (sp === 'birch' ? 'birch' : 'conifer') as TreeKind }));
    }
  });
  return out;
}

export function rocks(): Scatter {
  const geo = mergeVertices(new THREE.IcosahedronGeometry(1, 2).deleteAttribute('normal').deleteAttribute('uv'));
  const pos = geo.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    const k = 1 + 0.18 * Math.sin(x * 3.1 + y * 1.7) * Math.cos(z * 2.3 - y) + 0.08 * Math.sin(x * 7 + z * 5);
    pos.setXYZ(i, x * k, Math.max(y * k, -0.4), z * k);
  }
  geo.computeVertexNormals();
  // spherical UVs for the stone grain
  const uv = new Float32Array(pos.count * 2);
  for (let i = 0; i < pos.count; i++) {
    uv[i * 2] = Math.atan2(pos.getZ(i), pos.getX(i)) * 0.6;
    uv[i * 2 + 1] = pos.getY(i) * 0.8;
  }
  geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  const R = rng(11);
  const greys = ['#8d8a82', '#7e7b74', '#9a968d', '#74716a'].map((c) => new THREE.Color(c));
  const items: ScatterItem[] = [];
  const add = (lx: number, lz: number, size: number, appearAt: number) =>
    items.push({ lx, lz, rot: R() * 6.28, s: [size * (1 + R() * 0.5), size * 0.6, size], r: size * 1.3, appearAt, sink: 0.3, color: greys[Math.floor(R() * 4)] });
  // the outcrop
  for (let i = 0; i < 10; i++) add(SITES.outcrop.x + (R() - 0.5) * 0.22, SITES.outcrop.z + (R() - 0.5) * 0.2, 0.03 + R() * 0.04, 0.5 + R() * 0.08);
  // boulders in the meadow
  for (let t = 0; items.length < 32 && t < 200; t++) {
    const lx = (R() - 0.5) * 2.2, lz = -0.15 + R() * 0.8;
    if (pathDist(lx, lz) < 0.05 || near(lx, lz, { x: 0.03, z: 0.05 }, 0.24) || near(lx, lz, SITES.fire, 0.1) || near(lx, lz, SITES.store, 0.12)) continue;
    add(lx, lz, 0.012 + R() * 0.022, 0.52 + R() * 0.1);
  }
  return new Scatter([{ geo, mat: mat('#ffffff', { map: T.stone, roughness: 0.95 }), shadow: true }], items, 0.15);
}

/** Tufts of grass: five thin blades fanning out. */
export function tufts(): Scatter {
  const geo = mergeGeometries(
    [0, 1, 2, 3, 4].map((i) =>
      new THREE.ConeGeometry(0.09, 1 - (i % 2) * 0.25, 3).translate(0, 0.5, 0).rotateZ(0.12 + (i % 3) * 0.14).rotateY(i * 1.26).toNonIndexed(),
    ),
  );
  geo.computeVertexNormals();
  const R = rng(5);
  const greens = ['#7d8f4c', '#8e9a56', '#6a7e40', '#9a9a5c'].map((c) => new THREE.Color(c));
  const items: ScatterItem[] = [];
  for (let t = 0; items.length < 380 && t < 4000; t++) {
    const lx = (R() - 0.5) * 2.4, lz = -0.3 + R() * 0.95;
    if (pathDist(lx, lz) < 0.035 || near(lx, lz, SITES.fire, 0.09) || near(lx, lz, SITES.store, 0.08)) continue;
    if (Math.abs(lx) < 0.19 && Math.abs(lz) < 0.15) continue; // under the cabin
    if (near(lx, lz, SITES.woodpile, 0.06) || near(lx, lz, SITES.door, 0.06) || near(lx, lz, SITES.well, 0.045) || near(lx, lz, SITES.barrel, 0.03) || near(lx, lz, SITES.mill, 0.05)) continue;
    if (Math.abs(lx - SITES.field.x) < 0.11 && Math.abs(lz - SITES.field.z) < 0.08) continue; // the field
    if (ground(lx, lz).h > 0.11 && R() < 0.6) continue; // sparser on the ridge, where the trees are
    const h = 0.014 + R() * 0.02;
    items.push({ lx, lz, rot: R() * 6.28, s: [h * 0.9, h, h * 0.9], r: 0.01, appearAt: 0.58 + R() * 0.2, sink: 0.1, color: greens[Math.floor(R() * 4)] });
  }
  return new Scatter([{ geo, mat: Object.assign(mat('#ffffff'), { userData: { tile: 8, wetGroup: 'ground', porosity: 0.45, wetGloss: 0.8, season: 'tufts' } }), shadow: false }], items, 0.15);
}
