/**
 * Falling, sliding, holding on and getting up: what happens when the villager loses his footing.
 *
 * Not a full rag doll. Physics moves only his core: the pelvis and the top of his spine, two points a spine
 * apart (Verlet integration), under gravity (real gravity, in slab space), pushed out of anything solid
 * (bodySolids.ts) with friction against it. The rest of him is posed around the core (body.ts `limp`), with
 * his limbs reaching for what they touch:
 *  - falling: his feet stay where they were (he trips over them) until his legs are stretched; his hands
 *    reach ahead towards where he is falling, probing for the surface, and once they land they hold: an arm
 *    can not stretch, so the chest is caught on it (he breaks his fall on his hands, on a rock if that is
 *    where they land)
 *  - lying on tilted ground: friction holds him up to about 30°; steeper, he slides. Sliding fast, or near
 *    the slab's edge, or with the ground turning over, he grabs on: his hands grip the ground uphill of him
 *    and hold him on a short rope (his arms), so he hangs on instead of going over the edge. He never leaves
 *    the slab: its edges hold him as a last resort, and his speed is capped.
 *  - getting up, once the ground has been near level and he has lain still for a moment: face down he
 *    pushes up onto hands and knees, then kneels up on one knee; face up he sits up, pulls his feet in and
 *    rises over them. Then the standing body takes over and springs up (body.ts `resume`).
 */
import * as THREE from 'three';
import { DIMS, HEIGHT, type LimpPose } from './body';
import type { BodySolids } from './bodySolids';

const H = HEIGHT;
/** Gravity, card units / s² (he is ~1.75 m tall in 0.078: 9.8 m/s² ≈ 0.44). */
const G = 0.44;
/** Friction between him and the ground: holds him up to atan(MU) ≈ 31°. */
const MU = 0.6;
/** Rolling: far less (he rolls on slopes from ~14°, just steeper than he gets up on). */
const ROLL_MU = 0.25;
/** Body thickness around the core points. */
const CORE_R = 0.085 * H;
const HEAD_R = 0.07 * H;
/** Fastest he may move (falling or sliding), card units / s. */
const MAX_SPEED = 0.35;
/** Keep this far inside the slab's edges. */
const EDGE = 0.012;

type Phase = 'fall' | 'down' | 'rise';

class Point {
  readonly x = new THREE.Vector3();
  readonly prev = new THREE.Vector3();
  /** In contact with something this step, and its outward normal. */
  touching = false;
  readonly n = new THREE.Vector3();
  set(p: THREE.Vector3, vel: THREE.Vector3, dt: number): void {
    this.x.copy(p);
    this.prev.copy(p).addScaledVector(vel, -dt);
  }
  vel(dt: number, out: THREE.Vector3): THREE.Vector3 {
    return out.subVectors(this.x, this.prev).divideScalar(dt);
  }
}

const UP = new THREE.Vector3(0, 1, 0);
const _a = new THREE.Vector3(), _b = new THREE.Vector3(), _c = new THREE.Vector3();
const smooth = (e0: number, e1: number, x: number) => THREE.MathUtils.smoothstep(x, e0, e1);

export class Tumble {
  phase: Phase = 'fall';
  /** Seconds in this phase. */
  t = 0;
  readonly pelvis = new Point();
  readonly neck = new Point();
  /** Which way his chest faces (unit, roughly across the spine). */
  readonly front = new THREE.Vector3();
  /** Planted feet (he trips over them) until the legs are stretched; then null. */
  feet: (THREE.Vector3 | null)[] = [null, null];
  /** Where each hand has landed and holds, or null. */
  hands: (THREE.Vector3 | null)[] = [null, null];
  /** Gripping the ground (both hands), holding him on the rope of his arms. */
  grip: THREE.Vector3 | null = null;
  /** True once he is up again (the controller hands back to standing). */
  done = false;
  /** Where he will stand, which way he will face (set when done). */
  readonly standAt = new THREE.Vector3();
  standHeading = 0;
  /** For the debug view: probes that found something. */
  readonly contacts: THREE.Vector3[] = [];

