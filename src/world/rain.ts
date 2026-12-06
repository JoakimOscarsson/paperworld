/**
 * Rain, falling from the clouds (clouds.ts): as much as the clouds are rainy (the rain control) and as much
 * of the sky as they cover, so a lone dark cloud gives a shower and a full dark deck rain everywhere.
 *
 * Drops come out of a cloud puff (picked by how visible it is, so fading puffs rain less) on its underside
 * relative to real gravity, and fall along real gravity at terminal speed, carried by the wind field (gusts
 * slant them). With the card tilted the rain crosses the world at an angle and some misses the slab. Drawn as
 * short streaks along their velocity. A drop that hits something solid (terrain, roofs, the frame's bars)
 * stops with a tiny splash; one that missed vanishes once it is lower (along gravity) than the slab's lowest
 * corner, so none pours onto the desk. Cold enough, flakes fall instead; about as cold as it takes to snow,
 * sleet (wet lumps between the two).
 */
import * as THREE from 'three';
import type { CloudLayer } from './clouds';
import type { Collider, WindAt } from './smoke';

/** Terminal fall speed, card units / s; and how strongly the wind carries a drop. */
const FALL = 1.7;
const WIND_CARRY = 1.2;
/** Snowflakes: drifting down slowly, carried along by the wind, swaying. */
const FLAKE_FALL = 0.13;
const FLAKE_CARRY = 1;
/** Most flakes in the air at once (they are slow, so they pile up; each costs a wind sample). */
const MAX_FLAKES = 1300;
/**
 * Sleet, where it is about as cold as it takes to snow (`snow` between 0 and 1): wet, half-melted lumps,
 * between rain and snow. Most of what falls there is sleet (all of it halfway), the rest rain or snow by how
 * cold it is. A greyish blob with a short wet streak, falling at a third of rain's speed, hardly swaying.
 */
const SLEET_FALL = 0.55;
const SLEET_CARRY = 1.1;
const SLEET_STREAK = 0.02;
/** What a drop is. */
const RAIN = 0, FLAKE = 1, SLEET = 2;
/** Streak length as seconds of travel. */
const STREAK = 0.04;
const MAX_DROPS = 3200;
const MAX_SPLASH = 700;
/** Drops per second from each fully rainy cloud (a full deck has ~8 visible over the world). */
const RATE_PER_CLOUD = 300;
/** Drops further than this from the slab's middle are gone. */
const FAR = 1.8;
/** A drop may land this far outside the ground (so the first rain of an arriving cloud hits the edge or
 * just outside it), but no further: rain is started where it will land on the world. */
const LAND_MARGIN = 0.08;
/** Typical height of the terrain above the slab's top, for estimating how long a drop falls. */
const GROUND = 0.07;

export class Rain {
  readonly object: THREE.LineSegments;
  /** The snowflakes (drawn as soft dots). */
  readonly flakes: THREE.Points;
  /** The sleet (drawn as greyish blobs, with a short streak among the rain's). */
  readonly sleet: THREE.Points;
  /** 0 rain .. 1 snow: how cold it is for what falls (between the two, much of it is sleet). */
  snow = 0;
  /** Card-space heights of the open slab's top and bottom (set by the world). */
  slabTop = -0.48;
  slabBottom = -0.55;

  private n = 0;
  private pos = new Float32Array(MAX_DROPS * 3);
  private vel = new Float32Array(MAX_DROPS * 3);
  private lines = new Float32Array((MAX_DROPS + MAX_SPLASH) * 6);
  private geo = new THREE.BufferGeometry();
  private mat = new THREE.LineBasicMaterial({ color: '#c9d3dc', transparent: true, opacity: 0.5, depthWrite: false });
  private carry = 0;
  private flake = new Uint8Array(MAX_DROPS);
  private phase = new Float32Array(MAX_DROPS);
  private fpos = new Float32Array(MAX_DROPS * 3);
  /** a flake's wind-borne velocity, kept between its wind samples */
  private svx = new Float32Array(MAX_DROPS * 3);
  private fgeo = new THREE.BufferGeometry();
  private spts = new Float32Array(MAX_DROPS * 3);
  private sgeo = new THREE.BufferGeometry();
  private time = 0;
  private frame = 0;
  private nFlakes = 0;
  private sn = 0;
  private spos = new Float32Array(MAX_SPLASH * 3);
  private svel = new Float32Array(MAX_SPLASH * 3);
  private sage = new Float32Array(MAX_SPLASH);
  private corners: THREE.Vector3[] = [];
  /** The ground's footprint across the card (x half-width, z depth): drops only start over it. */
  private halfW = 0.6;
  private depth = 1;
  private centre = new THREE.Vector3(0, -0.5, 0.5);
  private P = new THREE.Vector3();
  private L = new THREE.Vector3();
  private V = new THREE.Vector3();
  private W = new THREE.Vector3();
  private e1 = new THREE.Vector3();
  private e2 = new THREE.Vector3();

