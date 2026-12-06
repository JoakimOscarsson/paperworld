/**
 * The character's body: a stand-in "rag doll" of capsules on a skeleton of joint positions, posed
 * procedurally every frame. No keyframed clips: the pose is built from what he is doing, in layers:
 *
 *  1. stepping: each foot is planted on the terrain and stays put until it steps; a step is triggered when
 *     a foot is too far from where it should be (walking makes that happen every half stride, alternating;
 *     turning on the spot or shifting stance makes small steps). So feet never slide over the ground.
 *  2. pelvis and torso: the pelvis follows the body's position at hip height (lowered so both legs reach
 *     their feet, bobbing with the steps, dropping into a seat or a crouch); the torso leans with speed.
 *  3. limbs: legs reach from the hips to the planted ankles and arms from the shoulders to their hand
 *     targets, by two-bone IK (knees bend forward, elbows back).
 *  4. smoothing: pelvis, lean and hand targets follow their targets through exponential springs, so
 *     changes of pose blend instead of snapping.
 *
 * The controller (character.ts) moves `pos`, `heading` and `vel` and fills in `pose`. Everything is in
 * slab space (the bridge surface: y up from the soil top), where `ground(x, z)` is the terrain height.
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { mat } from './build';
import type { BodySolids } from './bodySolids';

/** Standing height, card units: a little over the cabin door's 0.09 would be to scale; a touch larger reads better. */
export const HEIGHT = 0.078;
const H = HEIGHT;
const ANKLE = 0.035 * H;
const THIGH = 0.235 * H;
const SHIN = 0.235 * H;
const LEG = THIGH + SHIN;
const HIP_W = 0.055 * H;
/** Pelvis centre above the hip joints. */
const PELVIS_UP = 0.02 * H;
const SPINE = 0.28 * H;
const SHOULDER_W = 0.115 * H;
const UPPER_ARM = 0.165 * H;
const FOREARM = 0.16 * H;
const NECK = 0.04 * H;
const HEAD_R = 0.062 * H;
const FOOT_W = 0.06 * H;
const FOOT_L = 0.13 * H;
/** Collision radii of the hands, forearms and elbows, and knees. */
const HAND_R = 0.035 * H;
const ARM_R = 0.032 * H;
const KNEE_R = 0.045 * H;
/** How far the body reaches out from its centre line (for keeping clear of things). */
export const BODY_RADIUS = 0.1 * H;
/** His proportions, for the tumble physics (tumble.ts). */
export const DIMS = { LEG, SPINE, ARM: UPPER_ARM + FOREARM, SHOULDER_W, HIP_W, ANKLE, NECK, HEAD_R };

/** Clothes, skin and hair. */
export interface Look {
  tunic: string;
  trousers: string;
  skin: string;
  hair: string;
  /** A longer tunic and long hair gathered in a bun. */
  long?: boolean;
}
export const LOOKS: Look[] = [
  { tunic: '#8a4b38', trousers: '#4d4437', skin: '#d6ae88', hair: '#5b3f2a' },
  { tunic: '#4f6a52', trousers: '#5c4a3a', skin: '#c99a76', hair: '#b08a4e', long: true },
];

/**
 * A pose from outside (falling, lying, getting up: tumble.ts): the pelvis and the top of the spine, which
 * way his chest faces, and where the ankles, hands and (optionally) knees should go. Limbs reach for them
 * by IK and are kept out of solid things.
 */
export interface LimpPose {
  pelvis: THREE.Vector3;
  neck: THREE.Vector3;
  front: THREE.Vector3;
  feet: [THREE.Vector3, THREE.Vector3];
  hands: [THREE.Vector3, THREE.Vector3];
  /** Which way the knees bend (default: the way he faces). */
  kneePole?: THREE.Vector3;
}

/** What the controller asks of the body this frame (all optional; null / 0 = default walking or standing). */
export interface PoseInput {
  /** 0..1 how far to crouch. */
  crouch: number;
  /** The seat (slab space) to sit on, and how far down onto it he is: 0 standing .. 1 seated. */
  seat: THREE.Vector3 | null;
  sit: number;
  /** Getting up rather than sitting down (the motion differs: weight forward first, then up). */
  rising: boolean;
  /** Extra forward lean of the torso, radians-ish. */
  lean: number;
  /** Where the hands should go (slab space), or null to swing them naturally. */
  hands: [THREE.Vector3 | null, THREE.Vector3 | null];
  /** Where the feet should stand (ground points), or null for a normal stance under the body. */
  feet: [THREE.Vector3 | null, THREE.Vector3 | null];
  /** On skis: the feet slide along the ground to where they should be, never lifted or stepping. */
  glide?: boolean;
  /** A point to look at, or null to look ahead. */
  look: THREE.Vector3 | null;
  /** 0..1 how much wider than normal to stand (on tilted ground). */
  widen: number;
}

interface Foot {
  /** Ground point under the ankle. */
  pos: THREE.Vector3;
  yaw: number;
  swing: boolean;
  t: number;
  dur: number;
  from: THREE.Vector3;
  fromYaw: number;
}

const UP = new THREE.Vector3(0, 1, 0);
const _a = new THREE.Vector3(), _b = new THREE.Vector3(), _c = new THREE.Vector3(), _d = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _sx = new THREE.Vector3(), _sy = new THREE.Vector3(), _sz = new THREE.Vector3();

