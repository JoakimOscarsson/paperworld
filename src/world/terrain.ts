/**
 * The landscape and the slab of it that sits on the drawbridge.
 *
 * The landscape has its own coordinates (lx, lz): origin at the log cabin, +x right, +z towards the viewer,
 * heights up, in land units. It is an analytic height field, so it extends beyond what the slab shows. A
 * `View` picks the window: which piece of the landscape shows through the slab, and how much it is magnified
 * (the zoom). At zoom 1 a land unit is a card unit and the window is the one around the cabin the world
 * always had; zoomed in, a smaller piece of land fills the same slab.
 *
 * Nothing on the land knows the zoom. Everything on it lives in one group (bridge.ts `ground`) that is scaled
 * by the zoom as a whole, and works in *slab space*: land units, x across (centred), z from the hinge (0) to
 * the front edge (`View.depth`), y up from the soil top. Only the card's own things (the deck, the soil
 * block, the frame, the chains, the clouds and rain) are in card units.
 */
import * as THREE from 'three';
import { GRASS, GROUND, STYLE, UNIFIED } from './style';
import { clamp01 } from './anim';
import { textures } from './textures';

/** How far the slab stays inside the rectangle's drawn line on each side, so folded it never covers the line. */
export const INSET = 0.02;
/**
 * Front-to-back depth of the slab in card units: the rectangle's height inside its line, so folded up it fills
 * the rectangle. The land on it is `View.depth` deep (this / zoom).
 */
export const DEPTH = 1 - 2 * INSET;
/** Soil below height 0 of the terrain (card units). */
export const BASE = 0.045;

/** The window of the landscape the slab shows. */
export interface View {
  /** landscape coordinates of slab (0, 0): the middle of the back edge (the hinge) */
  x0: number;
  z0: number;
  /** the window's size in land units: the slab's width and depth / zoom */
  width: number;
  depth: number;
  /** card units per land unit: under 1 shows more land than the slab is wide, over 1 magnifies a smaller piece of it */
  zoom: number;
  /** how far the window is slid off the cabin, -1 .. 1: -1 all the way to the left (the cabin by its right edge), 0 centred, 1 to the right (the cabin by its left edge), anything in between */
  pan: number;
}
/** The landscape point the unzoomed view centres on, and where on the slab (z, as a share of its depth) it lands: a bit behind the middle, leaving a foreground. */
const CENTRE = { x: 0.02, z: 0.04 };
const ZC = 0.42 / DEPTH;

/** A rectangle of the landscape. */
export interface LandBox {
  x0: number;
  x1: number;
  z0: number;
  z1: number;
}

/**
 * The whole landscape: five times as wide as the window a 1.4 card shows at zoom 1 (`W1`, the world as it
 * first was), centred on the cabin: two more such windows to the left of that one and two to the right. The
 * widest look at it shows at most `WIDEST` of its width; it is as deep as that widest window is on the 1.4
 * card (three times the zoom-1 depth), so no card ever shows ground that is not there.
 */
const W1 = 1.32;
export const LAND_WIDTH = 5 * W1;
export const WIDEST = 3 / 5;
const LAND_DEPTH = (DEPTH * WIDEST * LAND_WIDTH) / W1;
export const LAND: LandBox = {
  x0: CENTRE.x - LAND_WIDTH / 2,
  x1: CENTRE.x + LAND_WIDTH / 2,
  z0: CENTRE.z - ZC * LAND_DEPTH,
  z1: CENTRE.z + (1 - ZC) * LAND_DEPTH,
};

/** The most the land can be magnified on a slab `cardWidth` wide with `keep` still whole on it (never under 1). */
export function maxZoom(cardWidth: number, keep: LandBox): number {
  return Math.max(1, Math.min(cardWidth / (keep.x1 - keep.x0), DEPTH / (keep.z1 - keep.z0)));
}

/** The least: the window `WIDEST` of the landscape's width, or all of its depth, whichever comes first. */
export function minZoom(cardWidth: number): number {
  return Math.max(cardWidth / (WIDEST * LAND_WIDTH), DEPTH / LAND_DEPTH);
}

/** Room between the cabin's kept ground and the slab's side edge when the view is panned (card units). */
const PAN_EDGE = 0.05;

/**
 * The view at a zoom: around the same centre as the unzoomed one, slid just far enough that `keep` (the
 * cabin and a margin) stays on the slab. At `maxZoom` that leaves `keep` filling the slab's depth or width.
 * Panned (`pan` -1 .. 1), the window is slid sideways, at -1 or 1 until the cabin sits by its edge instead
 * (the right edge for a look to the left), never past the landscape's ends.
 */
export function viewFor(cardWidth: number, zoom: number, keep: LandBox, pan = 0): View {
  const width = cardWidth / zoom, depth = DEPTH / zoom;
  let x0 = CENTRE.x, z0 = CENTRE.z - ZC * depth;
  // panned: between the centred window and the one with the cabin's ground by the slab's side edge
  const m = PAN_EDGE / zoom;
  pan = Math.min(1, Math.max(-1, pan));
  if (pan < 0) x0 += (Math.min(x0, keep.x1 + m - width / 2) - x0) * -pan;
  else if (pan > 0) x0 += (Math.max(x0, keep.x0 - m + width / 2) - x0) * pan;
  // never off the landscape
  if (width <= LAND.x1 - LAND.x0) x0 = Math.min(LAND.x1 - width / 2, Math.max(LAND.x0 + width / 2, x0));
  if (depth <= LAND.z1 - LAND.z0) z0 = Math.min(LAND.z1 - depth, Math.max(LAND.z0, z0));
  if (keep.x1 - keep.x0 <= width) x0 = Math.min(keep.x0 + width / 2, Math.max(keep.x1 - width / 2, x0));
  if (keep.z1 - keep.z0 <= depth) z0 = Math.min(keep.z0, Math.max(keep.z1 - depth, z0));
  return { x0, z0, width, depth, zoom, pan };
}

/**
 * Where the people of the cabin keep to, whatever the slab shows: the ground of the zoom-1 window (with room
 * for it to be panned either way). A wide view shows far more land than they would walk in a day.
 */
export const HOME_RANGE: LandBox = { x0: CENTRE.x - 1, x1: CENTRE.x + 1, z0: CENTRE.z - ZC * DEPTH, z1: CENTRE.z + (1 - ZC) * DEPTH };
/** The slab's front edge may be this far beyond that ground and they still walk to it (to look over it, to climb). */
export const EDGE_REACH = 0.25;

/** The unzoomed view's origin: where positions in saves from before there was a zoom are measured from. */
export const OLD_ORIGIN = { x0: CENTRE.x, z0: CENTRE.z - ZC * DEPTH };

export const toSlab = (v: View, lx: number, lz: number): [number, number] => [lx - v.x0, lz - v.z0];
export const toLand = (v: View, x: number, z: number): [number, number] => [v.x0 + x, v.z0 + z];

/** Landmarks, in landscape coordinates. */
export const SITES = {
  cabin: { x: 0, z: 0 },
  door: { x: -0.04, z: 0.13 },
  fire: { x: 0.17, z: 0.2 },
  store: { x: 0.46, z: 0.12 },
  woodpile: { x: -0.2, z: 0.03 },
  kennel: { x: 0.235, z: -0.01 },
  cherry: { x: -0.36, z: 0.33 },
  well: { x: -0.2, z: 0.22 },
  barrel: { x: 0.085, z: 0.155 },
  mill: { x: -0.52, z: 0.12 },
  field: { x: 0.42, z: 0.36 },
  outcrop: { x: -0.4, z: -0.06 },
};

