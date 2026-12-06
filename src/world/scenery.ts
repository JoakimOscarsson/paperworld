/**
 * Everything standing on the landscape: the log cabin, a storehouse on stilts, the campfire, a woodpile,
 * and scattered pines, rocks and grass tufts. Single props are built with their base at y = 0, centred on
 * x = z = 0, front facing +z, in landscape units.
 */
import * as THREE from 'three';
import { mergeGeometries, mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import { easeOutBack, segment } from './anim';
import { Builder, box, cyl, mat, rng, xf } from './build';
import { BLUFF, LAND, LAND_WIDTH, SITES, STREAM, bluffAt, cliffZ, ground, pathDist, streamDist, streamX, wildness, woods, type View } from './terrain';
import { textures } from './textures';
import type { SeasonState } from './season';
import { birchTree, birchTreeLite, pineTree, pineTreeLite, spruceTree, spruceTreeLite, type TreeGeo } from './trees';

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

/** What a prop's animation may react to. Vectors are in the prop's parent space (slab space). */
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
  // roofs are boards, each its own shade (roofSlope)
  roof: mat('#5f544b'),
  roof2: mat('#675b50'),
  roof3: mat('#574d45'),
  roofDark: mat('#3a332e'),
  stone: mat('#8d8880', { map: T.stone, tile: 12 }),
  stone2: mat('#77736c', { map: T.stone, tile: 12 }),
  iron: mat('#33302d', { metalness: 0.5, roughness: 0.55 }),
  trim: mat('#a89678', { map: T.wood, tile: 14 }),
  bark: mat('#5a4636', { map: T.bark, tile: 14 }),
  /** the cut ends of logs: pale wood with its rings */
  cut: mat('#c9a57a', { map: T.endgrain }),
  cutDark: mat('#a8845c', { map: T.endgrain }),
  ember: mat('#3a1d12', { emissive: '#ff4a10', emissiveIntensity: 0.8 }),
};

/** Gable roof with its ridge along x over walls `w` × `d` whose tops are at `top`. Returns the ridge height. */
const roofR = rng(19);
/**
 * One slope of a roof, in the frame it lies in: x across it (`w` wide), z down it (`len` long, the eave at
 * z = `down` · len / 2), y out of it. Wooden shingles: small, thin, many. Each course shows about half the
 * length of its shingles (the rest is under the course above), sits half a shingle across from the one below
 * so the joints never line up, and ends in a slightly ragged line; every shingle has its own width and one of
 * three close shades. What reads is the fine stepped texture of the courses, not single pieces.
 */
function roofSlope(b: Builder, w: number, len: number, _th: number, down: number): void {
  const show = len / Math.max(3, Math.round(len / Math.min(0.0125, len / 3)));
  const courses = Math.round(len / show);
  const wide = Math.min(0.017, w / 4), thick = show * 0.16;
  // (a dark sheet under them, so no gap between shingles shows through)
  b.add(box(w * 0.99, thick, len * 0.99), M.roofDark, xf([0, -thick * 0.5, 0]));
  for (let i = 0; i < courses; i++) {
    // from the eave up, so each course lies on the one below it
    const zc = down * (len / 2 - (i + 0.5) * show);
    let x = -w / 2 - (i % 2 ? wide * 0.5 : 0) - roofR() * wide * 0.3;
    while (x < w / 2) {
      const bw = wide * (0.7 + 0.6 * roofR()), x0 = Math.max(x, -w / 2), x1 = Math.min(x + bw, w / 2);
      x += bw;
      if (x1 - x0 < wide * 0.25) continue;
      const ragged = (roofR() - 0.5) * 0.3 * show, l = show * 1.9;
      const m = [M.roof, M.roof2, M.roof3][Math.floor(roofR() * 3)];
      // its lower end out over the course below, its upper end under the course above
      b.add(box(x1 - x0 - 0.0006, thick, l), m, xf([(x0 + x1) / 2, thick * 0.9, zc - down * (l / 2 - show / 2 - ragged)], [-down * 0.11, 0, 0]));
    }
  }
}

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
      roofSlope(b, rw, L, th, s);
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
      for (const e of [-1, 1]) b.end(i % 2 ? M.cut : M.cutDark, [x0 + (e * len) / 2, y, (s * D) / 2], [e, 0, 0], r * k * 0.97);
      const mz = R() < 0.5 ? M.log2 : M.log, z0 = (R() - 0.5) * 0.01, lenZ = D + 0.045 + R() * 0.02, yz = f + 2 * r + i * 2 * r;
      b.add(logZ, mz, xf([(s * W) / 2, yz, z0], [0, 0, 0], [k, k, lenZ]));
      for (const e of [-1, 1]) b.end(i % 2 ? M.cutDark : M.cut, [(s * W) / 2, yz, z0 + (e * lenZ) / 2], [0, 0, e], r * k * 0.97);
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
  // (by day the panes take the sky's light: slate, glinting, not holes)
  const glass = mat('#39434c', { emissive: '#ffb35c', emissiveIntensity: 0, roughness: 0.12, metalness: 0.2 });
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

