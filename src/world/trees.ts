/**
 * Trees with branches: a trunk, limbs and twigs as low-poly wood, and the foliage as faceted pads at the
 * branch ends (like little umbrellas: a flat cone with a closed underside), instead of soft blobs.
 *
 * Every vertex carries `aBranch` (phase, weight): weight 0 on the trunk, growing along a limb to 1 at its
 * tip and its pads, the phase the limb's own. The sway shader (sway.ts) uses it to let each limb move on
 * its own in the wind and lag behind the trunk's bending (from the wind and from turning the card), on
 * top of the whole tree bending.
 *
 * Unit trees: the base at the origin, about 1 tall; x and z are scaled by the tree's width when placed.
 *  - Scots pine: a tall bare trunk, a few stubs low down, limbs reaching out and up at the top with
 *    clusters of pads
 *  - Norway spruce: whorls of drooping limbs all the way up, each clothed in a long, layered frond, a
 *    narrow spire at the top
 *  - birch: a slender trunk with many thin limbs angled up, twigs off them, and small hanging leaf pads
 *    (bare in winter: season.ts thins the leaves cell by cell, the limbs stay)
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { cyl, rng } from './build';
import { STYLE } from './style';

type Rand = () => number;

/** Wood and foliage for one tree. */
export interface TreeGeo {
  wood: THREE.BufferGeometry;
  leaves: THREE.BufferGeometry;
}

/** Tags a part: every vertex's weight from its distance to `root` over `len` (capped), and the phase. */
function tag(g: THREE.BufferGeometry, root: THREE.Vector3, len: number, phase: number, base = 0): THREE.BufferGeometry {
  const p = g.attributes.position, a = new Float32Array(p.count * 2);
  const v = new THREE.Vector3();
  for (let i = 0; i < p.count; i++) {
    v.fromBufferAttribute(p, i);
    a[i * 2] = phase;
    a[i * 2 + 1] = len > 0 ? Math.min(1, base + v.distanceTo(root) / len) : 0;
  }
  g.setAttribute('aBranch', new THREE.BufferAttribute(a, 2));
  return g;
}

/** A tapered limb from `a` to `b` (radii ra, rb), as part of the wood. */
function limb(a: THREE.Vector3, b: THREE.Vector3, ra: number, rb: number, sides = 5): THREE.BufferGeometry {
  const d = new THREE.Vector3().subVectors(b, a), len = d.length();
  const g = cyl(rb, ra, len, sides).translate(0, len / 2, 0);
  g.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), d.normalize()));
  return g.translate(a.x, a.y, a.z).toNonIndexed();
}

/** A leaf pad: a flat faceted cone (closed underneath), shaded per pad, tilted `tilt` towards `dir`. */
function pad(at: THREE.Vector3, r: number, h: number, shade: number, tiltAxis: THREE.Vector3, tilt: number, R: Rand, sides = 6): THREE.BufferGeometry {
  const g = new THREE.ConeGeometry(r, h, sides, 1).toNonIndexed();
  // a little irregular
  const p = g.attributes.position;
  for (let i = 0; i < p.count; i++) {
    const y = p.getY(i);
    if (y < 0) p.setXYZ(i, p.getX(i) * (0.85 + 0.3 * R()), y, p.getZ(i) * (0.85 + 0.3 * R()));
  }
  g.rotateY(R() * 6.28);
  if (tilt) g.applyQuaternion(new THREE.Quaternion().setFromAxisAngle(tiltAxis, tilt));
  g.translate(at.x, at.y, at.z);
  const c = new Float32Array(p.count * 3);
  for (let i = 0; i < p.count; i++) {
    // the top a little lighter than the underside
    const top = g.attributes.position.getY(i) > at.y ? 1.08 : 0.72;
    c.set([shade * top, shade * top, shade * top], i * 3);
  }
  g.setAttribute('color', new THREE.BufferAttribute(c, 3));
  return g;
}

function finish(wood: THREE.BufferGeometry[], leaves: THREE.BufferGeometry[]): TreeGeo {
  const w = mergeGeometries(wood)!;
  const l = mergeGeometries(leaves)!;
  w.computeVertexNormals();
  l.computeVertexNormals();
  shadeCrown(l);
  if (STYLE === 'soft' || STYLE === 'luminous') roundCrown(l);
  return { wood: w, leaves: l };
}

