/**
 * Seasonal plants of the meadow (season.ts drives them):
 *  - flowers: a spring set (white and yellow, low) and a summer set (taller, in many colours), growing in
 *    patches; each flower grows, blooms and withers away a little earlier or later than the next
 *  - berry bushes at the edge of the meadow: leaves out in spring, white flowers in early summer, green
 *    berries ripening red in late summer and autumn, leaves turning red and falling, bare twigs in winter.
 *    The villagers forage them (character.ts): each berry picked is gone until next year.
 *
 * Everything is in slab space; `layout` places them for a new slab.
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { cyl, mat, rng } from './build';
import type { SeasonState } from './season';
import { bushGeometry } from './trees';

const SPRING_COLORS = ['#f4f1e6', '#f7f4ea', '#f2d64b', '#f5e27a', '#e8e4f2'];
const SUMMER_COLORS = ['#8a5cc7', '#6a7fd6', '#f2d64b', '#d9443a', '#f4f1e6', '#e07ab8', '#f29a3a'];

export class Flowers {
  readonly object = new THREE.Group();
  private sets: { stems: THREE.InstancedMesh; heads: THREE.InstancedMesh }[] = [];

  constructor() {
    const stemMat = mat('#4f7a36');
    const make = (which: 'spring' | 'summer', h: number, headR: number) => {
      const sm = stemMat.clone();
      sm.userData = { ...stemMat.userData, season: which, porosity: 0.3 };
      const hm = mat('#ffffff', { roughness: 0.7 });
      Object.assign(hm.userData, { season: which, porosity: 0.3 });
      const stem = cyl(0.00028, 0.0004, h, 4).translate(0, h / 2, 0);
      // a little leaf on the stem
      const leaf = new THREE.SphereGeometry(0.0016, 4, 3).scale(1, 0.25, 0.45).translate(0.0012, h * 0.3, 0);
      const stems = new THREE.InstancedMesh(mergeGeometries([stem.toNonIndexed(), leaf.toNonIndexed()])!, sm, 200);
      const head = new THREE.SphereGeometry(headR, 7, 4).scale(1, 0.4, 1).translate(0, h, 0);
      const heads = new THREE.InstancedMesh(head, hm, 200);
      for (const m of [stems, heads]) {
        m.count = 0;
        m.castShadow = false;
        m.receiveShadow = true;
        m.frustumCulled = false;
        this.object.add(m);
      }
      this.sets.push({ stems, heads });
    };
    make('spring', 0.008, 0.0021);
    make('summer', 0.014, 0.0026);
  }

  /** Places the spring flowers at `spring` and the summer ones at `summer` (slab points on the ground). */
  layout(spring: THREE.Vector3[], summer: THREE.Vector3[]): void {
    const R = rng(5);
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), s = new THREE.Vector3(), c = new THREE.Color();
    [spring, summer].forEach((pts, k) => {
      const { stems, heads } = this.sets[k];
      const colors = k ? SUMMER_COLORS : SPRING_COLORS;
      const n = Math.min(200, pts.length);
      // each patch mostly one colour
      let patchColor = colors[0];
      for (let i = 0; i < n; i++) {
        if (i % 7 === 0) patchColor = colors[Math.floor(R() * colors.length)];
        const p = pts[i];
        q.setFromAxisAngle(new THREE.Vector3((R() - 0.5) * 0.4, 1, (R() - 0.5) * 0.4).normalize(), R() * 6.28);
        const k2 = 0.75 + R() * 0.5;
        m.compose(p, q, s.set(k2, k2 * (0.8 + R() * 0.4), k2));
        stems.setMatrixAt(i, m);
        heads.setMatrixAt(i, m);
        heads.setColorAt(i, c.set(R() < 0.8 ? patchColor : colors[Math.floor(R() * colors.length)]));
      }
      stems.count = heads.count = n;
      stems.instanceMatrix.needsUpdate = heads.instanceMatrix.needsUpdate = true;
      if (heads.instanceColor) heads.instanceColor.needsUpdate = true;
    });
  }
}

interface Bush {
  at: THREE.Vector3;
  r: number;
  /** berry positions (slab space) */
  berries: THREE.Vector3[];
  /** how many are left on it this year */
  left: number;
}

const BERRIES = 16;

export class Bushes {
  readonly object = new THREE.Group();
  list: Bush[] = [];
  private leafMat = mat('#4e7a38', { roughness: 0.85 });
  private twigMat = mat('#5b4432');
  private berryMesh: THREE.InstancedMesh;
  private leafMesh: THREE.Mesh | null = null;
  private twigMesh: THREE.Mesh | null = null;
  private depth = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
  private m = new THREE.Matrix4();
  private c = new THREE.Color();
  private lastSeason = 0;
  private wind = { value: new THREE.Vector3() };
  private drawn = '';
  private time = { value: 0 };