  constructor(private clouds: CloudLayer) {
    this.mat.userData.paperTint = true;
    this.geo.setAttribute('position', new THREE.BufferAttribute(this.lines, 3).setUsage(THREE.DynamicDrawUsage));
    this.geo.setDrawRange(0, 0);
    this.object = new THREE.LineSegments(this.geo, this.mat);
    this.object.frustumCulled = false;
    this.object.renderOrder = 2;
    // a soft round flake
    const c = document.createElement('canvas');
    c.width = c.height = 32;
    const g = c.getContext('2d')!;
    const grad = g.createRadialGradient(16, 16, 0, 16, 16, 16);
    grad.addColorStop(0, 'rgba(255,255,255,1)');
    grad.addColorStop(0.45, 'rgba(255,255,255,0.85)');
    grad.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = grad;
    g.fillRect(0, 0, 32, 32);
    const fm = new THREE.PointsMaterial({ color: '#ffffff', size: 0.011, map: new THREE.CanvasTexture(c), transparent: true, depthWrite: false, alphaTest: 0.02 });
    fm.userData.paperTint = true;
    this.fgeo.setAttribute('position', new THREE.BufferAttribute(this.fpos, 3).setUsage(THREE.DynamicDrawUsage));
    this.fgeo.setDrawRange(0, 0);
    this.flakes = new THREE.Points(this.fgeo, fm);
    this.flakes.frustumCulled = false;
    this.flakes.renderOrder = 2;
    // sleet: the flake's soft dot, bigger, greyish and not quite opaque (wet and half melted)
    const sm = new THREE.PointsMaterial({ color: '#d5dde4', size: 0.009, map: fm.map, transparent: true, opacity: 0.8, depthWrite: false, alphaTest: 0.02 });
    sm.userData.paperTint = true;
    this.sgeo.setAttribute('position', new THREE.BufferAttribute(this.spts, 3).setUsage(THREE.DynamicDrawUsage));
    this.sgeo.setDrawRange(0, 0);
    this.sleet = new THREE.Points(this.sgeo, sm);
    this.sleet.frustumCulled = false;
    this.sleet.renderOrder = 2;
  }

  /** The open slab's box (card space): the lowest of its corners is where rain that missed stops. */
  layout(width: number, depth: number): void {
    this.halfW = width / 2;
    this.depth = depth;
    this.centre.set(0, (this.slabTop + this.slabBottom) / 2, depth / 2);
    this.corners = [];
    for (const x of [-width / 2, width / 2]) for (const y of [this.slabTop, this.slabBottom]) for (const z of [0, depth]) this.corners.push(new THREE.Vector3(x, y, z));
  }

  clear(): void {
    this.n = 0;
    this.sn = 0;
    this.geo.setDrawRange(0, 0);
    this.fgeo.setDrawRange(0, 0);
    this.sgeo.setDrawRange(0, 0);
  }