  private stillFor = 0;
  /** How far he has slid since last holding on. */
  private slid = 0;
  private faceDown = true;
  private rise = { from: [new THREE.Vector3(), new THREE.Vector3()], head: new THREE.Vector3(), up: new THREE.Vector3(), right: new THREE.Vector3(), base: new THREE.Vector3() };
  private pose: LimpPose = {
    pelvis: new THREE.Vector3(),
    neck: new THREE.Vector3(),
    front: new THREE.Vector3(),
    feet: [new THREE.Vector3(), new THREE.Vector3()],
    hands: [new THREE.Vector3(), new THREE.Vector3()],
  };
  private kneePole = new THREE.Vector3();
  private spine = new THREE.Vector3(0, 1, 0);
  private rollN = new THREE.Vector3();
  private going = new THREE.Vector3();
  private probe = new THREE.Vector3();
  private rollG = new THREE.Vector3();
  /** 0..1 how much he is rolling (for debug views). */
  rolling = 0;
  private gravity = new THREE.Vector3();

  /**
   * Starts a fall from a standing pose: pelvis and neck where they are, moving with `vel` plus a shove
   * `push` (card units / s, the way he is going over), feet planted where they are.
   */
  constructor(
    private solids: BodySolids,
    private width: number,
    private depth: number,
    pelvis: THREE.Vector3,
    neck: THREE.Vector3,
    front: THREE.Vector3,
    feet: THREE.Vector3[],
    vel: THREE.Vector3,
    push: THREE.Vector3,
  ) {
    const dt = 1 / 60;
    this.pelvis.set(pelvis, _a.copy(vel).addScaledVector(push, 0.4), dt);
    this.neck.set(neck, _a.copy(vel).addScaledVector(push, 1), dt);
    this.front.copy(front);
    this.feet = feet.map((f) => f.clone());
  }

