/**
 * Thunderstorms: a now-and-then event in heavy rain under an overcast sky (village.ts runs the events).
 * Every few seconds lightning strikes: a jagged, forking bolt from the cloud base down to the ground (or
 * past the slab's edge), flickering two or three times, and a flash that lights the whole world for a
 * moment (`flash`, added to the sky's light by the world). Everything is in card space, along real gravity.
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

const MAX_POINTS = 160;

export class Storm {
  /** The bolt (a thin glowing tube, rebuilt for each strike). */
  readonly object: THREE.Mesh;
  /** 0..1: how bright the flash is now. */
  flash = 0;
  private geo = new THREE.BufferGeometry();
  private pos = new Float32Array(MAX_POINTS * 3);
  private next = 2;
  private age = 99;
  private flickers: number[] = [];
  private mat = new THREE.MeshBasicMaterial({ color: '#eef3ff', transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false });

  constructor() {
    this.mat.userData.paperTint = true;
    this.object = new THREE.Mesh(this.geo, this.mat);
    this.object.frustumCulled = false;
    this.object.renderOrder = 3;
  }

  /**
   * `on` while the storm lasts; `up` real-world up (card space); `ground(out)` picks a point to strike (card
   * space); `cloud` the cloud base's height above it.
   */
  update(dt: number, on: boolean, up: THREE.Vector3, ground: (out: THREE.Vector3) => THREE.Vector3, cloud: number): void {
    this.age += dt;
    if (on) {
      this.next -= dt;
      if (this.next <= 0) {
        this.next = 3 + Math.random() * 8;
        this.strike(up, ground(new THREE.Vector3()), cloud);
      }
    }
    // the bolt flickers: on, off, on again, then gone; the flash follows it, with an afterglow
    let lit = 0;
    for (const f of this.flickers) if (this.age > f && this.age < f + 0.07) lit = 1;
    this.object.visible = this.age < 0.6;
    this.mat.opacity = lit;
    const glow = Math.exp(-this.age * 7) * (this.age < 0.6 ? 1 : 0);
    this.flash = Math.max(lit, glow * 0.6);
  }

  private strike(up: THREE.Vector3, at: THREE.Vector3, cloud: number): void {
    this.age = 0;
    this.flickers = [0, 0.11 + Math.random() * 0.05];
    if (Math.random() < 0.5) this.flickers.push(0.25 + Math.random() * 0.1);
    // a frame across gravity for the zigzags
    const e1 = new THREE.Vector3(1, 0, 0);
    if (Math.abs(up.x) > 0.9) e1.set(0, 0, 1);
    const e2 = new THREE.Vector3().crossVectors(up, e1).normalize();
    e1.crossVectors(e2, up).normalize();
    let n = 0;
    const P = this.pos;
    const seg = (a: THREE.Vector3, b: THREE.Vector3) => {
      if (n + 2 > MAX_POINTS) return;
      P.set([a.x, a.y, a.z, b.x, b.y, b.z], n * 3);
      n += 2;
    };
    // the main channel, from the cloud down, wandering
    const top = at.clone().addScaledVector(up, cloud).addScaledVector(e1, (Math.random() - 0.5) * 0.2);
    const steps = 22;
    let prev = top.clone();
    for (let i = 1; i <= steps; i++) {
      const f = i / steps;
      const p = new THREE.Vector3().lerpVectors(top, at, f);
      if (i < steps) p.addScaledVector(e1, (Math.random() - 0.5) * 0.05).addScaledVector(e2, (Math.random() - 0.5) * 0.05);
      seg(prev, p);
      // now and then a fork that peters out
      if (i > 3 && i < steps - 4 && Math.random() < 0.18) {
        let q = p.clone();
        const dir = new THREE.Vector3().addScaledVector(e1, Math.random() - 0.5).addScaledVector(e2, Math.random() - 0.5).normalize();
        for (let k = 0; k < 5; k++) {
          const r = q.clone().addScaledVector(dir, 0.025).addScaledVector(up, -0.03).addScaledVector(e1, (Math.random() - 0.5) * 0.02);
          seg(q, r);
          q = r;
        }
      }
      prev = p;
    }
    // a thin tube along every segment, the main channel thicker
    const tubes: THREE.BufferGeometry[] = [];
    for (let i = 0; i < n; i += 2) {
      const a = new THREE.Vector3().fromArray(P, i * 3), b = new THREE.Vector3().fromArray(P, i * 3 + 3);
      const len = a.distanceTo(b);
      const r = i < 44 ? 0.0028 : 0.0014;
      const c = new THREE.CylinderGeometry(r, r, len, 3, 1, true).translate(0, len / 2, 0);
      c.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), b.clone().sub(a).normalize())).translate(a.x, a.y, a.z);
      tubes.push(c.toNonIndexed());
    }
    this.geo.dispose();
    this.geo = mergeGeometries(tubes) ?? new THREE.BufferGeometry();
    this.object.geometry = this.geo;
  }
}