const sparkPx = new THREE.Vector2();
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
  for (const e of [-1, 1]) b.end(M.cut, [-0.075 + e * 0.0375 * Math.cos(logRot), 0.011, 0.025 - e * 0.0375 * Math.sin(logRot)], [e * Math.cos(logRot), 0, -e * Math.sin(logRot)], 0.0105);
  b.end(M.cutDark, [0.035, 0.022, -0.065], [0, 1, 0], 0.0126);
  b.add(cyl(0.013, 0.014, 0.022), M.bark, xf([0.035, 0.011, -0.065]));
  const g = b.build();

  // the flames: one mesh of nested shells whose vertices lick upwards in the shader, and sparks above it
  const flame = new THREE.Group();
  flame.position.y = 0.01;
  const fireTime = { value: 0 };
  const shells: THREE.BufferGeometry[] = [];
  for (const [r, h, k] of [[0.023, 0.088, 0], [0.014, 0.058, 1]] as const) {
    const sh = new THREE.CylinderGeometry(r * 0.5, r, h, 14, 10, true).translate(0, h / 2, 0);
    sh.setAttribute('aShell', new THREE.BufferAttribute(new Float32Array(sh.attributes.position.count).fill(k), 1));
    sh.setAttribute('aHeight', new THREE.BufferAttribute(Float32Array.from({ length: sh.attributes.position.count }, (_, i) => sh.attributes.position.getY(i) / h), 1));
    shells.push(sh);
  }
  const flames = new THREE.Mesh(
    mergeGeometries(shells),
    new THREE.ShaderMaterial({
      uniforms: { uTime: fireTime },
      vertexShader: /* glsl */ `
        attribute float aShell;
        attribute float aHeight;
        uniform float uTime;
        varying float vH;
        varying float vShell;
        varying float vFacing;
        varying float vTongue;
        void main() {
          float a = atan(position.z, position.x);
          float t = uTime * (1.0 + 0.25 * aShell);
          // tongues: the flame is taller here and shorter there, and they wander round and flicker
          float tongue = 0.62 + 0.38 * sin(a * 3.0 + t * 2.3 + aShell * 2.0) * sin(a * 2.0 - t * 3.7) + 0.16 * sin(a * 5.0 + t * 9.0);
          float h = aHeight;
          vec3 p = position;
          p.y *= tongue;
          // narrowing to points, swaying more the higher up
          float taper = 1.0 - h * h;
          p.xz *= taper * (1.0 + 0.25 * sin(h * 9.0 - t * 11.0 + a * 2.0) * h);
          p.x += sin(t * 6.3 + h * 7.0) * 0.004 * h;
          p.z += cos(t * 5.1 + h * 6.0 + 1.3) * 0.004 * h;
          vH = h;
          vShell = aShell;
          vTongue = tongue;
          vec4 mv = modelViewMatrix * vec4(p, 1.0);
          vec3 n = normalize(normalMatrix * vec3(position.x, 0.02, position.z));
          vFacing = abs(dot(n, normalize(-mv.xyz)));
          gl_Position = projectionMatrix * mv;
        }`,
      fragmentShader: /* glsl */ `
        varying float vH;
        varying float vShell;
        varying float vFacing;
        varying float vTongue;
        void main() {
          // hot and pale at the base, orange, then deep red where it thins out
          vec3 hot = mix(vec3(1.0, 0.82, 0.42), vec3(1.0, 0.95, 0.72), vShell);
          vec3 mid = mix(vec3(1.0, 0.42, 0.06), vec3(1.0, 0.62, 0.14), vShell);
          vec3 tip = vec3(0.75, 0.1, 0.02);
          vec3 c = mix(hot, mid, smoothstep(0.05, 0.5, vH));
          c = mix(c, tip, smoothstep(0.5, 1.0, vH));
          // a body seen through its middle, thinning to nothing at its outline and its tips
          float alpha = pow(vFacing, 1.2) * (1.0 - smoothstep(0.55, 1.0, vH)) * smoothstep(0.0, 0.08, vH) * mix(0.75, 0.9, vShell);
          gl_FragColor = vec4(c * alpha * (0.8 + 0.4 * vTongue), 1.0);
        }`,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      transparent: true,
      side: THREE.DoubleSide,
      toneMapped: false,
    }),
  );
  // sparks: carried up in the heat, weaving, burning out
  const SPARKS = 14;
  const sparkGeo = new THREE.BufferGeometry();
  const sr = rng(77);
  sparkGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(SPARKS * 3), 3));
  sparkGeo.setAttribute('aSeed', new THREE.BufferAttribute(Float32Array.from({ length: SPARKS * 3 }, () => sr()), 3));
  const sparkSize = { value: 1 };
  const sparks = new THREE.Points(
    sparkGeo,
    new THREE.ShaderMaterial({
      uniforms: { uTime: fireTime, uSize: sparkSize },
      vertexShader: /* glsl */ `
        attribute vec3 aSeed;
        uniform float uTime;
        uniform float uSize;
        varying float vLife;
        void main() {
          float life = fract(uTime * (0.25 + 0.3 * aSeed.x) + aSeed.y * 7.0);
          float a = aSeed.z * 6.283 + life * (2.0 + 4.0 * aSeed.x);
          float r = 0.004 + 0.012 * life * (0.5 + aSeed.y);
          vec3 p = vec3(cos(a) * r, 0.02 + life * (0.07 + 0.08 * aSeed.z), sin(a) * r);
          vLife = life;
          vec4 mv = modelViewMatrix * vec4(p, 1.0);
          gl_Position = projectionMatrix * mv;
          gl_PointSize = uSize * (1.0 - 0.6 * life) / max(0.01, -mv.z);
        }`,
      fragmentShader: /* glsl */ `
        varying float vLife;
        void main() {
          vec2 q = gl_PointCoord * 2.0 - 1.0;
          float d = max(0.0, 1.0 - dot(q, q));
          gl_FragColor = vec4(mix(vec3(1.0, 0.8, 0.4), vec3(1.0, 0.25, 0.05), vLife) * d * d * (1.0 - vLife * vLife), 1.0);
        }`,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      transparent: true,
      toneMapped: false,
    }),
  );
  sparks.frustumCulled = false;
  sparks.onBeforeRender = (renderer, _s, camera) => {
    // about a thousandth of a land unit across, in pixels at distance 1 (the group's scale is the zoom's)
    const h = renderer.getDrawingBufferSize(sparkPx).y;
    sparkSize.value = (0.0022 * sparks.matrixWorld.getMaxScaleOnAxis() * h) / (2 * Math.tan(THREE.MathUtils.degToRad((camera as THREE.PerspectiveCamera).fov ?? 50) / 2));
  };
  flame.add(flames, sparks);
  const glow = new THREE.Sprite(new THREE.SpriteMaterial({ map: glowTexture(), blending: THREE.AdditiveBlending, depthWrite: false, transparent: true, toneMapped: false }));
  glow.position.y = 0.03;
  const light = new THREE.PointLight('#ff9440', 0, 0.6, 1);
  light.position.y = 0.05;
  g.add(flame, glow, light);
  g.userData.hasLight = true;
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
      fireTime.value = t;
      // sparks fly at night's fire more than by day (they are there, but outshone)
      sparks.visible = fire > 0.3;
      glow.scale.setScalar((0.08 + 0.1 * night) * fl);
      glow.material.opacity = (0.25 + 0.6 * night) * shown;
      // (`gain`: the world's, for the zoom its land is shown at; see index.ts)
      light.intensity = (0.05 + 0.4 * night) * fl * shown * (light.userData.gain ?? 1);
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
    // a few big facets each, like the other trees' pads: lighter on top, darker underneath and from lump to lump
    const g = mergeVertices(new THREE.IcosahedronGeometry(1, 1).deleteAttribute('normal').deleteAttribute('uv'));
    const p = g.attributes.position;
    for (let k = 0; k < p.count; k++) {
      const j = 0.82 + 0.36 * R();
      p.setXYZ(k, p.getX(k) * j, p.getY(k) * j, p.getZ(k) * j);
    }
    const flat = g.toNonIndexed().rotateY(R() * 6.28);
    flat.computeVertexNormals();
    const shade = 0.86 + 0.22 * R(), fp = flat.attributes.position;
    const col = new Float32Array(fp.count * 3);
    for (let k = 0; k < fp.count; k++) col.fill(shade * (0.9 + 0.2 * Math.max(-1, Math.min(1, fp.getY(k)))), k * 3, k * 3 + 3);
    flat.setAttribute('color', new THREE.BufferAttribute(col, 3));
    lumps.push(flat.scale(r, r * 0.8, r).translate(c[0], c[1], c[2]));
  }
  const leafGeo = mergeGeometries(lumps)!;
  const blossomGeo = leafGeo.clone().translate(0, -0.125, 0).scale(1.05, 1.05, 1.05).translate(0, 0.125, 0);
  const leafMat = mat('#5d8a3e', { map: T.grass, roughness: 0.9 });
  Object.assign(leafMat.userData, { season: 'cherry', leafCell: 170, porosity: 0.35, wetGloss: 0.7 });
  leafMat.vertexColors = true;
  const blossomMat = mat('#f4cbd8', { map: T.grass, roughness: 0.8 });
  Object.assign(blossomMat.userData, { season: 'blossom', leafCell: 190, porosity: 0.2 });
  blossomMat.vertexColors = true;
  const crown = new THREE.Group();
  for (const [geo, m, kind, cell] of [[leafGeo, leafMat, 'cherry', 170], [blossomGeo, blossomMat, 'blossom', 190]] as const) {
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
  for (const s of [-1, 1]) b.within(xf([0, postH + 0.006, s * 0.011], [s * 0.5, 0, 0]), () => roofSlope(b, 2 * R + 0.02, 0.026, 0.0032, s));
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
  for (const s of [-1, 1]) house.within(xf([0, H1 + 0.006, s * D * 0.22], [s * 0.45, 0, 0]), () => roofSlope(house, W + 0.008, D * 0.6, 0.0036, s));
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
  for (const s of [-1, 1])
    b.within(xf([(s * Math.cos(a) * L) / 2, wallH + rise + 0.0016 - (Math.sin(a) * L) / 2, 0], [0, 0, -s * a]), () =>
      // (its slope runs along x: turned so the boards' z is that)
      b.within(xf([0, 0, 0], [0, Math.PI / 2, 0]), () => roofSlope(b, d + 0.012, L, 0.0034, s)),
    );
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
      const lx = Math.sin(k * 7 + row) * 0.004, ly = r + row * 2 * r * 0.87;
      b.add(log, (k + row) % 2 ? M.bark : M.log2, xf([lx, ly, z]));
      for (const e of [-1, 1]) b.end((k + row) % 3 ? M.cut : M.cutDark, [lx + e * 0.024, ly, z], [e, 0, 0], r * 0.96);
    }
  });
  // a chopping block beside the pile
  const block = { x: -0.045, z: 0.075, h: 0.016 };
  b.add(cyl(0.012, 0.013, block.h, 10), M.bark, xf([block.x, block.h / 2, block.z]));
  b.end(M.cut, [block.x, block.h, block.z], [0, 1, 0], 0.0118);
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
  /** the least zoom it shows at: small things are left out of wide views, where they would be specks (default: always) */
  minZoom?: number;
  /** its base's height in the landscape, when it does not simply stand on the ground (the cliff's columns) */
  base?: number;
}

