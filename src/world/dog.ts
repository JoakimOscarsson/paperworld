/**
 * The villagers' dog. A procedural quadruped like the villagers' bodies (body.ts): four feet planted on the
 * ground that step in a trot (diagonal pairs), shoulders and hips carried above them, legs reaching down by
 * two-bone IK, a head that looks at things and sniffs the ground, a tail that wags with its mood.
 *
 * What it does (a small utility AI, like the villagers'):
 *  - wanders and sniffs about; follows one of them when they are out; lies down by the fire when someone
 *    sits there, or on the doorstep; greets whoever comes out of the cabin; runs to someone who fell
 *  - is petted (stands still, wagging) and plays fetch (sits, chases the stick, brings it back to their
 *    feet): those are started by a villager, who claims the dog's attention (village.ts)
 *  - sleeps in its kennel at night, in the rain, or when tired; so at times nobody is out at all
 *
 * On tilted ground it crouches and spreads its feet; too steep and it loses its grip: it slides, belly
 * down, legs scrabbling, until the ground levels off.
 *
 * Everything is in slab space (the bridge surface).
 */
import * as THREE from 'three';
import { mat } from './build';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { PartBatch } from './batch';
import { HEIGHT, ik, Segment, turned } from './body';
import { BodySolids, type SolidShape } from './bodySolids';
import type { Route } from './nav';
import type { Character, CharacterEnv } from './character';
import type { Agent, Village } from './village';
import { AWAY_HOURS } from './character';

const H = HEIGHT;
const SHOULDER_H = 0.3 * H;
const HIP_H = 0.29 * H;
/** From its centre to the shoulders / hips, along its length. */
const HALF = 0.19 * H;
const UPPER = 0.16 * H;
const LOWER = 0.155 * H;
const STANCE_W = 0.06 * H;
const WALK = 0.055;
const TROT = 0.1;
const RUN = 0.16;
const TURN = 5;
const ACCEL = 0.45;
/** Loose things fall with this (as in axe.ts); the dog slides with it. */
const G = 0.44;
/** Steeper than this (degrees) it can not keep its footing. */
const SLIP_DEG = 31;

/** What kind of four-legged animal a body is: size, proportions, coat, ears, tail. */
export interface Profile {
  size: number;
  legs: number;
  length: number;
  coat: string;
  light: string;
  dark: string;
  ears: 'floppy' | 'pointy' | 'deer';
  antlers?: boolean;
  tail: number;
  bushy?: boolean;
  neck: number;
}
export const DOG: Profile = { size: 1, legs: 1, length: 1, coat: '#8b6440', light: '#d1b08a', dark: '#4e3825', ears: 'floppy', tail: 1, neck: 1 };
export const DEER: Profile = { size: 1.25, legs: 1.75, length: 1.2, coat: '#8a5a36', light: '#e9dcc4', dark: '#4a3322', ears: 'deer', tail: 0.4, neck: 1.9 };
export const FOX: Profile = { size: 0.8, legs: 0.95, length: 1.15, coat: '#c0612a', light: '#f0e6d6', dark: '#2a1e18', ears: 'pointy', tail: 1.6, bushy: true, neck: 0.9 };

/** The kennel: where to stand in front of it, a spot inside, and which way is out (unit, xz). */
export interface KennelSite {
  front: THREE.Vector3;
  inside: THREE.Vector3;
  out: THREE.Vector2;
}

export type DogActivity = 'kennel' | 'lie' | 'follow' | 'wander' | 'greet' | 'pet' | 'game' | 'chase';

const smooth = (e0: number, e1: number, x: number) => THREE.MathUtils.smoothstep(x, e0, e1);
/** Bounding through deep snow: one bound's length (s), and the share of it in the air. */
const LEAP_S = 0.55;
const AIR = 0.5;
const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));
const follow = (k: number, dt: number) => 1 - Math.exp(-k * dt);
const Y = new THREE.Vector3(0, 1, 0);
const _a = new THREE.Vector3(), _b = new THREE.Vector3(), _c = new THREE.Vector3();

interface Foot {
  pos: THREE.Vector3;
  from: THREE.Vector3;
  to: THREE.Vector3;
  t: number;
  swing: boolean;
}

/** How it holds itself: set by the controller every frame. */
export interface DogPose {
  sit: number;
  lie: number;
  crouch: number;
  sniff: number;
  widen: number;
  wag: number;
  /** -1 tucked .. 1 high */
  tail: number;
  /** legs paddling for grip */
  scrabble: number;
  /** head resting (asleep) */
  sleep: number;
  /** shaking the water off, 0..1 */
  shake: number;
  look: THREE.Vector3 | null;
}

/** The dog's body: posed from `pos`, `heading`, `vel` and `pose`. */
export class DogBody {
  readonly object = new THREE.Group();
  readonly pos = new THREE.Vector3();
  heading = 0;
  readonly vel = new THREE.Vector3();
  readonly gravityUp = new THREE.Vector3(0, 1, 0);
  readonly pose: DogPose = { sit: 0, lie: 0, crouch: 0, sniff: 0, widen: 0, wag: 0, tail: 0, scrabble: 0, sleep: 0, shake: 0, look: null };
  readonly shoulder = new THREE.Vector3();
  readonly hips = new THREE.Vector3();
  readonly head = new THREE.Vector3();
  /** Where something carried in the mouth goes, and the head's own axes. */
  readonly mouth = new THREE.Vector3();
  readonly headFwd = new THREE.Vector3(0, 0, 1);
  readonly materials: THREE.Material[];
  private antler: THREE.MeshStandardMaterial | null = null;
  private batch: PartBatch;
  /** How wet its coat is, 0..1 (wet.ts). */
  readonly wet = { value: 0 };
  private up = new THREE.Vector3(0, 1, 0);
  private feet: Foot[] = [0, 1, 2, 3].map(() => ({ pos: new THREE.Vector3(), from: new THREE.Vector3(), to: new THREE.Vector3(), t: 0, swing: false }));
  private placed = false;
  private time = 0;
  private wagPhase = 0;
  private sm = { sit: 0, lie: 0, crouch: 0, sniff: 0, sleep: 0 };
  private headDir = new THREE.Vector3(0, 0, 1);
  private parts: {
    torso: Segment; chest: THREE.Mesh; rump: THREE.Mesh; neck: Segment; head: THREE.Group;
    upper: Segment[]; lower: Segment[]; paw: THREE.Mesh[]; tail: Segment[];
  };

  /** Size (card units per "body height" unit) and proportions. */
  readonly h: number;
  readonly d: { SHOULDER_H: number; HIP_H: number; HALF: number; UPPER: number; LOWER: number; STANCE_W: number };