  /** `up` is real-world up in slab space. Returns the pose for the body. */
  step(dt: number, up: THREE.Vector3, shoulders: THREE.Vector3[]): LimpPose {
    this.t += dt;
    this.contacts.length = 0;
    const S = this.solids;
    S.focus(this.pelvis.x.x, this.pelvis.x.z);
    this.gravity.copy(up).multiplyScalar(-G);
    const P = this.pelvis, N = this.neck;
    const groundAway = up.y < 0.35; // the ground is turning over: gravity pulls him off it
    const tiltDeg = THREE.MathUtils.radToDeg(Math.acos(THREE.MathUtils.clamp(up.y, -1, 1)));

    if (this.phase === 'rise') this.driveRise(dt, up);
    else {
      // ── integrate (Verlet), with a little air drag
      for (const p of [P, N]) {
        const v = _a.subVectors(p.x, p.prev);
        p.prev.copy(p.x);
        p.x.addScaledVector(v, 0.995).addScaledVector(this.gravity, dt * dt);
      }
    }

    // ── constraints, a few rounds
    const spineDir = _b;
    for (let it = 0; it < 6; it++) {
      // the spine is rigid
      spineDir.subVectors(N.x, P.x);
      const len = spineDir.length() || 1e-9;
      const corr = (len - DIMS.SPINE) / len / 2;
      P.x.addScaledVector(spineDir, corr);
      N.x.addScaledVector(spineDir, -corr);
      // tripping over his planted feet: the legs can not stretch (or fold right up)
      if (this.phase === 'fall') {
        for (const f of this.feet) {
          if (!f) continue;
          const d = _c.subVectors(P.x, f), l = d.length();
          if (l > DIMS.LEG + DIMS.ANKLE) P.x.addScaledVector(d, (DIMS.LEG + DIMS.ANKLE - l) / l);
        }
      }
      // hands that have landed hold the chest off the ground: the arms can not stretch
      const reach = DIMS.ARM * 0.97;
      for (let s = 0; s < 2; s++) {
        const h = this.grip ?? this.hands[s];
        if (!h) continue;
        const sh = _c.copy(N.x).addScaledVector(shoulderSide(this.front, spineDir, s), DIMS.SHOULDER_W);
        const d = sh.sub(h), l = d.length();
        if (l > reach) N.x.addScaledVector(d, (reach - l) / l);
      }
      // solid things, and the slab's edges
      for (const [p, r] of [[P, CORE_R], [N, CORE_R]] as const) {
        p.touching = S.push(p.x, r, p.n) > 0 || S.dist(p.x) < r + 0.0008;
        if (p.touching) S.normal(p.x, p.n);
        p.x.x = THREE.MathUtils.clamp(p.x.x, -this.width / 2 + EDGE, this.width / 2 - EDGE);
        p.x.z = THREE.MathUtils.clamp(p.x.z, EDGE, this.depth - EDGE);
      }
      // the head too (it moves the neck)
      const head = _c.copy(N.x).addScaledVector(spineDir.normalize(), DIMS.NECK + DIMS.HEAD_R);
      const was = head.clone();
      if (S.push(head, HEAD_R) > 0) N.x.add(head.sub(was));
    }

    // ── rolling: lying across the slope (spine level, at right angles to downhill), he rolls rather than
    // slides: much less friction, and his chest turns round his spine as he goes
    const spineNow = _c.subVectors(N.x, P.x).normalize();
    let roll = 0;
    if (this.phase === 'down' && !this.grip && P.touching && N.touching) {
      const n = this.rollN.addVectors(P.n, N.n).normalize();
      const along = this.rollG.copy(this.gravity).addScaledVector(n, -this.gravity.dot(n));
      if (along.lengthSq() > 1e-8) roll = smooth(0.55, 0.9, 1 - Math.abs(spineNow.dot(along.normalize())));
    }
    this.rolling = roll;
    const mu = MU * (1 - roll) + ROLL_MU * roll;
    // ── friction where touching (static up to mu), and a speed cap
    for (const p of [P, N]) {
      const v = p.vel(dt, _a);
      if (p.touching) {
        const vn = v.dot(p.n);
        if (vn < 0) v.addScaledVector(p.n, -vn);
        // how hard gravity presses him on, and how hard it pulls along
        const press = Math.max(0, -this.gravity.dot(p.n));
        const vt = v.length();
        const slow = mu * press * dt * (this.phase === 'rise' ? 3 : 1);
        if (vt <= slow) v.set(0, 0, 0);
        else v.multiplyScalar(1 - slow / vt);
      }
      if (v.length() > MAX_SPEED) v.setLength(MAX_SPEED);
      p.prev.copy(p.x).addScaledVector(v, -dt);
    }

    // keep the chest's facing across the spine (it turns with the body)
    const spine = this.spine.subVectors(N.x, P.x).normalize();
    if (roll > 0) {
      // turning round the spine as fast as the body rolls along the ground (ω = n × v / r)
      const v = P.vel(dt, _a).add(N.vel(dt, this.rollG)).multiplyScalar(0.5);
      const w = _b.crossVectors(this.rollN, v).divideScalar(CORE_R);
      this.front.applyAxisAngle(spine, w.dot(spine) * dt * roll);
    }
    this.front.addScaledVector(spine, -this.front.dot(spine)).normalize();

    const speed = Math.max(P.vel(dt, _a).length(), N.vel(dt, _c).length());

    // ── phases
    if (this.phase === 'fall') {
      this.reachOut(spine, up, shoulders, dt);
      // the legs give up their footing once stretched, or after a moment
      if (this.t > 0.5) this.feet = [null, null];
      // the ground turning over while he falls: grab it at once, or he would drop off it
      if (groundAway && !this.grip) this.grabOn(up);
      if (this.t > 0.35 && speed < 0.03 && (P.touching || N.touching || this.grip)) this.toPhase('down');
    } else if (this.phase === 'down') {
      // hands stay where they landed while he lies still; lying still on near-level ground: get up
      const sliding = speed > 0.02;
      const nearEdge = this.nearEdge(P.x) || this.nearEdge(N.x);
      // slide a while; grab on when it has gone on long enough, gets fast, nears the edge or the ground turns over
      if (sliding) this.slid += speed * dt;
      if (!this.grip && (groundAway || (sliding && (this.slid > 0.15 || speed > 0.15 || nearEdge)))) this.grabOn(up);
      if (this.grip) this.slid = 0;
      if (this.grip && tiltDeg < 18 && !groundAway) this.grip = null;
      // the slope has turned so the grip is no longer above him: let go and grab again, uphill
      if (this.grip && !groundAway && _a.subVectors(this.grip, N.x).dot(up) < -0.15 * H) {
        this.grip = null;
        this.grabOn(up);
      }
      if (sliding) this.hands = [null, null];
      this.stillFor = speed < 0.01 && tiltDeg < 13 && !this.grip ? this.stillFor + dt : 0;
      if (this.stillFor > 0.8) this.startRise(up);
    } else if (this.phase === 'rise') {
      // tipped again while getting up: back down
      if (tiltDeg > 16) this.toPhase('down');
    }
    return this.limbs(spine, up);
  }

