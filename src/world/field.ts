/**
 * A small field by the meadow, farmed through the year (season.ts):
 *  - early spring: the rows are dug over with a hoe (fallow stubble turns to dark furrows)
 *  - late spring: sown, a handful of seed at a time
 *  - summer: the grain comes up green and grows tall, then ripens golden
 *  - late summer / early autumn: cut with a sickle and stood up in stooks to dry
 *  - from late autumn: stubble; in winter, fallow again (under the snow)
 * The work is done row by row, one person to a row (village.ts claims `row:i`); see character.ts `farm`.
 *
 * The field is a prop (laid out like the others); its rows are in its own coordinates, along x.
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { mat, rng } from './build';
import type { SeasonState } from './season';

export const FIELD_W = 0.16;
export const FIELD_D = 0.11;
export const ROWS = 6;
const PER_ROW = 16;

/** What a row has had done to it this year. */
export type RowState = 'fallow' | 'dug' | 'sown' | 'cut';

export class Field {
  readonly object = new THREE.Group();
  readonly rows: RowState[] = Array.from({ length: ROWS }, () => 'fallow');
  /** How far along each row the current work has got (0..1), for drawing it as it goes. */
  readonly progress: number[] = Array.from({ length: ROWS }, () => 0);
  /** …and from which end (true: from +x). */
  readonly fromEnd: boolean[] = Array.from({ length: ROWS }, () => false);
  private ridges: THREE.InstancedMesh;
  private crop: THREE.InstancedMesh;
  private stooks: THREE.InstancedMesh;
  private soil: THREE.Mesh;
  private m = new THREE.Matrix4();
  private c = new THREE.Color();
  private q = new THREE.Quaternion();
  private s = new THREE.Vector3();
  private p = new THREE.Vector3();
  private lastT = -1;
  private drawn = '';
  private jitter: number[] = [];

  constructor() {
    const R = rng(61);
    // the bed of earth, a hand's breadth inside a low border
    this.soil = new THREE.Mesh(new THREE.BoxGeometry(FIELD_W, 0.002, FIELD_D), mat('#6a5640', { roughness: 1 }));
    this.soil.position.y = 0.001;
    this.soil.receiveShadow = true;
    // ridges: one per row and segment along it (dug or not, they show by colour and height)
    const ridgeGeo = new THREE.CylinderGeometry(0.0045, 0.0055, FIELD_W / PER_ROW + 0.0005, 5).rotateZ(Math.PI / 2).scale(1, 0.45, 1);
    this.ridges = new THREE.InstancedMesh(ridgeGeo, mat('#ffffff', { roughness: 1 }), ROWS * PER_ROW);
    this.ridges.receiveShadow = true;
    // the grain: a tuft of stalks with an ear, grown by scaling
    // a few thin stalks, each with an ear at the top
    const parts: THREE.BufferGeometry[] = [];
    for (let k = 0; k < 4; k++) {
      // (the lean is tiny in unit space: the instance squashes height, not width)
      const a = k * 1.9, lean = 0.0025 + 0.0012 * k;
      const st = new THREE.CylinderGeometry(0.00045, 0.0006, 0.88, 3).translate(0, 0.44, 0);
      // the ear: stretched tall in the unit stalk (the instance squashes the stalk to its height)
      const ear = new THREE.SphereGeometry(0.0013, 4, 3).scale(1, 46, 1).translate(0, 0.9, 0);
      for (const g of [st, ear]) parts.push(g.rotateZ(lean).rotateY(a).translate(Math.cos(a) * 0.001, 0, Math.sin(a) * 0.001).toNonIndexed());
    }
    const stalk = mergeGeometries(parts)!;
    this.crop = new THREE.InstancedMesh(stalk, mat('#ffffff', { roughness: 0.9 }), ROWS * PER_ROW * 2);
    this.crop.castShadow = true;
    // stooks: sheaves stood together to dry
    const stook = new THREE.ConeGeometry(0.008, 0.02, 6).translate(0, 0.01, 0);
    this.stooks = new THREE.InstancedMesh(stook, mat('#c9a95a', { roughness: 0.9 }), ROWS * 2);
    this.stooks.castShadow = true;
    for (const m of [this.ridges, this.crop, this.stooks]) m.frustumCulled = false;
    for (let i = 0; i < ROWS * PER_ROW * 2; i++) this.jitter.push(R());
    for (let i = 0; i < ROWS * PER_ROW; i++) this.ridges.setColorAt(i, this.c.set('#ffffff'));
    for (let i = 0; i < ROWS * PER_ROW * 2; i++) this.crop.setColorAt(i, this.c.set('#ffffff'));
    this.object.add(this.soil, this.ridges, this.crop, this.stooks);
  }

