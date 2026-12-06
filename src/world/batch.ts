/**
 * A figure made of many small parts (a villager is forty: limbs, belt, boots, hat, scarf...) drawn in one go.
 *
 * Each part stays what it was for the code that poses it: a mesh with its own place, material colour and
 * `visible`. But it is put on a layer no camera sees, and a single `BatchedMesh` draws all of them: one draw
 * call (and one more for the shadow) instead of one or two per part, which for two villagers and a dog was a
 * third of all the draw calls of the world. `update()` copies the parts' places, colours and visibility over,
 * once a frame after they are posed.
 *
 * The batch has one material, so what differed per material other than the colour (how wet cloth and skin
 * look) is the same for the whole figure.
 */
import * as THREE from 'three';

/** A layer no camera looks at. */
const HIDDEN_LAYER = 31;

interface Part {
  src: THREE.Mesh;
  id: number;
  color: THREE.Color;
}

export class PartBatch {
  readonly mesh: THREE.BatchedMesh;
  private parts: Part[] = [];

  /**
   * Takes over every mesh under `roots` (children of `container`, which the batch is added to) that `take`
   * accepts (default: any opaque one that does not glow). `material` should be white: the parts' colours
   * multiply it.
   */
  constructor(private container: THREE.Object3D, roots: THREE.Object3D[], material: THREE.MeshStandardMaterial, take: (m: THREE.Mesh) => boolean = plain) {
    const found: { src: THREE.Mesh; geo: THREE.BufferGeometry }[] = [];
    let vertices = 0;
    for (const root of roots)
      root.traverse((o) => {
        const m = o as THREE.Mesh;
        if (!m.isMesh || (m as unknown as THREE.InstancedMesh).isInstancedMesh || Array.isArray(m.material) || !take(m)) return;
        // position and normal only, unindexed: the same layout for every part
        const g = m.geometry.index ? m.geometry.toNonIndexed() : m.geometry.clone();
        for (const name of Object.keys(g.attributes)) if (name !== 'position' && name !== 'normal') g.deleteAttribute(name);
        if (!g.attributes.normal) g.computeVertexNormals();
        vertices += g.attributes.position.count;
        found.push({ src: m, geo: g });
      });
    this.mesh = new THREE.BatchedMesh(Math.max(1, found.length), Math.max(3, vertices), 0, material);
    this.mesh.castShadow = this.mesh.receiveShadow = true;
    // the parts move every frame, and there are too few to be worth culling or sorting one by one
    this.mesh.frustumCulled = false;
    this.mesh.perObjectFrustumCulled = false;
    this.mesh.sortObjects = false;
    for (const { src, geo } of found) {
      const id = this.mesh.addInstance(this.mesh.addGeometry(geo));
      geo.dispose();
      src.layers.set(HIDDEN_LAYER);
      this.parts.push({ src, id, color: new THREE.Color(-1, -1, -1) });
    }
    container.add(this.mesh);
    this.update();
  }

  /** Call once a frame, after everything is posed. */
  update(): void {
    for (const p of this.parts) {
      const s = p.src;
      // its place in the container: its own matrix under its parents'
      s.updateMatrix();
      tmpM.copy(s.matrix);
      let shown = s.visible;
      for (let a = s.parent; a && a !== this.container; a = a.parent) {
        a.updateMatrix();
        tmpM.premultiply(a.matrix);
        shown &&= a.visible;
      }
      this.mesh.setVisibleAt(p.id, shown);
      if (!shown) continue;
      this.mesh.setMatrixAt(p.id, tmpM);
      const c = (s.material as THREE.MeshStandardMaterial).color;
      if (!p.color.equals(c)) {
        p.color.copy(c);
        this.mesh.setColorAt(p.id, c);
      }
    }
  }
}

const tmpM = new THREE.Matrix4();

function plain(m: THREE.Mesh): boolean {
  const mat = m.material as THREE.MeshStandardMaterial;
  return !!mat.isMeshStandardMaterial && !mat.transparent && !mat.map && !(mat.emissive && mat.emissive.getHex() !== 0);
}
