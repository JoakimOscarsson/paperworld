import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { STYLE } from './style';

type V3 = [number, number, number];

/**
 * Standard material. `map` adds detail grain; `tile` is how many texture repeats per unit of length,
 * used by `Builder`, which maps every piece's UVs from its position so the grain has the same scale on
 * every piece of a prop.
 */
export function mat(
  color: THREE.ColorRepresentation,
  extra: THREE.MeshStandardMaterialParameters & { tile?: number } = {},
): THREE.MeshStandardMaterial {
  const { tile, ...rest } = extra;
  const m = new THREE.MeshStandardMaterial({ color, roughness: 0.9, ...rest });
  // a texture's relief comes with it (textures.ts)
  const normal = rest.map?.userData.normal as THREE.Texture | undefined;
  if (normal && !rest.normalMap) m.normalMap = normal;
  // (mock-up, style.ts: everything in facets)
  if (STYLE === 'faceted') m.flatShading = true;
  m.userData.tile = tile ?? 8;
  return m;
}

/** Transform from position, Euler rotation (XYZ) and scale. */
export function xf(pos: V3 = [0, 0, 0], rot: V3 = [0, 0, 0], scale: V3 | number = 1): THREE.Matrix4 {
  const s = typeof scale === 'number' ? [scale, scale, scale] : scale;
  return new THREE.Matrix4().compose(
    new THREE.Vector3(...pos),
    new THREE.Quaternion().setFromEuler(new THREE.Euler(...rot)),
    new THREE.Vector3(s[0], s[1], s[2]),
  );
}

/**
 * Box-projects UVs from positions: each face takes the two axes it does not face along, with u on the
 * piece's longest axis where possible, so wood grain runs along a log or plank.
 */
function projectUVs(g: THREE.BufferGeometry, tile: number): void {
  g.computeBoundingBox();
  const size = g.boundingBox!.getSize(new THREE.Vector3());
  const ext = [size.x, size.y, size.z];
  const pos = g.attributes.position, nor = g.attributes.normal;
  const uv = new Float32Array(pos.count * 2);
  for (let i = 0; i < pos.count; i++) {
    const n = [Math.abs(nor.getX(i)), Math.abs(nor.getY(i)), Math.abs(nor.getZ(i))];
    const face = n[0] >= n[1] && n[0] >= n[2] ? 0 : n[1] >= n[2] ? 1 : 2;
    const [a, b] = [0, 1, 2].filter((k) => k !== face);
    const [ua, va] = ext[a] >= ext[b] ? [a, b] : [b, a];
    uv[i * 2] = pos.getComponent(i, ua) * tile;
    uv[i * 2 + 1] = pos.getComponent(i, va) * tile;
  }
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
}

const Z = new THREE.Vector3(0, 0, 1);
const DISC = new THREE.CircleGeometry(1, 12);
DISC.userData.ownUV = true;

/**
 * Collects transformed primitives and merges them per material, so a detailed prop (a log cabin is
 * ~40 pieces) costs one draw call per material instead of one per piece.
 */
export class Builder {
  private parts = new Map<THREE.Material, THREE.BufferGeometry[]>();
  private stack: THREE.Matrix4[] = [new THREE.Matrix4()];

  add(geo: THREE.BufferGeometry, material: THREE.Material, m?: THREE.Matrix4): this {
    const g = geo.index ? geo.toNonIndexed() : geo.clone();
    g.clearGroups();
    const top = this.stack[this.stack.length - 1];
    g.applyMatrix4(m ? top.clone().multiply(m) : top);
    // (a geometry may bring its own: `userData.ownUV`)
    if (!geo.userData.ownUV) projectUVs(g, material.userData.tile ?? 8);
    let list = this.parts.get(material);
    if (!list) this.parts.set(material, (list = []));
    list.push(g);
    return this;
  }

  /**
   * The cut end of a log: a disc of radius `r` at `at`, facing along `dir` (a unit axis), with the end
   * grain laid over it once.
   */
  end(material: THREE.Material, at: V3, dir: V3, r: number): this {
    const m = new THREE.Matrix4().compose(
      new THREE.Vector3(at[0] + dir[0] * 0.0004, at[1] + dir[1] * 0.0004, at[2] + dir[2] * 0.0004),
      new THREE.Quaternion().setFromUnitVectors(Z, new THREE.Vector3(...dir)),
      new THREE.Vector3(r, r, r),
    );
    return this.add(DISC, material, m);
  }