  private toPhase(p: Phase): void {
    this.phase = p;
    this.t = 0;
    this.stillFor = 0;
  }

  private nearEdge(p: THREE.Vector3): boolean {
    return Math.abs(p.x) > this.width / 2 - 0.06 || p.z < 0.06 || p.z > this.depth - 0.06;
  }

  /** Falling: each hand reaches ahead and down for the surface he is falling towards. */
  private reachOut(spine: THREE.Vector3, up: THREE.Vector3, shoulders: THREE.Vector3[], dt: number): void {
    const v = this.neck.vel(dt, _a);
    const S = this.solids;
    const going = this.going.copy(v);
    if (going.lengthSq() < 1e-8) going.copy(this.front);
    going.normalize();
    for (let s = 0; s < 2; s++) {
      if (this.hands[s]) continue;
      // the way he is going (a wall, a trunk, the side of a rock), ahead and down, and down: the nearest
      // thing an arm can reach
      const from = shoulders[s];
      let best = Infinity;
      for (const k of [0, 0.6, 1.6]) {
        const dir = _c.copy(going).addScaledVector(up, -k).normalize();
        const t = S.ray(from, dir, DIMS.ARM * 1.05, 0.035 * H, this.probe);
        if (t !== null && t < best) {
          best = t;
          this.hands[s] = this.probe.clone();
        }
      }
    }
    void spine;
  }

  /** Grip the ground uphill of him (both hands) and hang on. */
  private grabOn(up: THREE.Vector3): void {
    const S = this.solids, N = this.neck.x;
    // uphill: against gravity's pull along the ground; aim just above the surface there
    const uphill = _a.copy(up).addScaledVector(UP, -up.dot(UP));
    if (uphill.lengthSq() < 1e-6) uphill.copy(this.front);
    uphill.normalize();
    const from = _c.copy(N).addScaledVector(uphill, DIMS.ARM * 0.6).addScaledVector(UP, 0.3 * H);
    const hit = new THREE.Vector3();
    // the ground under him (in the slab's own frame: whichever way gravity points now)
    if (S.ray(from, _b.set(0, -1, 0), 2 * H, 0.03 * H, hit) !== null) this.grip = hit;
    else this.grip = this.onGround(from, 0.03 * H, hit);
  }

  /** Lying still on near-level ground: plan how to get up from the way he lies. */
  private startRise(up: THREE.Vector3): void {
    const R = this.rise, P = this.pelvis.x, N = this.neck.x;
    this.faceDown = this.front.dot(up) < 0;
    R.up.copy(up);
    // along the ground from his feet to his head
    R.head.subVectors(N, P).addScaledVector(up, -_a.subVectors(N, P).dot(up));
    if (R.head.lengthSq() < 1e-8) R.head.copy(this.front);
    R.head.normalize();
    R.right.crossVectors(R.head, up).normalize();
    R.base.copy(P);
    this.hands = [null, null];
    this.toPhase('rise');
  }