/** Below this zoom the scattered things are drawn with their light geometry (trees a few dozen pixels tall). */
export const LITE_ZOOM = 0.85;

/** Bins of a shape's outline by height (`Scatter.reachBelow`). */
const REACH_BINS = 96, REACH_TOP = 1.2;

/**
 * Many copies of one shape over the whole landscape (`all`), of which the slab shows those in its window:
 * `items` and `slab` are the ones on the slab now (set by `layout`), and only they are instances, so a
 * layout costs what its window holds, not what the landscape does. Each is placed on the terrain and grows
 * in at its own time.
 */
export class Scatter {
  readonly object = new THREE.Group();
  /** The instanced meshes (one per part), e.g. to make them sway. */
  readonly meshes: THREE.InstancedMesh[];
  /** Each part's geometry: the full one, and the light one for wide views (the same if it has none). */
  geos: { full: THREE.BufferGeometry; lite: THREE.BufferGeometry }[];
  /** The items on the slab now, and where each stands on it (from `layout`). */
  items: ScatterItem[] = [];
  readonly slab: { x: number; y: number; z: number; inside: boolean }[] = [];
  /** Bumped by every layout (whoever keeps something per item rebuilds it then). */
  version = 0;
  private lite = false;
  /** Whether the light geometry is on (a wide view: everything is small on the card). */
  get isLite(): boolean {
    return this.lite;
  }
  private colors: (THREE.Color | undefined)[];
  private profile: Float32Array | null = null;
  private lastP = -1;
  private lastRise = -1;
  private m = new THREE.Matrix4();
  private q = new THREE.Quaternion();
  private q2 = new THREE.Quaternion();
  private e = new THREE.Euler();
  private v = new THREE.Vector3();
  private sc = new THREE.Vector3();
  private yAxis = new THREE.Vector3(0, 1, 0);