/**
 * A crown shades itself: foliage deep inside it (near the trunk's line, against how far the crown reaches
 * at that height) and low down gets less of the sky than its outside and top. Multiplied into the pads'
 * colours, so a tree has depth without any light being worked out for it.
 */
function shadeCrown(l: THREE.BufferGeometry): void {
  const p = l.attributes.position, c = l.attributes.color;
  if (!c) return;
  l.computeBoundingBox();
  const y0 = l.boundingBox!.min.y, span = Math.max(1e-6, l.boundingBox!.max.y - y0);
  const BANDS = 8;
  const reach = new Float32Array(BANDS).fill(1e-6);
  const band = (y: number) => Math.min(BANDS - 1, Math.floor(((y - y0) / span) * BANDS));
  for (let i = 0; i < p.count; i++) reach[band(p.getY(i))] = Math.max(reach[band(p.getY(i))], Math.hypot(p.getX(i), p.getZ(i)));
  for (let i = 0; i < p.count; i++) {
    const out = Math.min(1, Math.hypot(p.getX(i), p.getZ(i)) / reach[band(p.getY(i))]);
    const up = (p.getY(i) - y0) / span;
    // (mock-ups, style.ts: lighter crowns, nearer the ground's brightness)
    const k = (STYLE === 'now' ? 0.5 + 0.5 * out * out : (0.72 + 0.28 * out * out) * 1.5) * (0.8 + 0.25 * up);
    // (luminous: a gradient up the crown, deep and blue-green below, light and yellow above)
    const g = STYLE === 'luminous' ? [0.8 + 0.5 * up, 0.9 + 0.3 * up, 1.15 - 0.55 * up] : [1, 1, 1];
    c.setXYZ(i, c.getX(i) * k * g[0], c.getY(i) * k * g[1], c.getZ(i) * k * g[2]);
  }
}

/**
 * (Mock-up, style.ts `soft`.) Foliage shaded as soft rounded masses: each vertex's normal points mostly out
 * from the crown's middle at its height instead of along its own facet, so a crown takes the light as one
 * body, bright on its sunny side and shading round into its dark side.
 */
function roundCrown(l: THREE.BufferGeometry): void {
  const p = l.attributes.position, n = l.attributes.normal;
  l.computeBoundingBox();
  const mid = (l.boundingBox!.min.y + l.boundingBox!.max.y) / 2, half = Math.max(1e-6, (l.boundingBox!.max.y - l.boundingBox!.min.y) / 2);
  const v = new THREE.Vector3(), f = new THREE.Vector3();
  for (let i = 0; i < p.count; i++) {
    // out from the trunk's line, and up: more so the higher in the crown (a dome's normals)
    const out = Math.hypot(p.getX(i), p.getZ(i)) + 1e-6, up = (p.getY(i) - mid) / half;
    v.set((p.getX(i) / out) * 0.75, 0.55 + 0.45 * up, (p.getZ(i) / out) * 0.75).normalize();
    f.fromBufferAttribute(n, i);
    v.multiplyScalar(0.85).addScaledVector(f, 0.15).normalize();
    n.setXYZ(i, v.x, v.y, v.z);
  }
}