  constructor(private ground: (x: number, z: number) => number, readonly profile: Profile = DOG) {
    const P = profile;
    this.h = HEIGHT * P.size;
    const L = P.legs;
    this.d = { SHOULDER_H: SHOULDER_H * L, HIP_H: HIP_H * L, HALF: HALF * P.length, UPPER: UPPER * L, LOWER: LOWER * L, STANCE_W };
    const coat = mat(P.coat), light = mat(P.light), dark = mat(P.dark), nose = mat('#1d1916');
    this.materials = [coat, light, dark, nose];
    for (const m of [coat, light, dark]) Object.assign(m.userData, { porosity: 0.85, wetGloss: 0.35, wetSelf: this.wet });
    nose.userData.noWet = true;
    const seg = (len: number, r: number, m: THREE.Material, flat = 1, rEnd = r, geo?: THREE.BufferGeometry) => {
      const s = new Segment(len, r, m, flat, rEnd, geo);
      this.object.add(s.mesh);
      return s;
    };
    const ball = (r: number, m: THREE.Material, parent: THREE.Object3D = this.object) => {
      const b = new THREE.Mesh(new THREE.SphereGeometry(r, 10, 8), m);
      b.castShadow = b.receiveShadow = true;
      parent.add(b);
      return b;
    };
    // the head: built looking along +z, its pieces merged by material (one draw each): a skull with a brow,
    // a muzzle tapering to the nose, ears, eyes
    const head = new THREE.Group();
    this.object.add(head);
    const h = this.h;
    const pieces = new Map<THREE.Material, THREE.BufferGeometry[]>();
    const piece = (g: THREE.BufferGeometry, m: THREE.Material) => {
      const list = pieces.get(m) ?? [];
      pieces.set(m, list);
      const flat = g.index ? g.toNonIndexed() : g;
      flat.deleteAttribute('uv');
      list.push(flat);
    };
    piece(new THREE.SphereGeometry(0.075 * h, 10, 8).scale(0.95, 0.9, 1.05), coat);
    piece(turned([[0, -0.055 * h], [0.03 * h, -0.05 * h], [0.042 * h, -0.02 * h], [0.036 * h, 0.03 * h], [0.027 * h, 0.065 * h], [0, 0.075 * h]], 0.85, 8).rotateX(Math.PI / 2).translate(0, -0.022 * h, 0.085 * h), light);
    piece(new THREE.SphereGeometry(0.018 * h, 8, 6).translate(0, -0.012 * h, 0.155 * h), nose);
    for (const s of [-1, 1]) {
      // floppy ears hang at the sides; a fox's stand up, pointed; a deer's are big and stick out
      if (P.ears === 'floppy') piece(new THREE.SphereGeometry(0.04 * h, 8, 6).scale(0.35, 1.25, 0.8).rotateZ(s * 0.25).translate(s * 0.068 * h, -0.012 * h, -0.01 * h), dark);
      else
        piece(
          new THREE.ConeGeometry(0.03 * h, (P.ears === 'deer' ? 0.11 : 0.08) * h, 4).scale(1, 1, 0.45).rotateZ(-s * (P.ears === 'deer' ? 0.9 : 0.25)).translate(s * 0.05 * h, 0.07 * h, -0.02 * h),
          P.ears === 'deer' ? coat : dark,
        );
      if (P.antlers) {
        const ant = (this.antler ??= mat('#d8c8a8'));
        const place = new THREE.Matrix4().compose(new THREE.Vector3(s * 0.03 * h, 0.06 * h, -0.01 * h), new THREE.Quaternion().setFromEuler(new THREE.Euler(-0.3, 0, -s * 0.35)), new THREE.Vector3(1, 1, 1));
        piece(new THREE.CylinderGeometry(0.006 * h, 0.01 * h, 0.16 * h, 4).translate(0, 0.08 * h, 0).applyMatrix4(place), ant);
        piece(new THREE.CylinderGeometry(0.004 * h, 0.007 * h, 0.07 * h, 4).translate(0, 0.035 * h, 0).rotateX(0.8).translate(0, 0.08 * h, 0).applyMatrix4(place), ant);
      }
      piece(new THREE.SphereGeometry(0.011 * h, 6, 4).translate(s * 0.034 * h, 0.025 * h, 0.06 * h), nose);
    }
    for (const [m, list] of pieces) {
      const mesh = new THREE.Mesh(mergeGeometries(list)!, m);
      mesh.receiveShadow = true;
      head.add(mesh);
    }
    // the body: deep in the chest, drawn up towards the loins (hips at y−, shoulders at y+)
    const HL = this.d.HALF;
    const body = turned([[0, -HL - 0.085 * h], [0.06 * h, -HL - 0.065 * h], [0.09 * h, -HL - 0.01 * h], [0.084 * h, -HL * 0.2], [0.098 * h, HL * 0.55], [0.104 * h, HL], [0.07 * h, HL + 0.075 * h], [0, HL + 0.1 * h]], 0.86, 10);
    this.parts = {
      torso: seg(2 * HL, 0.1 * h, coat, 1, 0.1 * h, body),
      chest: ball(0.112 * h, coat),
      rump: ball(0.096 * h, coat),
      neck: seg(0.1 * h * P.neck, 0.066 * h, coat, 1, 0.05 * h),
      head,
      upper: [0, 1, 2, 3].map((i) => seg(this.d.UPPER, (i < 2 ? 0.044 : 0.054) * h, coat, 1, (i < 2 ? 0.031 : 0.034) * h)),
      lower: [0, 1, 2, 3].map(() => seg(this.d.LOWER, 0.03 * h, coat, 1, 0.021 * h)),
      paw: [0, 1, 2, 3].map(() => ball(0.031 * h, light)),
      tail: [0, 1].map((i) => seg(0.1 * h * P.tail, (i ? 0.02 : 0.03) * h * (P.bushy ? 1.9 : 1), i ? light : coat, 1, (i ? 0.009 : 0.02) * h * (P.bushy ? 1.9 : 1))),
    };
    this.parts.chest.scale.set(0.9, 1, 1);
    // all of it drawn as one (batch.ts)
    const whole = mat('#ffffff');
    Object.assign(whole.userData, { porosity: 0.85, wetGloss: 0.35, wetSelf: this.wet });
    this.batch = new PartBatch(this.object, [this.object], whole);
    this.materials.push(whole);
    // small parts cast no shadow (fewer draws in the shadow pass)
    for (const m of this.parts.paw) m.castShadow = false;
    head.traverse((o) => ((o as THREE.Mesh).castShadow = false));
    this.parts.head.children[0].castShadow = true;
  }

  get forward(): THREE.Vector3 {
    return new THREE.Vector3(Math.sin(this.heading), 0, Math.cos(this.heading));
  }
  get right(): THREE.Vector3 {
    return new THREE.Vector3(-Math.cos(this.heading), 0, Math.sin(this.heading));
  }
  /** Called when a paw comes down (a paw print). */
  onStep: ((at: THREE.Vector3, yaw: number) => void) | null = null;
  /** How deep the snow lies here (card units), if the body should mind it; and where it lands from a bound. */
  snowAt: ((x: number, z: number) => number) | null = null;
  onPlunge: ((at: THREE.Vector3, yaw: number) => void) | null = null;
  /** 0..1: bounding through deep snow instead of trotting; and how far through the bound (0..1). */
  private bound = 0;
  private leap = 0;

  place(x: number, z: number, heading: number): void {
    this.pos.set(x, this.ground(x, z), z);
    this.heading = heading;
    this.vel.set(0, 0, 0);
    this.placed = false;
  }

  /** 0 front left, 1 front right, 2 hind left, 3 hind right. */
  private stance(i: number, out: THREE.Vector3): THREE.Vector3 {
    const P = this.sm, fwd = this.forward, right = this.right;
    const front = i < 2, side = i % 2 ? 1 : -1;
    out.copy(this.pos).addScaledVector(fwd, front ? this.d.HALF * 1.05 : -this.d.HALF * 0.95);
    out.addScaledVector(right, side * this.d.STANCE_W * (1 + 0.8 * this.pose.widen));
    if (front) out.addScaledVector(fwd, 0.14 * this.h * P.lie);
    else out.addScaledVector(fwd, 0.05 * this.h * P.sit + 0.08 * this.h * P.lie).addScaledVector(right, side * 0.05 * this.h * P.lie);
    // lead into the step
    out.addScaledVector(this.vel, 0.1);
    // paddling for grip
    if (this.pose.scrabble > 0) out.addScaledVector(fwd, Math.sin(this.time * 22 + i * 1.7) * 0.06 * this.h * this.pose.scrabble);
    out.y = this.ground(out.x, out.z);
    return out;
  }