// ── noise
function hash(x: number, z: number): number {
  let h = Math.imul(x | 0, 374761393) ^ Math.imul(z | 0, 668265263);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}
function vnoise(x: number, z: number): number {
  const xi = Math.floor(x), zi = Math.floor(z);
  const fx = x - xi, fz = z - zi;
  const u = fx * fx * (3 - 2 * fx), w = fz * fz * (3 - 2 * fz);
  const a = hash(xi, zi), b = hash(xi + 1, zi), c = hash(xi, zi + 1), d = hash(xi + 1, zi + 1);
  return (a + (b - a) * u + (c - a + (d - c - b + a) * u) * w) * 2 - 1;
}
/** Smooth noise in about [-1, 1]. */
export const fbm = (x: number, z: number): number =>
  vnoise(x, z) * 0.6 + vnoise(x * 2.1 + 5.2, z * 2.1 - 1.3) * 0.3 + vnoise(x * 4.3 - 3, z * 4.3 + 7) * 0.1;
/** Smoothstep; works with e0 > e1 too (falling edge). */
export const smooth = (e0: number, e1: number, x: number): number => {
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
};
const gauss = (x: number, z: number, cx: number, cz: number, sx: number, sz: number) =>
  Math.exp(-((x - cx) ** 2 / sx + (z - cz) ** 2 / sz));

// ── the path from the cabin door down to the front
const PATH = new THREE.CatmullRomCurve3(
  [
    [SITES.door.x, SITES.door.z],
    [0.0, 0.22],
    [-0.03, 0.34],
    [0.06, 0.46],
    [0.03, 0.58],
    [0.1, 0.78],
  ].map(([x, z]) => new THREE.Vector3(x, 0, z)),
).getPoints(60);
const PATH_BOX = PATH.reduce(
  (b, p) => [Math.min(b[0], p.x), Math.max(b[1], p.x), Math.min(b[2], p.z), Math.max(b[3], p.z)],
  [Infinity, -Infinity, Infinity, -Infinity],
);

/** Distance from (lx, lz) to the path's centre line (only exact below 0.1; farther away it may return more). */
export function pathDist(lx: number, lz: number): number {
  const out = Math.max(PATH_BOX[0] - lx, lx - PATH_BOX[1], PATH_BOX[2] - lz, lz - PATH_BOX[3]);
  if (out > 0.1) return out;
  let best = Infinity;
  for (let i = 0; i < PATH.length - 1; i++) {
    const a = PATH[i], b = PATH[i + 1];
    const dx = b.x - a.x, dz = b.z - a.z;
    const t = clamp01(((lx - a.x) * dx + (lz - a.z) * dz) / (dx * dx + dz * dz));
    best = Math.min(best, Math.hypot(lx - a.x - t * dx, lz - a.z - t * dz));
  }
  return best;
}

/**
 * Home: the land around the cabin as it always was (the first world's whole extent). Out from it the
 * wilderness begins: `wildness` goes 0 → 1 over the first 0.4 beyond this box.
 */
const HOME: LandBox = { x0: -1.25, x1: 1.25, z0: -0.5, z1: 0.72 };
export function wildness(x: number, z: number): number {
  const dx = Math.max(HOME.x0 - x, x - HOME.x1, 0), dz = Math.max(HOME.z0 - z, z - HOME.z1, 0);
  return smooth(0, 0.4, Math.hypot(dx, dz));
}

/** The stream, east of home: from the hills at the back down to the front edge. Its centre line's x at z. */
export const streamX = (z: number) => 1.62 + 0.16 * Math.sin(z * 2.1 + 0.5) + 0.07 * Math.sin(z * 5.3);
/** Distance from the stream's centre line (across it; good enough as it runs mostly along z). */
export const streamDist = (x: number, z: number) => Math.abs(x - streamX(z));
/** Half the water's width. */
export const STREAM = 0.026;

/**
 * The bluff, far to the left (beyond the widest centred view): a grassy plateau `top` high that ends towards
 * the viewer in a cliff along `cliffZ(x)`, and at `x1` in a flank that is cliff near the front and eases
 * into a long wooded slope further back. The height field only carries its bulk; the rock face itself is
 * a wall of rock columns standing against it (scenery.ts `cliff`), since a height field smears a cliff.
 */
export const BLUFF = { x0: LAND.x0, x1: -2.16, top: 0.4, back: -0.75 };
export const cliffZ = (x: number) => 0.2 + 0.06 * Math.sin(x * 4.1) + 0.035 * Math.sin(x * 9.3 + 1);
/** How much of the plateau (x, z) is on, 0..1, and how near the cliff's foot (0..1: the talus). */
export function bluffAt(x: number, z: number): { on: number; talus: number } {
  if (x > BLUFF.x1 + 1) return NO_BLUFF;
  const zc = cliffZ(x);
  const front = smooth(zc + 0.045, zc - 0.015, z);
  const ramp = 0.07 + 0.85 * smooth(-0.12, -0.6, z);
  const flank = smooth(BLUFF.x1 + ramp, BLUFF.x1, x);
  const on = front * flank;
  // fallen rock banked against the foot of the face, in front of it and round the corner (the flank is
  // cliff only near the front)
  let talus = 0;
  if (on < 1) {
    const dz = Math.max(z - zc, 0), dx = Math.max(x - BLUFF.x1, 0);
    talus = Math.exp(-Math.hypot(dx, dz) / 0.11) * (1 - on) * (dx > 0 ? smooth(-0.45, -0.15, z) : 1);
  }
  return { on, talus };
}
const NO_BLUFF = { on: 0, talus: 0 };

/**
 * How wooded the land is at (x, z), 0 (open) .. 1 (deep forest): patches of forest and meadow, the back
 * wooded throughout, the slope behind and beside the bluff under spruce, the far right an open plain, none
 * in the stream. Trees are planted by it and the ground under them is darker (scenery.ts, `groundColor`).
 */
export function woods(x: number, z: number): number {
  let f = smooth(-0.22, 0.2, fbm(x * 1.7 + 20, z * 1.7 - 9) + 0.12 * fbm(x * 6, z * 6));
  f = Math.max(f, 0.9 * smooth(-0.35, -0.8, z));
  // the meadow in front of home stays mostly open
  f *= 1 - 0.8 * gauss(x, z, 0.05, 1.0, 0.5, 0.2);
  if (x < BLUFF.x1 + 1) {
    const zc = cliffZ(x);
    // spruce on the slope beside the bluff and over its back; the top open towards the cliff's edge, bare
    // rock and scree at its foot
    f = Math.max(f, 0.95 * smooth(-0.05, -0.35, z) * smooth(BLUFF.x1 + 0.95, BLUFF.x1 + 0.35, x));
    if (x < BLUFF.x1) f *= 0.12 + 0.88 * smooth(zc - 0.25, zc - 0.6, z);
    f *= 1 - smooth(0.25, 0.6, bluffAt(x, z).talus);
  }
  // the far right: a plain, to be designed later
  f *= 1 - 0.93 * smooth(1.95, 2.3, x);
  f *= smooth(0.05, 0.14, streamDist(x, z));
  return f * wildness(x, z);
}