  /**
   * `up` is real-world up in card space; `windAt(p, out)` the wind there; `active` false stops new drops (the
   * world is folding); `collide` stops drops on solid things.
   */
  update(dt: number, up: THREE.Vector3, windAt: WindAt, active: boolean, collide: Collider | null): void {
    // a frame across real gravity, for splashes
    this.e1.set(1, 0, 0);
    if (Math.abs(up.x) > 0.9) this.e1.set(0, 0, 1);
    this.e2.crossVectors(up, this.e1).normalize();
    this.e1.crossVectors(this.e2, up).normalize();

    const c = this.clouds, amount = c.wet;
    // each visible cloud rains its own share: a lone dark cloud is a shower, a full dark deck a downpour
    this.time += dt;
    this.frame++;
    // snow falls slowly, so fewer flakes fill the air as thickly
    const rate = RATE_PER_CLOUD * Math.pow(Math.max(0, (c.wet - 0.05) / 0.95), 1.4) * c.visibleClouds * (1 - 0.7 * this.snow);
    if (active && rate > 0.5) {
      this.carry += rate * dt;
      while (this.carry >= 1 && this.n < MAX_DROPS) {
        this.carry -= 1;
        // somewhere across a puff, on its underside relative to real gravity. Only drops that will *land*
        // on the world (or just past its edge) are started: while it falls the wind carries a drop
        // downwind, so a cloud upwind of the world rains onto its edge first. A few tries.
        let ok = false;
        // rain, snow, or (where it is about cold enough to snow) mostly sleet
        const s = this.snow, sleety = s > 0.001 && s < 0.999 ? 1 - Math.pow(Math.abs(2 * s - 1), 2) : 0;
        const kind = Math.random() < sleety ? SLEET : Math.random() < s ? FLAKE : RAIN;
        const flake = kind === FLAKE;
        if (flake && this.nFlakes >= MAX_FLAKES) continue;
        for (let t = 0; t < 4 && !ok; t++) {
          const p = c.pick();
          if (p === null) break;
          const rad = c.size[p] / 2;
          const a = Math.random() * 6.28, d = Math.sqrt(Math.random()) * rad * 0.6;
          this.P.set(c.pos[p * 3] + Math.cos(a) * d, c.pos[p * 3 + 1], c.pos[p * 3 + 2] + Math.sin(a) * d).addScaledVector(up, -rad * 0.3);
          const land = this.landing(this.P, up, windAt, this.L, flake ? FLAKE_FALL : kind === SLEET ? SLEET_FALL : FALL, flake ? FLAKE_CARRY : kind === SLEET ? SLEET_CARRY : WIND_CARRY);
          if (Math.abs(land.x) > this.halfW + LAND_MARGIN || land.z < -LAND_MARGIN || land.z > this.depth + LAND_MARGIN) continue;
          ok = true;
        }
        if (!ok) continue;
        this.flake[this.n] = kind;
        this.phase[this.n] = Math.random() * 6.28;
        this.pos.set([this.P.x, this.P.y, this.P.z], this.n++ * 3);
      }
      if (this.carry > 1) this.carry = 1;
    } else this.carry = 0;

    const floor = this.floorDepth(up) + 0.03;
    let i = 0;
    this.nFlakes = 0;
    while (i < this.n) {
      const k = i * 3;
      const P = this.P.set(this.pos[k], this.pos[k + 1], this.pos[k + 2]);
      const kind = this.flake[i], fl = kind === FLAKE;
      // falling at terminal speed: the velocity just follows gravity and the wind here (a slow flake's
      // only every third frame: it hardly moves in between)
      if (!fl || (i + this.frame) % 3 === 0) {
        const w = windAt(P, this.W);
        const fall = fl ? FLAKE_FALL : kind === SLEET ? SLEET_FALL : FALL, carry = fl ? FLAKE_CARRY : kind === SLEET ? SLEET_CARRY : WIND_CARRY;
        this.vel[k] = -up.x * fall + w.x * carry;
        this.vel[k + 1] = -up.y * fall + w.y * carry;
        this.vel[k + 2] = -up.z * fall + w.z * carry;
        if (fl) this.svx.set([this.vel[k], this.vel[k + 1], this.vel[k + 2]], k);
      } else {
        this.vel[k] = this.svx[k];
        this.vel[k + 1] = this.svx[k + 1];
        this.vel[k + 2] = this.svx[k + 2];
      }
      if (fl) {
        this.nFlakes++;
        // a flake sways and swirls on its way down
        const ph = this.phase[i], s1 = Math.sin(this.time * 2.1 + ph) * 0.035, s2 = Math.cos(this.time * 1.6 + ph * 1.7) * 0.035;
        this.vel[k] += this.e1.x * s1 + this.e2.x * s2;
        this.vel[k + 1] += this.e1.y * s1 + this.e2.y * s2;
        this.vel[k + 2] += this.e1.z * s1 + this.e2.z * s2;
      }
      P.x += this.vel[k] * dt;
      P.y += this.vel[k + 1] * dt;
      P.z += this.vel[k + 2] * dt;
      // lower than any part of the slab (or far out): it missed, gone, no rain on the desk
      const below = -(P.x - this.centre.x) * up.x - (P.y - this.centre.y) * up.y - (P.z - this.centre.z) * up.z;
      let dead = below > floor || P.distanceTo(this.centre) > FAR;
      // flakes high above everything can not hit anything yet
      if (!dead && collide && (!fl || below > -0.3)) {
        this.V.set(this.vel[k], this.vel[k + 1], this.vel[k + 2]);
        if (collide(P, this.V, 0.002)) {
          dead = true;
          if (kind === RAIN) this.splash(P, up);
        }
      }
      if (dead) {
        const last = --this.n;
        if (i !== last) {
          this.pos.copyWithin(k, last * 3, last * 3 + 3);
          this.vel.copyWithin(k, last * 3, last * 3 + 3);
          this.flake[i] = this.flake[last];
          this.phase[i] = this.phase[last];
          this.svx.copyWithin(k, last * 3, last * 3 + 3);
        }
        continue;
      }
      this.pos[k] = P.x;
      this.pos[k + 1] = P.y;
      this.pos[k + 2] = P.z;
      i++;
    }

    // splashes: thrown up and out, then fall back; gone in a moment
    let j = 0;
    while (j < this.sn) {
      this.sage[j] += dt;
      if (this.sage[j] > 0.18) {
        const last = --this.sn;
        if (j !== last) {
          this.spos.copyWithin(j * 3, last * 3, last * 3 + 3);
          this.svel.copyWithin(j * 3, last * 3, last * 3 + 3);
          this.sage[j] = this.sage[last];
        }
        continue;
      }
      const k = j * 3;
      this.svel[k] -= up.x * 4 * dt;
      this.svel[k + 1] -= up.y * 4 * dt;
      this.svel[k + 2] -= up.z * 4 * dt;
      this.spos[k] += this.svel[k] * dt;
      this.spos[k + 1] += this.svel[k + 1] * dt;
      this.spos[k + 2] += this.svel[k + 2] * dt;
      j++;
    }
    this.write(amount);
  }