  constructor(
    parts: { geo: THREE.BufferGeometry; lite?: THREE.BufferGeometry; mat: THREE.Material; shadow: boolean; color?: THREE.Color }[],
    readonly all: ScatterItem[],
    private grow = 0.2,
  ) {
    this.geos = parts.map((p) => ({ full: p.geo, lite: p.lite ?? p.geo }));
    this.colors = parts.map((p) => p.color);
    this.meshes = parts.map(({ geo, mat: material, shadow }) => {
      const im = new THREE.InstancedMesh(geo, material, Math.max(1, all.length));
      im.count = 0;
      im.castShadow = shadow;
      im.receiveShadow = true;
      im.frustumCulled = false;
      // (allocates the colour buffer now: adding it later would change the material's program)
      im.setColorAt(0, WHITE);
      this.object.add(im);
      return im;
    });
  }

  /** Replaces every geometry (full and light) by `fn` of it: for per-instance attributes. */
  mapGeometries(fn: (g: THREE.BufferGeometry, mesh: number) => THREE.BufferGeometry): void {
    this.geos = this.geos.map((g, k) => {
      const full = fn(g.full, k);
      return { full, lite: g.lite === g.full ? full : fn(g.lite, k) };
    });
    this.meshes.forEach((im, k) => (im.geometry = this.lite ? this.geos[k].lite : this.geos[k].full));
  }

  /**
   * How far from its axis the (unit, full) shape reaches below height y (a share of its height): from an
   * outline binned by height, so a little on the safe side.
   */
  reachBelow(y: number): number {
    if (!this.profile) {
      const prof = (this.profile = new Float32Array(REACH_BINS));
      for (const g of this.geos) {
        const p = g.full.attributes.position;
        for (let i = 0; i < p.count; i++) {
          const b = Math.min(REACH_BINS - 1, Math.max(0, Math.floor((p.getY(i) / REACH_TOP) * REACH_BINS)));
          prof[b] = Math.max(prof[b], Math.hypot(p.getX(i), p.getZ(i)));
        }
      }
      for (let b = 1; b < REACH_BINS; b++) prof[b] = Math.max(prof[b], prof[b - 1]);
    }
    return y <= 0 ? 0 : this.profile[Math.min(REACH_BINS - 1, Math.floor((y / REACH_TOP) * REACH_BINS))];
  }

  layout(view: View, heightAt: (x: number, z: number) => number): void {
    const lite = view.zoom < LITE_ZOOM;
    if (lite !== this.lite) {
      this.lite = lite;
      this.meshes.forEach((im, k) => (im.geometry = lite ? this.geos[k].lite : this.geos[k].full));
    }
    const items = this.items, slab = this.slab;
    let n = 0;
    for (const it of this.all) {
      if (it.minZoom !== undefined && it.minZoom > view.zoom) continue;
      const x = it.lx - view.x0, z = it.lz - view.z0, r = it.r;
      if (!(Math.abs(x) + r <= view.width / 2 && z - r >= 0 && z + r <= view.depth)) continue;
      const s = slab[n] ?? (slab[n] = { x: 0, y: 0, z: 0, inside: true });
      s.x = x;
      s.z = z;
      s.y = it.base !== undefined ? it.base : heightAt(x, z) - it.sink * it.s[1];
      items[n] = it;
      for (let k = 0; k < this.meshes.length; k++) this.meshes[k].setColorAt(n, this.colors[k] ?? it.color);
      n++;
    }
    items.length = slab.length = n;
    for (const im of this.meshes) {
      im.count = n;
      im.instanceColor!.needsUpdate = true;
    }
    this.version++;
    this.lastP = -1;
  }

  apply(p: number, rise: number): void {
    if (p === this.lastP && rise === this.lastRise) return;
    this.lastP = p;
    this.lastRise = rise;
    const items = this.items, slab = this.slab, meshes = this.meshes;
    for (let i = 0; i < items.length; i++) {
      const it = items[i], s = slab[i];
      const k = Math.max(1e-4, easeOutBack(segment(p, it.appearAt, this.grow), 1.2));
      this.m.compose(
        this.v.set(s.x, s.y * rise, s.z),
        this.q.setFromAxisAngle(this.yAxis, it.rot).premultiply(it.lean ? this.q2.setFromEuler(this.e.set(it.lean[0], 0, it.lean[1])) : this.q2.identity()),
        this.sc.set(it.s[0] * k, it.s[1] * k, it.s[2] * k),
      );
      for (let j = 0; j < meshes.length; j++) meshes[j].setMatrixAt(i, this.m);
    }
    for (const im of meshes) im.instanceMatrix.needsUpdate = true;
  }
}
const WHITE = new THREE.Color('#ffffff');

const near = (x: number, z: number, p: { x: number; z: number }, d: number) => Math.hypot(x - p.x, z - p.z) < d;
/** A number in [0, 1) from a place: for choices that must not disturb a generator's own sequence. */
const hash2 = (x: number, z: number) => {
  const v = Math.sin(x * 127.1 + z * 311.7) * 43758.5453;
  return v - Math.floor(v);
};

/** Which species a scattered tree is (so they can sway differently). */
export type TreeKind = 'conifer' | 'birch';