/** How much (lx, lz) is on the footpath, 0..1 (without working out the ground there). */
export const pathAt = (lx: number, lz: number): number => 1 - smooth(0.016, 0.03, pathDist(lx, lz));

function raw(x: number, z: number): number {
  let h = 0.012;
  // a ridge rising towards the back, where the woods are
  const back = smooth(0.05, -0.5, z);
  h += back * (0.12 + 0.035 * Math.sin(x * 5.3 + 0.7) + 0.02 * Math.sin(x * 11.1));
  // knoll under the cabin
  h += 0.055 * gauss(x, z, 0.02, 0.04, 0.05, 0.05);
  // rocky outcrop to the left
  h += 0.075 * gauss(x, z, SITES.outcrop.x, SITES.outcrop.z, 0.02, 0.03);
  // wooded hill to the right
  h += 0.08 * gauss(x, z, 0.78, -0.2, 0.08, 0.06);
  // meadow undulation
  h += 0.013 * fbm(x * 4, z * 4);
  const w = wildness(x, z);
  if (w <= 0) return h;
  // ── the wilderness around home
  // the far right is a plain: the hills die away towards it
  const plain = smooth(1.95, 2.35, x);
  const hilly = w * (1 - 0.85 * plain);
  // rolling hills, and higher ground closing the view at the back
  // (lower in front of home, so nothing stands between the cabin and whoever looks at it)
  const open = 1 - 0.7 * gauss(x, z, 0.05, 1.1, 0.6, 0.3);
  h += hilly * open * (0.13 * (fbm(x * 1.0 + 3, z * 1.0 - 7) + 0.3) + 0.04 * fbm(x * 2.6 + 1, z * 2.6 + 4));
  h += hilly * 0.22 * smooth(-0.55, -1.3, z) * (0.75 + 0.35 * fbm(x * 1.3 + 11, 2.5));
  // a knoll in the meadows left of home, another front right
  h += w * 0.1 * gauss(x, z, -1.45, 0.95, 0.09, 0.06);
  h += hilly * 0.07 * gauss(x, z, 0.9, 1.25, 0.12, 0.05);
  // the stream in its shallow valley, falling from the hills to the front edge
  const sd = streamDist(x, z);
  if (sd < 0.34) {
    const bed = 0.012 + 0.1 * smooth(0.2, -1.3, z);
    h += (bed - h) * w * smooth(0.34, 0.05, sd);
    h -= 0.012 * w * smooth(STREAM * 1.6, STREAM * 0.5, sd);
  }
  // the bluff
  const b = bluffAt(x, z);
  if (b.on > 0) h += (BLUFF.top + 0.02 * fbm(x * 3.1, z * 3.1) + 0.05 * smooth(0, -1.2, z) - h) * b.on;
  if (b.talus > 0) h += 0.085 * b.talus * (1 + 0.3 * fbm(x * 17, z * 17));
  return h;
}

/** Areas levelled for buildings: full inside r0, blending out to r1. */
const FLATS = [
  { x: 0.03, z: 0.06, r0: 0.2, r1: 0.3, h: 0.062 },
  { x: SITES.store.x, z: SITES.store.z, r0: 0.07, r1: 0.13, h: raw(SITES.store.x, SITES.store.z) },
  { x: SITES.field.x, z: SITES.field.z, r0: 0.1, r1: 0.16, h: raw(SITES.field.x, SITES.field.z) },
];

export interface Ground {
  h: number;
  /** 0..1 on the path */
  path: number;
}

export function ground(lx: number, lz: number): Ground {
  let h = raw(lx, lz);
  for (const f of FLATS) {
    const m = 1 - smooth(f.r0, f.r1, Math.hypot(lx - f.x, lz - f.z));
    h += (f.h - h) * m;
  }
  const path = pathAt(lx, lz);
  h -= 0.004 * path;
  return { h: Math.max(h, 0.004), path };
}

/** One earthy palette for the whole world; props use the same family of colours (see scenery.ts). */
export const PALETTE = {
  grassLight: new THREE.Color('#86964f'),
  grassMid: new THREE.Color('#6f8142'),
  grassDark: new THREE.Color('#566a36'),
  grassDry: new THREE.Color('#9a9659'),
  rock: new THREE.Color('#8b8880'),
  rockDark: new THREE.Color('#73706a'),
  dirt: new THREE.Color('#8c765b'),
  path: new THREE.Color('#a08a6a'),
  humus: new THREE.Color('#3f3226'),
  soil: new THREE.Color('#7a6249'),
  soilDeep: new THREE.Color('#6a5440'),
  gravel: new THREE.Color('#9b9484'),
  water: new THREE.Color('#4f6f78'),
  waterLight: new THREE.Color('#6d8d92'),
};
const C = PALETTE;

/** The grass's colour at a place into `out`; what else is there into `bare`. */
function groundColor(lx: number, lz: number, g: Ground, slope: number, out: THREE.Color): void {
  const n = fbm(lx * 5, lz * 5) * 0.5 + 0.5;
  out.copy(C.grassLight).lerp(C.grassMid, n);
  // dry patches in the open meadow, lusher and darker towards the woods at the back
  out.lerp(C.grassDry, smooth(0.25, 0.6, fbm(lx * 3 + 7, lz * 3 - 2)) * smooth(-0.1, 0.2, lz) * 0.5);
  out.lerp(C.grassDark, smooth(0.0, -0.35, lz) * 0.65);
  const w = wildness(lx, lz);
  let scree = 0, wetK = 0, gravel = 0;
  if (w > 0) {
    // out in the wilderness: the forest floor darker, the open plain to the far right drier
    out.lerp(C.grassDark, 0.6 * w * smooth(0.25, 0.8, woods(lx, lz)));
    out.lerp(C.grassDry, 0.35 * smooth(1.95, 2.4, lx) * (0.6 + 0.4 * fbm(lx * 2, lz * 2)));
    // the stream: gravel banks, water in the middle
    const sd = streamDist(lx, lz) + fbm(lx * 25, lz * 25) * 0.006;
    gravel = w * smooth(STREAM * 2.4, STREAM * 1.3, sd) * 0.85;
    wetK = w * smooth(STREAM * 1.15, STREAM * 0.85, sd);
    // scree under the bluff
    scree = smooth(0.3, 0.75, bluffAt(lx, lz).talus + fbm(lx * 16, lz * 16) * 0.2);
  }
  // what is not grass, as its own colour and how much of it there is (the shader draws the line between the
  // two per pixel, ragged, so paths and rock have edges finer than the grid)
  // bare rock on steep ground and on the outcrop
  const outcrop = gauss(lx, lz, SITES.outcrop.x, SITES.outcrop.z, 0.02, 0.03);
  // (a bank that is only steepish is worn earth: rock shows where it is really steep)
  const rock = clamp01(smooth(0.6, 1, slope) + smooth(0.45, 0.85, outcrop + fbm(lx * 14, lz * 14) * 0.3) + scree);
  const bank = smooth(0.3, 0.6, slope) * 0.42;
  // trampled earth round the fire and in front of the door
  const fire = 1 - smooth(0.045, 0.09, Math.hypot(lx - SITES.fire.x, lz - SITES.fire.z));
  const door = 1 - smooth(0.02, 0.06, Math.hypot(lx - SITES.door.x, lz - SITES.door.z - 0.01));
  const dirt = Math.max(Math.max(fire, door) * 0.8, bank);
  const path = g.path * 0.9;
  bare.color.copy(C.dirt);
  let amount = dirt;
  if (path > amount) bare.color.lerp(C.path, clamp01(path / (path + dirt + 1e-6)));
  amount = Math.max(amount, path);
  if (rock > 0) bare.color.lerp(fbm(lx * 20, lz * 20) > 0 ? C.rock : C.rockDark, clamp01(rock / (rock + amount + 1e-6)));
  amount = Math.max(amount, rock);
  if (gravel > 0) bare.color.lerp(C.gravel, clamp01(gravel / (gravel + amount + 1e-6)));
  bare.amount = Math.max(amount, gravel);
  bare.water = wetK;
}
/** What `groundColor` found besides grass: bare ground (its colour, how much) and the stream's water. */
const bare = { color: new THREE.Color(), amount: 0, water: 0 };