  update(dt: number): void {
    this.time += dt;
    const p = this.pose, sm = this.sm;
    for (const k of ['sit', 'lie', 'crouch', 'sniff', 'sleep'] as const) sm[k] += (p[k] - sm[k]) * follow(k === 'sniff' ? 6 : 4, dt);
    const fwd = this.forward, right = this.right;
    const speed = Math.hypot(this.vel.x, this.vel.z);
    this.pos.y = this.ground(this.pos.x, this.pos.z);
    // ── deep snow: walking would leave it wading chest-deep with its head in the snow, so it bounds: a leap
    // up and forward over the snow, legs stretched, head held high; a plunge back into it, the legs gathered
    // under it for the next (a hole the size of its body where it lands)
    const SH = this.d.SHOULDER_H;
    // (judged by the snow it is heading into: under its chest and a little ahead, not only under its middle,
    // so it starts bounding as it meets a drift rather than once it is in it to the chest)
    const depth = this.snowAt ? this.snowAt(this.pos.x, this.pos.z) : 0;
    let ahead = depth;
    if (this.snowAt && speed > 0.012) {
      const r = this.d.HALF + 0.12 * this.h;
      ahead = Math.max(depth, this.snowAt(this.pos.x + fwd.x * r, this.pos.z + fwd.z * r));
    }
    const bounding = (speed > 0.012 ? 1 : 0) * smooth(0.35 * SH, 0.55 * SH, ahead) * (1 - sm.lie) * (1 - sm.sit);
    this.bound += (bounding - this.bound) * follow(4, dt);
    const B = this.bound;
    let arc = 0;
    if (B > 0.02) {
      const was = this.leap;
      this.leap = (this.leap + dt / LEAP_S) % 1;
      if (was < AIR && this.leap >= AIR) this.onPlunge?.(this.pos, this.heading);
      arc = this.leap < AIR ? Math.sin((Math.PI * this.leap) / AIR) : 0;
    } else this.leap = 0;
    // its axis leans with gravity (it stands upright on a slope, a little into it)
    _a.copy(Y).lerp(this.gravityUp, 0.7).normalize();
    this.up.lerp(_a, follow(6, dt)).normalize();
    const U = this.up;

    // ── feet: trot in diagonal pairs (front left with hind right)
    if (!this.placed) {
      for (let i = 0; i < 4; i++) {
        const f = this.feet[i];
        this.stance(i, f.pos);
        f.swing = false;
      }
      this.placed = true;
    }
    const Ts = p.scrabble > 0 ? 0.09 : THREE.MathUtils.clamp(0.22 - speed * 0.7, 0.1, 0.22);
    const swinging = (g: number) => this.feet[g === 0 ? 0 : 1].swing || this.feet[g === 0 ? 3 : 2].swing;
    for (let g = 0; g < 2 && B < 0.5; g++) {
      const pair = g === 0 ? [0, 3] : [1, 2];
      if (swinging(g) || swinging(1 - g)) continue;
      const reach = p.scrabble > 0 ? 0.01 * this.h : speed > 0.01 ? Math.max(0.05 * this.h, speed * Ts * 0.9) : 0.06 * this.h;
      if (!pair.some((i) => this.feet[i].pos.distanceTo(this.stance(i, _b)) > reach)) continue;
      for (const i of pair) {
        const f = this.feet[i];
        f.from.copy(f.pos);
        this.stance(i, f.to).addScaledVector(this.vel, Ts * 0.5);
        f.to.y = this.ground(f.to.x, f.to.z);
        f.t = 0;
        f.swing = true;
      }
    }
    for (const f of this.feet) {
      if (!f.swing) continue;
      f.t = Math.min(1, f.t + dt / Ts);
      const e = f.t * f.t * (3 - 2 * f.t);
      f.pos.lerpVectors(f.from, f.to, e).addScaledVector(U, Math.sin(Math.PI * f.t) * 0.07 * this.h);
      if (f.t >= 1) {
        f.swing = false;
        this.onStep?.(f.pos, this.heading);
      }
    }

    // bounding: the legs reach out in the leap (front forward, hind back) and gather under it in the snow
    if (B > 0.02) {
      const airy = this.leap < AIR ? 1 : 0;
      for (let i = 0; i < 4; i++) {
        const f = this.feet[i], front = i < 2, side = i % 2 ? 1 : -1;
        if (airy) {
          // stretched out nearly level: the front pair reaching ahead, the hind pair kicked back
          _b.copy(front ? this.shoulder : this.hips).addScaledVector(fwd, (front ? 0.22 : -0.24) * this.h).addScaledVector(right, side * 0.04 * this.h).addScaledVector(this.up, (front ? -0.07 : -0.06) * this.h);
        } else this.stance(i, _b).addScaledVector(fwd, (front ? 0.02 : 0.12) * this.h);
        _c.lerpVectors(f.pos, _b, B);
        f.pos.lerp(_c, follow(16, dt));
        if (B > 0.5) f.swing = false;
      }
    }

    // ── shoulders and hips over the feet
    const bob = speed > 0.02 ? Math.abs(Math.sin(this.time * 14)) * 0.015 * this.h : 0;
    const sh = this.d.SHOULDER_H * (1 - 0.4 * sm.crouch - 0.7 * sm.lie) - bob;
    const hh = this.d.HIP_H * (1 - 0.35 * sm.crouch - 0.6 * sm.sit * (1 - sm.lie) - 0.7 * sm.lie) - bob;
    _a.copy(this.pos).addScaledVector(fwd, this.d.HALF);
    _a.y = this.ground(_a.x, _a.z);
    const S = _a.addScaledVector(U, sh);
    _b.copy(this.pos).addScaledVector(fwd, -this.d.HALF + 0.05 * this.h * sm.sit);
    _b.y = this.ground(_b.x, _b.z);
    const Hp = _b.addScaledVector(U, hh);
    if (B > 0.02) {
      // in the snow up to its chest between leaps; at the top of a leap clear of it, the front rising first.
      // Snow deeper than it is tall packs down under it: it sinks only so far below the surface, so its head
      // stays out (depth where that part of it is: a drift can be deeper at its chest than at its hips)
      const lift = (base: THREE.Vector3, h0: number, k: number) => {
        const g = this.ground(base.x, base.z), dd = this.snowAt ? this.snowAt(base.x, base.z) : depth;
        const low = g + Math.max(0.62 * h0, dd - 0.1 * h0), high = g + dd + 0.4 * h0 + 0.07 * this.h;
        base.y += (low + (high - low) * k - base.y) * B;
      };
      lift(S, sh, arc);
      lift(Hp, hh, this.leap < AIR ? Math.sin((Math.PI * Math.max(0, this.leap - 0.06)) / AIR) : 0);
    }
    if (!this.shoulder.lengthSq()) this.shoulder.copy(S), this.hips.copy(Hp);
    this.shoulder.lerp(S, follow(18, dt));
    this.hips.lerp(Hp, follow(18, dt));
    // shaking off water: the body twists quickly side to side, most at the shoulders
    if (p.shake > 0) {
      const w = Math.sin(this.time * 38) * p.shake;
      this.shoulder.addScaledVector(right, w * 0.035 * this.h);
      this.hips.addScaledVector(right, -w * 0.02 * this.h);
    }
    const back = _c.subVectors(this.shoulder, this.hips).normalize();
    this.parts.torso.set(this.hips, this.shoulder, U);
    this.parts.chest.position.copy(this.shoulder).addScaledVector(back, -0.02 * this.h).addScaledVector(U, -0.01 * this.h);
    this.parts.rump.position.copy(this.hips);
    this.parts.chest.quaternion.setFromUnitVectors(Y, U);

    // ── legs
    for (let i = 0; i < 4; i++) {
      const front = i < 2, side = i % 2 ? 1 : -1;
      const root = new THREE.Vector3().copy(front ? this.shoulder : this.hips).addScaledVector(right, side * 0.05 * this.h).addScaledVector(U, -0.045 * this.h);
      const end = new THREE.Vector3(), mid = new THREE.Vector3();
      const foot = this.feet[i].pos;
      const target = _b.copy(foot).addScaledVector(U, 0.022 * this.h);
      // elbows point back, knees forward (folded up under it when it sits or lies)
      const pole = new THREE.Vector3().copy(fwd).multiplyScalar(front ? -1 : 1).addScaledVector(U, front ? 0 : 0.2);
      ik(root, target, this.d.UPPER, this.d.LOWER, pole, mid, end);
      this.parts.upper[i].set(root, mid);
      this.parts.lower[i].set(mid, end);
      this.parts.paw[i].position.copy(end).addScaledVector(fwd, 0.012 * this.h);
    }

    // ── neck and head: looking at something, nose to the ground, or resting on its paws
    const neckBase = new THREE.Vector3().copy(this.shoulder).addScaledVector(back, 0.04 * this.h).addScaledVector(U, 0.04 * this.h);
    // (bounding through snow, the head is held high, out of it)
    const want = new THREE.Vector3().copy(back).multiplyScalar(0.5 - 0.35 * this.bound).addScaledVector(U, 0.85 + 1.1 * this.bound);
    if (p.look) {
      const to = _a.subVectors(p.look, neckBase);
      // it can not look behind itself
      if (to.dot(fwd) > -0.2 * to.length()) want.copy(to.normalize()).addScaledVector(U, 0.5);
    }
    want.normalize();
    // nose down to the ground ahead
    const groundAhead = _a.copy(this.pos).addScaledVector(fwd, this.d.HALF + 0.2 * this.h);
    groundAhead.y = this.ground(groundAhead.x, groundAhead.z) + 0.05 * this.h;
    const toGround = _b.subVectors(groundAhead, neckBase).normalize();
    want.lerp(toGround, Math.max(sm.sniff, sm.sleep * 0.8)).normalize();
    this.headDir.lerp(want, follow(8, dt)).normalize();
    const headAt = new THREE.Vector3().copy(neckBase).addScaledVector(this.headDir, 0.12 * this.h * this.profile.neck * (1 - 0.3 * sm.sleep));
    this.head.copy(headAt);
    this.parts.neck.set(neckBase, headAt);
    // the face looks along the head direction, levelled out a little
    // the face looks ahead, level (the neck carries the head up)
    const face = _a.copy(back).addScaledVector(U, -0.1).lerp(this.headDir, 0.15).normalize();
    if (p.look) face.lerp(_b.subVectors(p.look, headAt).normalize(), 0.6).normalize();
    if (sm.sniff > 0.3) face.lerp(_b.subVectors(groundAhead, headAt).normalize(), sm.sniff).normalize();
    const hx = _b.crossVectors(U, face).normalize(), hy = _c.crossVectors(face, hx).normalize();
    this.parts.head.position.copy(headAt);
    this.parts.head.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(hx, hy, face));
    this.headFwd.copy(face);
    this.mouth.copy(headAt).addScaledVector(face, 0.13 * this.h).addScaledVector(hy, -0.035 * this.h);