  /** A point on the ground (what he stands on) under p, raised by `h` along up. */
  private onGround(p: THREE.Vector3, h: number, out: THREE.Vector3): THREE.Vector3 {
    out.copy(p);
    out.y = this.solids.ground(p.x, p.z) + h;
    return out;
  }

  /**
   * Getting up: the core is pulled through a few key positions, relative to where he lay. Face down:
   * onto hands and knees, kneel up, stand. Face up: sit up, then feet in and up over them.
   */
  private riseTargets(u: number, pel: THREE.Vector3, nck: THREE.Vector3): void {
    const R = this.rise, up = R.up;
    const B = R.base;
    if (this.faceDown) {
      // hands and knees …
      const a = smooth(0, 0.45, u), b = smooth(0.4, 0.9, u);
      this.onGround(B, 0.3 * H, pel);
      this.onGround(_a.copy(B).addScaledVector(R.head, DIMS.SPINE * 0.95), 0.4 * H, nck);
      // … then up onto one knee, upright
      const kp = this.onGround(_a.copy(B).addScaledVector(R.head, 0.04 * H), 0.4 * H, _c);
      pel.lerp(kp, b);
      nck.lerp(_b.copy(kp).addScaledVector(up, DIMS.SPINE), b);
      // from where he lay
      pel.lerpVectors(this.rise.from[0], pel, a);
      nck.lerpVectors(this.rise.from[1], nck, a);
    } else {
      // sitting up over his legs …
      const a = smooth(0, 0.4, u), b = smooth(0.4, 0.95, u);
      this.onGround(B, 0.08 * H, pel);
      nck.copy(pel).addScaledVector(_a.copy(up).multiplyScalar(0.8).addScaledVector(R.head, -0.6).normalize(), DIMS.SPINE);
      // … then forward over the feet, crouching
      const kp = this.onGround(_a.copy(B).addScaledVector(R.head, -0.22 * H), 0.3 * H, _c);
      pel.lerp(kp, b);
      nck.lerp(_b.copy(kp).addScaledVector(_a.copy(up).addScaledVector(R.head, -0.5).normalize(), DIMS.SPINE), b);
      pel.lerpVectors(this.rise.from[0], pel, a);
      nck.lerpVectors(this.rise.from[1], nck, a);
    }
  }

  private driveRise(dt: number, up: THREE.Vector3): void {
    const R = this.rise;
    if (this.t <= dt) {
      R.from[0].copy(this.pelvis.x);
      R.from[1].copy(this.neck.x);
    }
    const dur = 1.9;
    const u = Math.min(1, this.t / dur);
    const pel = new THREE.Vector3(), nck = new THREE.Vector3();
    this.riseTargets(u, pel, nck);
    // the core follows the plan closely (he is doing this, not falling)
    this.pelvis.prev.copy(this.pelvis.x);
    this.neck.prev.copy(this.neck.x);
    this.pelvis.x.lerp(pel, 1 - Math.exp(-18 * dt));
    this.neck.x.lerp(nck, 1 - Math.exp(-18 * dt));
    if (u >= 1) {
      this.done = true;
      const forward = this.faceDown ? R.head : _a.copy(R.head).negate();
      this.standHeading = Math.atan2(forward.x, forward.z);
      this.standAt.copy(this.pelvis.x);
      this.front.copy(forward);
    }
    void up;
  }