/** Accumulates vertical wall strips (the cut sides of the slab), with a dark humus band under the turf. */
class Walls {
  pos: number[] = [];
  nor: number[] = [];
  uv: number[] = [];
  col: number[] = [];
  /** how far under the turf (land units; 1 for the block below) */
  depth: number[] = [];
  idx: number[] = [];
  /**
   * `pts` ordered left → right as seen from outside; tops[k] is the wall's top height at pts[k]. With
   * `band`, a row of vertices `band` below the top carries the humus colour.
   */
  strip(pts: [number, number][], tops: number[], bottom: number, n: [number, number], band = 0, U = 5): void {
    const base = this.pos.length / 3;
    const rows = band ? 4 : 2;
    let s = 0;
    pts.forEach(([x, z], k) => {
      if (k) s += Math.hypot(x - pts[k - 1][0], z - pts[k - 1][1]);
      const top = tops[k];
      const ys = band ? [bottom, Math.max(bottom, top - band * 2.5), Math.max(bottom, top - band), top] : [bottom, top];
      const cs = band ? [C.soilDeep, C.soil, C.humus, C.humus] : [C.soilDeep, C.soilDeep];
      ys.forEach((y, r) => {
        this.pos.push(x, y, z);
        this.nor.push(n[0], 0, n[1]);
        this.uv.push(s * U, y * U);
        this.col.push(cs[r].r, cs[r].g, cs[r].b);
        this.depth.push(band ? top - y : 1);
      });
    });
    for (let k = 0; k < pts.length - 1; k++) {
      for (let r = 0; r < rows - 1; r++) {
        const a = base + rows * k + r, b = a + 1, c = a + rows, d = c + 1;
        this.idx.push(a, c, b, b, c, d);
      }
    }
  }
  geometry(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nor, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    g.setAttribute('aDepth', new THREE.Float32BufferAttribute(this.depth, 1));
    g.setIndex(this.idx);
    return g;
  }
}

const SHELLS = 6;
const IDENTITY = new THREE.Matrix4();
/**
 * (Mock-up `&grass=lawn`.) The layered lawn's material: layer k of `SHELLS` is raised by its share of the
 * lawn's height and keeps only the pixels inside a blade there (each cell of a fine grid has one blade, at its
 * own place in the cell and its own height, narrowing to its tip). No grass where the ground is bare or water.
 */
function shellMaterial(): THREE.MeshStandardMaterial {
  const m = new THREE.MeshStandardMaterial({ roughness: 0.95, map: textures().ground.pack });
  Object.assign(m.userData, { wetGroup: 'ground', porosity: 0.6, season: 'ground' });
  m.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace('void main() {', 'attribute vec3 aGrass;\nattribute vec4 aBare;\nattribute float aWater;\nattribute float aShade;\nvarying vec3 vGrass;\nvarying float vBareA;\nvarying float vShellT;\nvarying float vShade;\nvoid main() {\n\tvGrass = aGrass;\n\tvBareA = max( aBare.a, aWater );\n\tvShade = aShade;\n\tvShellT = ( float( gl_InstanceID ) + 1.0 ) / ' + SHELLS.toFixed(1) + ';')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\n\ttransformed.y += 0.0115 * vShellT;');
    shader.fragmentShader = shader.fragmentShader
      .replace('void main() {', 'varying vec3 vGrass;\nvarying float vBareA;\nvarying float vShellT;\nvarying float vShade;\nfloat shHash( vec2 p ) { vec3 q = fract( vec3( p.xyx ) * 0.1031 ); q += dot( q, q.yzx + 33.33 ); return fract( ( q.x + q.y ) * q.z ); }\nvoid main() {')
      .replace(
        '#include <map_fragment>',
        /* glsl */ `
	{
		vec2 cell = vMapUv * 78.0;
		vec2 id = floor( cell );
		vec2 at = fract( cell ) - 0.5 - 0.3 * ( vec2( shHash( id ), shHash( id + 7.3 ) ) - 0.5 );
		float tall = 0.35 + 0.65 * shHash( id + 3.1 );
		// thinner where the ground is going bare; none on it
		tall *= 1.0 - smoothstep( 0.1, 0.42, vBareA + ( texture2D( map, vMapUv * 0.83 + 0.37 ).b - 0.5 ) * 0.4 );
		if ( vShellT > tall || length( at ) > 0.46 * ( 1.0 - vShellT / tall ) + 0.05 ) discard;
		vec3 c = vGrass * ( 0.62 + 0.55 * vShellT ) * ( 0.85 + 0.3 * shHash( id + 1.7 ) );
		${UNIFIED ? 'c = mix( vec3( dot( c, vec3( 0.3, 0.59, 0.11 ) ) ), c, 0.72 ) * 0.74;' : ''}
		diffuseColor.rgb *= c;
	}`,
      )
      .replace('#include <aomap_fragment>', '#include <aomap_fragment>\n\treflectedLight.indirectDiffuse *= vShade;\n\treflectedLight.directDiffuse *= 0.45 + 0.55 * vShade;');
  };
  m.customProgramCacheKey = () => 'groundShells';
  return m;
}

/** What `Land.dress` lays on the ground, and where (slab space). */
export type Dress = { x: number; z: number; kind: 'litter' | 'leaf' | 'moss' | 'wear' | 'chips' | 'strip' } & ({ r: number } | { hx: number; hz: number; rot?: number });

/**
 * The terrain top's material. Each vertex carries the grass's colour there (`aGrass`), what bare ground there
 * is (`aBare`: its colour, and how much) and the stream's water (`aWater`); the shader draws the line between
 * them per pixel, along a noise, so a path's edge is ragged and far finer than the grid, and gives each its
 * own texture and relief (textures.ts `ground`) at two scales, so it neither blurs up close nor tiles from afar.
 */
/** Seconds, for what moves on the ground (the stream's ripples); the world advances it. */
export const groundTime = { value: 0 };
/** The built terrain's heights (a float texture over the slab) and the slab's (width, depth), land units. */
export const groundHeight: { value: THREE.DataTexture | null } = { value: null };
export const groundRect = { value: new THREE.Vector2(1, 1) };
/** The ground's colour over the slab, as drawn (linear, a texel a vertex): for the light it throws back up. */
export const groundColour: { value: THREE.DataTexture | null } = { value: null };
/** How much of the shade under things shows (0..1): it comes with the things, as the world unfolds. */
export const groundShade = { value: 1 };
/** How wet the ground is (0..1, wet.ts): soaked, puddles stand on it. The world sets it. */
export const groundWet = { value: 0 };