    // ── tail: up with its mood, wagging
    this.wagPhase += dt * (6 + 10 * p.wag);
    const tailRoot = _a.copy(this.hips).addScaledVector(back, -0.07 * this.h).addScaledVector(U, 0.03 * this.h);
    const lift = 0.5 + 0.7 * p.tail;
    const yaw = Math.sin(this.wagPhase) * (0.15 + 0.7 * p.wag);
    const dir1 = new THREE.Vector3().copy(back).multiplyScalar(-Math.cos(lift)).addScaledVector(U, Math.sin(lift)).addScaledVector(right, yaw * 0.6).normalize();
    const t1 = new THREE.Vector3().copy(tailRoot).addScaledVector(dir1, 0.1 * this.h * this.profile.tail);
    const dir2 = dir1.clone().addScaledVector(U, 0.3).addScaledVector(right, yaw * 0.5).normalize();
    const t2 = new THREE.Vector3().copy(t1).addScaledVector(dir2, 0.09 * this.h * this.profile.tail);
    this.parts.tail[0].set(tailRoot.clone(), t1);
    this.parts.tail[1].set(t1, t2);
    this.batch.update();
  }
}

interface Task {
  kind: DogActivity;
  goal: THREE.Vector3 | null;
  t: number;
  /** moving towards goal */
  going: boolean;
  /** whom (following, greeting) */
  who?: Character;
  /** for the kennel: in / coming out */
  step?: 'to' | 'in' | 'out';
}

export interface DogState {
  indoors: boolean;
  x: number;
  z: number;
  heading: number;
  needs: Record<string, number>;
  /** Off the card since this hour of the world's time (see AWAY_HOURS, character.ts). */
  away?: number;
}

export class Dog implements Agent {
  readonly name = 'dog';
  readonly body: DogBody;
  readonly solids = new BodySolids();
  readonly radius = 0.012;
  /** 0..1 */
  readonly needs = { tired: 0.15, play: 0.6, company: 0.5 };
  task: Task | null = null;
  indoors = false;
  /** Sliding down a steep slope, out of control. */
  sliding = false;
  /** In the fetch game: could not get to the stick. */
  gaveUp = false;
  scores: Partial<Record<DogActivity, number>> = {};
  private route: Route | null = null;
  private lengths: number[] = [];
  private along = 0;
  private speed = 0;
  private think = 0;
  private clock = 0;
  private standAt: (x: number, z: number) => number = () => 0;
  private ready = false;
  private tilt = 0;
  private slideStill = 0;
  private tmp = new THREE.Vector3();
  private carrot = new THREE.Vector3();
  /** The fetch game: coming to sit, chasing, bringing it back. */
  private game: 'come' | 'chase' | 'carry' = 'come';
  private chaseAt = new THREE.Vector3();
  private chaseFor = 0;
  private seenOut = new Map<Character, boolean>();
  private greetFor: Character | null = null;
  private greetUntil = 0;

  constructor(private village: Village) {
    this.body = new DogBody((x, z) => this.standAt(x, z));
    this.body.snowAt = (x, z) => this.village.snow?.depthAt(x, z) ?? 0;
    this.object.add(this.body.object);
    this.object.visible = false;
  }

  readonly object = new THREE.Group();

  get pos(): THREE.Vector3 {
    return this.body.pos;
  }
  get right(): THREE.Vector3 {
    return this.body.right;
  }
  get head(): THREE.Vector3 {
    return this.body.head;
  }
  get playful(): number {
    return this.needs.play;
  }
  get pushable(): boolean {
    return !this.indoors && !this.sliding && this.task?.kind !== 'pet';
  }
  nudge(d: THREE.Vector3): void {
    this.move(d);
  }
  shape(): SolidShape | null {
    if (this.indoors || !this.object.visible) return null;
    const p = this.pos, y = p.y;
    return { kind: 'box', x: p.x, z: p.z, hx: 0.08 * H, hz: 0.32 * H, rot: this.body.heading, y0: y + 0.12 * H, y1: y + 0.45 * H * (1 - 0.6 * this.body.pose.lie) };
  }

  /** A point on its back, from the hips (0) to the shoulders (1), for a hand to stroke. */
  backPoint(u: number, out = new THREE.Vector3()): THREE.Vector3 {
    return out.lerpVectors(this.body.hips, this.body.shoulder, u).addScaledVector(Y, 0.085 * H);
  }

  /** Free to be petted or played with. */
  available(): boolean {
    if (this.indoors || this.sliding || !this.object.visible) return false;
    const k = this.task?.kind;
    return !k || k === 'wander' || k === 'follow' || k === 'lie';
  }

  /** Sitting in front of `who`, waiting for the throw. */
  readyFor(who: Character): boolean {
    return this.task?.kind === 'game' && this.task.who === who && this.game === 'come' && !this.task.going && this.body.pose.sit > 0.5;
  }

  layout(stand: (x: number, z: number) => number, solids: SolidShape[]): void {
    this.standAt = stand;
    this.solids.ground = stand;
    this.solids.shapes = solids;
    this.ready = true;
    // it starts out in the kennel
    this.indoors = true;
    this.task = { kind: 'kennel', goal: null, t: 0, going: false, step: 'in' };
    this.route = null;
    this.sliding = false;
  }

  /** Back in the kennel (after a long time unseen). */
  goHome(): void {
    this.away = null;
    this.indoors = true;
    this.task = { kind: 'kennel', goal: null, t: 0, going: false, step: 'in' };
    this.route = null;
    this.sliding = false;
  }