/** Scots pine. */
export function pineTree(seed: number): TreeGeo {
  const R = rng(seed);
  const wood: THREE.BufferGeometry[] = [], leaves: THREE.BufferGeometry[] = [];
  // the trunk, leaning and kinking a little as it goes up
  const top = new THREE.Vector3((R() - 0.5) * 0.05, 0.97, (R() - 0.5) * 0.05);
  const mid = new THREE.Vector3((R() - 0.5) * 0.04, 0.55, (R() - 0.5) * 0.04);
  wood.push(tag(limb(new THREE.Vector3(0, -0.05, 0), mid, 0.045, 0.03, 6), new THREE.Vector3(), 0, 0));
  wood.push(tag(limb(mid, top, 0.03, 0.012, 6), new THREE.Vector3(), 0, 0));
  const up = new THREE.Vector3(0, 1, 0);
  // a couple of dead stubs low down
  for (let i = 0; i < 2; i++) {
    const y = 0.3 + R() * 0.2, a = R() * 6.28;
    const s = new THREE.Vector3(mid.x * (y / 0.55), y, mid.z * (y / 0.55));
    wood.push(tag(limb(s, s.clone().add(new THREE.Vector3(Math.cos(a) * 0.07, -0.015, Math.sin(a) * 0.07)), 0.006, 0.003, 4), s, 0.07, R() * 6, 0.2));
  }
  // limbs up top, out and up, each ending in a cluster of pads
  const n = 7 + Math.floor(R() * 4);
  for (let i = 0; i < n; i++) {
    const f = i / (n - 1);
    const y = 0.6 + f * 0.33;
    const a = i * 2.39 + R() * 0.5;
    const len = (0.34 - 0.2 * f) * (0.8 + 0.4 * R());
    const rise = 0.35 + 0.5 * f + R() * 0.2;
    const root = new THREE.Vector3().lerpVectors(mid, top, (y - 0.55) / 0.42);
    const dir = new THREE.Vector3(Math.cos(a), rise, Math.sin(a)).normalize();
    const tip = root.clone().addScaledVector(dir, len);
    const ph = R() * 6.28;
    wood.push(tag(limb(root, tip, 0.012 * (1 - 0.5 * f), 0.004, 4), root, len, ph));
    // a twig or two off it
    const forks = 1 + Math.floor(R() * 2);
    const ends = [tip];
    for (let k = 0; k < forks; k++) {
      const from = root.clone().addScaledVector(dir, len * (0.5 + 0.3 * R()));
      const fa = a + (R() < 0.5 ? -1 : 1) * (0.6 + R() * 0.5);
      const fend = from.clone().add(new THREE.Vector3(Math.cos(fa) * len * 0.4, len * 0.18, Math.sin(fa) * len * 0.4));
      wood.push(tag(limb(from, fend, 0.004, 0.002, 3), root, len, ph));
      ends.push(fend);
    }
    for (const e of ends) {
      const k = 2 + Math.floor(R() * 2);
      for (let j = 0; j < k; j++) {
        const at = e.clone().add(new THREE.Vector3((R() - 0.5) * 0.07, (R() - 0.3) * 0.04, (R() - 0.5) * 0.07));
        const axis = new THREE.Vector3(-dir.z, 0, dir.x).normalize();
        leaves.push(tag(pad(at, 0.075 + R() * 0.045, 0.045 + R() * 0.02, 0.75 + R() * 0.35, axis, (R() - 0.3) * 0.5, R), root, len, ph, 0.3));
      }
    }
  }
  // the leader at the very top
  leaves.push(tag(pad(top.clone().add(new THREE.Vector3(0, 0.02, 0)), 0.07, 0.06, 0.95, up, 0, R), top, 0.2, R() * 6, 0.3));
  return finish(wood, leaves);
}