/** Two-bone IK: from `root` towards `target` with bone lengths l1, l2; the middle joint bends towards `pole`. */
export function ik(root: THREE.Vector3, target: THREE.Vector3, l1: number, l2: number, pole: THREE.Vector3, mid: THREE.Vector3, end: THREE.Vector3): void {
  const dir = _a.subVectors(target, root);
  let len = dir.length();
  if (len < 1e-6) dir.set(0, -1, 0), (len = 1e-6);
  dir.divideScalar(len);
  len = Math.min(l1 + l2 - 1e-5, Math.max(Math.abs(l1 - l2) + 1e-5, len));
  end.copy(root).addScaledVector(dir, len);
  const ca = (l1 * l1 + len * len - l2 * l2) / (2 * l1 * len);
  const sa = Math.sqrt(Math.max(0, 1 - ca * ca));
  const bend = _b.copy(pole).addScaledVector(dir, -pole.dot(dir));
  if (bend.lengthSq() < 1e-10) bend.set(0, 0, 1).addScaledVector(dir, -dir.z);
  bend.normalize();
  mid.copy(root).addScaledVector(dir, l1 * ca).addScaledVector(bend, l1 * sa);
}

const follow = (k: number, dt: number) => 1 - Math.exp(-k * dt);
const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));
const ease = (t: number) => t * t * (3 - 2 * t);

/**
 * A shape turned about the y axis from a profile of (radius, y) points, bottom to top, smooth, then pressed
 * flat front to back by `flat`: limbs, torsos and the like.
 */
export function turned(profile: [number, number][], flat = 1, sides = 10): THREE.BufferGeometry {
  const g = new THREE.LatheGeometry(profile.map(([r, y]) => new THREE.Vector2(Math.max(r, 1e-6), y)), sides);
  if (flat !== 1) g.scale(1, 1, flat);
  return g;
}

/** A limb's profile: `r0` at its lower joint (y = -len/2), `r1` at its upper, rounded off at both ends. */
function limbProfile(len: number, r0: number, r1: number): [number, number][] {
  const pts: [number, number][] = [];
  for (const a of [-90, -55, -20]) pts.push([r0 * Math.cos((a * Math.PI) / 180), -len / 2 + r0 * Math.sin((a * Math.PI) / 180)]);
  pts.push([r0, -len / 2], [r1, len / 2]);
  for (const a of [20, 55, 90]) pts.push([r1 * Math.cos((a * Math.PI) / 180), len / 2 + r1 * Math.sin((a * Math.PI) / 180)]);
  return pts;
}

/** A limb drawn between two joints: a capsule, or tapering from `radius` at the first joint to `radiusEnd`. */
export class Segment {
  readonly mesh: THREE.Mesh;
  constructor(len: number, radius: number, material: THREE.Material, flat = 1, radiusEnd = radius, geo?: THREE.BufferGeometry) {
    geo ??= turned(limbProfile(Math.max(1e-4, len), radius, radiusEnd), flat, 8);
    this.mesh = new THREE.Mesh(geo, material);
    this.mesh.castShadow = true;
    this.mesh.receiveShadow = true;
  }
  /** Spans a → b; `front` (optional) turns its flat side to face that way. */
  set(a: THREE.Vector3, b: THREE.Vector3, front?: THREE.Vector3): void {
    // own scratch vectors: a and b are often the shared ones
    this.mesh.position.addVectors(a, b).multiplyScalar(0.5);
    const y = _sy.subVectors(b, a).normalize();
    const z = front ? _sz.copy(front) : Math.abs(y.z) < 0.9 ? _sz.set(0, 0, 1) : _sz.set(1, 0, 0);
    z.addScaledVector(y, -z.dot(y)).normalize();
    _m.makeBasis(_sx.crossVectors(y, z), y, z);
    this.mesh.quaternion.setFromRotationMatrix(_m);
  }
}

export class Body {
  readonly object = new THREE.Group();
  /** The point on the ground under the body's centre, and which way he faces (0 = +z, the viewer). */
  readonly pos = new THREE.Vector3();
  heading = 0;
  /** Ground velocity, for stepping and leaning. */
  readonly vel = new THREE.Vector3();
  readonly pose: PoseInput = { widen: 0, crouch: 0, seat: null, sit: 0, rising: false, lean: 0, hands: [null, null], feet: [null, null], look: null };

  // joints, slab space
  readonly pelvis = new THREE.Vector3();
  readonly neck = new THREE.Vector3();
  readonly head = new THREE.Vector3();
  readonly shoulder = [new THREE.Vector3(), new THREE.Vector3()];
  readonly elbow = [new THREE.Vector3(), new THREE.Vector3()];
  readonly hand = [new THREE.Vector3(), new THREE.Vector3()];
  readonly hip = [new THREE.Vector3(), new THREE.Vector3()];
  readonly knee = [new THREE.Vector3(), new THREE.Vector3()];
  readonly ankle = [new THREE.Vector3(), new THREE.Vector3()];
  readonly toe = [new THREE.Vector3(), new THREE.Vector3()];