  /** What to keep of it across a reload or a new layout. */
  saveState(): DogState {
    if (this.away) return { indoors: false, ...this.away, needs: { ...this.needs } };
    return { indoors: this.indoors, x: this.body.pos.x, z: this.body.pos.z, heading: this.body.heading, needs: { ...this.needs } };
  }

  /** Off the card (as the people, character.ts): where it was (slab coordinates) and since when (world hours). */
  away: { x: number; z: number; heading: number; away: number } | null = null;

  /** Puts it back as saved (after `layout`): in the kennel, or where it was, about to choose what next. */
  loadState(s: DogState): void {
    Object.assign(this.needs, s.needs);
    this.route = null;
    this.sliding = false;
    // off the slab now (a smaller card): out there, unseen, until a card shows the place again; nowhere free
    // near: back in the kennel
    const W = this.village.width;
    const inside = Math.abs(s.x) < W / 2 - 0.02 && s.z > 0.02 && s.z < this.village.depth - 0.02;
    this.away = null;
    if (!s.indoors && !inside) {
      this.away = { x: s.x, z: s.z, heading: s.heading, away: s.away ?? -1 };
      this.indoors = true;
      this.task = { kind: 'kennel', goal: null, t: 0, going: false, step: 'in' };
      return;
    }
    const at = s.indoors ? null : this.village.nav.nearestFree(s.x, s.z, 0.03);
    if (!at) {
      this.indoors = true;
      this.task = { kind: 'kennel', goal: null, t: 0, going: false, step: 'in' };
      return;
    }
    this.indoors = false;
    this.task = null;
    this.body.place(at[0], at[1], s.heading);
    this.think = 0;
  }

  update(dt: number, env: CharacterEnv, active: boolean): void {
    const K = this.village.kennel;
    if (!this.ready || !K) return;
    this.clock += dt;
    if (!active) {
      // folded away: it waits as it was until the world opens again
      this.object.visible = false;
      return;
    }
    if (this.away) {
      // off the card: out of sight where it was, until a card shows the place again or a day has gone by
      this.object.visible = false;
      const now = this.village.world.worldHours, A = this.away;
      if (A.away < 0 || now < A.away) A.away = now;
      if (now - A.away > AWAY_HOURS) this.goHome();
      return;
    }
    const b = this.body, p = b.pose;
    b.gravityUp.copy(env.up ?? Y).normalize();
    this.tilt = THREE.MathUtils.radToDeg(Math.acos(THREE.MathUtils.clamp(b.gravityUp.y, -1, 1)));
    this.growNeeds(dt);
    this.watchDoor();
    Object.assign(p, { sit: 0, lie: 0, crouch: 0, sniff: 0, widen: 0, scrabble: 0, sleep: 0, shake: 0, look: null });
    this.soak(dt, env);
    p.wag = 0.15;
    p.tail = 0.1;

    if (!this.indoors && (this.sliding || this.tilt > SLIP_DEG + (this.task?.kind === 'lie' ? 6 : 0))) this.slide(dt);
    else {
      this.think -= dt;
      if (this.think <= 0) {
        this.think = 0.5;
        this.decide(env);
      }
      if (this.task) this.run(this.task, dt, env);
      else this.brake(dt);
      // tilted ground: low and wide, slower
      if (!this.indoors) {
        p.crouch = Math.max(p.crouch, smooth(8, 26, this.tilt));
        p.widen = smooth(5, 20, this.tilt);
        if (this.tilt > 12) p.tail = Math.min(p.tail, -0.3);
      }
    }
    this.object.visible = !this.indoors;
    if (!this.indoors) b.update(dt);
    this.poseStick();
  }

  private shaking = 0;
  /** Wet in the rain; dries in the kennel and slowly outside; out of the rain it shakes itself off. */
  private soak(dt: number, env: CharacterEnv): void {
    const wet = this.body.wet;
    if (!this.indoors && env.rain > 0.02) wet.value = Math.min(1, wet.value + env.rain * 0.09 * dt);
    else wet.value = Math.max(0, wet.value - (this.indoors ? 1 / 120 : 1 / 400) * dt);
    if (this.shaking > 0) {
      this.shaking -= dt;
      const k = Math.sin(Math.PI * Math.min(1, Math.max(0, 1.1 - this.shaking) / 1.1));
      this.body.pose.shake = k;
      wet.value = Math.max(0, wet.value - 0.4 * dt);
      if (this.shaking <= 0) this.shaking = 0;
    } else if (!this.indoors && !this.sliding && env.rain < 0.05 && wet.value > 0.3 && this.speed < 0.02 && Math.random() < dt * 0.5) this.shaking = 1.1;
  }

  private growNeeds(dt: number): void {
    const n = this.needs, k = this.task?.kind;
    n.tired = THREE.MathUtils.clamp(n.tired + (this.indoors || k === 'lie' ? -0.008 : 0.003 + 0.004 * (this.speed / RUN)) * dt, 0, 1);
    n.play = THREE.MathUtils.clamp(n.play + (k === 'game' ? -0.02 : 0.004) * dt, 0, 1);
    n.company = THREE.MathUtils.clamp(n.company + (k === 'follow' || k === 'pet' || k === 'game' ? -0.02 : 0.006) * dt, 0, 1);
  }

  /** Someone just came out of the cabin: it goes to say hello. */
  private watchDoor(): void {
    for (const c of this.village.people) {
      const out = !c.indoors && !c.exit;
      if (out && this.seenOut.get(c) === false) {
        this.greetFor = c;
        this.greetUntil = this.clock + 6;
      }
      this.seenOut.set(c, out);
    }
  }

  private decide(env: CharacterEnv): void {
    const V = this.village;
    const holder = V.holder('dog') as Character | undefined;
    const cur = this.task;
    // a villager wants it: petting, or a game of fetch
    if (holder && !this.indoors) {
      const kind = holder.activity?.kind === 'play' ? 'game' : 'pet';
      if (cur?.kind !== kind || cur.who !== holder) {
        this.task = { kind, goal: null, t: 0, going: false, who: holder };
        this.game = 'come';
        this.gaveUp = false;
        this.route = null;
      }
      return;
    }
    if (cur && (cur.kind === 'pet' || cur.kind === 'game')) this.task = null;
    if (this.task?.kind === 'kennel' && (this.task.step === 'to' || (this.task.step === 'out' && !this.indoors && this.task.going))) return;
    const n = this.needs;
    const out = V.people.filter((c) => !c.indoors && !c.exit);
    const down = V.people.find((c) => c.tumble && !c.indoors);
    const seated = V.people.find((c) => c.activity?.kind === 'fire' && c.activity.phase === 'act');
    const s: Record<DogActivity, number> = {
      // it keeps their hours: to the kennel once they are all asleep
      kennel: (V.event('storm') ? 2.5 : 0) + 2 * (1 - V.anyoneAwake) + (env.rain > 0.35 ? 1.3 + env.rain : 0) + 1.3 * n.tired * n.tired + (out.length === 0 ? 0.7 : 0),
      lie: 0.6 * n.tired + (seated ? 0.45 : 0),
      follow: out.length ? 0.25 + 0.7 * n.company : 0,
      wander: 0.35 + 0.2 * n.play,
      greet: down || (this.greetFor && this.clock < this.greetUntil) ? 1.6 : 0,
      // a deer or a fox about: after it!
      chase: V.wild().some((w) => w.pos.distanceTo(this.body.pos) < 0.5) ? 1.8 : 0,
      pet: 0,
      game: 0,
    };
    this.scores = s;
    let best: DogActivity = 'wander';
    for (const k of Object.keys(s) as DogActivity[]) if (s[k] > s[best]) best = k;
    if (cur && cur.kind === best) {
      // following: keep to whoever it follows while they are out
      if (best === 'greet' && down && cur.who !== down) this.startTask('greet', down);
      return;
    }
    const curScore = cur ? s[cur.kind] + 0.25 : -1;
    if (cur && s[best] < curScore) return;
    this.startTask(best, best === 'greet' ? down ?? this.greetFor ?? undefined : undefined);
  }

