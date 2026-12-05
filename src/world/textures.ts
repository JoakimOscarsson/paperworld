/**
 * Procedural, tileable detail textures. They are mostly light grey, so a material's colour sets the hue and
 * the texture only adds grain; that keeps one palette across wood, stone, soil and grass.
 */
import * as THREE from 'three';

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

function make(size: number, px: (u: number, v: number) => [number, number, number]): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d')!;
  const img = g.createImageData(size, size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const [r, gg, b] = px(x / size, y / size);
      const k = (y * size + x) * 4;
      img.data[k] = Math.max(0, Math.min(255, r * 255));
      img.data[k + 1] = Math.max(0, Math.min(255, gg * 255));
      img.data[k + 2] = Math.max(0, Math.min(255, b * 255));
      img.data[k + 3] = 255;
    }
  }
  g.putImageData(img, 0, 0);
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  return t;
}

const grey = (l: number): [number, number, number] => [l, l, l];

let cache: ReturnType<typeof build> | null = null;
/** Shared textures, built on first use. */
export const textures = () => (cache ??= build());

function build() {
  return {
    /** Wood grain, streaks along u. */
    wood: make(128, (u, v) => {
      const grain = tileFbm(u, v, 2, 24, 3, 3);
      const ring = Math.sin((v * 24 + tileFbm(u, v, 3, 3, 9, 2) * 6) * Math.PI * 2) * 0.5 + 0.5;
      return grey(0.72 + 0.2 * grain + 0.08 * ring);
    }),
    /** Bark: dark vertical fissures, streaks along u. */
    bark: make(128, (u, v) => {
      const f = tileFbm(u, v, 3, 16, 5, 3);
      return grey(0.55 + 0.45 * Math.min(1, Math.max(0, (f - 0.3) * 1.8)));
    }),
    /** Weathered shingles: staggered rows along u. */
    shingle: make(128, (u, v) => {
      const row = Math.floor(v * 8);
      const uu = (u * 6 + (row % 2) * 0.5) % 1;
      const vv = (v * 8) % 1;
      const edge = Math.min(1, uu * 12, (1 - uu) * 12) * Math.min(1, (1 - vv) * 8);
      const n = tileFbm(u, v, 4, 16, 11, 3);
      return grey((0.55 + 0.25 * n + 0.08 * hash(Math.floor(u * 6 + (row % 2) * 0.5), row, 4)) * (0.6 + 0.4 * edge));
    }),
    /** Stone: blotchy with a few cracks. */
    stone: make(128, (u, v) => {
      const n = tileFbm(u, v, 4, 4, 21, 5);
      const crack = Math.abs(tileFbm(u, v, 3, 3, 33, 3) - 0.5) < 0.012 ? 0.75 : 1;
      return grey((0.68 + 0.36 * n) * crack);
    }),
    /** Earth: fine grain with pebbles. */
    soil: make(128, (u, v) => {
      const n = tileFbm(u, v, 8, 8, 41, 4);
      const p = tileNoise(u, v, 32, 32, 47);
      const pebble = p > 0.82 ? 1.18 : p < 0.12 ? 0.82 : 1;
      return grey((0.7 + 0.3 * n) * pebble);
    }),
    /** Grass detail for the terrain top: speckled, slightly yellow-green variation. */
    grass: make(256, (u, v) => {
      const n = tileFbm(u, v, 16, 16, 61, 4);
      const fine = tileNoise(u, v, 128, 128, 67);
      const l = 0.78 + 0.16 * n + 0.1 * (fine - 0.5);
      return [l * (1 + 0.04 * (n - 0.5)), l, l * (0.94 + 0.06 * fine)];
    }),
  };
}