  /**
   * Balance. `gravityUp` is real-world up in slab space (set by the controller). `upright` is which way his
   * body actually stands: it follows gravityUp through an under-damped spring, so when the ground tips he
   * first tips with it (his feet are on it), then sways back to vertical, overshooting a little. While it is
   * off, his weight is off his feet: `imbalance` (slab xz, card units) is how far and which way, and the
   * feet step towards where the weight is going to catch it.
   */
  readonly gravityUp = new THREE.Vector3(0, 1, 0);
  readonly upright = new THREE.Vector3(0, 1, 0);
  readonly imbalance = new THREE.Vector3();
  private uprightVel = new THREE.Vector3();
  /** What his limbs must stay out of (null: nothing). */
  solids: BodySolids | null = null;
  /** Limb points pushed out of something this frame (for debug views). */
  readonly pushed: THREE.Vector3[] = [];
  private armPole = [new THREE.Vector3(), new THREE.Vector3()];
  private cq = new THREE.Vector3();
  private cn = new THREE.Vector3();
  private cw = new THREE.Vector3();
  private feet: Foot[] = [0, 1].map(() => ({ pos: new THREE.Vector3(), yaw: 0, swing: false, t: 0, dur: 0.4, from: new THREE.Vector3(), fromYaw: 0 }));
  private lastStep = 1;
  private sit = 0;
  private crouch = 0;
  private lean = 0;
  private handT = [new THREE.Vector3(), new THREE.Vector3()];
  private handW = [0, 0];
  private lookYaw = 0;
  private bob = 0;
  private time = 0;
  private placed = false;

  /** His materials (the host may set clipping planes on them). */
  readonly materials: THREE.Material[];
  /** How wet his clothes are, 0..1 (wet.ts). */
  readonly wet = { value: 0 };
  /** Posed from outside (falling, lying, getting up) rather than standing. */
  limpMode = false;
  private headQ = new THREE.Quaternion();
  private parts: {
    torso: Segment; hips: Segment; head: THREE.Mesh;
    upper: Segment[]; fore: Segment[]; thigh: Segment[]; shin: Segment[]; foot: Segment[]; handBall: THREE.Mesh[];
  };

  constructor(private ground: (x: number, z: number) => number, look: Look = LOOKS[0]) {
    const tunic = mat(look.tunic);
    const trousers = mat(look.trousers);
    const skin = mat(look.skin);
    const boots = mat('#3b3027');
    const hair = mat(look.hair);
    this.materials = [tunic, trousers, skin, boots, hair];
    // how they take the rain (wet.ts): cloth soaks dark and stays dull, skin and hair glisten
    Object.assign(tunic.userData, { porosity: 1, wetGloss: 0.15 });
    Object.assign(trousers.userData, { porosity: 1, wetGloss: 0.15 });
    Object.assign(skin.userData, { porosity: 0.15, wetGloss: 0.6 });
    Object.assign(boots.userData, { porosity: 0.6, wetGloss: 0.5 });
    Object.assign(hair.userData, { porosity: 0.8, wetGloss: 0.7 });
    for (const m of this.materials) m.userData.wetSelf = this.wet;
    const seg = (len: number, r: number, m: THREE.Material, flat = 1, rEnd = r, geo?: THREE.BufferGeometry) => {
      const s = new Segment(len, r, m, flat, rEnd, geo);
      this.object.add(s.mesh);
      return s;
    };
    const part = (geo: THREE.BufferGeometry, m: THREE.Material, on: THREE.Object3D, shadow = false) => {
      const b = new THREE.Mesh(geo, m);
      b.castShadow = shadow;
      b.receiveShadow = true;
      on.add(b);
      return b;
    };
    // the head: a face a little longer than wide with a jaw, a nose (so which way he looks reads at a
    // glance) and a neck under it, in one piece; eyes; a mop of hair
    const R = HEAD_R;
    const skull = turned([[0, -1.12], [0.42, -1.05], [0.72, -0.72], [0.93, -0.25], [1, 0.2], [0.9, 0.62], [0.6, 0.92], [0, 1.03]].map(([r, y]) => [r * R, y * R] as [number, number]), 0.94, 12);
    const noseGeo = new THREE.SphereGeometry(R * 0.2, 6, 4).scale(0.8, 1.15, 1).translate(0, -R * 0.12, R * 0.93);
    const neckGeo = new THREE.CylinderGeometry(R * 0.44, R * 0.52, R * 0.8, 8).translate(0, -R * 1.2, -R * 0.08);
    const head = part(mergeGeometries([skull, noseGeo, neckGeo].map((g) => g.toNonIndexed()))!, skin, this.object, true);
    const eye = (x: number) => new THREE.SphereGeometry(R * 0.085, 6, 4).translate(x * R, R * 0.12, R * 0.9);
    part(mergeGeometries([eye(-0.36), eye(0.36)])!, boots, head);
    const hairGeo: THREE.BufferGeometry[] = [new THREE.SphereGeometry(R * 1.1, 12, 6, 0, Math.PI * 2, 0, Math.PI * 0.5).scale(1, 1.08, 1.02).translate(0, R * 0.2, -R * 0.2).toNonIndexed()];
    // (hers is gathered in a bun at the back)
    if (look.long) hairGeo.push(new THREE.SphereGeometry(R * 0.5, 8, 6).translate(0, R * 0.1, -R * 1.15).toNonIndexed(), new THREE.SphereGeometry(R * 0.95, 10, 6).scale(1, 1.1, 0.7).translate(0, -R * 0.25, -R * 0.5).toNonIndexed());
    part(mergeGeometries(hairGeo)!, hair, head, true);
    // a small figure reads better with a head a little over life size
    head.scale.setScalar(1.14);
    // the tunic: shoulders, a chest, drawn in at the belt, flaring out below it into its hem (longer on her);
    // flat across the chest, rounder at the hem, where the thighs are
    const TL = SPINE - 0.11 * H, y0 = -TL / 2, y1 = TL / 2;
    const hem = (look.long ? 0.125 : 0.095) * H, flare = (look.long ? 0.124 : 0.106) * H;
    const tunicGeo = turned(
      [[0.06 * H, y0 - hem + 0.012 * H], [flare, y0 - hem], [0.094 * H, y0 - 0.03 * H], [0.08 * H, y0 + 0.012 * H], [0.086 * H, y0 + 0.05 * H], [0.102 * H, y0 + TL * 0.62], [0.108 * H, y1 - 0.012 * H], [0.094 * H, y1 + 0.03 * H], [0.05 * H, y1 + 0.052 * H], [0, y1 + 0.058 * H]],
      1,
      12,
    );
    {
      const tp = tunicGeo.attributes.position;
      for (let i = 0; i < tp.count; i++) tp.setZ(i, tp.getZ(i) * (0.66 + 0.24 * Math.min(1, Math.max(0, (y0 - tp.getY(i)) / hem))));
      tunicGeo.computeVertexNormals();
    }
    const torso = seg(TL, 0.105 * H, tunic, 1, 0.105 * H, tunicGeo);
    part(new THREE.TorusGeometry(0.082 * H, 0.011 * H, 5, 14).rotateX(Math.PI / 2).scale(1, 1, 0.68).translate(0, y0 + 0.014 * H, 0), boots, torso.mesh);
    // boots: a shaft up the shin, a foot with a heel
    const shin = [0, 1].map(() => seg(SHIN, 0.041 * H, trousers, 1, 0.029 * H));
    for (const sh of shin) part(turned([[0.03 * H, SHIN * 0.02], [0.037 * H, SHIN * 0.06], [0.034 * H, SHIN / 2], [0.03 * H, SHIN / 2 + 0.03 * H], [0, SHIN / 2 + 0.034 * H]], 1, 8), boots, sh.mesh);
    this.parts = {
      torso,
      hips: seg(2 * HIP_W, 0.05 * H, trousers, 0.9),
      head,
      upper: [0, 1].map(() => seg(UPPER_ARM, 0.041 * H, tunic, 1, 0.033 * H)),
      fore: [0, 1].map(() => seg(FOREARM - 0.02 * H, 0.032 * H, tunic, 1, 0.024 * H)),
      thigh: [0, 1].map(() => seg(THIGH, 0.053 * H, trousers, 1, 0.041 * H)),
      shin,
      foot: [0, 1].map(() => seg(FOOT_L, 0.031 * H, boots, 1, 0.025 * H)),
      handBall: [0, 1].map(() => part(new THREE.SphereGeometry(0.03 * H, 8, 6).scale(1, 1.1, 0.8), skin, this.object)),
    };
  }