function groundMaterial(): THREE.MeshStandardMaterial {
  const T = textures().ground;
  const m = new THREE.MeshStandardMaterial({ roughness: 0.95, map: T.pack, normalMap: T.normal });
  m.normalScale.set(0.7, 0.7);
  // (mock-up, style.ts) faceted: no relief, hardly any grain, and the wide variation in a few flat steps like painted patches
  const painted = STYLE === 'faceted';
  const clean = STYLE === 'luminous';
  if (painted || clean) m.normalScale.set(0, 0);
  Object.assign(m.userData, { wetGroup: 'ground', porosity: 0.85, season: 'ground' });
  m.onBeforeCompile = (shader) => {
    shader.uniforms.uGroundTime = groundTime;
    shader.uniforms.uGroundShade = groundShade;
    shader.uniforms.uGroundWet = groundWet;
    shader.vertexShader = shader.vertexShader
      .replace('void main() {', 'attribute vec3 aGrass;\nattribute vec4 aBare;\nattribute float aWater;\nattribute float aShade;\nattribute vec3 aWarm;\nvarying vec3 vWarm;\nvarying float vShade;\nvarying vec3 vGrass;\nvarying vec4 vBare;\nvarying float vWater;\nvoid main() {\n\tvGrass = aGrass;\n\tvBare = aBare;\n\tvWater = aWater;\n\tvShade = aShade;\n\tvWarm = aWarm;')
    shader.fragmentShader = shader.fragmentShader
      .replace('void main() {', 'uniform float uGroundTime;\nuniform float uGroundShade;\nvarying vec3 vWarm;\nvarying vec3 vGrass;\nvarying vec4 vBare;\nvarying float vWater;\nvarying float vShade;\nuniform float uGroundWet;\nfloat groundBare = 0.0;\nfloat groundWater = 0.0;\nfloat groundPuddle = 0.0;\nvoid main() {')
      .replace(
        '#include <map_fragment>',
        /* glsl */ `
	{
		vec4 gFine = texture2D( map, vMapUv * ${FINE} );
		vec4 gWide = texture2D( map, vMapUv * 0.83 + 0.37 );
		float rag = ( gFine.b - 0.5 ) * 0.3 + ( gWide.b - 0.5 ) * 0.55;
		groundBare = smoothstep( 0.4, 0.56, vBare.a * 1.2 - 0.1 + rag );
		groundWater = smoothstep( 0.45, 0.55, vWater + rag * 0.4 );
		${painted ? 'gFine.rg = mix( vec2( 0.5 ), gFine.rg, 0.12 ); gWide.r = floor( gWide.r * 4.0 + 0.5 ) / 4.0; gWide.g = floor( gWide.g * 3.0 + 0.5 ) / 3.0;' : ''}
		${clean ? 'gFine.rg = mix( vec2( 0.5 ), gFine.rg, 0.04 ); gWide.rg = mix( vec2( 0.5 ), gWide.rg, 0.6 );' : ''}
		vec3 grassC = vGrass * ( 0.42 + 1.0 * gFine.r ) * ( 0.78 + 0.44 * gWide.r )${clean ? ' * vec3( 0.92, 1.22, 0.55 )' : ''};
		${UNIFIED ? 'grassC = mix( vec3( dot( grassC, vec3( 0.3, 0.59, 0.11 ) ) ), grassC, 0.72 ) * 0.74;' : ''}
		grassC *= mix( vec3( 1.1, 1.0, 0.78 ), vec3( 0.92, 1.0, 1.06 ), gFine.a * 0.6 + gWide.a * 0.4 );
		vec3 bareC = vBare.rgb * ( 0.36 + 0.95 * gFine.g ) * ( 0.85 + 0.3 * gWide.g );
		// worn edges: the grass thins out and yellows towards bare ground
		grassC = mix( grassC, bareC * vec3( 1.0, 1.08, 0.8 ), 0.45 * smoothstep( 0.0, 0.5, vBare.a * 1.2 - 0.1 + rag ) );
		// the stream runs: two layers of ripples slide down it (towards the viewer) at their own speeds
		float ripple = texture2D( map, vMapUv * vec2( 3.1, 1.4 ) - vec2( 0.0, uGroundTime * 0.11 ) ).b * 0.6 + texture2D( map, vMapUv * vec2( 6.3, 2.2 ) + vec2( 0.31, -uGroundTime * 0.19 ) ).b * 0.4;
		vec3 waterC = mix( vec3( ${rgb(C.water)} ), vec3( ${rgb(C.waterLight)} ) * 1.25, smoothstep( 0.42, 0.62, ripple ) );
		// soaked, water stands in the hollows (more readily on trodden earth): dark, flat, mirroring the sky
		groundPuddle = smoothstep( 0.6, 0.68, gWide.b * 0.7 + gWide.a * 0.3 + 0.12 * groundBare ) * smoothstep( 0.55, 1.0, uGroundWet ) * ( 1.0 - groundWater );
		diffuseColor.rgb *= mix( mix( grassC, bareC, groundBare ), waterC, groundWater ) * ( 1.0 - 0.5 * groundPuddle );
	}`,
      )
      .replace(
        '#include <normal_fragment_maps>',
        /* glsl */ `
	{
		vec4 gN = texture2D( normalMap, vNormalMapUv * ${FINE} );
		vec2 nxy = ( mix( gN.rg, gN.ba, groundBare ) * 2.0 - 1.0 ) * normalScale * ( 1.0 - max( groundWater, groundPuddle ) );
		normal = normalize( tbn * vec3( nxy, sqrt( max( 0.0, 1.0 - dot( nxy, nxy ) ) ) ) );
	}`,
      )
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\n\troughnessFactor = mix( roughnessFactor, 0.12, groundWater );\n\troughnessFactor = mix( roughnessFactor, 0.07, groundPuddle );')
      // (nothing is drawn round the world for water to mirror: the sky's light, most at a glancing angle)
      .replace('#include <lights_fragment_end>', '#include <lights_fragment_end>\n#if NUM_HEMI_LIGHTS > 0\n\t{\n\t\tfloat glance = 1.0 - saturate( dot( geometryNormal, geometryViewDir ) );\n\t\treflectedLight.indirectSpecular += hemisphereLights[ 0 ].skyColor * ( max( groundPuddle, groundWater ) * ( 0.015 + 0.22 * glance * glance * glance ) );\n\t}\n#endif')
      // shade under things (Land.shade): mostly the sky's light, some of the sun's (a soft contact shadow)
      .replace('#include <aomap_fragment>', '#include <aomap_fragment>\n\tfloat shadeK = mix( 1.0, vShade, uGroundShade );\n\treflectedLight.indirectDiffuse *= shadeK;\n\treflectedLight.directDiffuse *= 0.45 + 0.55 * shadeK;\n\treflectedLight.indirectDiffuse += vWarm * material.diffuseColor * RECIPROCAL_PI;');
  };
  m.customProgramCacheKey = () => 'ground';
  return m;
}
/**
 * The slab's cut sides: soil, in faint layers, with the turf hanging raggedly over its top edge (each vertex
 * knows how far under the turf it is, `aDepth`).
 */