/** Norway spruce: tiers of drooping limbs, each a long layered frond. */
export function spruceTree(seed: number): TreeGeo {
  const R = rng(seed);
  const wood: THREE.BufferGeometry[] = [], leaves: THREE.BufferGeometry[] = [];
  const width = 0.85 + R() * 0.3;
  const base = 0.08 + R() * 0.12;
  wood.push(tag(limb(new THREE.Vector3(0, -0.05, 0), new THREE.Vector3(0, 0.98, 0), 0.04, 0.006, 6), new THREE.Vector3(), 0, 0));
  const tiers = 11 + Math.floor(R() * 3);
  for (let t = 0; t < tiers; t++) {
    const f = t / (tiers - 1);
    const y = base + f * (0.92 - base);
    const reach = (0.45 * (1 - f) ** 0.95 + 0.05) * width * (0.9 + 0.2 * R());
    const n = 6 + Math.floor(R() * 2) - (f > 0.7 ? 2 : 0);
    const turn = R() * 6.28;
    for (let i = 0; i < n; i++) {
      const a = turn + (i / n) * 6.28 + (R() - 0.5) * 0.4;
      const ph = R() * 6.28;
      const root = new THREE.Vector3(0, y, 0);
      const dir = new THREE.Vector3(Math.cos(a), 0, Math.sin(a));
      const side = new THREE.Vector3(-dir.z, 0, dir.x);
      // the frond: a long, flattened, faceted shape drooping from the trunk and turning up at the tip,
      // a layered top and a darker underside
      const len = reach * (0.85 + 0.3 * R());
      const droop = 0.05 + 0.06 * (1 - f);
      const pts = [0, 0.5, 1].map((u) => root.clone().addScaledVector(dir, len * u).add(new THREE.Vector3(0, -droop * Math.sin(Math.PI * u * 0.8) + 0.015 * u * u, 0)));
      const halfW = [0.05, 0.11, 0.02].map((w) => w * width * (0.8 + 0.4 * (1 - f)));
      const pos: number[] = [], col: number[] = [];
      const shade = 0.7 + R() * 0.35;
      const tri = (a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3, l: number) => {
        pos.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z);
        for (let k = 0; k < 3; k++) col.push(shade * l, shade * l, shade * l);
      };
      // two segments: a ridged top (lighter) and a flat, darker underside
      for (let k = 0; k < 2; k++) {
        const p0 = pts[k], p1 = pts[k + 1];
        const l0 = p0.clone().addScaledVector(side, halfW[k]), r0 = p0.clone().addScaledVector(side, -halfW[k]);
        const l1 = p1.clone().addScaledVector(side, halfW[k + 1]), r1 = p1.clone().addScaledVector(side, -halfW[k + 1]);
        const ridge0 = p0.clone().add(new THREE.Vector3(0, 0.02, 0)), ridge1 = p1.clone().add(new THREE.Vector3(0, 0.014, 0));
        tri(l0, ridge0, ridge1, 1.05);
        tri(l0, ridge1, l1, 1.05);
        tri(ridge0, r0, r1, 0.95);
        tri(ridge0, r1, ridge1, 0.95);
        tri(l0, l1, r1, 0.6);
        tri(l0, r1, r0, 0.6);
      }
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
      g.setAttribute('uv', new THREE.Float32BufferAttribute(new Array((pos.length / 3) * 2).fill(0).map((_, k) => (k % 2 ? pos[Math.floor(k / 2) * 3 + 1] : pos[Math.floor(k / 2) * 3]) * 4), 2));
      g.computeVertexNormals();
      leaves.push(tag(g, root, len, ph));
    }
  }
  // the spire
  leaves.push(tag(pad(new THREE.Vector3(0, 0.95, 0), 0.04 * width, 0.14, 0.95, new THREE.Vector3(1, 0, 0), 0, R, 6), new THREE.Vector3(0, 0.9, 0), 0.25, R() * 6, 0.2));
  return finish(wood, leaves);
}

/** Birch: a slender white trunk, thin limbs angled up with twigs, small hanging leaf pads. */
export function birchTree(seed: number): TreeGeo {
  const R = rng(seed);
  const wood: THREE.BufferGeometry[] = [], leaves: THREE.BufferGeometry[] = [];
  const top = new THREE.Vector3((R() - 0.5) * 0.06, 0.95, (R() - 0.5) * 0.06);
  wood.push(tag(limb(new THREE.Vector3(0, -0.05, 0), top, 0.03, 0.006, 7), new THREE.Vector3(), 0, 0));
  const n = 11 + Math.floor(R() * 4);
  for (let i = 0; i < n; i++) {
    const f = i / (n - 1);
    const y = 0.34 + f * 0.56;
    const a = i * 2.4 + R() * 0.6;
    const len = (0.3 - 0.16 * f) * (0.8 + 0.4 * R());
    const rise = 0.6 + 0.6 * f + R() * 0.3;
    const root = new THREE.Vector3(top.x * y, y, top.z * y);
    const dir = new THREE.Vector3(Math.cos(a), rise, Math.sin(a)).normalize();
    // a limb that arches over at the end
    const mid = root.clone().addScaledVector(dir, len * 0.6);
    const tip = mid.clone().add(new THREE.Vector3(dir.x * len * 0.45, len * 0.05, dir.z * len * 0.45));
    const ph = R() * 6.28;
    wood.push(tag(limb(root, mid, 0.007, 0.004, 4), root, len, ph));
    wood.push(tag(limb(mid, tip, 0.004, 0.002, 3), root, len, ph));
    const ends = [tip, mid.clone().add(new THREE.Vector3(-dir.z * 0.06, 0.04, dir.x * 0.06))];
    wood.push(tag(limb(mid, ends[1], 0.003, 0.0015, 3), root, len, ph));
    // leaves hang in small clumps along the outer part
    for (const e of ends)
      for (let j = 0; j < 3; j++) {
        const at = e.clone().add(new THREE.Vector3((R() - 0.5) * 0.06, -0.02 - R() * 0.05, (R() - 0.5) * 0.06));
        leaves.push(tag(pad(at, 0.04 + R() * 0.025, 0.03, 0.8 + R() * 0.3, new THREE.Vector3(-dir.z, 0, dir.x).normalize(), 0.4 + R() * 0.4, R, 5), root, len, ph, 0.3));
      }
  }
  return finish(wood, leaves);
}