  constructor() {
    Object.assign(this.leafMat.userData, { season: 'bush', leafCell: 650, porosity: 0.35, wetGloss: 0.7 });
    this.leafMat.vertexColors = true;
    this.leafMat.flatShading = true;
    // stems and leaves sway in the wind, the tips most (aBranch, trees.ts)
    for (const m of [this.leafMat, this.twigMat, this.depth]) {
      const prev = m.onBeforeCompile;
      m.onBeforeCompile = (shader, r) => {
        prev.call(m, shader, r);
        shader.uniforms.uBushWind = this.wind;
        shader.uniforms.uBushTime = this.time;
        shader.vertexShader = shader.vertexShader
          .replace('void main() {', 'attribute vec2 aBranch;\nuniform vec3 uBushWind;\nuniform float uBushTime;\nvoid main() {')
          .replace(
            '#include <begin_vertex>',
            `#include <begin_vertex>
	float bw = aBranch.y * aBranch.y;
	float bt = uBushTime * 3.1 + aBranch.x;
	transformed += ( uBushWind * ( 0.6 + 0.4 * sin( bt ) ) * 0.06 + vec3( 0.0, sin( bt * 1.7 ) * 0.0008, 0.0 ) * length( uBushWind ) * 8.0 ) * bw;`,
          );
      };
      const key = m.customProgramCacheKey.bind(m);
      m.customProgramCacheKey = () => key() + '|bushWind';
    }
    Object.assign(this.depth.userData, { season: 'bush', leafCell: 650 });
    const berryMat = mat('#ffffff', { roughness: 0.35 });
    berryMat.userData.porosity = 0.1;
    this.berryMesh = new THREE.InstancedMesh(new THREE.SphereGeometry(0.0012, 6, 4), berryMat, 8 * BERRIES);
    this.berryMesh.count = 0;
    this.berryMesh.frustumCulled = false;
    this.berryMesh.castShadow = true;
    for (let i = 0; i < 8 * BERRIES; i++) this.berryMesh.setColorAt(i, this.c.set('#ffffff'));
    this.object.add(this.berryMesh);
  }

  /** Grows a bush at each point (on the ground, slab space). Call before the world is first rendered. */
  layout(points: THREE.Vector3[]): void {
    const R = rng(23);
    const leaves: THREE.BufferGeometry[] = [], twigs: THREE.BufferGeometry[] = [];
    this.list = points.slice(0, 8).map((at, n) => {
      // springy stems fanning out and arching over, leaf pads along them, berries hanging under (trees.ts)
      const size = 0.024 + R() * 0.008;
      const g = bushGeometry(at, size, 301 + n * 17);
      leaves.push(g.leaves);
      twigs.push(g.wood);
      const berries = g.berries.slice(0, BERRIES);
      while (berries.length < BERRIES) berries.push(berries[berries.length % Math.max(1, g.berries.length)]?.clone().add(new THREE.Vector3((R() - 0.5) * 0.004, 0, (R() - 0.5) * 0.004)) ?? at.clone());
      return { at: at.clone(), r: size * 0.9, berries, left: BERRIES };
    });
    for (const mesh of [this.leafMesh, this.twigMesh]) if (mesh) (this.object.remove(mesh), mesh.geometry.dispose());
    this.leafMesh = this.twigMesh = null;
    if (!this.list.length) return;
    this.leafMesh = new THREE.Mesh(mergeGeometries(leaves)!, this.leafMat);
    this.twigMesh = new THREE.Mesh(mergeGeometries(twigs)!, this.twigMat);
    this.leafMesh.customDepthMaterial = this.depth;
    for (const mesh of [this.leafMesh, this.twigMesh]) {
      mesh.castShadow = mesh.receiveShadow = true;
      this.object.add(mesh);
    }
    this.berryMesh.count = this.list.length * BERRIES;
    this.drawn = '';
  }

  /** Something to put in the scene before the first render, so all materials get patched. */
  get materials(): THREE.Material[] {
    return [this.leafMat, this.twigMat, this.depth];
  }

  /** Berries (and before them, flowers) as the season has them, less those picked. */
  update(s: SeasonState, dt = 0, wind?: THREE.Vector3): void {
    this.time.value += dt;
    if (wind) this.wind.value.copy(wind);
    // a new year: the bushes bear again
    if (s.berries < 0.01 && this.lastSeason >= 0.01) for (const b of this.list) b.left = BERRIES;
    this.lastSeason = s.berries;
    const key = `${Math.round(s.berries * 64)}|${Math.round(s.berryRipe * 64)}|${Math.round(s.bushFlower * 64)}|${this.list.map((b) => b.left).join()}`;
    if (key === this.drawn) return;
    this.drawn = key;
    const green = new THREE.Color('#7da04a'), ripe = new THREE.Color('#b3172a'), white = new THREE.Color('#f6f3ea');
    this.list.forEach((b, i) => {
      const shown = Math.round(BERRIES * s.berries);
      b.berries.forEach((p, j) => {
        const k = i * BERRIES + j;
        const picked = j >= b.left;
        const berry = !picked && j < shown;
        const flower = s.bushFlower > 0.05 && j < Math.round(BERRIES * s.bushFlower);
        const size = berry ? 0.7 + 0.3 * s.berryRipe : flower ? 0.8 : 0;
        this.m.makeScale(size, size * (flower && !berry ? 0.5 : 1), size).setPosition(p);
        this.berryMesh.setMatrixAt(k, this.m);
        this.berryMesh.setColorAt(k, berry ? this.c.copy(green).lerp(ripe, s.berryRipe) : this.c.copy(white));
      });
    });
    this.berryMesh.instanceMatrix.needsUpdate = true;
    if (this.berryMesh.instanceColor) this.berryMesh.instanceColor.needsUpdate = true;
  }

  /** Ripe berries left on bush i (to forage). */
  ripe(i: number, s: SeasonState): number {
    if (s.berryRipe < 0.6) return 0;
    return Math.max(0, Math.min(this.list[i].left, Math.round(BERRIES * s.berries)));
  }

  /** The next berry a hand would pick from bush i, or null. */
  nextBerry(i: number, s: SeasonState): THREE.Vector3 | null {
    const n = this.ripe(i, s);
    return n > 0 ? this.list[i].berries[n - 1] : null;
  }

  /** Picks one from bush i. */
  pick(i: number, s: SeasonState): void {
    this.list[i].left = Math.max(0, this.ripe(i, s) - 1);
  }
}
