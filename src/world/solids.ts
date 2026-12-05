/**
 * The solid parts of the world, for things that float or fall through it (smoke now, rain later) to flow
 * around rather than pass through:
 *  - the paper: nothing goes behind the card's plane (z = 0 in card space)
 *  - the slab: its terrain surface (the drawn height grid), its sides, front edge and underside
 *  - buildings with a `userData.solid` outline: walls plus a gable roof
 * Trees are left out on purpose: smoke drifts through branches.
 *
 * `collide` takes a point in card space, pushes it out of whatever it is inside (along the shortest way
 * out) and removes the part of its velocity that points into the surface, so it slides along it.
 */
import * as THREE from 'three';
import { DECK, type Drawbridge } from './bridge';
import { BASE, DEPTH } from './terrain';
import type { Solid } from './scenery';
import type { Collider } from './smoke';

/** Velocity kept along a surface per contact (a little friction). */
const SLIDE = 0.97;

export class WorldSolids {
  private fromSlab = new THREE.Matrix4();
  private toSlab = new THREE.Matrix4();
  private fromSlab3 = new THREE.Matrix3();
  private toSlab3 = new THREE.Matrix3();
  private buildings: { obj: THREE.Object3D; solid: Solid; inv: THREE.Matrix4; on: boolean }[] = [];
  private pl = new THREE.Vector3();
  private vl = new THREE.Vector3();
  private q = new THREE.Vector3();
  private n = new THREE.Vector3();

  constructor(private bridge: Drawbridge) {}

  /** Adds a building (a child of the bridge surface) if it has a solid outline. */
  addBuilding(obj: THREE.Object3D): void {
    const solid = obj.userData.solid as Solid | undefined;
    if (solid) this.buildings.push({ obj, solid, inv: new THREE.Matrix4(), on: false });
  }

  /** Call once per frame, after the world has moved and before anything collides. */
  update(): void {
    const { group, surface } = this.bridge;
    group.updateMatrix();
    surface.updateMatrix();
    this.fromSlab.multiplyMatrices(group.matrix, surface.matrix);
    this.toSlab.copy(this.fromSlab).invert();
    this.fromSlab3.setFromMatrix4(this.fromSlab);
    this.toSlab3.setFromMatrix4(this.toSlab);
    for (const b of this.buildings) {
      b.obj.updateMatrix();
      b.inv.copy(b.obj.matrix).invert();
      b.on = b.obj.visible;
    }
  }

  readonly collide: Collider = (p, v, r) => {
    let hit = false;
    // the paper
    if (p.z < r) {
      p.z = r;
      if (v.z < 0) v.z = 0;
      hit = true;
    }
    // everything else lives on the bridge: work in slab space (y up from the soil top, z out from the hinge)
    const pl = this.pl.copy(p).applyMatrix4(this.toSlab);
    const vl = this.vl.copy(v).applyMatrix3(this.toSlab3);
    let moved = this.slab(pl, vl, r);
    for (const b of this.buildings) if (b.on && this.building(b, pl, vl, r)) moved = true;
    if (moved) {
      p.copy(pl).applyMatrix4(this.fromSlab);
      v.copy(vl).applyMatrix3(this.fromSlab3);
      hit = true;
    }
    return hit;
  };

  /** The slab: a solid block from the deck's underside up to the terrain. */
  private slab(pl: THREE.Vector3, vl: THREE.Vector3, r: number): boolean {
    const half = this.bridge.width / 2;
    if (Math.abs(pl.x) > half + r || pl.z < 0 || pl.z > DEPTH + r) return false;
    const land = this.bridge.land, rise = this.bridge.rise;
    const top = land.sample(pl.x, pl.z) * rise;
    const bottom = -BASE - DECK;
    if (pl.y > top + r || pl.y < bottom - r) return false;
    // shortest way out (the back face lies on the paper, so not that way)
    const dTop = top + r - pl.y, dBot = pl.y - (bottom - r), dX = half + r - Math.abs(pl.x), dZ = DEPTH + r - pl.z;
    const m = Math.min(dTop, dBot, dX, dZ);
    const n = this.n;
    if (m === dTop) {
      pl.y = top + r;
      const e = 0.01;
      const gx = ((land.sample(pl.x + e, pl.z) - land.sample(pl.x - e, pl.z)) / (2 * e)) * rise;
      const gz = ((land.sample(pl.x, pl.z + e) - land.sample(pl.x, pl.z - e)) / (2 * e)) * rise;
      n.set(-gx, 1, -gz).normalize();
    } else if (m === dBot) {
      pl.y = bottom - r;
      n.set(0, -1, 0);
    } else if (m === dX) {
      const s = Math.sign(pl.x) || 1;
      pl.x = s * (half + r);
      n.set(s, 0, 0);
    } else {
      pl.z = DEPTH + r;
      n.set(0, 0, 1);
    }
    slide(vl, n);
    return true;
  }

  /** A building: walls up to the eaves, then a gable roof (ridge along its x). */
  private building(b: { obj: THREE.Object3D; solid: Solid; inv: THREE.Matrix4 }, pl: THREE.Vector3, vl: THREE.Vector3, r: number): boolean {
    const S = b.solid;
    const q = this.q.copy(pl).applyMatrix4(b.inv);
    const rl = r / b.obj.scale.x;
    const ax = Math.abs(q.x), az = Math.abs(q.z);
    if (ax > S.halfX + rl || az > S.halfZ + rl || q.y < -rl) return false;
    const slope = (S.ridge - S.eave) / S.halfZ;
    const roof = S.eave + slope * Math.max(0, S.halfZ - az);
    if (q.y > roof + rl) return false;
    const dTop = roof + rl - q.y, dX = S.halfX + rl - ax, dZ = S.halfZ + rl - az;
    const m = Math.min(dTop, dX, dZ);
    const n = this.n;
    const sz = Math.sign(q.z) || 1, sx = Math.sign(q.x) || 1;
    if (m === dTop) {
      q.y = roof + rl;
      n.set(0, 1, sz * slope).normalize();
    } else if (m === dX) {
      q.x = sx * (S.halfX + rl);
      n.set(sx, 0, 0);
    } else {
      q.z = sz * (S.halfZ + rl);
      n.set(0, 0, sz);
    }
    pl.copy(q).applyMatrix4(b.obj.matrix);
    n.transformDirection(b.obj.matrix);
    slide(vl, n);
    return true;
  }
}

/** Removes the velocity component into the surface (normal n points out), keeping most of the rest. */
function slide(v: THREE.Vector3, n: THREE.Vector3): void {
  const d = v.dot(n);
  if (d < 0) v.addScaledVector(n, -d);
  v.multiplyScalar(SLIDE);
}