function sideMaterial(): THREE.MeshStandardMaterial {
  const soil = textures().soil;
  const m = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 1, map: soil, normalMap: soil.userData.normal ?? null });
  Object.assign(m.userData, { wetGroup: 'ground', porosity: 0.9, wetGloss: 0.6, season: 'ground' });
  m.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace('void main() {', 'attribute float aDepth;\nvarying float vDepth;\nvoid main() {\n\tvDepth = aDepth;');
    shader.fragmentShader = shader.fragmentShader
      .replace('void main() {', 'varying float vDepth;\nvoid main() {')
      .replace(
        '#include <map_fragment>',
        /* glsl */ `#include <map_fragment>
	{
		// layers: bands of lighter and darker earth, wavering a little along the cut
		float wave = texture2D( map, vec2( vMapUv.x * 0.21, 0.63 ) ).r;
		diffuseColor.rgb *= 0.86 + 0.3 * texture2D( map, vec2( 0.17 + vMapUv.x * 0.02, vMapUv.y * 0.55 + wave * 0.12 ) ).r;
		// the turf's edge: grass and its roots hang over the cut, deeper here, shallower there
		float lipN = texture2D( map, vec2( vMapUv.x * 1.9, 0.37 ) ).r;
		float lip = 0.0025 + 0.011 * lipN * lipN;
		float turf = 1.0 - smoothstep( lip * 0.75, lip, vDepth );
		vec3 turfC = vec3( ${rgb(C.grassMid)} ) * ( 0.62 + 0.8 * texture2D( map, vMapUv * vec2( 6.0, 1.3 ) ).r ) * ( 1.0 - 0.35 * smoothstep( 0.0, lip, vDepth ) );
		// (the vertex colour is multiplied in next: the turf keeps its own)
		diffuseColor.rgb = mix( diffuseColor.rgb, turfC / max( vColor.rgb, vec3( 0.05 ) ), turf );
	}`,
      );
  };
  m.customProgramCacheKey = () => 'groundSide';
  return m;
}

/** Repeats of the ground's detail per repeat of its wide pass (the terrain's uv is 3 per land unit). */
const FINE = '4.3';
const rgb = (c: THREE.Color) => `${c.r.toFixed(4)}, ${c.g.toFixed(4)}, ${c.b.toFixed(4)}`;

/**
 * The slab of landscape on the bridge. `group` holds everything above height 0, in slab space (land units:
 * it goes into the zoomed `ground` group), and is scaled in y as the hills rise; `base` is the soil block
 * below it, in card units, which never changes shape. They meet along the slab's rim at height 0.
 */
export class Land {
  readonly group = new THREE.Group();
  readonly base = new THREE.Group();
  private view: View = { x0: 0, z0: 0, width: 1, depth: 1, zoom: 1, pan: 0 };
  /** The built height grid, for fast lookups (`sample`). */
  private grid = { hs: new Float32Array(1), nx: 1, nz: 1, w: 1, d: 1 };
  private topMat = groundMaterial();
  private top: THREE.Mesh | null = null;
  private shellMat: THREE.MeshStandardMaterial | null = null;
  private sideMat = sideMaterial();

  /** Terrain height at slab (x, z), before the rise animation. */
  heightAt(x: number, z: number): number {
    const [lx, lz] = toLand(this.view, x, z);
    return ground(lx, lz).h;
  }

  /**
   * Terrain height at slab (x, z) interpolated from the built grid (clamped to the slab): exactly the
   * surface that is drawn, and cheap enough to call per particle per frame.
   */
  sample(x: number, z: number): number {
    const { hs, nx, nz, w, d } = this.grid;
    const fx = Math.min(nx, Math.max(0, ((x + w / 2) / w) * nx));
    const fz = Math.min(nz, Math.max(0, (z / d) * nz));
    const i = Math.min(nx - 1, Math.floor(fx)), j = Math.min(nz - 1, Math.floor(fz));
    const u = fx - i, v = fz - j;
    const k = j * (nx + 1) + i;
    return (hs[k] * (1 - u) + hs[k + 1] * u) * (1 - v) + (hs[k + nx + 1] * (1 - u) + hs[k + nx + 2] * u) * v;
  }