  /** Puts him at `pos` facing `heading`, feet planted, with no blending (appearing, or after a relayout). */
  place(x: number, z: number, heading: number): void {
    this.pos.set(x, this.ground(x, z), z);
    this.heading = heading;
    this.vel.set(0, 0, 0);
    for (let s = 0; s < 2; s++) {
      const f = this.feet[s];
      this.stance(s, f.pos);
      f.yaw = heading;
      f.swing = false;
    }
    this.placed = false;
  }

  get forward(): THREE.Vector3 {
    return new THREE.Vector3(Math.sin(this.heading), 0, Math.cos(this.heading));
  }
  /** His right (the viewer's left when he faces the viewer). */
  get right(): THREE.Vector3 {
    return new THREE.Vector3(-Math.cos(this.heading), 0, Math.sin(this.heading));
  }
  /** 0 = left, 1 = right. */
  private sign(s: number): number {
    return s === 0 ? -1 : 1;
  }

  /** Where foot s should stand now (ground point), ignoring stepping. */
  private stance(s: number, out: THREE.Vector3): THREE.Vector3 {
    const o = this.pose.feet[s];
    if (o) out.copy(o);
    else {
      out.copy(this.pos).addScaledVector(this.right, this.sign(s) * FOOT_W * (1 + 1.3 * this.pose.widen));
      // step to where the weight is going, to catch it
      out.addScaledVector(this.imbalance, 1.8);
    }
    out.y = this.ground(out.x, out.z);
    return out;
  }

