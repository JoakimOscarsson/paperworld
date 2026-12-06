/**
 * Procedural, tileable detail textures. They are mostly light grey, so a material's colour sets the hue and
 * the texture only adds grain; that keeps one palette across wood, stone, soil and grass.
 */
import * as THREE from 'three';
import { STYLE } from './style';

function hash(x: number, y: number, seed: number): number {
  let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(seed, 1442695041);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** Value noise that tiles with period (cx, cy) cells over the unit square. */
function tileNoise(u: number, v: number, cx: number, cy: number, seed: number): number {
  const x = u * cx, y = v * cy;
  const xi = Math.floor(x), yi = Math.floor(y);
  const fx = x - xi, fy = y - yi;
  const sx = fx * fx * (3 - 2 * fx), sy = fy * fy * (3 - 2 * fy);
  const w = (i: number, j: number) => hash(((i % cx) + cx) % cx, ((j % cy) + cy) % cy, seed);
  const a = w(xi, yi), b = w(xi + 1, yi), c = w(xi, yi + 1), d = w(xi + 1, yi + 1);
  return a + (b - a) * sx + (c - a + (d - c - b + a) * sx) * sy;
}

/** Fractal tileable noise in 0..1; (cx, cy) is the base cell count, doubled each octave. */
function tileFbm(u: number, v: number, cx: number, cy: number, seed: number, oct = 4): number {
  let s = 0, a = 0.5, n = 0;
  for (let o = 0; o < oct; o++) {
    s += a * tileNoise(u, v, cx << o, cy << o, seed + o);
    n += a;
    a *= 0.5;
  }
  return s / n;
}

/** Distance to the nearest and second nearest feature point of a jittered grid that tiles (cx, cy cells). */
function tileWorley(u: number, v: number, cx: number, cy: number, seed: number): [number, number, number] {
  const x = u * cx, y = v * cy;
  const xi = Math.floor(x), yi = Math.floor(y);
  let d1 = 9, d2 = 9, id = 0;
  for (let j = -1; j <= 1; j++)
    for (let i = -1; i <= 1; i++) {
      const gx = xi + i, gy = yi + j;
      const wx = ((gx % cx) + cx) % cx, wy = ((gy % cy) + cy) % cy;
      const px = gx + 0.15 + 0.7 * hash(wx, wy, seed), py = gy + 0.15 + 0.7 * hash(wx, wy, seed + 17);
      const d = Math.hypot(px - x, py - y);
      if (d < d1) {
        d2 = d1;
        d1 = d;
        id = hash(wx, wy, seed + 31);
      } else if (d < d2) d2 = d;
    }
  return [d1, d2, id];
}

const clamp01 = (x: number) => Math.max(0, Math.min(1, x));
const sstep = (a: number, b: number, x: number) => {
  const t = clamp01((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};

/** What a texture's pixel function returns: colour (r, g, b) and the surface's height there (0..1). */
type Texel = [number, number, number, number];

/**
 * Builds a colour texture from `px` and, when `relief` > 0, a normal map from the heights it returns (kept on
 * the colour texture as `userData.normal`, with `userData.relief` for the material's normal scale: `mat()`
 * in build.ts picks them up), so the grain catches the light instead of being painted on.
 */
function make(size: number, px: (u: number, v: number) => Texel, relief = 0): THREE.CanvasTexture {
  const canvas = (data: Uint8ClampedArray, srgb: boolean) => {
    const c = document.createElement('canvas');
    c.width = c.height = size;
    const g = c.getContext('2d')!;
    const img = g.createImageData(size, size);
    img.data.set(data);
    g.putImageData(img, 0, 0);
    const t = new THREE.CanvasTexture(c);
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    t.anisotropy = 4;
    return t;
  };
  const col = new Uint8ClampedArray(size * size * 4);
  const hgt = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const [r, gg, b, h] = px(x / size, y / size);
      const k = (y * size + x) * 4;
      col[k] = r * 255;
      col[k + 1] = gg * 255;
      col[k + 2] = b * 255;
      col[k + 3] = 255;
      hgt[y * size + x] = h;
    }
  }
  if (STYLE === 'faceted' || STYLE === 'luminous') {
    // nearly flat colour: what grain is left is a hint, and nothing catches the light
    let mean = 0;
    for (let k = 0; k < col.length; k += 4) mean += col[k] + col[k + 1] + col[k + 2];
    mean /= (col.length / 4) * 3;
    for (let k = 0; k < col.length; k += 4) for (let c = 0; c < 3; c++) col[k + c] = mean + (col[k + c] - mean) * (STYLE === 'luminous' ? 0.1 : 0.3);
    relief = 0;
  }
  const t = canvas(col, true);
  if (relief > 0) {
    const nrm = new Uint8ClampedArray(size * size * 4);
    const at = (x: number, y: number) => hgt[((y + size) % size) * size + ((x + size) % size)];
    // heights are in units of the tile: slopes of a few texels' relief
    const k = relief * size * 0.02;
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const dx = (at(x + 1, y) - at(x - 1, y)) * k, dy = (at(x, y + 1) - at(x, y - 1)) * k;
        const l = 1 / Math.hypot(dx, dy, 1);
        const o = (y * size + x) * 4;
        nrm[o] = (-dx * l * 0.5 + 0.5) * 255;
        // the canvas's rows run down, v runs up
        nrm[o + 1] = (dy * l * 0.5 + 0.5) * 255;
        nrm[o + 2] = (l * 0.5 + 0.5) * 255;
        nrm[o + 3] = 255;
      }
    }
    t.userData.normal = canvas(nrm, false);
  }
  return t;
}