/**
 * The woods: mostly spruces in six shape variants, a few Scots pines, and birches towards the meadow's
 * edge. Every tree also gets its own slight lean and shade of green. One instanced set per shape variant.
 * Round home they stand where they always did; out in the wilderness they are planted by how wooded the
 * land is (terrain.ts `woods`): spruce forest, pines on high and rocky ground, birches at the forest's edge
 * and along the stream, loners in the meadows.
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
  const plant = (lx: number, lz: number, species: Species, R: () => number, size = 1) => {
    const [h0, wr, foot, lean] =
      species === 'pine' ? [0.24 + R() * 0.1, 0.7, 0.25, 0.1] : species === 'birch' ? [0.17 + R() * 0.09, 0.75, 0.25, 0.12] : [0.16 + R() * 0.15, 0.48 + R() * 0.14, 0.4, 0.06];
    const h = h0 * size;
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
  };
  for (const g of regions) {
    for (let t = 0; t < g.n; t++) {
      const lx = g.x0 + R() * (g.x1 - g.x0), lz = g.z0 + R() * (g.z1 - g.z0);
      if (near(lx, lz, { x: 0.03, z: 0.05 }, 0.25) || near(lx, lz, SITES.store, 0.13) || near(lx, lz, SITES.mill, 0.16) || pathDist(lx, lz) < 0.06) continue;
      if (items.some((o) => Math.hypot(o.lx - lx, o.lz - lz) < 0.065)) continue;
      // birches like the open edge of the woods, pines are scattered among the spruces
      const roll = R();
      const species: Species = roll < (lz > -0.2 ? 0.25 : 0.04) ? 'birch' : roll > 0.88 ? 'pine' : 'spruce';
      plant(lx, lz, species, R);
    }
  }
  // the wilderness: a jittered grid over the whole landscape, thinned by how wooded the land is
  {
    const W = rng(71), STEP = 0.085;
    for (let gz = LAND.z0 + 0.05; gz < LAND.z1 - 0.05; gz += STEP) {
      for (let gx = LAND.x0 + 0.05; gx < LAND.x1 - 0.05; gx += STEP) {
        const lx = gx + (W() - 0.5) * STEP * 0.5, lz = gz + (W() - 0.5) * STEP * 0.5;
        const roll = W(), kind = W(), size = W();
        if (wildness(lx, lz) < 0.5) continue;
        const f = woods(lx, lz);
        if (roll > Math.max(Math.pow(f, 1.6) * 1.1, 0.012)) continue;
        // not on the cliff's face or in its scree
        const b = bluffAt(lx, lz);
        if ((b.on > 0.03 && b.on < 0.97) || b.talus > 0.3) continue;
        const h = ground(lx, lz).h;
        const wet = streamDist(lx, lz) < 0.3;
        const species: Species = kind < (wet ? 0.5 : f < 0.45 ? 0.3 : 0.05) ? 'birch' : kind > (h > 0.3 || b.on > 0.5 ? 0.6 : 0.9) ? 'pine' : 'spruce';
        // taller deep in the forest, smaller out on their own
        plant(lx, lz, species, W, 0.85 + 0.3 * f + 0.15 * size);
      }
    }
  }
  const crownMat = mat('#ffffff', { vertexColors: true, map: T.grass, roughness: 0.95 });
  Object.assign(crownMat.userData, { porosity: 0.35, wetGloss: 0.7 });
  // birch leaves come and go with the seasons (season.ts): their own material
  const birchLeaves = mat('#ffffff', { vertexColors: true, map: T.grass, roughness: 0.95 });
  Object.assign(birchLeaves.userData, { porosity: 0.35, wetGloss: 0.7, season: 'birch' });
  // own materials (not the shared bark): trees bend in their shader, the cabin's logs must not
  // faceted, low-poly foliage (trees.ts)
  crownMat.flatShading = true;
  birchLeaves.flatShading = true;
  const bark = { spruce: mat('#5a4636', { map: T.bark, tile: 14 }), pine: mat('#7d4f36', { map: T.bark, tile: 14 }), birch: mat('#d8d3c6', { map: T.bark, tile: 18 }) };
  const grow: Record<Species, (seed: number) => TreeGeo> = { spruce: spruceTree, pine: pineTree, birch: birchTree };
  const growLite: Record<Species, (seed: number) => TreeGeo> = { spruce: spruceTreeLite, pine: pineTreeLite, birch: birchTreeLite };
  const counts: Record<Species, number> = { spruce: SPRUCES, pine: PINES, birch: BIRCHES };
  const white = new THREE.Color('#ffffff');
  const out: (Scatter & { kind: TreeKind })[] = [];
  (Object.keys(counts) as Species[]).forEach((sp, si) => {
    for (let v = 0; v < counts[sp]; v++) {
      const mine = items.filter((it) => it.species === sp && it.variant === v);
      if (!mine.length) continue;
      const seed = 101 + si * 37 + v * 13;
      const tree = grow[sp](seed), lite = growLite[sp](seed);
      const sc = new Scatter(
        [
          { geo: tree.wood, lite: lite.wood, mat: bark[sp], shadow: true, color: white },
          { geo: tree.leaves, lite: lite.leaves, mat: sp === 'birch' ? birchLeaves : crownMat, shadow: true },
        ],
        mine,
      );
      out.push(Object.assign(sc, { kind: (sp === 'birch' ? 'birch' : 'conifer') as TreeKind }));
    }
  });
  return out;
}

/**
 * A boulder: a block of stone broken along a few planes, flat underneath: big flat faces meeting in hard
 * edges, like everything else here (`detail` 1, or 0 for the light one).
 */
function boulder(detail: number): THREE.BufferGeometry {
  const geo = mergeVertices(new THREE.IcosahedronGeometry(1, detail).deleteAttribute('normal').deleteAttribute('uv'));
  const pos = geo.attributes.position;
  const R = rng(5 + detail);
  // where it broke: planes that cut the ball's lumps off, most of them on its upper half
  const cuts: [THREE.Vector3, number][] = [];
  for (let i = 0; i < (detail ? 7 : 3); i++) cuts.push([new THREE.Vector3(R() - 0.5, R() * 0.9 - 0.15, R() - 0.5).normalize(), 0.62 + 0.26 * R()]);
  const v = new THREE.Vector3();
  for (let i = 0; i < pos.count; i++) {
    v.fromBufferAttribute(pos, i).multiplyScalar(0.88 + 0.3 * R());
    for (const [n, d] of cuts) {
      const over = v.dot(n) - d;
      if (over > 0) v.addScaledVector(n, -over);
    }
    pos.setXYZ(i, v.x, Math.max(v.y, -0.4), v.z);
  }
  geo.computeVertexNormals();
  // the stone's grain laid on each face from the side it mostly faces (a wrap round the whole rock tears
  // where it meets itself and smears towards the top): faces become their own, the smooth normals stay
  const flat = geo.toNonIndexed();
  const p = flat.attributes.position;
  const uv = new Float32Array(p.count * 2);
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3(), n = new THREE.Vector3();
  for (let i = 0; i < p.count; i += 3) {
    a.fromBufferAttribute(p, i);
    b.fromBufferAttribute(p, i + 1);
    c.fromBufferAttribute(p, i + 2);
    n.subVectors(b, a).cross(c.sub(a));
    const ax = Math.abs(n.x), ay = Math.abs(n.y), az = Math.abs(n.z);
    const [u, v] = ay >= ax && ay >= az ? [0, 2] : ax >= az ? [2, 1] : [0, 1];
    for (let k = 0; k < 3; k++) {
      uv[(i + k) * 2] = p.getComponent(i + k, u) * 0.55;
      uv[(i + k) * 2 + 1] = p.getComponent(i + k, v) * 0.55;
    }
  }
  flat.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  return flat;
}