  /** Where the limbs go, for the body. */
  private limbs(spine: THREE.Vector3, up: THREE.Vector3): LimpPose {
    const L = this.pose, P = this.pelvis.x, N = this.neck.x;
    L.pelvis.copy(P);
    L.neck.copy(N);
    L.front.copy(this.front);
    L.kneePole = undefined;
    const right = _a.crossVectors(this.front, spine).normalize();
    for (let s = 0; s < 2; s++) {
      const sg = s ? 1 : -1;
      const hip = _c.copy(P).addScaledVector(right, sg * DIMS.HIP_W);
      // feet: planted (tripping), or trailing along the body, sagging with gravity
      const f = this.feet[s];
      if (this.phase === 'fall' && f) L.feet[s].copy(f).addScaledVector(UP, DIMS.ANKLE);
      else L.feet[s].copy(hip).addScaledVector(spine, -DIMS.LEG * 0.95).addScaledVector(up, -0.06 * H).addScaledVector(this.front, 0.04 * H);
      // hands: holding where they landed, gripping, or flung ahead (falling) / along the body (lying)
      const h = this.grip ? _b.copy(this.grip).addScaledVector(right, sg * 0.04 * H) : this.hands[s];
      if (h) {
        L.hands[s].copy(h);
        this.contacts.push(h.clone());
      } else if (this.phase === 'fall') L.hands[s].copy(N).addScaledVector(this.front, DIMS.ARM * 0.7).addScaledVector(right, sg * 0.15 * H).addScaledVector(up, -0.1 * H);
      else L.hands[s].copy(N).addScaledVector(spine, -DIMS.ARM * 0.7).addScaledVector(right, sg * 0.18 * H);
    }
    if (this.phase === 'rise') this.riseLimbs(L, right);
    return L;
  }

  /** Getting up: hands and knees on the ground, then a foot forward. */
  private riseLimbs(L: LimpPose, right: THREE.Vector3): void {
    const R = this.rise, u = Math.min(1, this.t / 1.9), B = R.base;
    for (let s = 0; s < 2; s++) {
      const sg = s ? 1 : -1;
      if (this.faceDown) {
        // hands under the shoulders until he kneels up, then on the thighs
        if (u < 0.55) this.onGround(_b.copy(this.neck.x).addScaledVector(right, sg * 0.13 * H).addScaledVector(R.head, 0.04 * H), 0.035 * H, L.hands[s]);
        else L.hands[s].copy(this.pelvis.x).addScaledVector(R.head, 0.18 * H).addScaledVector(right, sg * 0.1 * H);
        // shins on the ground behind (knees down); later the right foot comes forward
        const forward = s === 1 && u > 0.5;
        const at = _b.copy(B).addScaledVector(right, sg * 0.07 * H).addScaledVector(R.head, forward ? 0.24 * H : -0.22 * H);
        this.onGround(at, DIMS.ANKLE, L.feet[s]);
      } else {
        // hands pushing on the ground behind him, feet drawn in
        if (u < 0.6) this.onGround(_b.copy(B).addScaledVector(R.head, 0.05 * H).addScaledVector(right, sg * 0.16 * H), 0.035 * H, L.hands[s]);
        else L.hands[s].copy(this.pelvis.x).addScaledVector(R.head, -0.15 * H).addScaledVector(right, sg * 0.12 * H);
        const reach = 0.45 - 0.25 * smooth(0.35, 0.8, u);
        this.onGround(_b.copy(B).addScaledVector(R.head, -reach * H).addScaledVector(right, sg * 0.07 * H), DIMS.ANKLE, L.feet[s]);
      }
    }
    // knees bend down to the ground (face down) or up (face up)
    L.kneePole = this.kneePole.copy(this.faceDown ? R.head : R.up).addScaledVector(R.up, this.faceDown ? -1 : 0.3);
  }
}

/** Which way from the neck shoulder s is (0 left, 1 right), given the chest's facing and the spine. */
function shoulderSide(front: THREE.Vector3, spine: THREE.Vector3, s: number): THREE.Vector3 {
  const r = new THREE.Vector3().crossVectors(front, spine);
  if (r.lengthSq() < 1e-9) return r.set(0, 0, 0);
  return r.normalize().multiplyScalar(s ? 1 : -1);
}
