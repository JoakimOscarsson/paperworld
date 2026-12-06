import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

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
    projectUVs(g, material.userData.tile ?? 8);
    let list = this.parts.get(material);
    if (!list) this.parts.set(material, (list = []));
    list.push(g);
    return this;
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
   * ground instead of floating over it. Costs nothing per frame. Not for props whose materials are also
   * used on geometry without vertex colours.
   */
  build(castShadow = true, shade = true): THREE.Group {
    const g = new THREE.Group();
    for (const [material, list] of this.parts) {
      const merged = mergeGeometries(list);
      list.forEach((x) => x.dispose());
      if (shade) {
        const pos = merged.attributes.position;
        const col = new Float32Array(pos.count * 3);
        for (let i = 0; i < pos.count; i++) col.fill(1 - 0.42 * Math.exp(-Math.max(0, pos.getY(i)) / SHADE_H), i * 3, i * 3 + 3);
        merged.setAttribute('color', new THREE.BufferAttribute(col, 3));
        (material as THREE.MeshStandardMaterial).vertexColors = true;
      }
      const mesh = new THREE.Mesh(merged, material);
      mesh.castShadow = castShadow;
      mesh.receiveShadow = true;
      g.add(mesh);
    }
    this.parts.clear();
    return g;
  }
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