const grey = (l: number, h = 0.5): Texel => [l, l, l, h];

/** Earth: crumbs and fine grain, a few pebbles of all sizes standing out of it, fine roots. */
function soilPx(u: number, v: number): Texel {
  const n = tileFbm(u, v, 8, 8, 41, 4);
  const [d1, , id] = tileWorley(u, v, 11, 11, 47);
  const size = 0.12 + 0.25 * hash(Math.floor(id * 977), 3, 5);
  const pebble = id > 0.8 ? 1 - sstep(size * 0.3, size, d1) : 0;
  const root = sstep(0.8, 0.92, tileFbm(u, v, 3, 24, 53, 2)) * 0.5;
  const crumb = tileFbm(u, v, 40, 40, 57, 2);
  return grey((0.66 + 0.26 * n + 0.1 * (crumb - 0.5)) * (1 + 0.6 * pebble * (id - 0.88)) + 0.08 * pebble - 0.12 * root, 0.3 * n + 0.25 * crumb + 0.45 * pebble);
}

/**
 * The ground's two surfaces in one pair of textures (terrain.ts blends them per pixel): `pack` holds the
 * grass's brightness (r), the bare earth's (g), a blotchy noise for ragged edges between them (b) and the
 * grass's hue, yellow to blue-green (a); `normal` the grass's relief (rg) and the earth's (ba). Linear data.
 */