  /** `cardWidth` is the slab's width in card units (the grid is as fine on the card at any zoom). */
  build(cardWidth: number, view: View): void {
    this.clear();
    this.view = view;
    const W = view.width, D = view.depth;
    const nx = Math.max(12, Math.round(cardWidth * 64)), nz = 64;
    const X = (i: number) => -W / 2 + (W * i) / nx;
    const Z = (j: number) => (D * j) / nz;
    const hs = new Float32Array((nx + 1) * (nz + 1));
    this.grid = { hs, nx, nz, w: W, d: D };
    // (mock-up `&ground`: the heights as a texture, for what blends into the ground, groundBlend.ts)
    groundHeight.value?.dispose();
    const ht = new THREE.DataTexture(hs, nx + 1, nz + 1, THREE.RedFormat, THREE.FloatType);
    ht.magFilter = ht.minFilter = THREE.LinearFilter;
    ht.needsUpdate = true;
    groundHeight.value = ht;
    groundRect.value.set(W, D);
    const pos = new Float32Array(hs.length * 3), col = new Float32Array(hs.length * 3), uv = new Float32Array(hs.length * 2);
    const bareAt = new Float32Array(hs.length * 4), water = new Float32Array(hs.length);
    const grounds: Ground[] = new Array(hs.length);
    for (let j = 0; j <= nz; j++) {
      for (let i = 0; i <= nx; i++) {
        const k = j * (nx + 1) + i;
        const [lx, lz] = toLand(view, X(i), Z(j));
        const g = (grounds[k] = ground(lx, lz));
        hs[k] = g.h;
        pos.set([X(i), hs[k], Z(j)], k * 3);
        uv.set([lx * 3, lz * 3], k * 2);
      }
    }
    // slope from the grid's own neighbours
    const c = new THREE.Color();
    const dx = W / nx, dz = D / nz;
    for (let j = 0; j <= nz; j++) {
      for (let i = 0; i <= nx; i++) {
        const k = j * (nx + 1) + i;
        const i0 = Math.max(0, i - 1), i1 = Math.min(nx, i + 1), j0 = Math.max(0, j - 1), j1 = Math.min(nz, j + 1);
        const sx = (hs[j * (nx + 1) + i1] - hs[j * (nx + 1) + i0]) / ((i1 - i0) * dx);
        const sz = (hs[j1 * (nx + 1) + i] - hs[j0 * (nx + 1) + i]) / ((j1 - j0) * dz);
        const [lx, lz] = toLand(view, X(i), Z(j));
        groundColor(lx, lz, grounds[k], Math.hypot(sx, sz), c);
        col.set([c.r, c.g, c.b], k * 3);
        bareAt.set([bare.color.r, bare.color.g, bare.color.b, bare.amount], k * 4);
        water[k] = bare.water;
      }
    }
    const idx: number[] = [];
    for (let j = 0; j < nz; j++) {
      for (let i = 0; i < nx; i++) {
        const a = j * (nx + 1) + i, b = a + 1, cc = a + nx + 1, d = cc + 1;
        idx.push(a, cc, b, b, cc, d);
      }
    }
    const topGeo = new THREE.BufferGeometry();
    topGeo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    topGeo.setAttribute('aGrass', new THREE.BufferAttribute(col, 3));
    topGeo.setAttribute('aBare', new THREE.BufferAttribute(bareAt, 4));
    topGeo.setAttribute('aWater', new THREE.BufferAttribute(water, 1));
    topGeo.setAttribute('aShade', new THREE.BufferAttribute(new Float32Array(hs.length).fill(1), 1));
    topGeo.setAttribute('aWarm', new THREE.BufferAttribute(new Float32Array(hs.length * 3), 3));
    topGeo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    topGeo.setIndex(idx);
    topGeo.computeVertexNormals();
    const top = new THREE.Mesh(topGeo, this.topMat);
    this.top = top;
    top.castShadow = top.receiveShadow = true;
    this.group.add(top);
    if (GROUND && GRASS === 'lawn') {
      // the layered lawn: the same surface again, a little higher each time, a blade pattern cut out of each
      const shells = new THREE.InstancedMesh(topGeo, (this.shellMat ??= shellMaterial()), SHELLS);
      for (let i = 0; i < SHELLS; i++) shells.setMatrixAt(i, IDENTITY);
      shells.receiveShadow = true;
      shells.frustumCulled = false;
      this.group.add(shells);
    }

    // the four cut sides, each as a strip that follows the terrain's profile
    const H = (i: number, j: number) => hs[j * (nx + 1) + i];
    const range = (n: number, rev = false) => Array.from({ length: n + 1 }, (_, k) => (rev ? n - k : k));
    const edges: { pts: [number, number][]; tops: number[]; n: [number, number] }[] = [
      { pts: range(nx).map((i) => [X(i), D]), tops: range(nx).map((i) => H(i, nz)), n: [0, 1] },
      { pts: range(nz, true).map((j) => [W / 2, Z(j)]), tops: range(nz, true).map((j) => H(nx, j)), n: [1, 0] },
      { pts: range(nx, true).map((i) => [X(i), 0]), tops: range(nx, true).map((i) => H(i, 0)), n: [0, -1] },
      { pts: range(nz).map((j) => [-W / 2, Z(j)]), tops: range(nz).map((j) => H(0, j)), n: [-1, 0] },
    ];
    // above the soil top they are land (zoomed with it); the block below is the card's, with the soil's grain
    // at the land's scale so the two read as one cut
    const above = new Walls(), below = new Walls();
    const k = view.zoom;
    for (const ed of edges) {
      above.strip(ed.pts, ed.tops, 0, ed.n, 0.008);
      const a = ed.pts[0], b = ed.pts[ed.pts.length - 1];
      below.strip([[a[0] * k, a[1] * k], [b[0] * k, b[1] * k]], [0, 0], -BASE, ed.n, 0, 5 / k);
    }
    const sides = new THREE.Mesh(above.geometry(), this.sideMat);
    sides.castShadow = sides.receiveShadow = true;
    const baseMesh = new THREE.Mesh(below.geometry(), this.sideMat);
    baseMesh.castShadow = baseMesh.receiveShadow = true;
    // close the soil off underneath, so nothing shows through the gaps between the deck planks
    const bottom = new THREE.Mesh(new THREE.PlaneGeometry(cardWidth, DEPTH).rotateX(Math.PI / 2).translate(0, -BASE, DEPTH / 2), this.sideMat);
    bottom.geometry.setAttribute('aDepth', new THREE.BufferAttribute(new Float32Array(bottom.geometry.attributes.position.count).fill(1), 1));
    bottom.receiveShadow = true;
    this.group.add(sides);
    this.base.add(baseMesh, bottom);
  }

  /**
   * Shade where things stand on the ground (slab space: circles and turned boxes): the sky's light is kept
   * off the ground right under and around them, fading out over about their own size, so houses, trunks and
   * rocks sit on the ground instead of floating over it. Per vertex of the terrain; no cost per frame.
   */
  shade(things: ({ x: number; z: number } & ({ r: number } | { hx: number; hz: number; rot?: number }))[]): void {
    if (!this.top) return;
    const a = this.top.geometry.attributes.aShade as THREE.BufferAttribute;
    const out = a.array as Float32Array;
    out.fill(1);
    const { nx, nz, w, d } = this.grid;
    const dx = w / nx, dz = d / nz;
    for (const t of things) {
      const round = 'r' in t;
      const size = round ? t.r : Math.min(t.hx, t.hz);
      const reach = Math.min(0.06, 0.012 + size * 0.9), ext = (round ? t.r : Math.hypot(t.hx, t.hz)) + reach;
      const rot = round ? 0 : t.rot ?? 0;
      const c = Math.cos(rot), sn = Math.sin(rot);
      // small things shade less: a trunk a little, a house deeply
      const depth = Math.min(0.6, 0.3 + size * 4) * (GROUND ? 1.3 : 1);
      const i0 = Math.max(0, Math.floor((t.x - ext + w / 2) / dx)), i1 = Math.min(nx, Math.ceil((t.x + ext + w / 2) / dx));
      const j0 = Math.max(0, Math.floor((t.z - ext) / dz)), j1 = Math.min(nz, Math.ceil((t.z + ext) / dz));
      for (let j = j0; j <= j1; j++) {
        for (let i = i0; i <= i1; i++) {
          const px = -w / 2 + i * dx - t.x, pz = j * dz - t.z;
          let dist: number;
          if (round) dist = Math.hypot(px, pz) - t.r;
          else {
            const qx = Math.abs(px * c - pz * sn) - t.hx, qz = Math.abs(px * sn + pz * c) - t.hz;
            dist = Math.hypot(Math.max(qx, 0), Math.max(qz, 0)) + Math.min(Math.max(qx, qz), 0);
          }
          if (dist >= reach) continue;
          const k = 1 - Math.max(0, dist) / reach;
          out[j * (nx + 1) + i] *= 1 - depth * k * k;
        }
      }
    }
    a.needsUpdate = true;
  }