// ── light trees for wide views (the same silhouettes from a few big pads): a tree a few dozen pixels tall
// needs no fronds. Same attributes as the full ones, so they swap in and out of the same instanced meshes
// and bend and shed leaves alike.

/** Norway spruce, light: a trunk and a stack of drooping skirts up to a spire. */
export function spruceTreeLite(seed: number): TreeGeo {
  const R = rng(seed);
  const wood: THREE.BufferGeometry[] = [], leaves: THREE.BufferGeometry[] = [];
  const width = 0.85 + R() * 0.3;
  const base = 0.08 + R() * 0.12;
  wood.push(tag(limb(new THREE.Vector3(0, -0.05, 0), new THREE.Vector3(0, 0.6, 0), 0.04, 0.02, 4), new THREE.Vector3(), 0, 0));
  const tiers = 5;
  const axis = new THREE.Vector3(1, 0, 0);
  for (let t = 0; t < tiers; t++) {
    const f = t / (tiers - 1);
    const y = base + 0.1 + f * (0.8 - base);
    const reach = (0.45 * (1 - f) ** 0.95 + 0.07) * width;
    const root = new THREE.Vector3(0, y - 0.1, 0);
    leaves.push(tag(pad(new THREE.Vector3((R() - 0.5) * 0.02, y, (R() - 0.5) * 0.02), reach, 0.26 - 0.06 * f, 0.72 + R() * 0.3, axis, (R() - 0.5) * 0.12, R, 6), root, reach, R() * 6.28, 0.25));
  }
  return finish(wood, leaves);
}

/** Scots pine, light: the bare trunk and a few big pads up top. */
export function pineTreeLite(seed: number): TreeGeo {
  const R = rng(seed);
  const wood: THREE.BufferGeometry[] = [], leaves: THREE.BufferGeometry[] = [];
  const top = new THREE.Vector3((R() - 0.5) * 0.05, 0.95, (R() - 0.5) * 0.05);
  wood.push(tag(limb(new THREE.Vector3(0, -0.05, 0), top, 0.045, 0.012, 5), new THREE.Vector3(), 0, 0));
  const up = new THREE.Vector3(0, 1, 0);
  for (let i = 0; i < 5; i++) {
    const f = i / 4, a = i * 2.39 + R() * 0.5, len = (0.3 - 0.2 * f) * (0.8 + 0.4 * R());
    const root = new THREE.Vector3(0, 0.6 + f * 0.3, 0);
    const at = root.clone().add(new THREE.Vector3(Math.cos(a) * len, 0.06 + 0.05 * f, Math.sin(a) * len));
    leaves.push(tag(pad(at, 0.17 - 0.05 * f, 0.085, 0.75 + R() * 0.35, up, 0, R, 6), root, len + 0.1, R() * 6.28, 0.3));
  }
  leaves.push(tag(pad(top.clone().add(new THREE.Vector3(0, 0.02, 0)), 0.1, 0.08, 0.95, up, 0, R), top, 0.2, R() * 6, 0.3));
  return finish(wood, leaves);
}