function groundTextures(size: number): { pack: THREE.DataTexture; normal: THREE.DataTexture } {
  const pack = new Uint8Array(size * size * 4);
  const hG = new Float32Array(size * size), hS = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = x / size, v = y / size, k = y * size + x;
      // grass: clumps (domes round scattered points) of fine blades, darker between them
      const [d1, , id] = tileWorley(u + (tileNoise(u, v, 24, 24, 73) - 0.5) * 0.04, v + (tileNoise(u, v, 24, 24, 75) - 0.5) * 0.04, 20, 20, 71);
      const clump = (1 - sstep(0.05, 0.7 + 0.25 * id, d1)) * (0.5 + 0.5 * id);
      const a = id * 6.28;
      const bu = u * Math.cos(a) + v * Math.sin(a);
      // blades: short streaks, each clump's lying its own way (a noise stretched along that way)
      const bv = -u * Math.sin(a) + v * Math.cos(a);
      const blade = 0.6 * tileFbm(u, v, 64, 64, 61, 3) + 0.4 * tileNoise(((bu % 1) + 1) % 1, ((bv % 1) + 1) % 1, 40, 220, 77);
      const patch = tileFbm(u, v, 6, 6, 67, 3);
      hG[k] = 0.45 * clump + 0.55 * blade;
      const lum = 0.46 + 0.2 * clump + 0.3 * (blade - 0.5) + 0.2 * (patch - 0.5) + 0.12 * (id - 0.5);
      const [soil, , , sh] = soilPx(u, v);
      hS[k] = sh;
      pack[k * 4] = clamp01(lum) * 255;
      pack[k * 4 + 1] = clamp01(soil * 0.7) * 255;
      pack[k * 4 + 2] = clamp01(0.5 + (tileFbm(u, v, 5, 5, 83, 4) - 0.5) * 1.6) * 255;
      pack[k * 4 + 3] = clamp01(0.5 + (tileFbm(u, v, 9, 9, 89, 2) - 0.5) * 1.4 + 0.3 * (id - 0.5)) * 255;
    }
  }
  const nrm = new Uint8Array(size * size * 4);
  const slope = (h: Float32Array, x: number, y: number, k: number): [number, number] => {
    const at = (i: number, j: number) => h[((j + size) % size) * size + ((i + size) % size)];
    const dx = (at(x + 1, y) - at(x - 1, y)) * k, dy = (at(x, y + 1) - at(x, y - 1)) * k;
    const l = 1 / Math.hypot(dx, dy, 1);
    return [-dx * l * 0.5 + 0.5, -dy * l * 0.5 + 0.5];
  };
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const o = (y * size + x) * 4;
      const g = slope(hG, x, y, size * 0.03), s = slope(hS, x, y, size * 0.035);
      nrm[o] = g[0] * 255;
      nrm[o + 1] = g[1] * 255;
      nrm[o + 2] = s[0] * 255;
      nrm[o + 3] = s[1] * 255;
    }
  }
  const tex = (data: Uint8Array) => {
    const t = new THREE.DataTexture(data, size, size, THREE.RGBAFormat, THREE.UnsignedByteType);
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.magFilter = THREE.LinearFilter;
    t.minFilter = THREE.LinearMipmapLinearFilter;
    t.generateMipmaps = true;
    t.anisotropy = 4;
    t.needsUpdate = true;
    return t;
  };
  return { pack: tex(pack), normal: tex(nrm) };
}

let cache: ReturnType<typeof build> | null = null;
/** Shared textures, built on first use. */
export const textures = () => (cache ??= build());