  private startTask(kind: DogActivity, who?: Character): void {
    const K = this.village.kennel!, b = this.body;
    // out of the kennel first
    if (this.indoors && kind !== 'kennel' && this.village.keepIn) return;
    if (this.indoors && kind !== 'kennel') {
      this.indoors = false;
      b.place(K.inside.x, K.inside.z, Math.atan2(K.out.x, K.out.y));
      this.task = { kind: 'kennel', goal: K.front.clone(), t: 0, going: true, step: 'out' };
      this.nextAfterOut = kind;
      return;
    }
    if (this.indoors) return;
    const out = this.village.people.filter((c) => !c.indoors && !c.exit);
    switch (kind) {
      case 'kennel':
        this.task = { kind, goal: K.front.clone(), t: 0, going: this.routeTo(K.front), step: 'to' };
        if (!this.task.going) this.task = null;
        return;
      case 'follow': {
        const c = who ?? out[Math.floor(Math.random() * out.length)];
        this.task = { kind, goal: null, t: 0, going: false, who: c };
        return;
      }
      case 'chase':
        this.task = { kind, goal: null, t: 0, going: false };
        return;
      case 'greet':
        this.task = { kind, goal: null, t: 0, going: false, who: who ?? this.greetFor ?? undefined };
        this.greetFor = null;
        return;
      case 'lie': {
        const spot = this.lieSpot();
        if (!spot) return;
        this.task = { kind, goal: spot, t: 0, going: this.routeTo(spot) };
        return;
      }
      default: {
        const spot = this.wanderSpot();
        if (!spot) return;
        this.task = { kind: 'wander', goal: spot, t: 0, going: this.routeTo(spot) };
      }
    }
  }
  private nextAfterOut: DogActivity | null = null;

  /** By the fire beside whoever sits there, else on the doorstep. */
  private lieSpot(): THREE.Vector3 | null {
    const S = this.village.sites!, nav = this.village.nav;
    const seated = this.village.people.find((c) => c.activity?.kind === 'fire' && c.activity.seat);
    let at: THREE.Vector3;
    if (seated) {
      const seat = seated.activity!.seat!;
      const side = new THREE.Vector3().subVectors(S.fire, seat).setY(0).normalize();
      at = seat.clone().lerp(S.fire, 0.5).addScaledVector(new THREE.Vector3(side.z, 0, -side.x), 0.045);
    } else at = new THREE.Vector3(S.door.x + S.doorOut.x * 0.05 + S.doorOut.y * 0.05, 0, S.door.z + S.doorOut.y * 0.05 - S.doorOut.x * 0.05);
    const f = nav.nearestFree(at.x, at.z, 0.08);
    return f ? new THREE.Vector3(f[0], 0, f[1]) : null;
  }

  private wanderSpot(): THREE.Vector3 | null {
    const nav = this.village.nav, W = this.village.width, b = this.body.pos;
    for (let k = 0; k < 40; k++) {
      const x = b.x + (Math.random() - 0.5) * 0.5, z = b.z + (Math.random() - 0.5) * 0.4;
      if (Math.abs(x) > W / 2 - 0.04 || z < 0.04 || z > this.village.depth - 0.04) continue;
      if (Math.hypot(x - b.x, z - b.z) < 0.06 || !nav.free(x, z) || nav.costAt(x, z) > 1.6) continue;
      return new THREE.Vector3(x, 0, z);
    }
    return null;
  }

  private run(T: Task, dt: number, env: CharacterEnv): void {
    const b = this.body, p = b.pose, K = this.village.kennel!;
    T.t += dt;
    void env;
    switch (T.kind) {
      case 'kennel': {
        if (T.step === 'out') {
          // out through the opening, then on to what it meant to do
          if (this.walkStraight(K.front, dt, WALK)) {
            const next = this.nextAfterOut ?? 'wander';
            this.nextAfterOut = null;
            this.task = null;
            this.startTask(next);
          }
          p.tail = 0.4;
          break;
        }
        if (T.step === 'to') {
          if (this.travel(dt, TROT * 0.8)) T.step = 'in';
          break;
        }
        // in through the opening; gone once inside
        if (!this.indoors && this.walkStraight(K.inside, dt, WALK * 0.7)) {
          this.indoors = true;
          this.speed = 0;
          b.vel.set(0, 0, 0);
        }
        break;
      }
      case 'wander': {
        if (T.going) {
          T.going = !this.travel(dt, T.t > 4 && this.needs.play > 0.6 ? TROT : WALK);
          p.sniff = 0.25 * (0.5 + 0.5 * Math.sin(T.t * 0.7));
          if (!T.going) T.t = 0;
        } else {
          this.brake(dt);
          // nose to the ground, now and then sit up and look about
          const sitUp = T.t > 3 && Math.sin(T.t * 0.4) > 0.6;
          p.sniff = sitUp ? 0 : 1;
          p.sit = sitUp ? 1 : 0;
          if (sitUp) p.look = this.tmp.copy(b.pos).add(new THREE.Vector3(Math.sin(T.t * 0.5), 0.05, Math.cos(T.t * 0.3)));
          p.wag = 0.3;
          if (T.t > 6 + Math.random() * 4) this.task = null;
        }
        break;
      }
      case 'follow': {
        const c = T.who;
        if (!c || c.indoors || c.exit) {
          this.task = null;
          break;
        }
        const d = Math.hypot(c.body.pos.x - b.pos.x, c.body.pos.z - b.pos.z);
        p.look = c.body.head;
        p.wag = 0.5;
        p.tail = 0.4;
        if (d > 0.09 || (T.going && d > 0.05)) {
          // keep up: re-plan now and then (they move)
          if (!T.going || T.t > 1) {
            T.t = 0;
            const at = this.besidePoint(c, 0.045);
            T.going = this.routeTo(at);
          }
          if (T.going) T.going = !this.travel(dt, d > 0.2 ? RUN : d > 0.12 ? TROT : WALK);
        } else {
          T.going = false;
          this.brake(dt);
          this.turnTo(c.body.pos, dt);
          // they stay put: sit, then lie down
          const still = Math.hypot(c.body.vel.x, c.body.vel.z) < 0.005;
          T.goal = T.goal ?? new THREE.Vector3();
          if (still) T.goal.x += dt;
          else T.goal.x = 0;
          p.sit = T.goal.x > 1.5 ? 1 : 0;
          p.lie = T.goal.x > 8 ? 1 : 0;
          if (this.needs.company < 0.08 && T.t > 4) this.task = null;
        }
        break;
      }
      case 'lie': {
        if (T.going) {
          T.going = !this.travel(dt, WALK);
          if (!T.going) T.t = 0;
          break;
        }
        this.brake(dt);
        // turn round once and lie down; doze off when tired
        p.lie = T.t > 0.6 ? 1 : 0;
        p.sleep = p.lie && this.needs.tired > 0.3 ? smooth(4, 7, T.t) : 0;
        p.wag = 0.05;
        p.tail = -0.2;
        if (!p.sleep) p.look = this.tmp.copy(b.pos).add(new THREE.Vector3(Math.sin(T.t * 0.25) * 0.3, 0.03, 0.3));
        if (this.needs.tired < 0.05 && T.t > 10) this.task = null;
        break;
      }
      case 'greet': {
        const c = T.who;
        if (!c || c.indoors || T.t > 9) {
          this.task = null;
          break;
        }
        const at = c.tumble ? c.body.pelvis : c.body.pos;
        const d = Math.hypot(at.x - b.pos.x, at.z - b.pos.z);
        p.wag = 1;
        p.tail = 0.9;
        p.look = c.tumble ? c.body.head : c.body.head;
        if (d > 0.05) {
          if (!T.going || T.t % 1 < dt) T.going = this.routeTo(this.besidePoint(c, 0.035));
          if (T.going) T.going = !this.travel(dt, RUN);
        } else {
          this.brake(dt);
          this.turnTo(at, dt);
          // nose to the fallen one; a little bounce for the one who came out
          p.sniff = c.tumble ? 0.7 : 0;
          p.crouch = c.tumble ? 0 : 0.25 * Math.max(0, Math.sin(T.t * 9));
          if (!c.tumble && T.t > 4) this.task = null;
        }
        if (!c.tumble && T.t > 2.5 && d < 0.06) this.task = null;
        break;
      }
      case 'chase': {
        // after the nearest wild animal, until it is gone
        const prey = this.village.wild().sort((a, b) => a.pos.distanceTo(this.body.pos) - b.pos.distanceTo(this.body.pos))[0];
        if (!prey || T.t > 15) {
          this.task = null;
          break;
        }
        p.wag = 0.6;
        p.tail = 1;
        p.look = prey.pos;
        if (!T.going || T.t % 0.7 < dt) T.going = this.routeTo(prey.pos);
        if (T.going) T.going = !this.travel(dt, RUN);
        else this.brake(dt);
        break;
      }
      case 'pet': {
        this.brake(dt);
        const c = T.who!;
        p.look = c.body.head;
        p.wag = 1;
        p.tail = 0.7;
        p.sit = 0;
        break;
      }
      case 'game':
        this.fetchGame(T, dt);
        break;
    }
  }