  /** Everything added inside `fn` is placed relative to `m`. */
  within(m: THREE.Matrix4, fn: () => void): this {
    this.stack.push(this.stack[this.stack.length - 1].clone().multiply(m));
    fn();
    this.stack.pop();
    return this;
  }

  /**
   * `shade`: darkens what is close to the prop's base (y = 0, the ground it stands on) through vertex
   * colours, as the ground and the walls keep the sky's light off each other there: a prop sits on its
   * ground instead of floating over it. Costs nothing per frame.
   *
   * With it, materials that differ in nothing but their colour (the browns of logs, planks, door and trim; the
   * greys of stones) are drawn as one: each piece's colour goes into its vertices, and the mesh gets a white
   * material they share (`sharedLike`). A cabin is five draws instead of ten.
   */
  build(castShadow = true, shade = true): THREE.Group {
    const g = new THREE.Group();
    const groups = new Map<THREE.Material, THREE.BufferGeometry[]>();
    for (const [material, list] of this.parts) {
      const merged = mergeGeometries(list);
      list.forEach((x) => x.dispose());
      let drawn = material;
      if (shade) {
        const std = material as THREE.MeshStandardMaterial;
        const share = sharedLike(std);
        const tint = share ? std.color : WHITE;
        if (share) drawn = share;
        else std.vertexColors = true;
        const pos = merged.attributes.position;
        const col = new Float32Array(pos.count * 3);
        for (let i = 0; i < pos.count; i++) {
          const k = (1 - 0.42 * Math.exp(-Math.max(0, pos.getY(i)) / SHADE_H)) * (STYLE === 'unified' ? 1.22 : 1);
          col[i * 3] = tint.r * k;
          col[i * 3 + 1] = tint.g * k;
          col[i * 3 + 2] = tint.b * k;
        }
        merged.setAttribute('color', new THREE.BufferAttribute(col, 3));
      }
      const list2 = groups.get(drawn) ?? [];
      groups.set(drawn, list2);
      list2.push(merged);
    }
    for (const [material, list] of groups) {
      const merged = list.length > 1 ? mergeGeometries(list) : list[0];
      if (list.length > 1) list.forEach((x) => x.dispose());
      const mesh = new THREE.Mesh(merged, material);
      mesh.castShadow = castShadow;
      mesh.receiveShadow = true;
      g.add(mesh);
    }
    this.parts.clear();
    return g;
  }
}

const WHITE = new THREE.Color(1, 1, 1);
const shared = new Map<string, THREE.MeshStandardMaterial>();
/**
 * The white, vertex-coloured material that stands in for every plain material like `m` but for its colour
 * (same textures, roughness, the same `userData` but for the tile); null if `m` is not plain (it glows, is
 * see-through, or carries something of its own in `userData`, or has a shader patch of its own).
 */
function sharedLike(m: THREE.MeshStandardMaterial): THREE.MeshStandardMaterial | null {
  if (!m.isMeshStandardMaterial || m.transparent || m.vertexColors || (m.emissive && m.emissive.getHex() !== 0) || m.alphaTest > 0) return null;
  // (a shader of its own stays its own)
  if (m.onBeforeCompile !== THREE.Material.prototype.onBeforeCompile) return null;
  const data: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(m.userData)) {
    if (k === 'tile') continue;
    if (typeof v === 'object' && v !== null) return null;
    data[k] = v;
  }
  const key = [m.map?.id ?? 0, m.normalMap?.id ?? 0, m.roughness, m.metalness, m.flatShading, m.side, JSON.stringify(data, Object.keys(data).sort())].join('|');
  let s = shared.get(key);
  if (!s) {
    s = m.clone();
    s.color.set(1, 1, 1);
    s.vertexColors = true;
    Object.assign(s.userData, data);
    shared.set(key, s);
  }
  return s;
}

/** Height over which a prop's base shade fades out (land units). */
const SHADE_H = 0.011;

export const box = (w: number, h: number, d: number) => new THREE.BoxGeometry(w, h, d);
export const cyl = (rt: number, rb: number, h: number, seg = 12) => new THREE.CylinderGeometry(rt, rb, h, seg);

/** Small seeded PRNG so the scenery is the same every run. */
export function rng(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