  update(dt: number): void {
    this.time += dt;
    this.limpMode = false;
    const fwd = this.forward, right = this.right;
    const speed = Math.hypot(this.vel.x, this.vel.z);
    const run = THREE.MathUtils.smoothstep(speed, 0.07, 0.11);
    this.pos.y = this.ground(this.pos.x, this.pos.z);

    // ── 0. balance: the body's axis follows gravity, lagging and swaying
    {
      const U = this.upright, V = this.uprightVel, G = this.gravityUp;
      const off = Math.hypot(this.imbalance.x, this.imbalance.z);
      // catch-up steps help: recovering is quicker while stepping
      const k = 28 * (1 + 2 * THREE.MathUtils.smoothstep(off, 0.03 * H, 0.12 * H)), d = 2 * Math.sqrt(k) * 0.42;
      _a.subVectors(G, U).multiplyScalar(k).addScaledVector(V, -d);
      V.addScaledVector(_a, Math.min(dt, 0.05));
      U.addScaledVector(V, Math.min(dt, 0.05)).normalize();
      V.addScaledVector(U, -V.dot(U));
      if (!this.placed) U.copy(G), V.set(0, 0, 0);
      // weight off the feet: the body's lean away from vertical, at hip height
      this.imbalance.set(U.x - G.x, 0, U.z - G.z).multiplyScalar(LEG);
    }

    // ── 1. stepping (or, on skis, sliding)
    const dur = THREE.MathUtils.clamp(0.62 - speed * 3, 0.24, 0.5);
    const want = _a;
    let swinging = this.pose.glide ? 2 : -1;
    if (this.pose.glide) {
      for (let s = 0; s < 2; s++) {
        const f = this.feet[s];
        f.swing = false;
        this.stance(s, f.pos);
        f.yaw = this.heading;
      }
    }
    for (let s = 0; s < 2 && swinging < 2; s++) {
      const f = this.feet[s];
      if (!f.swing) continue;
      swinging = s;
      f.t = Math.min(1, f.t + dt / f.dur);
      // aim where the foot should be when it lands, plus half a step's lead, so it lands ahead of the body
      this.stance(s, want).addScaledVector(this.vel, (1 - f.t) * f.dur + f.dur * 0.5);
      want.y = this.ground(want.x, want.z);
      const e = ease(f.t);
      const lift = (0.07 + 0.05 * run) * H + Math.max(0, Math.max(f.from.y, want.y) - THREE.MathUtils.lerp(f.from.y, want.y, e));
      f.pos.lerpVectors(f.from, want, e);
      f.pos.y += lift * Math.sin(Math.PI * f.t);
      f.yaw = f.fromYaw + wrap(this.heading - f.fromYaw) * e;
      if (f.t >= 1) {
        f.swing = false;
        f.pos.copy(want);
        this.lastStep = s;
        swinging = -1;
        this.onStep?.(f.pos, f.yaw);
      }
    }
    if (swinging < 0) {
      // walking: the feet take turns; standing: whichever is furthest off steps, if it is far enough off
      const moving = speed > 0.004;
      const err = [0, 0];
      for (let s = 0; s < 2; s++) {
        const f = this.feet[s];
        this.stance(s, want).addScaledVector(this.vel, dur * 0.5);
        err[s] = Math.hypot(want.x - f.pos.x, want.z - f.pos.z) + 0.12 * H * Math.abs(wrap(this.heading - f.yaw));
        if (err[s] > 0.6 * H) {
          // far off (just appeared, or relaid out): put it there
          f.pos.copy(want);
          f.yaw = this.heading;
          err[s] = 0;
        }
      }
      const pick = moving ? 1 - this.lastStep : err[0] > err[1] ? 0 : 1;
      const wobbly = THREE.MathUtils.smoothstep(Math.hypot(this.imbalance.x, this.imbalance.z), 0.02 * H, 0.08 * H);
      if (err[pick] > (moving ? 0.002 : (0.09 - 0.05 * wobbly) * H)) {
        const f = this.feet[pick];
        f.swing = true;
        f.t = 0;
        f.dur = moving ? dur : 0.3 - 0.12 * wobbly;
        f.from.copy(f.pos);
        f.fromYaw = f.yaw;
      }
    }

    // ── 2. pelvis and torso
    const p = this.pose;
    const k = follow(10, dt);
    this.crouch += (p.crouch - this.crouch) * follow(6, dt);
    const swing = this.feet.find((f) => f.swing);
    const bobT = swing ? Math.sin(Math.PI * swing.t) : 0;
    this.bob += (bobT - this.bob) * follow(20, dt);
    const target = _b.copy(this.pos);
    // above the feet along the body's axis (vertical on tilted ground, swaying when off balance)
    target.addScaledVector(this.upright, LEG + ANKLE + PELVIS_UP - 0.03 * H - this.crouch * 0.22 * H + (this.bob - 0.5) * 0.02 * H * Math.min(1, speed / 0.03));
    target.addScaledVector(fwd, -this.crouch * 0.05 * H);
    // sitting down: hips go back over the seat while the knees bend and the chest comes forward to keep the
    // weight over the feet, then settle; getting up: chest forward first (nose over toes), weight onto the
    // feet, then up
    const s = p.seat ? p.sit : 0;
    this.sit = s;
    let sitLean = 0;
    if (p.seat && s > 0) {
      const u = 1 - s;
      const back = p.rising ? 1 - THREE.MathUtils.smoothstep(u, 0.1, 0.55) : THREE.MathUtils.smoothstep(s, 0, 0.8);
      const down = p.rising ? 1 - THREE.MathUtils.smoothstep(u, 0.3, 1) : THREE.MathUtils.smoothstep(s, 0.1, 1);
      const seatY = p.seat.y + 0.055 * H;
      target.x += (p.seat.x - target.x) * back;
      target.z += (p.seat.z - target.z) * back;
      target.y += (seatY - target.y) * down;
      sitLean = p.rising ? 0.75 * Math.sin(Math.PI * Math.min(1, u / 0.7)) * (u < 0.7 ? 1 : 0) + 0.1 * s : 0.5 * Math.sin(Math.PI * s) + 0.1 * s;
    }
    // the sit motion is timed by the controller, so the pelvis follows it closely
    if (!this.placed) this.pelvis.copy(target);
    else this.pelvis.lerp(target, s > 0 ? follow(25, dt) : k);
    // both legs must reach their feet: drop the pelvis if needed
    for (let s = 0; s < 2; s++) {
      const a = this.feet[s].pos;
      const hx = this.pelvis.x + right.x * this.sign(s) * HIP_W - a.x, hz = this.pelvis.z + right.z * this.sign(s) * HIP_W - a.z;
      const reach = LEG * 0.995;
      const top = a.y + ANKLE + PELVIS_UP + Math.sqrt(Math.max(0, reach * reach - hx * hx - hz * hz));
      if (this.pelvis.y > top) this.pelvis.y = top;
    }
    const leanTarget = 0.05 + speed * 1.6 + run * 0.12 + p.lean + this.crouch * 0.35 + sitLean;
    this.lean += (leanTarget - this.lean) * follow(this.sit > 0 ? 14 : 6, dt);
    const spine = _c.copy(this.upright).addScaledVector(fwd, Math.tan(Math.min(1.2, this.lean))).normalize();
    // breathing
    const breathe = 1 + 0.01 * Math.sin(this.time * 1.7);
    this.neck.copy(this.pelvis).addScaledVector(spine, SPINE * breathe);
    // head: turned towards what he looks at (within reason)
    let yaw = 0;
    if (p.look) yaw = THREE.MathUtils.clamp(wrap(Math.atan2(p.look.x - this.pelvis.x, p.look.z - this.pelvis.z) - this.heading), -1.3, 1.3);
    this.lookYaw += (yaw - this.lookYaw) * follow(5, dt);
    // the head keeps itself level with gravity more than the body does
    const headUp = _d.copy(spine).lerp(this.gravityUp, 0.5).normalize();
    this.head.copy(this.neck).addScaledVector(headUp, NECK + HEAD_R);
    for (let s = 0; s < 2; s++) {
      const sg = this.sign(s);
      this.hip[s].copy(this.pelvis).addScaledVector(right, sg * HIP_W).addScaledVector(this.upright, -PELVIS_UP);
      this.shoulder[s].copy(this.neck).addScaledVector(right, sg * SHOULDER_W).addScaledVector(spine, -0.035 * H);
    }

    // ── 3. limbs
    const pole = new THREE.Vector3();
    for (let s = 0; s < 2; s++) {
      const sg = this.sign(s);
      const f = this.feet[s];
      const ankleAt = _a.copy(f.pos);
      ankleAt.y += ANKLE;
      pole.copy(fwd).addScaledVector(right, sg * 0.15);
      ik(this.hip[s], ankleAt, THIGH, SHIN, pole, this.knee[s], this.ankle[s]);
      const fy = f.yaw;
      const toe = this.toe[s].set(this.ankle[s].x + Math.sin(fy) * FOOT_L * 0.8, this.ankle[s].y - ANKLE * 0.6, this.ankle[s].z + Math.cos(fy) * FOOT_L * 0.8);
      // a planted foot lies on the ground from heel to toe (pitched with the slope, onto a step)
      if (!f.swing) toe.y = THREE.MathUtils.clamp(this.ground(toe.x, toe.z) + ANKLE * 0.4, this.ankle[s].y - FOOT_L * 0.6, this.ankle[s].y + FOOT_L * 0.5);

      // hands: swinging opposite to the leg on the same side, or reaching for a target
      const swingT = _b.copy(this.shoulder[s]);
      const off = THREE.MathUtils.clamp((f.pos.x - this.pos.x) * fwd.x + (f.pos.z - this.pos.z) * fwd.z, -0.25 * H, 0.25 * H);
      // arms hang along gravity
      swingT.addScaledVector(this.gravityUp, -(UPPER_ARM + FOREARM) * (0.93 - 0.3 * run));
      swingT.addScaledVector(fwd, -off * 0.9 + run * 0.08 * H).addScaledVector(right, sg * 0.03 * H);
      // off balance: arms fly out to the sides (more on the side the weight is going)
      const wob = Math.hypot(this.imbalance.x, this.imbalance.z);
      const out = THREE.MathUtils.smoothstep(wob, 0.02 * H, 0.1 * H);
      if (out > 0) {
        const toward = THREE.MathUtils.clamp((this.imbalance.x * right.x + this.imbalance.z * right.z) * sg / (wob + 1e-9), -1, 1);
        _d.copy(this.shoulder[s]).addScaledVector(right, sg * (0.22 + 0.08 * toward) * H).addScaledVector(this.gravityUp, (0.02 + 0.08 * Math.max(0, -toward)) * H).addScaledVector(fwd, 0.04 * H);
        swingT.lerp(_d, out);
      }
      // sitting down and getting up: hands on the knees (pushing off them on the way up)
      if (this.sit > 0) swingT.lerp(_d.copy(this.knee[s]).addScaledVector(UP, 0.03 * H).addScaledVector(fwd, 0.01 * H), THREE.MathUtils.smoothstep(this.sit, 0, 0.35));
      const want = p.hands[s];
      this.handW[s] += ((want ? 1 : 0) - this.handW[s]) * follow(6, dt);
      if (want) this.handT[s].lerp(want, this.placed ? follow(14, dt) : 1);
      const goal = _b.lerp(this.handT[s], this.handW[s]);
      pole.copy(fwd).multiplyScalar(-1).addScaledVector(right, sg * 0.6).addScaledVector(UP, -0.4);
      ik(this.shoulder[s], goal, UPPER_ARM, FOREARM, pole, this.elbow[s], this.hand[s]);
      this.armPole[s].copy(pole);
    }

    // ── 4. keep the limbs out of solid things
    this.pushed.length = 0;
    if (this.solids) this.collide(fwd, right);
    this.placed = true;
    this.draw(fwd, spine);
  }