/** Birch, light: the white trunk, a few limbs and leaf pads hung round them. */
export function birchTreeLite(seed: number): TreeGeo {
  const R = rng(seed);
  const wood: THREE.BufferGeometry[] = [], leaves: THREE.BufferGeometry[] = [];
  const top = new THREE.Vector3((R() - 0.5) * 0.06, 0.95, (R() - 0.5) * 0.06);
  wood.push(tag(limb(new THREE.Vector3(0, -0.05, 0), top, 0.03, 0.006, 5), new THREE.Vector3(), 0, 0));
  const n = 7;
  for (let i = 0; i < n; i++) {
    const f = i / (n - 1), y = 0.38 + f * 0.5, a = i * 2.4 + R() * 0.6, len = (0.26 - 0.14 * f) * (0.8 + 0.4 * R());
    const root = new THREE.Vector3(top.x * y, y, top.z * y);
    const tip = root.clone().add(new THREE.Vector3(Math.cos(a) * len, len * 0.5, Math.sin(a) * len));
    const ph = R() * 6.28;
    wood.push(tag(limb(root, tip, 0.006, 0.002, 3), root, len, ph));
    for (let j = 0; j < 2; j++) {
      const at = tip.clone().add(new THREE.Vector3((R() - 0.5) * 0.08, -0.03 - R() * 0.05, (R() - 0.5) * 0.08)).lerp(root, j * 0.35);
      leaves.push(tag(pad(at, 0.075 + R() * 0.03, 0.05, 0.8 + R() * 0.3, new THREE.Vector3(-Math.sin(a), 0, Math.cos(a)), 0.4 + R() * 0.4, R, 5), root, len, ph, 0.3));
    }
  }
  return finish(wood, leaves);
}

/**
 * A berry bush (slab units, at `at`): a dozen springy stems from the ground fanning out and arching over,
 * small leaf pads along their outer halves, and where the berries hang (clusters under the pads).
 */
export function bushGeometry(at: THREE.Vector3, size: number, seed: number): { wood: THREE.BufferGeometry; leaves: THREE.BufferGeometry; berries: THREE.Vector3[] } {
  const R = rng(seed);
  const wood: THREE.BufferGeometry[] = [], leaves: THREE.BufferGeometry[] = [], berries: THREE.Vector3[] = [];
  const n = 11 + Math.floor(R() * 4);
  for (let i = 0; i < n; i++) {
    const a = (i / n) * 6.28 + R() * 0.5;
    // a dome: stems rise steeply, then arch out and over
    const lean = 0.15 + R() * 0.45;
    const height = size * (1.1 + R() * 0.5) * (1 - 0.4 * lean);
    const root = at.clone().add(new THREE.Vector3(Math.cos(a) * size * 0.1, 0, Math.sin(a) * size * 0.1));
    const out = new THREE.Vector3(Math.cos(a), 0, Math.sin(a));
    const p1 = root.clone().addScaledVector(out, height * Math.sin(lean) * 0.6).add(new THREE.Vector3(0, height, 0));
    const p2 = p1.clone().addScaledVector(out, size * (0.35 + R() * 0.2)).add(new THREE.Vector3(0, -size * 0.25, 0));
    const len = height + size * 0.5;
    const ph = R() * 6.28;
    wood.push(tag(limb(root, p1, size * 0.03, size * 0.018, 3), root, len, ph));
    wood.push(tag(limb(p1, p2, size * 0.018, size * 0.008, 3), root, len, ph));
    for (let j = 0; j < 4; j++) {
      const u = 0.45 + j * 0.2;
      const pt = u <= 1 ? new THREE.Vector3().lerpVectors(root, p1, u) : new THREE.Vector3().lerpVectors(p1, p2, (u - 1) / 0.6);
      pt.add(new THREE.Vector3((R() - 0.5) * size * 0.2, (R() - 0.3) * size * 0.12, (R() - 0.5) * size * 0.2)).addScaledVector(out, size * 0.12);
      leaves.push(tag(pad(pt, size * (0.2 + R() * 0.1), size * 0.11, 0.75 + R() * 0.35, new THREE.Vector3(-out.z, 0, out.x), (R() - 0.5) * 0.9, R, 5), root, len, ph, 0.2));
      // berries hang on the outside, under the leaves
      if (j >= 1 && berries.length < 24) berries.push(pt.clone().addScaledVector(out, size * 0.2).add(new THREE.Vector3(0, -size * 0.06, 0)));
    }
  }
  return { wood: mergeGeometries(wood)!, leaves: mergeGeometries(leaves)!, berries };
}