  /**
   * Where a drop released at `p` will land: it falls (along gravity, at FALL) from its height above the
   * ground while the wind there carries it sideways.
   */
  private landing(p: THREE.Vector3, up: THREE.Vector3, windAt: WindAt, out: THREE.Vector3, fall = FALL, carry = WIND_CARRY): THREE.Vector3 {
    const above = (p.x - 0) * up.x + (p.y - (this.slabTop + GROUND)) * up.y + (p.z - 0) * up.z;
    const t = Math.max(0, above) / fall;
    const w = windAt(p, this.W);
    const along = w.dot(up);
    return out.copy(p).addScaledVector(w, carry * t).addScaledVector(up, -along * carry * t - above);
  }

  /** How far below the slab's middle (along real gravity) its lowest corner is. */
  private floorDepth(up: THREE.Vector3): number {
    let m = 0;
    for (const c of this.corners) m = Math.max(m, -(c.x - this.centre.x) * up.x - (c.y - this.centre.y) * up.y - (c.z - this.centre.z) * up.z);
    return m;
  }

  private splash(at: THREE.Vector3, up: THREE.Vector3): void {
    for (let s = 0; s < 2 && this.sn < MAX_SPLASH; s++) {
      const j = this.sn++;
      this.spos.set([at.x, at.y, at.z], j * 3);
      const a = Math.random() * 6.28;
      const sx = Math.cos(a) * 0.25, sz = Math.sin(a) * 0.25;
      this.svel.set(
        [up.x * 0.5 + this.e1.x * sx + this.e2.x * sz, up.y * 0.5 + this.e1.y * sx + this.e2.y * sz, up.z * 0.5 + this.e1.z * sx + this.e2.z * sz],
        j * 3,
      );
      this.sage[j] = 0;
    }
  }

  private write(amount: number): void {
    const L = this.lines, F = this.fpos, S = this.spts;
    let m = 0, f = 0, q = 0;
    for (let i = 0; i < this.n; i++) {
      const k = i * 3, kind = this.flake[i];
      if (kind === FLAKE) {
        F[f++] = this.pos[k];
        F[f++] = this.pos[k + 1];
        F[f++] = this.pos[k + 2];
        continue;
      }
      if (kind === SLEET) {
        S[q++] = this.pos[k];
        S[q++] = this.pos[k + 1];
        S[q++] = this.pos[k + 2];
      }
      const streak = kind === SLEET ? SLEET_STREAK : STREAK;
      L[m++] = this.pos[k];
      L[m++] = this.pos[k + 1];
      L[m++] = this.pos[k + 2];
      L[m++] = this.pos[k] - this.vel[k] * streak;
      L[m++] = this.pos[k + 1] - this.vel[k + 1] * streak;
      L[m++] = this.pos[k + 2] - this.vel[k + 2] * streak;
    }
    (this.sgeo.attributes.position as THREE.BufferAttribute).needsUpdate = true;
    this.sgeo.setDrawRange(0, q / 3);
    for (let j = 0; j < this.sn; j++) {
      const k = j * 3;
      L[m++] = this.spos[k];
      L[m++] = this.spos[k + 1];
      L[m++] = this.spos[k + 2];
      L[m++] = this.spos[k] - this.svel[k] * 0.02;
      L[m++] = this.spos[k + 1] - this.svel[k + 1] * 0.02;
      L[m++] = this.spos[k + 2] - this.svel[k + 2] * 0.02;
    }
    (this.geo.attributes.position as THREE.BufferAttribute).needsUpdate = true;
    this.geo.setDrawRange(0, m / 3);
    (this.fgeo.attributes.position as THREE.BufferAttribute).needsUpdate = true;
    this.fgeo.setDrawRange(0, f / 3);
    this.mat.opacity = 0.32 + 0.25 * amount;
  }

  dispose(): void {
    this.geo.dispose();
    this.mat.dispose();
  }
}