  /**
   * Pushes hands, forearms, elbows and knees out of anything solid and re-solves the limb around the pushed
   * point: a hand that went into a rock ends on its surface with the elbow bent to suit; an elbow or knee
   * that went into something bends the other way round it.
   */
  private collide(fwd: THREE.Vector3, right: THREE.Vector3): void {
    const S = this.solids!;
    S.focus(this.pos.x, this.pos.z);
    const q = this.cq, n = this.cn;
    for (let s = 0; s < 2; s++) {
      for (let pass = 0; pass < 2; pass++) {
        let hit = false;
        // the hand
        q.copy(this.hand[s]);
        if (S.push(q, HAND_R, n) > 0) {
          this.pushed.push(q.clone());
          ik(this.shoulder[s], q, UPPER_ARM, FOREARM, this.armPole[s], this.elbow[s], this.hand[s]);
          hit = true;
        }
        // the middle of the forearm: move the hand out with it
        q.lerpVectors(this.elbow[s], this.hand[s], 0.5);
        const was = this.cw.copy(q);
        if (S.push(q, ARM_R, n) > 0) {
          this.pushed.push(q.clone());
          q.sub(was).add(this.hand[s]);
          ik(this.shoulder[s], q, UPPER_ARM, FOREARM, this.armPole[s], this.elbow[s], this.hand[s]);
          hit = true;
        }
        // the elbow: bend it round the other way (the pole towards where it was pushed)
        q.copy(this.elbow[s]);
        if (S.push(q, ARM_R, n) > 0) {
          this.pushed.push(q.clone());
          this.armPole[s].subVectors(q, this.shoulder[s]);
          ik(this.shoulder[s], this.cw.copy(this.hand[s]), UPPER_ARM, FOREARM, this.armPole[s], this.elbow[s], this.hand[s]);
          hit = true;
        }
        if (!hit) break;
      }
      // knees
      q.copy(this.knee[s]);
      if (S.push(q, KNEE_R, n) > 0) {
        this.pushed.push(q.clone());
        const pole = this.cw.subVectors(q, this.hip[s]);
        ik(this.hip[s], this.cq.copy(this.ankle[s]), THIGH, SHIN, pole, this.knee[s], this.ankle[s]);
      }
    }
    void fwd;
    void right;
  }