  /** Row i's ends, in the field's own coordinates. */
  rowEnds(i: number): [THREE.Vector3, THREE.Vector3] {
    const z = -FIELD_D / 2 + ((i + 0.5) / ROWS) * FIELD_D;
    return [new THREE.Vector3(-FIELD_W / 2 + 0.006, 0, z), new THREE.Vector3(FIELD_W / 2 - 0.006, 0, z)];
  }

  /** The work there is to do now in the year `t`, or null. */
  workNow(t: number, s: SeasonState): RowState | null {
    if (t < 0.2) return 'dug';
    if (t < 0.27) return 'sown';
    void s;
    if (t > 0.4 && t < 0.62 && this.ripe(t) > 0.85) return 'cut';
    return null;
  }
  /** Which row needs `work` (the state it would leave it in), from `rows` not in `skip`. */
  rowFor(work: RowState): number[] {
    const need: RowState = work === 'dug' ? 'fallow' : work === 'sown' ? 'dug' : 'sown';
    return this.rows.map((r, i) => (r === need ? i : -1)).filter((i) => i >= 0);
  }

  private growth(t: number): number {
    return THREE.MathUtils.smoothstep(t, 0.22, 0.42);
  }
  private ripe(t: number): number {
    return THREE.MathUtils.smoothstep(t, 0.4, 0.5);
  }

  /** Draws the field for the time of year `t`; a new year leaves it fallow. */
  update(t: number): void {
    // early winter: what was left is ploughed in or rotted, the rows are fallow for next year
    if (this.lastT >= 0 && this.lastT < 0.75 && t >= 0.75) this.rows.fill('fallow');
    this.lastT = t;
    // nothing changed since last time: nothing to redraw (or upload)
    const key = `${Math.round(t * 600)}|${this.rows.join()}|${this.progress.map((p) => Math.round(p * 64)).join()}|${this.fromEnd.join()}`;
    if (key === this.drawn) return;
    this.drawn = key;
    const grow = this.growth(t), ripe = this.ripe(t);
    const wither = THREE.MathUtils.smoothstep(t, 0.6, 0.72);
    const M = this.m;
    const dark = new THREE.Color('#4a3a2a'), stubble = new THREE.Color('#9a8a5a'), fallow = new THREE.Color('#7f7a4c');
    const green = new THREE.Color('#6f9a3c'), gold = new THREE.Color('#d4b25a'), dead = new THREE.Color('#8a7a58');
    let stook = 0;
    for (let i = 0; i < ROWS; i++) {
      const [a, b] = this.rowEnds(i);
      const row = this.rows[i], prog = this.progress[i];
      for (let k = 0; k < PER_ROW; k++) {
        const f = (k + 0.5) / PER_ROW;
        const done = prog > 0 && (this.fromEnd[i] ? f > 1 - prog : f < prog);
        this.p.lerpVectors(a, b, f);
        // the ridge: dug earth stands up dark; fallow is low and grassy-brown
        const dug = row !== 'fallow' || done;
        M.compose(this.p, this.q.identity(), this.s.set(1, dug ? 1 : 0.35, dug ? 1 : 1.3));
        this.ridges.setMatrixAt(i * PER_ROW + k, M);
        this.ridges.setColorAt(i * PER_ROW + k, this.c.copy(row === 'cut' ? stubble : dug ? dark : fallow));
        // two stalks per segment
        for (let j = 0; j < 2; j++) {
          const n = (i * PER_ROW + k) * 2 + j, jt = this.jitter[n];
          // work in progress shows along the row as it goes
          const sown = row === 'sown' || (row === 'dug' && done);
          const cut = row === 'cut' || (row === 'sown' && done);
          let h = 0;
          if (sown && !cut) h = (0.004 + 0.045 * grow * (0.85 + 0.3 * jt)) * (1 - 0.6 * wither);
          if (cut) h = 0.004;
          this.p.lerpVectors(a, b, f + (j - 0.5) * 0.5 / PER_ROW);
          this.p.x += (jt - 0.5) * 0.002;
          this.p.z += (j - 0.5) * 0.004;
          M.compose(this.p, this.q.setFromAxisAngle(this.s.set((jt - 0.5) * 0.3, 1, 0).normalize(), jt * 6), this.s.set(1, Math.max(1e-4, h), 1));
          this.crop.setMatrixAt(n, M);
          this.crop.setColorAt(n, this.c.copy(green).lerp(gold, ripe).lerp(dead, wither));
        }
      }
      // stooks on rows that have been cut
      if (row === 'cut' && t < 0.75) {
        for (const f of [0.3, 0.7]) {
          this.p.lerpVectors(a, b, f);
          M.compose(this.p, this.q.identity(), this.s.set(1, 1, 1));
          this.stooks.setMatrixAt(stook++, M);
        }
      }
    }
    this.stooks.count = stook;
    for (const m of [this.ridges, this.crop]) {
      m.instanceMatrix.needsUpdate = true;
      if (m.instanceColor) m.instanceColor.needsUpdate = true;
    }
    this.stooks.instanceMatrix.needsUpdate = true;
  }
}