/** A rock is left out of views where it would be smaller than this on the card (card units). */
const ROCK_SPECK = 0.0075;
const GREYS = ['#8d8a82', '#7e7b74', '#9a968d', '#74716a'].map((c) => new THREE.Color(c));

export function rocks(): Scatter {
  const R = rng(11);
  const greys = GREYS;
  const items: ScatterItem[] = [];
  const add = (lx: number, lz: number, size: number, appearAt: number, R0 = R) =>
    items.push({ lx, lz, rot: R0() * 6.28, s: [size * (1 + R0() * 0.5), size * 0.6, size], r: size * 1.3, appearAt, sink: 0.28 + 0.3 * hash2(lz, lx), color: greys[Math.floor(R0() * 4)], minZoom: Math.min(1, ROCK_SPECK / size) });
  // the outcrop
  for (let i = 0; i < 10; i++) add(SITES.outcrop.x + (R() - 0.5) * 0.22, SITES.outcrop.z + (R() - 0.5) * 0.2, 0.03 + R() * 0.04, 0.5 + R() * 0.08);
  // boulders in the meadow
  for (let t = 0; items.length < 32 && t < 200; t++) {
    const lx = (R() - 0.5) * 2.2, lz = -0.15 + R() * 0.8;
    if (pathDist(lx, lz) < 0.05 || near(lx, lz, { x: 0.03, z: 0.05 }, 0.24) || near(lx, lz, SITES.fire, 0.1) || near(lx, lz, SITES.store, 0.12)) continue;
    add(lx, lz, 0.012 + R() * 0.022, 0.52 + R() * 0.1);
  }
  // ── the wilderness
  const W = rng(73);
  // boulders here and there, more and bigger on the hills
  for (let t = 0; t < 420; t++) {
    const lx = LAND.x0 + 0.05 + W() * (LAND_WIDTH - 0.1), lz = LAND.z0 + 0.05 + W() * (LAND.z1 - LAND.z0 - 0.1);
    const roll = W(), size = W();
    if (wildness(lx, lz) < 0.5 || streamDist(lx, lz) < 0.05) continue;
    const h = ground(lx, lz).h, b = bluffAt(lx, lz);
    if (b.on > 0.03 && b.on < 0.97) continue;
    if (roll > 0.25 + 2.2 * Math.max(0, h - 0.08)) continue;
    add(lx, lz, 0.014 + size * size * (h > 0.18 ? 0.05 : 0.03), 0.6 + W() * 0.2, W);
  }
  // stones along the stream
  for (let t = 0; t < 60; t++) {
    const lz = LAND.z0 + 0.05 + W() * (LAND.z1 - LAND.z0 - 0.1), side = W() < 0.5 ? -1 : 1, off = W(), size = W();
    const lx = streamX(lz) + side * (STREAM * 0.7 + off * 0.05);
    if (wildness(lx, lz) < 0.5) continue;
    add(lx, lz, 0.008 + size * 0.016, 0.6 + W() * 0.2, W);
  }
  // fallen rock at the foot of the bluff: big blocks close under the face, smaller ones further out
  for (let t = 0; t < 700; t++) {
    const lx = BLUFF.x0 + 0.04 + W() * (BLUFF.x1 + 0.3 - BLUFF.x0), lz = cliffZ(Math.min(lx, BLUFF.x1)) - (lx > BLUFF.x1 ? 0.6 : 0.02) + W() * (lx > BLUFF.x1 ? 0.95 : 0.4);
    const roll = W(), size = W();
    const b = bluffAt(lx, lz);
    if (b.on > 0.05 || roll > b.talus * 1.6 + 0.05) continue;
    add(lx, lz, 0.018 + size * (0.025 + 0.07 * b.talus), 0.55 + W() * 0.15, W);
  }
  return new Scatter([{ geo: boulder(1), lite: boulder(0), mat: mat('#ffffff', { map: T.stone, roughness: 0.95 }), shadow: true }], items, 0.15);
}

/**
 * The bluff's rock face (terrain.ts `BLUFF`): a wall of rock columns standing against the plateau's edge,
 * each a faceted prism from the foot of the cliff to about its top, broken into steps and ledges by shorter
 * ones in front of them. They are instances like the boulders (and solid like them for whoever walks there).
 */
export function cliff(): Scatter {
  // a six-sided column, a little irregular, its top cut on a slant; unit height, about one across
  const geo = new THREE.CylinderGeometry(0.44, 0.52, 1, 6, 2).translate(0, 0.5, 0).toNonIndexed();
  const pos = geo.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    const a = Math.atan2(z, x), rr = Math.hypot(x, z);
    // (a function of the vertex's place, so faces stay joined)
    const k = rr < 1e-3 ? 1 : 1 + 0.16 * Math.sin(a * 3 + y * 5) + 0.1 * Math.sin(a * 5 + 1 + y * 2.3);
    pos.setXYZ(i, x * k, y > 0.99 ? y + 0.1 * x - 0.06 * z : y, z * k);
  }
  geo.computeVertexNormals();
  const R = rng(83);
  const items: ScatterItem[] = [];
  const shades = ['#8f8b82', '#7d7972', '#9b968c', '#86817a', '#716e68'].map((c) => new THREE.Color(c));
  /** A column at (lx, lz) from `base` up to `top`. */
  const column = (lx: number, lz: number, base: number, top: number, w: number, lean = 0.05) => {
    if (top - base < 0.03) return;
    items.push({
      lx, lz, rot: R() * 6.28, lean: [(R() - 0.5) * lean, (R() - 0.5) * lean],
      s: [w * (0.85 + R() * 0.4), top - base, w * (0.85 + R() * 0.4)], r: 0.02, appearAt: 0.5 + R() * 0.12, sink: 0, base,
      color: shades[Math.floor(R() * shades.length)].clone().offsetHSL(0, 0, (R() - 0.5) * 0.05),
    });
  };
  /** A stack of columns at a point of the cliff's line: `ox, oz` points out of the face. */
  const stack = (x: number, z: number, ox: number, oz: number, share: number) => {
    const top = ground(x - ox * 0.07, z - oz * 0.07).h, foot = ground(x + ox * 0.13, z + oz * 0.13).h;
    const H = (top - foot) * share;
    if (H < 0.06) return;
    const base = foot - 0.04;
    // the face itself, to about the plateau's edge
    column(x + ox * 0.012, z + oz * 0.012, base, foot + H * (0.86 + R() * 0.22), 0.065 + R() * 0.05);
    // steps and ledges in front of it
    if (R() < 0.75) column(x + ox * (0.05 + R() * 0.02), z + oz * (0.05 + R() * 0.02), base, foot + H * (0.3 + R() * 0.5), 0.06 + R() * 0.05, 0.08);
    if (R() < 0.5) column(x + ox * (0.095 + R() * 0.03), z + oz * (0.095 + R() * 0.03), base, foot + H * (0.1 + R() * 0.25), 0.05 + R() * 0.06, 0.3);
  };
  // along the front…
  for (let x = BLUFF.x0 + 0.03; x < BLUFF.x1 - 0.01; x += 0.045 + R() * 0.03) stack(x, cliffZ(x) + 0.012, 0, 1, 1);
  // …and round the corner along the flank, as far back as it is a cliff
  for (let z = cliffZ(BLUFF.x1) - 0.01; z > -0.5; z -= 0.045 + R() * 0.03) stack(BLUFF.x1 + 0.03, z, 1, 0, 1);
  const rock = mat('#ffffff', { map: T.stone, roughness: 0.95, flatShading: true });
  rock.userData.tile = 6;
  return new Scatter([{ geo, mat: rock, shadow: true }], items, 0.15);
}