  /**
   * Where a hand reaching from `from` along `dir` (unit) would come to rest on a surface, within `max`:
   * the hand's centre there (a hand's radius off the surface), or null if there is nothing to touch.
   */
  reach(from: THREE.Vector3, dir: THREE.Vector3, max: number, out = new THREE.Vector3()): THREE.Vector3 | null {
    if (!this.solids) return null;
    this.solids.focus(this.pos.x, this.pos.z);
    return this.solids.ray(from, dir, max, HAND_R, out) === null ? null : out;
  }

  private draw(fwd: THREE.Vector3, spine: THREE.Vector3): void {
    const P = this.parts;
    const chestTop = _a.copy(this.neck).addScaledVector(spine, -0.055 * H);
    const chestBot = _b.copy(this.pelvis).addScaledVector(spine, 0.055 * H);
    P.torso.set(chestBot, chestTop, fwd);
    P.hips.set(this.hip[0], this.hip[1], fwd);
    P.hips.mesh.position.addScaledVector(UP, 0.02 * H);
    P.head.position.copy(this.head);
    if (this.limpMode) P.head.quaternion.copy(this.headQ);
    else P.head.rotation.set(0, this.heading + this.lookYaw, 0);
    for (let s = 0; s < 2; s++) {
      P.upper[s].set(this.shoulder[s], this.elbow[s]);
      P.fore[s].set(this.elbow[s], this.hand[s]);
      P.handBall[s].position.copy(this.hand[s]);
      P.thigh[s].set(this.hip[s], this.knee[s]);
      P.shin[s].set(this.knee[s], this.ankle[s]);
      const heel = _c.copy(this.ankle[s]);
      heel.y -= ANKLE * 0.5;
      if (!this.feet[s].swing) heel.y = Math.max(heel.y, this.ground(heel.x, heel.z) + ANKLE * 0.4);
      const fy = this.feet[s].yaw;
      heel.x -= Math.sin(fy) * FOOT_L * 0.2;
      heel.z -= Math.cos(fy) * FOOT_L * 0.2;
      P.foot[s].set(heel, this.toe[s]);
    }
  }