  /**
   * (Mock-up `&ground`.) The ground takes on what stands on it (slab space): needle litter under conifers,
   * a little shade-thinned grass under birches, moss at the foot of rocks, worn earth where people stand,
   * a bare strip along foundations, chips round the chopping block.
   */
  dress(things: Dress[]): void {
    if (!this.top) return;
    const gA = this.top.geometry.attributes.aGrass as THREE.BufferAttribute, bA = this.top.geometry.attributes.aBare as THREE.BufferAttribute;
    const grass = gA.array as Float32Array, bareAt = bA.array as Float32Array;
    const { nx, nz, w, d } = this.grid;
    const dx = w / nx, dz = d / nz;
    const LITTER = new THREE.Color('#4b3f27'), MOSS = new THREE.Color('#3f5a2a'), CHIPS = new THREE.Color('#bfa070'), EARTH = C.dirt, STRIP = new THREE.Color('#6f5c45');
    const tintGrass = (k: number, c: THREE.Color, t: number) => {
      grass[k * 3] += (c.r - grass[k * 3]) * t;
      grass[k * 3 + 1] += (c.g - grass[k * 3 + 1]) * t;
      grass[k * 3 + 2] += (c.b - grass[k * 3 + 2]) * t;
    };
    const lay = (k: number, c: THREE.Color, amount: number) => {
      if (amount <= bareAt[k * 4 + 3]) return;
      bareAt.set([c.r, c.g, c.b, amount], k * 4);
    };
    for (const t of things) {
      const round = 'r' in t;
      const reach = t.kind === 'strip' ? 0.02 : t.kind === 'moss' ? 0.022 : 0;
      const ext = (round ? t.r : Math.hypot(t.hx, t.hz)) + reach + dx;
      const rot = round ? 0 : t.rot ?? 0, c = Math.cos(rot), sn = Math.sin(rot);
      const i0 = Math.max(0, Math.floor((t.x - ext + w / 2) / dx)), i1 = Math.min(nx, Math.ceil((t.x + ext + w / 2) / dx));
      const j0 = Math.max(0, Math.floor((t.z - ext) / dz)), j1 = Math.min(nz, Math.ceil((t.z + ext) / dz));
      for (let j = j0; j <= j1; j++) {
        for (let i = i0; i <= i1; i++) {
          const px = -w / 2 + i * dx - t.x, pz = j * dz - t.z, k = j * (nx + 1) + i;
          let dist: number;
          if (round) dist = Math.hypot(px, pz) - t.r;
          else {
            const qx = Math.abs(px * c - pz * sn) - t.hx, qz = Math.abs(px * sn + pz * c) - t.hz;
            dist = Math.hypot(Math.max(qx, 0), Math.max(qz, 0)) + Math.min(Math.max(qx, qz), 0);
          }
          // 1 at the thing's middle .. 0 at its edge (for what lies under it)
          const under = round ? Math.max(0, Math.min(1, -dist / t.r)) : 0;
          if (t.kind === 'litter') {
            if (dist < 0) {
              tintGrass(k, LITTER, 0.8 * smooth(0, 0.45, under));
              lay(k, LITTER, 0.55 * smooth(0.15, 0.7, under));
            }
          } else if (t.kind === 'leaf') {
            if (dist < 0) tintGrass(k, C.grassDark, 0.5 * smooth(0, 0.5, under));
          } else if (t.kind === 'moss') {
            if (dist < reach) tintGrass(k, MOSS, 0.75 * (1 - Math.max(0, dist) / reach));
          } else if (t.kind === 'wear') {
            if (dist < 0) lay(k, EARTH, 0.85 * smooth(0, 0.6, under));
          } else if (t.kind === 'chips') {
            if (dist < 0) lay(k, CHIPS, 0.7 * smooth(0, 0.5, under));
          } else if (dist < reach) {
            // (all the way under: a house on stilts shows its ground)
            lay(k, STRIP, dist < 0 ? 0.9 : 0.8 * (1 - dist / reach));
            tintGrass(k, MOSS, 0.4 * (1 - Math.max(0, dist) / reach));
          }
        }
      }
    }
    gA.needsUpdate = bA.needsUpdate = true;
  }

  private walls: { x: number; z: number; hx: number; hz: number; rot: number }[] = [];
  private warmSun = new THREE.Vector3();
  /** (Mock-up `&warmth`.) The buildings whose walls throw light on the ground (slab space), from the layout. */
  setWalls(walls: { x: number; z: number; hx: number; hz: number; rot: number }[]): void {
    this.walls = walls;
    this.warmSun.set(0, 0, 0);
  }

  /**
   * (Mock-up `&warmth`.) The ground beside a wall the sun is on takes some of the wall's warm light: per
   * vertex, redone only when the sun has moved. `sun`: towards the sun in slab space; `light`: its colour ×
   * strength (linear).
   */
  warm(sun: THREE.Vector3, light: THREE.Color): void {
    if (!this.top || (this.warmSun.distanceToSquared(sun) < 1e-5 && this.warmSun.lengthSq() > 0)) return;
    this.warmSun.copy(sun);
    const a = this.top.geometry.attributes.aWarm as THREE.BufferAttribute;
    const out = a.array as Float32Array;
    out.fill(0);
    const { nx, nz, w, d } = this.grid;
    const dx = w / nx, dz = d / nz, REACH = 0.11;
    // a sunlit log wall, as the light it gives off (its colour, about)
    const wall = [1.25 * light.r, 0.8 * light.g, 0.45 * light.b];
    for (const t of this.walls) {
      const c = Math.cos(t.rot), sn = Math.sin(t.rot), high = t.hx > 0.1 ? 0.12 : 0.08;
      // the sun in the building's own frame
      const lx = sun.x * c - sun.z * sn, lz = sun.x * sn + sun.z * c;
      const ext = Math.hypot(t.hx, t.hz) + REACH;
      const i0 = Math.max(0, Math.floor((t.x - ext + w / 2) / dx)), i1 = Math.min(nx, Math.ceil((t.x + ext + w / 2) / dx));
      const j0 = Math.max(0, Math.floor((t.z - ext) / dz)), j1 = Math.min(nz, Math.ceil((t.z + ext) / dz));
      for (let j = j0; j <= j1; j++) {
        for (let i = i0; i <= i1; i++) {
          const wx = -w / 2 + i * dx - t.x, wz = j * dz - t.z;
          const px = wx * c - wz * sn, pz = wx * sn + wz * c;
          let k = 0;
          // each of the four walls: how lit it is, how far in front of it this point is, how far past its ends
          for (const [n0, n1, along, half, out0, lit] of [
            [1, 0, pz, t.hz, px - t.hx, lx], [-1, 0, pz, t.hz, -px - t.hx, -lx], [0, 1, px, t.hx, pz - t.hz, lz], [0, -1, px, t.hx, -pz - t.hz, -lz],
          ] as const) {
            void n0, n1;
            if (lit <= 0 || out0 <= 0 || out0 > REACH) continue;
            const past = Math.max(0, Math.abs(along) - half);
            const dist = Math.hypot(out0, past);
            k += lit * 0.5 * (1 - dist / Math.hypot(dist, high)) * Math.max(0, 1 - past / 0.05);
          }
          if (k <= 0) continue;
          const v = (j * (nx + 1) + i) * 3;
          out[v] += wall[0] * k;
          out[v + 1] += wall[1] * k;
          out[v + 2] += wall[2] * k;
        }
      }
    }
    a.needsUpdate = true;
  }

  /** Bakes `groundColour` from the terrain's vertices (call after `dress`, or after a build without it). */
  bakeColour(): void {
    if (!this.top) return;
    const g = this.top.geometry.attributes.aGrass.array as Float32Array, b = this.top.geometry.attributes.aBare.array as Float32Array;
    const { nx, nz } = this.grid, n = (nx + 1) * (nz + 1);
    const data = new Uint8Array(n * 4);
    // (as the shader draws it, about: the texture's mean and, in the unified palette, its dulling)
    const k = UNIFIED ? 0.7 : 0.92;
    for (let i = 0; i < n; i++) {
      const a = Math.min(1, b[i * 4 + 3] * 1.2);
      for (let c = 0; c < 3; c++) data[i * 4 + c] = Math.min(255, 255 * k * (g[i * 3 + c] * (1 - a) + b[i * 4 + c] * a));
      data[i * 4 + 3] = 255;
    }
    groundColour.value?.dispose();
    const t = new THREE.DataTexture(data, nx + 1, nz + 1, THREE.RGBAFormat, THREE.UnsignedByteType);
    t.magFilter = t.minFilter = THREE.LinearFilter;
    t.needsUpdate = true;
    groundColour.value = t;
  }

  private clear(): void {
    this.top = null;
    for (const g of [this.group, this.base]) {
      for (const o of [...g.children]) {
        (o as THREE.Mesh).geometry?.dispose();
        g.remove(o);
      }
    }
  }
}