  /** Fetch: sit in front of the thrower, chase the stick when it flies, bring it back to their feet. */
  private fetchGame(T: Task, dt: number): void {
    const c = T.who!, st = this.village.stick, b = this.body, p = b.pose;
    p.wag = 0.8;
    p.tail = 0.8;
    if (st.state === 'block' || st.state === 'house' || st.state === 'gone') {
      if (this.game !== 'come') this.gaveUp = true;
      this.game = 'come';
    }
    if (this.game === 'come') {
      if (st.state === 'loose' && this.village.stickThrown && !this.gaveUp && T.t > 0.3) {
        // thrown! after it
        this.game = 'chase';
        this.chaseFor = 0;
        T.t = 0;
        this.chaseAt.copy(st.middle);
        T.going = this.routeTo(this.chaseAt);
        if (!T.going) this.gaveUp = true;
        return;
      }
      const at = this.besidePoint(c, 0.05, true);
      const d = Math.hypot(at.x - b.pos.x, at.z - b.pos.z);
      if (d > 0.012) {
        if (!T.going || T.t > 1) {
          T.t = 0;
          T.going = this.routeTo(at);
        }
        if (T.going) T.going = !this.travel(dt, TROT);
        else this.brake(dt);
      } else {
        T.going = false;
        this.brake(dt);
        this.turnTo(c.body.pos, dt);
        p.sit = 1;
        p.look = st.state === 'held' && st.holder === c ? st.object.position : c.body.head;
      }
      return;
    }
    if (this.game === 'chase') {
      p.look = st.middle;
      // somewhere it can not get at after all
      this.chaseFor += dt;
      if (this.chaseFor > 12) {
        this.gaveUp = true;
        this.game = 'come';
        return;
      }
      if (st.state !== 'loose') {
        this.game = 'come';
        return;
      }
      // where to stand with its mouth over the stick
      const to = _a.subVectors(st.middle, b.pos).setY(0);
      const dist = to.length();
      to.divideScalar(dist || 1);
      const stand = this.tmp.copy(st.middle).addScaledVector(to, -(HALF + 0.2 * H));
      const free = this.village.nav.nearestFree(stand.x, stand.z, 0.05);
      if (free) stand.set(free[0], 0, free[1]);
      const off = Math.hypot(stand.x - b.pos.x, stand.z - b.pos.z);
      if (off > 0.01 && dist > HALF + 0.12 * H) {
        // it moved (still flying, or sliding): head for where it is now
        if (!T.going || st.middle.distanceTo(this.chaseAt) > 0.02 || T.t > 1) {
          T.t = 0;
          this.chaseAt.copy(st.middle);
          T.going = this.routeTo(stand);
          if (!T.going) {
            this.gaveUp = true;
            this.game = 'come';
            return;
          }
        }
        T.going = !this.travel(dt, RUN);
        return;
      }
      this.brake(dt);
      const facing = this.turnTo(st.middle, dt);
      p.sniff = 1;
      const m = this.mouthGround();
      if (facing && st.still && Math.hypot(st.middle.x - m.x, st.middle.z - m.z) < 0.03) {
        T.going = false;
        T.goal = T.goal ?? new THREE.Vector3();
        T.goal.y += dt;
        // a moment to get hold of it
        if (T.goal.y > 0.35) {
          st.state = 'held';
          st.holder = this;
          this.village.stickThrown = false;
          this.game = 'carry';
          T.t = 0;
          T.goal.y = 0;
        }
      }
      return;
    }
    // carry it back and drop it at their feet
    const at = this.besidePoint(c, 0.04, true);
    const d = Math.hypot(at.x - b.pos.x, at.z - b.pos.z);
    p.tail = 1;
    p.look = c.body.head;
    if (d > 0.012) {
      if (!T.going || T.t > 1) {
        T.t = 0;
        T.going = this.routeTo(at);
      }
      if (T.going) T.going = !this.travel(dt, TROT);
      else this.brake(dt);
    } else {
      this.brake(dt);
      if (this.turnTo(c.body.pos, dt) || T.t > 2) {
        if (st.holder === this) st.drop(this.tmp.copy(b.forward).multiplyScalar(0.03));
        this.game = 'come';
        T.t = 0;
      }
    }
  }

  /** The ground under its mouth. */
  private mouthGround(): THREE.Vector3 {
    return this.tmp.copy(this.body.pos).addScaledVector(this.body.forward, HALF + 0.22 * H);
  }

  /** In front of (or beside) a villager, `dist` away, on walkable ground. */
  private besidePoint(c: Character, dist: number, front = false): THREE.Vector3 {
    const nav = this.village.nav, b = c.body;
    const dirs = front ? [b.forward, b.right, b.right.negate()] : [this.tmp.subVectors(this.body.pos, b.pos).setY(0).normalize(), b.right, b.right.negate(), b.forward];
    for (const d of dirs) {
      if (!Number.isFinite(d.x) || d.lengthSq() < 0.5) continue;
      const x = b.pos.x + d.x * dist, z = b.pos.z + d.z * dist;
      if (nav.free(x, z)) return new THREE.Vector3(x, 0, z);
    }
    const f = nav.nearestFree(b.pos.x, b.pos.z, 0.08);
    return f ? new THREE.Vector3(f[0], 0, f[1]) : b.pos.clone();
  }

  /** The stick in its mouth, crosswise. */
  private poseStick(): void {
    const st = this.village.stick, b = this.body;
    if (st.state !== 'held' || st.holder !== this) return;
    const side = this.tmp.crossVectors(Y, b.headFwd).normalize();
    st.place(_a.copy(b.mouth).addScaledVector(side, -st.len * 0.45), side, Y);
    st.object.visible = !this.indoors;
  }