/**
 * Tufts of grass: blades fanning out and arching over, each a tapering ribbon. Their normals point mostly up,
 * so a tuft is lit like the ground it grows from (and fades into it at its base: season.ts `patchTufts`
 * darkens the foot of the blades) instead of flashing with every blade's own facing.
 */
/**
 * The meadow's own short grass: very many small blades over the ground people keep to,
 * so the ground has some body and the foot of things stands in it. None on the path or trodden earth. They do
 * not sway (too many for a spring each, and too short to show it).
 */
export function turf(): Scatter {
  const pos: number[] = [], nor: number[] = [], uvs: number[] = [];
  const B = rng(31);
  const tri = (p: number[], q: number[], r: number[], n: number[], uv: number[][] = [[0, 0], [0, 0], [0, 0]]) => {
    // (drawn from both sides and lit the same from both: the material is two-sided, sway.ts keeps its normal)
    pos.push(...p, ...q, ...r);
    uvs.push(...uv[0], ...uv[1], ...uv[2]);
    for (let k = 0; k < 3; k++) nor.push(...n);
  };
  {
    // a clump of thin blades, each bending over its own way
    for (let i = 0; i < 4; i++) {
      const a = (i / 4) * 6.283 + B() * 1.2, lean = 0.35 + 0.6 * B(), tall = 0.65 + 0.35 * B(), w = 0.03 + 0.012 * B();
      const ox = Math.cos(a), oz = Math.sin(a), sx = -oz * w, sz = ox * w, n = [ox * 0.35, 1, oz * 0.35];
      const at = (t: number) => [ox * (0.06 + lean * t * t), tall * (t - 0.22 * t * t * lean), oz * (0.06 + lean * t * t)];
      const p0 = at(0), p1 = at(0.55), p2 = at(1);
      const l0 = [p0[0] - sx, p0[1], p0[2] - sz], r0 = [p0[0] + sx, p0[1], p0[2] + sz], l1 = [p1[0] - sx * 0.7, p1[1], p1[2] - sz * 0.7], r1 = [p1[0] + sx * 0.7, p1[1], p1[2] + sz * 0.7];
      tri(l0, r0, r1, n);
      tri(l0, r1, l1, n);
      tri(l1, r1, p2, n);
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  geo.normalizeNormals();
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  // (how many are tried: each clump is several blades)
  const TRIES = 15000;
  const greens = ['#6f8344', '#7a8a48', '#657a3e', '#84904e'].map((c) => new THREE.Color(c));
  const R = rng(47);
  const items: ScatterItem[] = [];
  for (let t = 0; t < TRIES; t++) {
    const lx = (R() - 0.5) * 2.7, lz = -0.36 + R() * 1.05;
    const h = 0.006 + R() * 0.008, rot = R() * 6.28, c = greens[Math.floor(R() * 4)];
    if (pathDist(lx, lz) < 0.024 || near(lx, lz, SITES.fire, 0.07) || near(lx, lz, SITES.door, 0.045)) continue;
    if (Math.abs(lx) < 0.172 && Math.abs(lz) < 0.126) continue; // under the cabin
    if (near(lx, lz, SITES.well, 0.02) || near(lx, lz, { x: SITES.well.x, z: SITES.well.z + 0.035 }, 0.026)) continue;
    if (Math.abs(lx - SITES.field.x) < 0.11 && Math.abs(lz - SITES.field.z) < 0.08) continue; // the field
    // thin under the woods at the back
    if (lz < -0.17 && hash2(lx * 3.1, lz * 2.7) < 0.55) continue;
    const sw = h * 1.25, sh = h * 1.2;
    items.push({ lx, lz, rot, s: [sw, sh, sw], r: 0.004, appearAt: 0.6 + hash2(lx, lz) * 0.2, sink: 0.05, color: c, minZoom: 0.55 + 0.6 * hash2(lz, lx) });
  }
  const m = Object.assign(mat('#ffffff'), { userData: { tile: 8, wetGroup: 'ground', porosity: 0.45, wetGloss: 0.8, season: 'tufts' } });
  m.flatShading = false;
  m.side = THREE.DoubleSide;
  return new Scatter([{ geo, mat: m, shadow: false }], items, 0.15);
}

/** Something grass grows up against (landscape coordinates): a round thing, or a box. */
export type Fringe = { lx: number; lz: number; r: number } | { x0: number; x1: number; z0: number; z1: number };

export function tufts(fringe: Fringe[] = []): Scatter {
  const B = rng(11);
  const pos: number[] = [], nor: number[] = [];
  const BLADES = 9;
  for (let i = 0; i < BLADES; i++) {
    const a = (i / BLADES) * 6.283 + B() * 0.6, lean = 0.4 + 0.5 * B(), tall = 0.6 + 0.4 * B(), w = 0.022 + 0.014 * B();
    const ox = Math.cos(a), oz = Math.sin(a), sx = -oz, sz = ox;
    // the blade's spine: up and outwards, further out the higher; its width tapering to the tip
    const ring = [0, 0.4, 0.75, 1].map((t) => {
      const out = 0.03 + lean * t * t * 0.9, y = tall * (t - 0.18 * t * t * lean);
      const half = w * (1 - t) * (1 - 0.3 * t);
      return [[ox * out - sx * half, y, oz * out - sz * half], [ox * out + sx * half, y, oz * out + sz * half]];
    });
    const n = [ox * 0.35, 1, oz * 0.35];
    const tri = (p: number[], q: number[], r: number[]) => {
      // (drawn from both sides and lit the same from both: the material is two-sided, sway.ts keeps its normal)
      pos.push(...p, ...q, ...r);
      for (let k = 0; k < 3; k++) nor.push(...n);
    };
    for (let k = 0; k < 3; k++) {
      const [l0, r0] = ring[k], [l1, r1] = ring[k + 1];
      tri(l0, r0, r1);
      if (k < 2) tri(l0, r1, l1);
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  geo.normalizeNormals();
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(new Float32Array((pos.length / 3) * 2), 2));
  const R = rng(5);
  const greens = ['#7d8f4c', '#8e9a56', '#6a7e40', '#9a9a5c'].map((c) => new THREE.Color(c));
  const MANY = 1000;
  const items: ScatterItem[] = [];
  // a wide view shows fewer of them (as many on the card): each has its own least zoom, so a share of
  // zoom² of them is left under zoom 1
  const add = (lx: number, lz: number, h: number, R0: () => number) =>
    items.push({ lx, lz, rot: R0() * 6.28, s: [h * 0.9, h, h * 0.9], r: 0.01, appearAt: 0.58 + R0() * 0.2, sink: 0.1, color: greens[Math.floor(R0() * 4)], minZoom: Math.sqrt(hash2(lx, lz)) * 0.98 });
  for (let t = 0; items.length < MANY && t < MANY * 9; t++) {
    const lx = (R() - 0.5) * 2.4, lz = -0.3 + R() * 0.95;
    // (K: no cleared rings round things, only what is under them)
    const K = 0.55;
    if (pathDist(lx, lz) < 0.035 || near(lx, lz, SITES.fire, 0.09) ) continue;
    if (Math.abs(lx) < 0.175 && Math.abs(lz) < 0.128) continue; // under the cabin
    if (near(lx, lz, SITES.woodpile, 0.06 * K) || near(lx, lz, SITES.door, 0.06) || near(lx, lz, SITES.well, 0.045 * K) || near(lx, lz, SITES.barrel, 0.03 * K) || near(lx, lz, SITES.mill, 0.05 * K)) continue;
    if (Math.abs(lx - SITES.field.x) < 0.11 && Math.abs(lz - SITES.field.z) < 0.08) continue; // the field
    if (ground(lx, lz).h > 0.11 && R() < 0.6) continue; // sparser on the ridge, where the trees are
    // mostly short, a few tall
    const tall = R();
    add(lx, lz, 0.009 + tall * tall * 0.026, R);
  }
  // taller grass near things, where no one treads: thick at their foot and thinning out over a few
  // centimetres, scattered (not a row along their outline)
  {
    const F = rng(23), REACH = 0.05;
    const grow = (lx: number, lz: number, d: number) => {
      const k = 1 - d / REACH;
      if (F() > k * k) return;
      if (pathDist(lx, lz) < 0.022 || near(lx, lz, SITES.door, 0.05) || near(lx, lz, SITES.fire, 0.055)) return;
      add(lx, lz, 0.012 + (0.012 + F() * 0.014) * k, F);
      items[items.length - 1].minZoom = 0.6;
    };
    for (const f of fringe) {
      if ('r' in f) {
        const n = Math.round(((6.283 * (f.r + REACH / 2)) / 0.0042) * (REACH / 0.05));
        for (let k = 0; k < n; k++) {
          const a = F() * 6.283, d = F() * REACH;
          grow(f.lx + Math.cos(a) * (f.r + d), f.lz + Math.sin(a) * (f.r + d), d);
        }
      } else {
        const n = Math.round((2 * (f.x1 - f.x0 + f.z1 - f.z0)) / 0.0042);
        for (let k = 0; k < n; k++) {
          const d = F() * REACH, t = F(), side = Math.floor(F() * 4);
          if (side < 2) grow(f.x0 + t * (f.x1 - f.x0), side ? f.z1 + d : f.z0 - d, d);
          else grow(side === 2 ? f.x0 - d : f.x1 + d, f.z0 + t * (f.z1 - f.z0), d);
        }
      }
    }
  }
  // the wilderness: as thick in the meadows, thinner under the trees, none in the water or on rock
  const W = rng(79);
  for (let t = 0; t < 7200; t++) {
    const lx = LAND.x0 + 0.03 + W() * (LAND_WIDTH - 0.06), lz = LAND.z0 + 0.03 + W() * (LAND.z1 - LAND.z0 - 0.06);
    const roll = W(), tl = W(), h = 0.009 + tl * tl * 0.028;
    if (wildness(lx, lz) < 0.5 || streamDist(lx, lz) < STREAM * 1.5) continue;
    if (roll < 0.75 * woods(lx, lz)) continue;
    const b = bluffAt(lx, lz);
    if ((b.on > 0.03 && b.on < 0.97) || b.talus > 0.35) continue;
    add(lx, lz, h, W);
  }
  const tuftMat = Object.assign(mat('#ffffff'), { userData: { tile: 8, wetGroup: 'ground', porosity: 0.45, wetGloss: 0.8, season: 'tufts' } });
  // (lit by the normals given them, like the ground they grow from: not by each blade's own facing)
  tuftMat.flatShading = false;
  tuftMat.side = THREE.DoubleSide;
  return new Scatter([{ geo, mat: tuftMat, shadow: false }], items, 0.15);
}