function build() {
  return {
    /** The terrain's own pair (see `groundTextures`). */
    ground: groundTextures(512),
    /** Wood: fine fibres along u, broader streaks of early and late wood, a few darker checks (drying cracks). */
    wood: make(256, (u, v) => {
      const warp = tileFbm(u, v, 2, 4, 9, 2) * 0.05;
      const fibre = tileFbm(u, v + warp, 3, 96, 3, 3);
      const band = tileFbm(u, v + warp, 2, 14, 5, 2);
      const check = sstep(0.78, 0.9, tileFbm(u, v + warp, 3, 40, 13, 2)) * sstep(0.45, 0.7, tileNoise(u, v, 5, 9, 15));
      const l = 0.84 + 0.16 * (fibre - 0.5) + 0.2 * (band - 0.5) - 0.3 * check;
      return grey(l, 0.5 + 0.35 * (fibre - 0.5) + 0.25 * (band - 0.5) - 0.6 * check);
    }, 1.1),
    /**
     * The cut end of a log: growth rings round a heart a little off centre, a few drying cracks out from it,
     * darker towards the bark. Not tiling: laid once over a disc (uv 0..1).
     */
    endgrain: make(128, (u, v) => {
      const x = (u - 0.47) * 2, y = (v - 0.52) * 2;
      const d = Math.hypot(x, y), a = Math.atan2(y, x);
      const wob = tileFbm(u, v, 4, 4, 91, 2) * 0.12;
      const ring = 0.5 + 0.5 * Math.sin((d + wob) * 34);
      const crack = Math.max(0, 1 - Math.abs(Math.sin(a * 2.5 + 0.7 + wob * 3)) * 14) * sstep(0.08, 0.3, d) * (1 - sstep(0.7, 0.95, d));
      const rim = sstep(0.8, 0.98, d);
      const l = 0.9 - 0.16 * ring - 0.35 * crack - 0.3 * rim + 0.08 * (tileFbm(u, v, 24, 24, 93, 2) - 0.5);
      return grey(l, 0.5 + 0.3 * ring - 0.5 * crack);
    }, 1.2),
    /** Foliage (the soft look): leaves in overlapping clumps, lit on their tops. */
    leaf: make(128, (u, v) => {
      const [d1, , id] = tileWorley(u + (tileNoise(u, v, 12, 12, 97) - 0.5) * 0.06, v, 9, 9, 95);
      const dome = 1 - sstep(0.05, 0.75, d1);
      const fine = tileFbm(u, v, 32, 32, 99, 2);
      return grey(0.7 + 0.22 * dome + 0.1 * (fine - 0.5) + 0.08 * (id - 0.5), 0.7 * dome + 0.3 * fine);
    }, 1.6),
    /** Bark: plates between dark fissures running along u. */
    bark: make(256, (u, v) => {
      const warp = tileFbm(u, v, 4, 6, 7, 2) * 0.08;
      const n = tileFbm(u, v + warp, 4, 20, 5, 3);
      // ridges: bright plates where the noise is off its middle, deep furrows along its middle line
      const ridge = Math.abs(n - 0.5) * 2;
      const plate = sstep(0.02, 0.3, ridge);
      const fine = tileFbm(u, v, 12, 64, 23, 2);
      return grey(0.52 + 0.38 * plate + 0.14 * (fine - 0.5), 0.15 + 0.7 * plate + 0.15 * fine);
    }, 1.4),
    /** Weathered shingles: staggered rows along u, every one its own shade, thicker at its lower edge. */
    shingle: make(256, (u, v) => {
      const ROWS = 8, PER = 6;
      const row = Math.floor(v * ROWS);
      const su = u * PER + (row % 2) * 0.5 + (hash(row, 7, 3) - 0.5) * 0.2;
      const col = ((Math.floor(su) % PER) + PER) % PER;
      const uu = su - Math.floor(su), vv = v * ROWS - row;
      const own = hash(col, row, 4);
      const gap = Math.min(1, uu * 14, (1 - uu) * 14);
      // each row laps over the one below: a dark line under its lower edge
      const lap = sstep(0, 0.16, vv);
      const grain = tileFbm(u, v, 48, 6, 11, 2);
      const moss = tileFbm(u, v, 5, 5, 19, 3);
      const l = (0.74 + 0.2 * (own - 0.5) + 0.12 * (grain - 0.5) + 0.12 * (moss - 0.5)) * (0.55 + 0.45 * gap) * (0.6 + 0.4 * lap);
      return grey(l, (0.35 + 0.5 * (1 - vv) + 0.1 * own + 0.06 * grain) * gap * (0.3 + 0.7 * lap));
    }, 2.4),
    /** Stone: blotchy, pitted, with a few hairline cracks where its blocks meet. */
    stone: make(256, (u, v) => {
      const n = tileFbm(u, v, 4, 4, 21, 5);
      const pit = tileFbm(u, v, 24, 24, 27, 2);
      const warp = (tileFbm(u, v, 6, 6, 35, 2) - 0.5) * 0.06;
      const [d1, d2] = tileWorley(u + warp * 2.5, v - warp * 2.5, 2, 2, 33);
      const crack = (1 - sstep(0, 0.03, d2 - d1)) * sstep(0.3, 0.6, tileFbm(u, v, 3, 3, 39, 2));
      const speck = sstep(0.68, 0.8, pit) * 0.5;
      return grey(0.84 + 0.3 * (n - 0.5) + 0.1 * (pit - 0.5) - 0.25 * crack - 0.06 * speck, 0.5 + 0.5 * (n - 0.5) - 0.5 * crack - 0.15 * speck);
    }, 1.6),
    /** Earth: crumbs and fine grain with pebbles standing out of it. */
    soil: make(256, soilPx, 2),
    /** Grass detail for the terrain top: short strokes, slightly yellow-green variation. */
    grass: make(256, (u, v) => {
      const n = tileFbm(u, v, 16, 16, 61, 4);
      const fine = tileNoise(u, v, 128, 128, 67);
      const stroke = tileFbm(u, v, 96, 24, 71, 2);
      const l = 0.78 + 0.16 * n + 0.07 * (fine - 0.5) + 0.1 * (stroke - 0.5);
      return [l * (1 + 0.04 * (n - 0.5)), l, l * (0.94 + 0.06 * fine), 0.5];
    }),
  };
}