  /**
   * Too steep: its feet lose their grip and it slides, belly low, legs scrabbling, facing uphill; it pushes
   * off whatever it slides into and stops at the slab's edge. Back on its feet once it is level enough.
   */
  private slide(dt: number): void {
    const b = this.body, p = b.pose, up = b.gravityUp;
    if (!this.sliding) {
      this.sliding = true;
      this.slideStill = 0;
      this.route = null;
      this.task = null;
      b.vel.multiplyScalar(0.5);
      // a stick in its mouth is dropped
      const st = this.village.stick;
      if (st.holder === this) st.drop(this.tmp.copy(b.vel));
    }
    const gx = -up.x * G, gz = -up.z * G, press = Math.max(0.05, up.y) * G;
    const v = b.vel;
    v.x += gx * dt;
    v.z += gz * dt;
    v.y = 0;
    const sp = Math.hypot(v.x, v.z);
    const fr = 0.4 * press * dt;
    if (sp <= fr && Math.hypot(gx, gz) < 0.62 * press) v.set(0, 0, 0);
    else if (sp > 0) v.multiplyScalar(Math.max(0, 1 - fr / sp));
    b.pos.x += v.x * dt;
    b.pos.z += v.z * dt;
    // off whatever it slides into
    const c = this.tmp.set(b.pos.x, this.standAt(b.pos.x, b.pos.z) + 0.2 * H, b.pos.z);
    this.solids.focus(c.x, c.z);
    const n = _c.set(0, 0, 0);
    const moved = this.solids.push(c, 0.17 * H, n);
    if (moved > 0) {
      b.pos.x = c.x;
      b.pos.z = c.z;
      const vn = v.x * n.x + v.z * n.z;
      if (vn < 0) (v.x -= vn * n.x), (v.z -= vn * n.z);
    }
    // the slab's edge: it clings on there
    const W = this.village.width / 2 - 0.012;
    if (Math.abs(b.pos.x) > W) (b.pos.x = Math.sign(b.pos.x) * W), (v.x = 0);
    if (b.pos.z < 0.012) (b.pos.z = 0.012), (v.z = 0);
    if (b.pos.z > this.village.depth - 0.012) (b.pos.z = this.village.depth - 0.012), (v.z = 0);
    // face uphill, trying to climb
    const uphill = Math.atan2(up.x, up.z);
    if (Math.hypot(up.x, up.z) > 0.05) b.heading = wrap(b.heading + THREE.MathUtils.clamp(wrap(uphill - b.heading), -3 * dt, 3 * dt));
    const fast = smooth(0.005, 0.04, Math.hypot(v.x, v.z));
    p.crouch = 1;
    p.lie = 0.5 + 0.5 * fast;
    p.scrabble = Math.max(0.3, fast);
    p.widen = 1;
    p.tail = -0.8;
    p.wag = 0;
    p.look = this.tmp.copy(b.pos).add(new THREE.Vector3(up.x, 0.1, up.z));
    this.speed = 0;
    // level enough and still a while: up again, back on walkable ground
    if (this.tilt < 22 && Math.hypot(v.x, v.z) < 0.01) this.slideStill += dt;
    else this.slideStill = 0;
    if (this.slideStill > 0.6) {
      this.sliding = false;
      v.set(0, 0, 0);
      const f = this.village.nav.nearestFree(b.pos.x, b.pos.z, 0.1);
      if (f) (b.pos.x = f[0]), (b.pos.z = f[1]);
      this.think = 0.3;
    }
  }

  // ── walking (as the villagers do, character.ts)

  private routeTo(to: THREE.Vector3): boolean {
    const b = this.body;
    const r = this.village.nav.findPath(b.pos.x, b.pos.z, to.x, to.z);
    if (!r) return false;
    this.route = r;
    this.along = 0;
    const P = r.path;
    this.lengths = [0];
    for (let k = 2; k < P.length; k += 2) this.lengths.push(this.lengths[this.lengths.length - 1] + Math.hypot(P[k] - P[k - 2], P[k + 1] - P[k - 1]));
    return true;
  }

  private pointAt(s: number, out: THREE.Vector3): THREE.Vector3 {
    const P = this.route!.path, L = this.lengths;
    if (s >= L[L.length - 1]) return out.set(P[P.length - 2], 0, P[P.length - 1]);
    let i = 0;
    while (i < L.length - 2 && L[i + 1] < s) i++;
    const f = (s - L[i]) / Math.max(1e-9, L[i + 1] - L[i]);
    return out.set(P[2 * i] + (P[2 * i + 2] - P[2 * i]) * f, 0, P[2 * i + 1] + (P[2 * i + 3] - P[2 * i + 1]) * f);
  }

  /** Follows the route; true once at its end. */
  private travel(dt: number, max: number): boolean {
    const b = this.body, r = this.route;
    if (!r) return true;
    const P = r.path, L = this.lengths;
    let best = this.along, bd = Infinity;
    for (let i = 0; i < L.length - 1; i++) {
      if (L[i + 1] < this.along - 0.01) continue;
      const ax = P[2 * i], az = P[2 * i + 1], dx = P[2 * i + 2] - ax, dz = P[2 * i + 3] - az;
      const len2 = dx * dx + dz * dz || 1e-9;
      const f = THREE.MathUtils.clamp(((b.pos.x - ax) * dx + (b.pos.z - az) * dz) / len2, 0, 1);
      const d = Math.hypot(ax + dx * f - b.pos.x, az + dz * f - b.pos.z);
      if (d < bd - 1e-6) (bd = d), (best = L[i] + f * Math.sqrt(len2));
      if (L[i] > this.along + 0.15) break;
    }
    this.along = Math.max(this.along, best);
    const total = L[L.length - 1];
    const end = this.pointAt(total, this.tmp);
    const left = Math.hypot(end.x - b.pos.x, end.z - b.pos.z);
    if (left < 0.005) {
      this.brake(dt);
      return this.speed < 0.01;
    }
    let ahead = 0.025 * (max > TROT ? 1.6 : 1);
    this.pointAt(this.along + ahead, this.carrot);
    while (ahead > 0.004 && !Number.isFinite(this.village.nav.segmentCost(b.pos.x, b.pos.z, this.carrot.x, this.carrot.z))) {
      ahead *= 0.6;
      this.pointAt(this.along + ahead, this.carrot);
    }
    const err = wrap(Math.atan2(this.carrot.x - b.pos.x, this.carrot.z - b.pos.z) - b.heading);
    b.heading = wrap(b.heading + THREE.MathUtils.clamp(err, -TURN * dt, TURN * dt));
    const target = max * this.village.wade(b.pos.x, b.pos.z) * (1 - 0.55 * smooth(8, 26, this.tilt)) * Math.max(0, Math.cos(err)) ** 2 * Math.min(1, 0.3 + left / 0.04);
    this.speed += THREE.MathUtils.clamp(target - this.speed, -ACCEL * 2 * dt, ACCEL * dt);
    this.move(b.forward.multiplyScalar(this.speed * dt));
    b.vel.copy(b.forward).multiplyScalar(this.speed);
    return false;
  }

  private walkStraight(to: THREE.Vector3, dt: number, speed: number): boolean {
    const b = this.body;
    const d = Math.hypot(to.x - b.pos.x, to.z - b.pos.z);
    if (d < 0.003) {
      this.brake(dt);
      return true;
    }
    const err = wrap(Math.atan2(to.x - b.pos.x, to.z - b.pos.z) - b.heading);
    b.heading = wrap(b.heading + THREE.MathUtils.clamp(err, -TURN * dt, TURN * dt));
    this.speed = Math.min(speed * Math.max(0, Math.cos(err)), this.speed + ACCEL * dt);
    b.pos.addScaledVector(b.forward, Math.min(d, this.speed * dt));
    b.vel.copy(b.forward).multiplyScalar(this.speed);
    return false;
  }

  private move(d: THREE.Vector3): void {
    const p = this.body.pos, nav = this.village.nav;
    if (!nav.free(p.x, p.z) || nav.free(p.x + d.x, p.z + d.z)) {
      p.x += d.x;
      p.z += d.z;
    } else if (nav.free(p.x + d.x, p.z)) p.x += d.x;
    else if (nav.free(p.x, p.z + d.z)) p.z += d.z;
  }

  private brake(dt: number): void {
    const b = this.body;
    this.speed = Math.max(0, this.speed - ACCEL * 3 * dt);
    if (this.speed > 0) this.move(b.forward.multiplyScalar(this.speed * dt));
    b.vel.copy(b.forward).multiplyScalar(this.speed);
  }

  private turnTo(p: THREE.Vector3, dt: number): boolean {
    const b = this.body;
    const err = wrap(Math.atan2(p.x - b.pos.x, p.z - b.pos.z) - b.heading);
    b.heading = wrap(b.heading + THREE.MathUtils.clamp(err, -TURN * 0.7 * dt, TURN * 0.7 * dt));
    return Math.abs(err) < 0.12;
  }

  /** For the debug map: its route while moving. */
  get path(): Route | null {
    return this.task?.going ? this.route : null;
  }
}