  /**
   * Poses him from outside (tumble.ts): pelvis and neck given, limbs by IK to their targets, then kept out
   * of solid things (feet too). Call instead of `update`.
   */
  limp(dt: number, L: LimpPose): void {
    this.limpMode = true;
    this.time += dt;
    const spine = _c.subVectors(L.neck, L.pelvis).normalize();
    const front = _d.copy(L.front).addScaledVector(spine, -L.front.dot(spine));
    if (front.lengthSq() < 1e-8) front.set(0, 0, 1).addScaledVector(spine, -spine.z);
    front.normalize();
    const right = new THREE.Vector3().crossVectors(front, spine).normalize();
    this.pelvis.copy(L.pelvis);
    this.neck.copy(L.neck);
    // the head on the neck, lifting a little towards up (he holds it up when he can)
    const headUp = new THREE.Vector3().copy(spine).lerp(this.gravityUp, 0.2).normalize();
    this.head.copy(this.neck).addScaledVector(headUp, NECK + HEAD_R);
    _m.makeBasis(new THREE.Vector3().crossVectors(headUp, front).normalize(), headUp, new THREE.Vector3().crossVectors(new THREE.Vector3().crossVectors(headUp, front).normalize(), headUp));
    this.headQ.setFromRotationMatrix(_m);
    this.heading = Math.atan2(front.x, front.z);
    const fwd = front.clone(), sp = spine.clone();
    const pole = new THREE.Vector3();
    for (let s = 0; s < 2; s++) {
      const sg = this.sign(s);
      this.hip[s].copy(this.pelvis).addScaledVector(right, sg * HIP_W).addScaledVector(sp, -PELVIS_UP);
      this.shoulder[s].copy(this.neck).addScaledVector(right, sg * SHOULDER_W).addScaledVector(sp, -0.035 * H);
      pole.copy(L.kneePole ?? fwd).addScaledVector(right, sg * 0.15);
      ik(this.hip[s], L.feet[s], THIGH, SHIN, pole, this.knee[s], this.ankle[s]);
      pole.copy(fwd).multiplyScalar(-1).addScaledVector(right, sg * 0.6).addScaledVector(sp, -0.4);
      ik(this.shoulder[s], L.hands[s], UPPER_ARM, FOREARM, pole, this.elbow[s], this.hand[s]);
      this.armPole[s].copy(pole);
      // feet point the way he faces, along the shin's end
      this.toe[s].copy(this.ankle[s]).addScaledVector(fwd, FOOT_L * 0.8).addScaledVector(sp, -ANKLE * 0.6);
      this.feet[s].yaw = this.heading;
      this.feet[s].swing = true; // not planted: no heel/toe ground fitting
    }
    this.pushed.length = 0;
    if (this.solids) {
      this.collide(fwd, right);
      // feet and toes out of the ground and things too
      this.solids.focus(this.pelvis.x, this.pelvis.z);
      for (let s = 0; s < 2; s++) {
        const q = this.cq.copy(this.ankle[s]);
        if (this.solids.push(q, ANKLE, this.cn) > 0) {
          ik(this.hip[s], q, THIGH, SHIN, this.cw.subVectors(this.knee[s], this.hip[s]), this.knee[s], this.ankle[s]);
          this.toe[s].copy(this.ankle[s]).addScaledVector(fwd, FOOT_L * 0.8).addScaledVector(sp, -ANKLE * 0.6);
        }
        this.solids.push(this.toe[s], ANKLE * 0.5, this.cn);
      }
    }
    // what standing up again starts from: his axis as it is, no sway
    this.upright.copy(sp);
    this.uprightVel.set(0, 0, 0);
    this.imbalance.set(0, 0, 0);
    this.lean = 0;
    this.placed = true;
    this.draw(fwd, sp);
  }

  /**
   * Back to standing from a limp pose: his feet are planted where they are, and the standing pose (pelvis,
   * axis) springs up from the current one, so getting up finishes smoothly.
   */
  resume(x: number, z: number, heading: number): void {
    this.limpMode = false;
    // he has his balance (the pelvis and spine still spring up from where they are)
    this.upright.copy(this.gravityUp);
    this.uprightVel.set(0, 0, 0);
    this.imbalance.set(0, 0, 0);
    this.pos.set(x, this.ground(x, z), z);
    this.heading = heading;
    this.vel.set(0, 0, 0);
    this.sit = 0;
    for (let s = 0; s < 2; s++) {
      const f = this.feet[s];
      f.pos.set(this.ankle[s].x, this.ground(this.ankle[s].x, this.ankle[s].z), this.ankle[s].z);
      f.yaw = heading;
      f.swing = false;
    }
  }

  /** The planted (or swinging) foot positions, for debug views. */
  /** The head (hats go on it), and the torso and arm capsules (a thick coat fattens them). */
  get headObject(): THREE.Mesh {
    return this.parts.head;
  }
  get clothMeshes(): { torso: THREE.Mesh; upper: THREE.Mesh[]; fore: THREE.Mesh[] } {
    return { torso: this.parts.torso.mesh, upper: this.parts.upper.map((s) => s.mesh), fore: this.parts.fore.map((s) => s.mesh) };
  }
  /** The spine's direction (pelvis to neck). */
  get spine(): THREE.Vector3 {
    return new THREE.Vector3().subVectors(this.neck, this.pelvis).normalize();
  }

  /** Called when a foot comes down (a footprint), with where and which way it points. */
  onStep: ((at: THREE.Vector3, yaw: number) => void) | null = null;

  get footPositions(): THREE.Vector3[] {
    return this.feet.map((f) => f.pos);
  }
}
