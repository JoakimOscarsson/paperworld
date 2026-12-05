/**
 * The character: a villager who lives in the cabin and goes about his day.
 *
 * What he does is chosen by needs and circumstances (a small utility AI):
 *  - needs grow over time: chores (chopping wood), roaming (strolling in the meadow), warmth (sitting by
 *    the fire; grows faster in wind and rain)
 *  - circumstances: night sends him home to bed, rain sends him running for the nearest dry spot (under the
 *    eaves, or under a tree), heavy rain or the evening chill make the fire or home more attractive
 *  - every half second each activity is scored; he switches when another one beats the current one by a
 *    margin (so he does not dither), finishing a pose first (standing up before walking off)
 *
 * Each activity: walk to its spot (nav.ts finds the route; he steers along it with a limited turn rate,
 * slowing for sharp turns), turn to face it, do it (posing the body, body.ts), get up and pick the next.
 * Going home is walking to the door and in; coming out is the reverse.
 *
 * Everything is in slab space (the bridge surface). `layout` must be called when the slab changes.
 */
import * as THREE from 'three';
import { Body, BODY_RADIUS, HEIGHT } from './body';
import { NavGrid, type Obstacle, type Route } from './nav';
import { BodySolids, type SolidShape } from './bodySolids';
import { Tumble } from './tumble';
import { Axe } from './axe';
import { DEPTH } from './terrain';

export type ActivityKind = 'home' | 'fire' | 'chop' | 'meadow' | 'shelter' | 'goto' | 'fetch';

/** Places he goes, in slab space. */
export interface CharacterSites {
  /** The foot of the cabin door (outside face), a spot just inside, and which way is out (unit, xz). */
  door: THREE.Vector3;
  inside: THREE.Vector3;
  doorOut: THREE.Vector2;
  /** The door leaf's hinge (rotation.y > 0 swings it in), and its handle outside and inside. */
  doorHinge: THREE.Object3D;
  doorKnob: THREE.Object3D;
  doorKnobIn: THREE.Object3D;
  /** The top of the log by the fire, and the fire. */
  seat: THREE.Vector3;
  fire: THREE.Vector3;
  /** The top of the chopping block. */
  block: THREE.Vector3;
  /** Dry spots, and a point each faces (outwards); under a tree, the trunk (to put a hand on). */
  shelters: { at: THREE.Vector3; face: THREE.Vector3; trunk?: THREE.Vector3 }[];
}

export interface CharacterEnv {
  /** 0 day .. 1 night */
  night: number;
  /** 0 dry .. 1 pouring, where he is */
  rain: number;
  /** 0 .. 1 */
  wind: number;
  /** Real-world up in slab space (unit): tilting the ground tilts it away from +y. */
  up?: THREE.Vector3;
}

const WALK = 0.06;
const RUN = 0.12;
const TURN = 4;
const ACCEL = 0.25;
/** How far ahead along the route he steers towards (walking; more when running). */
const LOOKAHEAD = 0.035;
const ARRIVE = 0.005;

interface Activity {
  kind: ActivityKind;
  phase: 'travel' | 'turn' | 'open' | 'enter' | 'close' | 'act' | 'leave';
  /** time in this phase */
  t: number;
  goal: THREE.Vector3;
  /** what to face once there */
  face: THREE.Vector3 | null;
  run: boolean;
  /** how long to do it (s), at most */
  span: number;
  /** blend 0..1 into the activity's pose */
  w: number;
  next?: ActivityKind;
}

const UP = new THREE.Vector3(0, 1, 0);
const DOWN = new THREE.Vector3(0, -1, 0);
const MARK_GEO = new THREE.SphereGeometry(0.0022, 8, 6);
const MARK_MATS = ['#3cff6e', '#ff3c3c'].map((c) => {
  const m = new THREE.MeshBasicMaterial({ color: c, depthTest: false, transparent: true });
  // drawn as they are (not graded or paper-tinted)
  m.userData.paperTint = true;
  return m;
});
/** How far the door swings open (radians), and how long opening and closing take. */
const DOOR_OPEN = 1.45;
const DOOR_S = 0.9;
/** Seconds to sit down and to get up. */
const SIT_S = 1.4;
const RISE_S = 1.5;
/** Inside the doorway he fades into the dark (fully dark this far in), and is cut off a little deeper. */
const DARK_DEPTH = 0.03;
const CLIP_DEPTH = 0.034;
/** Off balance by more than this (card units), he can not catch himself: he falls. */
const FALL_OFF = 0.15 * HEIGHT;
/** Ground steeper than this (degrees): his feet slip, he goes down. */
const SLIP_DEG = 33;
/** Clip plane that clips nothing. */
const NO_CLIP = new THREE.Plane(new THREE.Vector3(0, 1, 0), 1e6);

/** Coming out of the cabin: open the door from inside, step out, turn round, close it, go. */
interface Exit {
  phase: 'open' | 'walk' | 'turn' | 'close';
  t: number;
  next: ActivityKind;
}
const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));
const ease = (t: number) => t * t * (3 - 2 * t);
const smooth = (e0: number, e1: number, x: number) => THREE.MathUtils.smoothstep(x, e0, e1);

export class Character {
  /** The body (add to the bridge surface), and the axe (lives on the chopping block when not in use). */
  readonly object = new THREE.Group();
  readonly tool = new Axe();
  get axe(): THREE.Group {
    return this.tool.object;
  }
  readonly nav = new NavGrid();
  readonly body: Body;
  /** What is solid for his body (limbs stay out, hands land on it). */
  readonly solids = new BodySolids();
  /** Needs, 0..1. */
  readonly needs = { chores: 0.7, roam: 0.5, warmth: 0.25 };
  /** The latest scores, for the debug view. */
  scores: Partial<Record<ActivityKind, number>> = {};
  activity: Activity | null = null;
  route: Route | null = null;
  /** Inside the cabin (not drawn). */
  indoors = true;
  sites: CharacterSites | null = null;

  private ready = false;
  private speed = 0;
  private along = 0;
  private lengths: number[] = [];
  private think = 0;
  private lastFail: Partial<Record<ActivityKind, number>> = {};
  private clock = 0;
  private dryFor = 0;
  private gotoTarget: THREE.Vector3 | null = null;
  private standAt: (x: number, z: number) => number = () => 0;
  private exit: Exit | null = null;
  /** 0 shut .. 1 open. */
  private door = 0;
  /** Cuts him off at the doorway (world space), while he walks through it. */
  private clip = new THREE.Plane().copy(NO_CLIP);
  private clipping = false;
  private width = 1;
  private readonly carrot = new THREE.Vector3();
  private tmp = new THREE.Vector3();
  private tmp2 = new THREE.Vector3();

  constructor() {
    this.body = new Body((x, z) => this.standAt(x, z));
    this.object.add(this.body.object);
    // one clip plane, always there (adding one later would recompile the shaders); far away unless needed
    for (const m of this.body.materials) m.clippingPlanes = [this.clip];
    this.object.visible = false;
    this.axe.visible = false;
  }

  /**
   * Rebuilds the walkable grid for a new slab. `height` is the terrain, `stand` what his feet stand on (the
   * terrain or a raised top: a step, the cabin floor), `path` how much a point is on the footpath.
   */
  layout(
    width: number,
    height: (x: number, z: number) => number,
    stand: (x: number, z: number) => number,
    path: (x: number, z: number) => number,
    obstacles: Obstacle[],
    solids: SolidShape[],
    sites: CharacterSites,
  ): void {
    this.width = width;
    this.standAt = stand;
    this.solids.ground = stand;
    this.solids.shapes = solids;
    this.body.solids = this.solids;
    this.sites = sites;
    this.nav.build(width, height, path, obstacles, BODY_RADIUS);
    this.ready = true;
    // start over from home
    this.indoors = true;
    this.activity = null;
    this.route = null;
    this.exit = null;
    this.door = 0;
    this.tool.state = 'block';
    this.restAxe();
  }

  /** Debug: walk to (x, z) and stand there a while. */
  goTo(x: number, z: number): void {
    this.gotoTarget = new THREE.Vector3(x, 0, z);
    this.think = 0;
  }

  /**
   * `active` false hides him (the world is folding); he reappears coming out of the door. `rise` is how far
   * the hills have risen (1 when open), for his height.
   */
  update(dt: number, env: CharacterEnv, active: boolean, rise: number): void {
    if (!this.ready || !this.sites) return;
    this.clock += dt;
    if (!active) {
      this.object.visible = false;
      this.axe.visible = false;
      this.indoors = true;
      this.activity = null;
      this.route = null;
      this.exit = null;
      this.tumble = null;
      this.door = 0;
      this.swingDoor();
      return;
    }
    this.axe.visible = true;
    this.object.position.y = 0;
    this.object.scale.y = 1;
    void rise;

    this.growNeeds(dt, env);
    this.clipping = false;
    this.contacts.length = 0;
    this.resetPose();
    this.readTilt(env);

    // down: the tumble moves him until he is up again (tumble.ts)
    if (this.tumble) {
      const b = this.body;
      const L = this.tumble.step(dt, b.gravityUp, b.shoulder);
      b.limp(dt, L);
      this.contacts.push(...this.tumble.contacts);
      if (this.tumble.done) {
        const T = this.tumble;
        this.tumble = null;
        const at = this.nav.nearestFree(T.standAt.x, T.standAt.z, 0.1) ?? [T.standAt.x, T.standAt.z];
        b.resume(at[0], at[1], T.standHeading);
        this.steadyUntil = this.clock + 1.2;
        this.speed = 0;
        this.think = 0.4;
      }
      this.object.visible = true;
      this.finishFrame(dt);
      return;
    }

    this.think -= dt;
    if (this.think <= 0) {
      this.think = 0.5;
      this.decide(env);
    }
    const a = this.activity;
    if (this.exit) this.comeOut(this.exit, dt, env);
    else if (a) this.run(a, dt, env);
    else this.brake(dt);
    if (!this.indoors) this.balance(dt);
    if (this.tumble) {
      this.finishFrame(dt);
      return;
    }

    if (!this.indoors) {
      this.body.update(dt);
      this.object.visible = true;
    } else this.object.visible = false;
    this.finishFrame(dt);
  }

  private finishFrame(dt: number): void {
    this.swingDoor();
    this.updateClip();
    this.shade();
    this.drawDebug();
    this.poseAxe(dt);
  }

  /** Just got up: not thrown again by his own get-up motion until then. */
  private steadyUntil = 0;
  /** Down (falling, lying, sliding, holding on, getting up), or null when on his feet. */
  tumble: Tumble | null = null;

  /**
   * Loses his footing: the tumble takes over from the standing pose. `push` (card units / s) is the way he
   * goes over.
   */
  private fall(push: THREE.Vector3): void {
    const b = this.body;
    this.tumble = new Tumble(this.solids, this.width, b.pelvis, b.neck, b.forward, b.footPositions, b.vel, push);
    // whatever he holds flies out of his hands
    if (this.tool.state === 'held') {
      this.poseAxe();
      this.tool.drop(this.tmp2.copy(b.vel).addScaledVector(push, 1.4).addScaledVector(b.gravityUp, 0.06));
    }
    this.activity = null;
    this.route = null;
    this.speed = 0;
  }

  // ── needs and choices

  private growNeeds(dt: number, env: CharacterEnv): void {
    const n = this.needs;
    n.chores = Math.min(1, n.chores + 0.008 * dt);
    n.roam = Math.min(1, n.roam + 0.01 * dt);
    n.warmth = Math.min(1, n.warmth + (0.005 + 0.008 * env.wind + 0.012 * env.rain + 0.006 * env.night) * dt);
    const a = this.activity;
    if (a?.phase === 'act') {
      if (a.kind === 'fire') n.warmth = Math.max(0, n.warmth - 0.05 * dt);
      if (a.kind === 'chop') n.chores = Math.max(0, n.chores - 0.035 * dt);
      if (a.kind === 'meadow') n.roam = Math.max(0, n.roam - 0.03 * dt);
    }
    if (this.indoors) n.warmth = Math.max(0, n.warmth - 0.03 * dt);
  }

  private score(env: CharacterEnv): Record<ActivityKind, number> {
    const n = this.needs;
    const day = 1 - smooth(0.35, 0.6, env.night);
    const dry = 1 - smooth(0.08, 0.3, env.rain);
    const evening = smooth(0.1, 0.3, env.night) * (1 - smooth(0.5, 0.7, env.night));
    const s: Record<ActivityKind, number> = {
      home: (env.night > 0.55 ? 2 : 0) + (env.rain > 0.6 ? 1.4 : 0) + 0.05,
      shelter: env.rain > 0.15 ? 1 + env.rain : 0,
      fire: (0.1 + n.warmth + evening * 0.6) * dry,
      chop: n.chores * day * dry,
      meadow: n.roam * day * dry * (1 - 0.3 * env.wind),
      goto: this.gotoTarget || this.activity?.kind === 'goto' ? 5 : 0,
      fetch: 0,
    };
    // chopping needs the axe: if it is lying somewhere he goes for it once up (he wants his tool back);
    // if it is lost, he takes the spare from the cabin when he next wants to chop
    const axe = this.tool.state;
    if (axe === 'loose') s.fetch = Math.max(0.6, s.chop) * day * dry;
    else if (axe === 'house') s.fetch = s.chop;
    if (axe !== 'block' && axe !== 'held') s.chop = 0;
    // spent needs end their activity; something that just failed to route is left alone for a while
    if (n.warmth < 0.04) s.fire = 0;
    if (n.chores < 0.04) s.chop = 0;
    if (n.roam < 0.04) s.meadow = 0;
    for (const k of Object.keys(s) as ActivityKind[]) if ((this.lastFail[k] ?? -99) > this.clock - 15) s[k] = 0;
    // sheltering from the rain: stay a little after it stops
    if (env.rain < 0.1) this.dryFor += 0.5;
    else this.dryFor = 0;
    if (this.activity?.kind === 'shelter' && this.dryFor < 3) s.shelter = Math.max(s.shelter, 1);
    return s;
  }

  private decide(env: CharacterEnv): void {
    const s = this.score(env);
    this.scores = s;
    const cur = this.activity;
    if (cur?.phase === 'leave' || this.exit) return;
    // holding on on steep ground: no new plans (but let go of what needs both hands)
    if (this.brace > 0.3 && cur?.phase === 'act' && cur.kind === 'chop') {
      cur.phase = 'leave';
      cur.t = 0;
      return;
    }
    if (this.brace > 0.5 && !this.indoors) return;
    // going in: see it through
    if ((cur?.kind === 'home' || cur?.kind === 'fetch') && (cur.phase === 'open' || cur.phase === 'enter' || cur.phase === 'close')) return;
    let best: ActivityKind = 'home';
    for (const k of Object.keys(s) as ActivityKind[]) if (s[k] > s[best]) best = k;
    // a new debug destination while walking to the last one
    if (this.gotoTarget && cur?.kind === 'goto') return this.start('goto', env);
    if (cur && cur.kind === best) return;
    // an activity in progress keeps a bonus, so small changes do not make him dither
    // (but a spent need ends it)
    const curScore = cur && s[cur.kind] > 0 ? s[cur.kind] + (cur.kind === 'meadow' || cur.phase !== 'act' ? 0.25 : 0.3) : -1;
    if (cur && s[best] < curScore) return;
    if (cur && cur.phase === 'act' && cur.w > 0.05) {
      // stand up / put the axe down first
      cur.phase = 'leave';
      cur.t = 0;
      cur.next = best;
      return;
    }
    this.start(best, env);
  }

  private start(kind: ActivityKind, env: CharacterEnv): void {
    const S = this.sites!;
    const b = this.body;
    // coming out of the house first
    if (this.indoors) {
      if (kind !== 'home') this.exit = { phase: 'open', t: 0, next: kind };
      return;
    }
    const doorStep = this.tmp.set(S.door.x + S.doorOut.x * 0.035, 0, S.door.z + S.doorOut.y * 0.035);
    let goal: THREE.Vector3 | null = null, face: THREE.Vector3 | null = null;
    let span = 20 + Math.random() * 10;
    switch (kind) {
      case 'home':
        goal = doorStep.clone();
        face = S.door.clone();
        span = Infinity;
        break;
      case 'fire': {
        // in front of the log, back to it, facing the fire; then sit down onto it
        const toFire = this.tmp2.subVectors(S.fire, S.seat).setY(0).normalize();
        goal = S.seat.clone().addScaledVector(toFire, 0.03);
        face = S.fire.clone();
        break;
      }
      case 'chop': {
        const side = this.tmp2.set(-1, 0, 0.25).normalize();
        goal = S.block.clone().addScaledVector(side, 0.034);
        face = S.block.clone();
        break;
      }
      case 'meadow':
        goal = this.meadowSpot();
        face = goal ? goal.clone().add(new THREE.Vector3(Math.random() - 0.5, 0, 0.6)) : null;
        span = 5 + Math.random() * 5;
        break;
      case 'shelter': {
        let bd = Infinity;
        for (const sh of S.shelters) {
          const d = Math.hypot(sh.at.x - b.pos.x, sh.at.z - b.pos.z);
          if (d < bd) (bd = d), (goal = sh.at.clone()), (face = sh.face.clone()), (this.trunk = sh.trunk ?? null);
        }
        span = Infinity;
        break;
      }
      case 'fetch':
        if (this.tool.state === 'loose') {
          // where it lies
          goal = this.tool.middle;
          face = goal.clone();
          this.fetchFrom = 'ground';
        } else {
          // the spare, in the cabin
          goal = doorStep.clone();
          face = S.door.clone();
          this.fetchFrom = 'house';
        }
        span = 30;
        break;
      case 'goto':
        goal = this.gotoTarget!.clone();
        face = null;
        span = 6;
        this.gotoTarget = null;
        break;
    }
    void env;
    if (!goal) {
      this.lastFail[kind] = this.clock;
      return;
    }
    const route = this.nav.findPath(b.pos.x, b.pos.z, goal.x, goal.z);
    if (!route || (kind === 'fetch' && this.fetchFrom === 'ground' && Math.hypot(route.path[route.path.length - 2] - goal.x, route.path[route.path.length - 1] - goal.z) > 0.04)) {
      // an axe he can not get to is as good as lost: he will take the spare
      if (kind === 'fetch' && this.fetchFrom === 'ground') this.tool.lose();
      else this.lastFail[kind] = this.clock;
      return;
    }
    const end = route.path.length - 2;
    goal.set(route.path[end], 0, route.path[end + 1]);
    this.setRoute(route);
    this.activity = { kind, phase: 'travel', t: 0, goal, face, run: kind === 'shelter', span, w: 0 };
  }

  private meadowSpot(): THREE.Vector3 | null {
    const b = this.body.pos;
    for (let t = 0; t < 60; t++) {
      const x = (Math.random() - 0.5) * (this.width - 0.12), z = DEPTH * (0.45 + Math.random() * 0.5);
      if (Math.hypot(x - b.x, z - b.z) < 0.15) continue;
      const c = this.nav.costAt(x, z);
      if (c > 1.4) continue;
      // with room around it
      if (![[0.03, 0], [-0.03, 0], [0, 0.03], [0, -0.03]].every(([dx, dz]) => this.nav.free(x + dx, z + dz))) continue;
      return new THREE.Vector3(x, 0, z);
    }
    return null;
  }

  // ── doing it

  private run(a: Activity, dt: number, env: CharacterEnv): void {
    const S = this.sites!;
    const b = this.body;
    a.t += dt;
    const pose = b.pose;
    pose.seat = null;
    pose.sit = 0;
    pose.rising = false;
    pose.crouch = 0;
    pose.lean = 0;
    pose.hands[0] = pose.hands[1] = null;
    pose.feet[0] = pose.feet[1] = null;
    pose.look = null;
    switch (a.phase) {
      case 'travel': {
        a.w = 0;
        // slower on tilted ground; on steep ground he stops and holds on until it eases
        const arrived = this.brace > 0.6 ? (this.brake(dt), false) : this.steer(dt, (a.run ? RUN : WALK) * (1 - 0.65 * this.widen));
        if (env.rain > 0.15 && !a.run) pose.lean = 0.1; // hunched in the rain
        if (arrived) this.phase(a, 'turn');
        break;
      }
      case 'turn': {
        this.brake(dt);
        const done = !a.face || this.turnTo(a.face, dt);
        const door = a.kind === 'home' || (a.kind === 'fetch' && this.fetchFrom === 'house');
        if (done || a.t > 2) this.phase(a, door ? 'open' : 'act');
        break;
      }
      case 'open': {
        // hand on the handle, push the door open, leaning in after it
        this.brake(dt);
        this.door = Math.min(1, a.t / DOOR_S);
        pose.hands[1] = this.knob(S.doorKnob);
        pose.lean = 0.12 * Math.sin(Math.PI * this.door);
        pose.look = S.door;
        if (this.door >= 1) this.phase(a, 'enter');
        break;
      }
      case 'enter': {
        // through the doorway and in, cut off at the door as he passes it
        this.clipping = true;
        const done = this.walkStraight(S.inside, dt, WALK * 0.7);
        // let go of the door once through
        if (this.distOut(b.pos) > -0.01) pose.hands[1] = this.knob(S.doorKnobIn);
        if (done || a.t > 5) {
          this.indoors = true;
          this.speed = 0;
          b.vel.set(0, 0, 0);
          this.phase(a, 'close');
        }
        break;
      }
      case 'close':
        // the door shuts behind him
        this.door = Math.max(0, 1 - a.t / DOOR_S);
        if (this.door <= 0) {
          // in for the spare axe: he has it when he comes out
          if (a.kind === 'fetch' && this.tool.state === 'house') this.tool.state = 'held';
          this.phase(a, 'act');
        }
        break;
      case 'act':
        a.w = Math.min(1, a.w + dt / (a.kind === 'fire' ? SIT_S : 0.8));
        this.brake(dt);
        this.perform(a, dt);
        if (a.t > a.span) {
          a.phase = 'leave';
          a.t = 0;
        }
        break;
      case 'leave':
        a.w = Math.max(0, a.w - dt / (a.kind === 'fire' ? RISE_S : 0.7));
        this.brake(dt);
        this.perform(a, dt);
        if (a.w <= 0) {
          this.activity = null;
          const next = a.next;
          this.think = 0;
          if (next) this.start(next, env);
        }
        break;
    }
  }

  private sitFeet = [new THREE.Vector3(), new THREE.Vector3()];
  /** Fetching the axe from where it lies, or the spare from the cabin. */
  private fetchFrom: 'ground' | 'house' = 'ground';
  /** A surface point a hand is on (found by probing), while the pose uses it. */
  private touchAt: THREE.Vector3 | null = null;
  /** The tree trunk he is sheltering under, if any. */
  private trunk: THREE.Vector3 | null = null;
  /** Where his hands touch something this frame (for debug views). */
  readonly contacts: THREE.Vector3[] = [];
  private handGoal = [new THREE.Vector3(), new THREE.Vector3()];
  private warm = 0;

  /** Where a door handle is now, in slab space. */
  private knob(o: THREE.Object3D): THREE.Vector3 {
    o.updateWorldMatrix(true, false);
    const v = o.getWorldPosition(new THREE.Vector3());
    return this.object.parent ? this.object.parent.worldToLocal(v) : v;
  }

  /** Signed distance of a point out of the door's plane (negative: inside the cabin). */
  private distOut(p: THREE.Vector3): number {
    const S = this.sites!;
    return (p.x - S.door.x) * S.doorOut.x + (p.z - S.door.z) * S.doorOut.y;
  }

  /** Walks straight at a point (no route: through the doorway); true once there. */
  private walkStraight(to: THREE.Vector3, dt: number, speed: number): boolean {
    const b = this.body;
    const d = Math.hypot(to.x - b.pos.x, to.z - b.pos.z);
    if (d < 0.003) {
      this.brake(dt);
      return true;
    }
    const err = wrap(Math.atan2(to.x - b.pos.x, to.z - b.pos.z) - b.heading);
    b.heading = wrap(b.heading + THREE.MathUtils.clamp(err, -TURN * dt, TURN * dt));
    const target = speed * Math.max(0, Math.cos(err)) * Math.min(1, 0.3 + d / 0.03);
    this.speed += THREE.MathUtils.clamp(target - this.speed, -ACCEL * 2 * dt, ACCEL * dt);
    b.pos.addScaledVector(b.forward, Math.min(d, this.speed * dt));
    b.vel.copy(b.forward).multiplyScalar(this.speed);
    return false;
  }

  /** Coming out: the door opens, he steps out, turns round, pulls it shut and goes on. */
  private comeOut(e: Exit, dt: number, env: CharacterEnv): void {
    const S = this.sites!;
    const b = this.body, pose = b.pose;
    e.t += dt;
    pose.seat = null;
    pose.sit = 0;
    pose.crouch = 0;
    pose.lean = 0;
    pose.hands[0] = pose.hands[1] = pose.feet[0] = pose.feet[1] = null;
    pose.look = null;
    const outward = Math.atan2(S.doorOut.x, S.doorOut.y);
    const step = this.tmp.set(S.door.x + S.doorOut.x * 0.04, 0, S.door.z + S.doorOut.y * 0.04);
    switch (e.phase) {
      case 'open':
        this.door = Math.min(1, e.t / DOOR_S);
        if (this.door > 0.45 && this.indoors) {
          // he is there behind it, pulling it open
          this.indoors = false;
          b.place(S.inside.x, S.inside.z, outward);
          this.speed = 0;
        }
        this.clipping = true;
        if (!this.indoors) pose.hands[0] = this.knob(S.doorKnobIn);
        if (this.door >= 1) (e.phase = 'walk'), (e.t = 0);
        break;
      case 'walk':
        this.clipping = true;
        if (this.walkStraight(step, dt, WALK * 0.7) || e.t > 5) (e.phase = 'turn'), (e.t = 0);
        break;
      case 'turn': {
        this.brake(dt);
        if (this.turnTo(S.door, dt) || e.t > 2) (e.phase = 'close'), (e.t = 0);
        break;
      }
      case 'close':
        this.brake(dt);
        this.door = Math.max(0, 1 - e.t / DOOR_S);
        pose.hands[1] = this.knob(S.doorKnob);
        pose.lean = 0.1 * Math.sin(Math.PI * this.door);
        pose.look = S.door;
        if (this.door <= 0) {
          this.exit = null;
          this.think = 0.4;
          this.start(e.next, env);
        }
        break;
    }
  }

  /** Debug: marks where his hands touch things (green) and where limbs were pushed out of something (red). */
  showDebug = false;
  private marks: THREE.Mesh[] = [];
  private drawDebug(): void {
    const pts = this.showDebug ? [...this.contacts.map((p) => [p, 0] as const), ...this.body.pushed.map((p) => [p, 1] as const)] : [];
    while (this.marks.length < pts.length) {
      const m = new THREE.Mesh(MARK_GEO, MARK_MATS[0]);
      m.renderOrder = 10;
      this.object.add(m);
      this.marks.push(m);
    }
    this.marks.forEach((m, i) => {
      m.visible = i < pts.length;
      if (!m.visible) return;
      m.position.copy(pts[i][0]);
      m.material = MARK_MATS[pts[i][1]];
    });
  }

  // ── balance on tilted ground

  /** Ground tilt (radians), and how much he widens his stance / holds on / kneels for it (0..1). */
  tilt = 0;
  widen = 0;
  brace = 0;
  kneel = 0;
  /** Which way is downhill (slab xz, unit; zero when level). */
  readonly downhill = new THREE.Vector3();
  private braceHand: THREE.Vector3 | null = null;
  private braceFrom = new THREE.Vector3();

  private resetPose(): void {
    const p = this.body.pose;
    p.seat = null;
    p.sit = 0;
    p.rising = false;
    p.crouch = 0;
    p.lean = 0;
    p.widen = 0;
    p.hands[0] = p.hands[1] = p.feet[0] = p.feet[1] = null;
    p.look = null;
  }

  private readTilt(env: CharacterEnv): void {
    const up = env.up ?? UP;
    this.body.gravityUp.copy(up).normalize();
    this.tilt = Math.acos(THREE.MathUtils.clamp(this.body.gravityUp.y, -1, 1));
    this.downhill.set(-up.x, 0, -up.z);
    if (this.downhill.lengthSq() > 1e-8) this.downhill.normalize();
    const deg = THREE.MathUtils.radToDeg(this.tilt);
    this.widen = smooth(5, 16, deg);
    this.brace = smooth(14, 22, deg);
    this.kneel = smooth(21, 27, deg);
  }

  /**
   * Reactions to tilted ground, over whatever he is doing: a wider stance and a lean (the body stays
   * vertical, body.ts), then crouching low with a hand down on the uphill ground and the other out for
   * balance, then down on one knee. Sudden tilts throw his weight off his feet: he is pushed downhill and
   * takes catch-up steps (body.ts). Seated, he stays seated.
   */
  private balance(dt: number): void {
    const b = this.body, pose = b.pose, a = this.activity;
    pose.widen = this.widen;
    const seated = a?.kind === 'fire' && (a.phase === 'act' || a.phase === 'leave') && a.w > 0.3;
    const inDoor = this.exit !== null || (a?.kind === 'home' && a.phase !== 'travel' && a.phase !== 'turn');
    // pushed by his own weight: a stumbling shuffle downhill, steps catching up (never onto blocked ground)
    const off = Math.hypot(b.imbalance.x, b.imbalance.z);
    // too far over to catch, or ground too steep to stand on: he goes down
    const deg = THREE.MathUtils.radToDeg(this.tilt);
    if (!inDoor && (!seated || deg > 42)) {
      if (off > FALL_OFF && this.clock > this.steadyUntil) return this.fall(this.tmp.copy(b.imbalance).multiplyScalar(0.12 / off));
      if (deg > SLIP_DEG) return this.fall(this.tmp.copy(this.downhill).multiplyScalar(0.06));
    }
    if (!seated && !inDoor && off > 0.04 * HEIGHT) {
      const push = (off - 0.04 * HEIGHT) * 5 * dt;
      this.move(this.tmp.copy(b.imbalance).multiplyScalar(push / off));
    }
    if (seated || inDoor || this.brace <= 0) {
      this.braceHand = null;
      return;
    }
    const fwd = b.forward, right = b.right;
    const k = this.brace;
    pose.crouch = Math.max(pose.crouch, 0.9 * k + 0.6 * this.kneel);
    pose.lean = Math.max(pose.lean, 0.35 * k);
    // the uphill side: a hand down on the ground there (it is nearer), found by probing along gravity
    const uphillSide = right.dot(this.downhill) < 0 ? 1 : 0;
    const sg = uphillSide ? 1 : -1;
    if (k > 0.2) {
      if (!this.braceHand || this.braceHand.distanceTo(b.shoulder[uphillSide]) > 0.6 * HEIGHT) {
        const from = this.braceFrom.copy(b.pos).addScaledVector(right, sg * 0.22 * HEIGHT).addScaledVector(fwd, 0.12 * HEIGHT);
        from.addScaledVector(b.gravityUp, 0.45 * HEIGHT);
        const down = this.tmp2.copy(b.gravityUp).negate();
        this.braceHand = b.reach(from, down, 0.9 * HEIGHT)?.clone() ?? null;
      }
      if (this.braceHand) {
        pose.hands[uphillSide] = this.braceHand;
        this.contacts.push(this.braceHand);
      }
      // the other arm out downhill, for balance
      const other = 1 - uphillSide;
      pose.hands[other] = b.shoulder[other].clone().addScaledVector(right, -sg * 0.24 * HEIGHT).addScaledVector(b.gravityUp, 0.04 * HEIGHT);
    } else this.braceHand = null;
    // steeper: down on the uphill knee, its foot tucked back
    if (this.kneel > 0.05) {
      const knee = this.tmp2.copy(b.pos).addScaledVector(right, sg * 0.06 * HEIGHT).addScaledVector(fwd, 0.02 * HEIGHT);
      pose.feet[uphillSide] = knee.addScaledVector(fwd, -0.24 * HEIGHT * this.kneel).clone();
      pose.crouch = Math.max(pose.crouch, 1.2 + 0.5 * this.kneel);
    }
    void dt;
  }

  private baseColors: THREE.Color[] | null = null;
  /** Darkens him as he goes into the dark of the doorway (lights do not know about walls). */
  private shade(): void {
    const mats = this.body.materials as THREE.MeshStandardMaterial[];
    this.baseColors ??= mats.map((m) => m.color.clone());
    const dark = this.indoors || !this.sites ? 1 : this.clipping ? smooth(0, DARK_DEPTH, -this.distOut(this.body.pos) - 0.004) : 0;
    mats.forEach((m, i) => m.color.copy(this.baseColors![i]).multiplyScalar(1 - 0.93 * dark));
  }

  private swingDoor(): void {
    if (this.sites) this.sites.doorHinge.rotation.y = DOOR_OPEN * ease(this.door);
  }

  /** While he walks through the doorway, everything of him inside the wall is cut away. */
  private updateClip(): void {
    const S = this.sites, parent = this.object.parent;
    if (!this.clipping || !S || !parent) {
      this.clip.copy(NO_CLIP);
      return;
    }
    // the door's plane (just behind the leaf), outward normal; in world space
    const n = this.tmp.set(S.doorOut.x, 0, S.doorOut.y);
    const at = this.tmp2.copy(S.door).addScaledVector(n, -CLIP_DEPTH);
    this.clip.setFromNormalAndCoplanarPoint(n, at);
    parent.updateWorldMatrix(true, false);
    this.clip.applyMatrix4(parent.matrixWorld);
  }

  private phase(a: Activity, p: Activity['phase']): void {
    a.phase = p;
    a.t = 0;
  }

  /** The pose for an activity, blended in by a.w. */
  private perform(a: Activity, _dt: number): void {
    void _dt;
    const S = this.sites!;
    const b = this.body, pose = b.pose, w = a.w;
    const fwd = b.forward, right = b.right;
    const t = this.clock;
    switch (a.kind) {
      case 'fire': {
        // sit down onto the log behind him (and get up again), feet staying put; once seated, now and then
        // hold the hands out to the fire
        pose.seat = S.seat;
        pose.sit = w;
        pose.rising = a.phase === 'leave';
        for (let s = 0; s < 2; s++) pose.feet[s] = this.sitFeet[s].copy(S.seat).addScaledVector(fwd, 0.26 * HEIGHT).addScaledVector(right, (s ? 1 : -1) * 0.075 * HEIGHT);
        // a hand back onto the log while lowering onto it, and pushing off it to get up
        const steady = a.phase === 'act' ? w > 0.08 && w < 0.92 : w > 0.45;
        if (steady) {
          if (!this.touchAt) {
            const from = this.tmp2.copy(S.seat).addScaledVector(right, 0.12 * HEIGHT).addScaledVector(fwd, -0.02 * HEIGHT);
            from.y += 0.3 * HEIGHT;
            this.touchAt = b.reach(from, DOWN, 0.6 * HEIGHT)?.clone() ?? null;
          }
          if (this.touchAt) {
            pose.hands[1] = this.touchAt;
            this.contacts.push(this.touchAt);
          }
        } else this.touchAt = null;
        const warm = a.phase === 'act' && w >= 1 ? smooth(0.2, 0.5, Math.sin((a.t - SIT_S) * 0.35 - 1.2) * 0.5 + 0.5) : 0;
        this.warm += (warm - this.warm) * Math.min(1, _dt * 3);
        if (this.warm > 0.05) {
          for (let s = 0; s < 2; s++) {
            const h = this.handGoal[s].copy(S.seat).addScaledVector(fwd, (0.2 + 0.14 * this.warm) * HEIGHT).addScaledVector(right, (s ? 1 : -1) * 0.06 * HEIGHT);
            h.y += (0.3 + 0.1 * this.warm) * HEIGHT;
            pose.hands[s] = h;
          }
        }
        pose.look = S.fire;
        break;
      }
      case 'chop':
        this.chop(a, pose);
        break;
      case 'fetch': {
        if (this.indoors) {
          // got the spare: out again (the next choice takes him out)
          if (a.t > 0.8) {
            this.activity = null;
            this.think = 0;
          }
          break;
        }
        // bend down and pick it up where it lies
        const at = this.tool.middle;
        pose.crouch = 1.4 * w;
        pose.lean = 0.9 * w;
        pose.look = at;
        if (this.tool.state === 'loose') {
          pose.hands[1] = at;
          this.contacts.push(at);
          if (a.t > 1.1) this.tool.state = 'held';
        } else if (a.t > 1.5) {
          this.activity = null;
          this.think = 0;
        }
        // it slid away meanwhile: go after it
        if (this.tool.state === 'loose' && Math.hypot(at.x - b.pos.x, at.z - b.pos.z) > 0.05) {
          this.activity = null;
          this.think = 0;
        }
        break;
      }
      case 'meadow': {
        // look about; stretch now and then
        const look = this.tmp.copy(b.pos).addScaledVector(fwd, 0.3).addScaledVector(right, Math.sin(t * 0.5) * 0.3);
        look.y += 0.05;
        pose.look = look;
        // now and then crouch and touch the ground in front (or whatever is there: a rock), found by probing
        const touch = a.phase === 'act' ? smooth(0, 0.6, a.t - 1.5) * (1 - smooth(4.2, 5, a.t)) : 0;
        if (touch > 0) {
          if (!this.touchAt) {
            const from = this.tmp2.copy(b.pos).addScaledVector(fwd, 0.22 * HEIGHT).addScaledVector(right, 0.08 * HEIGHT);
            from.y += 0.45 * HEIGHT;
            this.touchAt = b.reach(from, DOWN, 0.6 * HEIGHT)?.clone() ?? null;
          }
          if (this.touchAt) {
            pose.crouch = 1.5 * touch;
            pose.lean = 0.9 * touch;
            pose.hands[1] = this.touchAt;
            pose.look = this.touchAt;
            this.contacts.push(this.touchAt);
          }
        } else this.touchAt = null;
        const stretch = smooth(0.85, 1, Math.sin(t * 0.4 + 1)) * w * (touch > 0 ? 0 : 1);
        if (stretch > 0.05) {
          for (let s = 0; s < 2; s++) {
            pose.hands[s] = b.shoulder[s].clone().addScaledVector(UP, (0.3 * HEIGHT) * stretch).addScaledVector(right, (s ? 1 : -1) * 0.02 * HEIGHT);
          }
        }
        if (a.phase === 'act' && a.t > a.span && this.needs.roam > 0.1) {
          // another spot
          this.activity = null;
          this.think = 0;
        }
        break;
      }
      case 'shelter': {
        // arms folded, hunched, watching the rain
        pose.lean = 0.12 * w;
        const chest = this.tmp.copy(b.neck).addScaledVector(fwd, 0.09 * HEIGHT);
        chest.y -= 0.12 * HEIGHT;
        if (w > 0.1) for (let s = 0; s < 2; s++) pose.hands[s] = chest.clone().addScaledVector(right, (s ? -1 : 1) * 0.06 * HEIGHT);
        // under a tree: lean a hand on the trunk instead
        if (this.trunk && w > 0.1) {
          const from = this.tmp2.copy(b.shoulder[0]);
          const dir = new THREE.Vector3(this.trunk.x - from.x, 0, this.trunk.z - from.z).normalize();
          dir.y = -0.25;
          const on = b.reach(from, dir.normalize(), 0.5 * HEIGHT);
          if (on) {
            pose.hands[0] = on.clone();
            this.contacts.push(pose.hands[0]);
          }
        }
        pose.look = this.tmp2.copy(b.pos).addScaledVector(fwd, 0.3).addScaledVector(right, Math.sin(t * 0.3) * 0.2);
        break;
      }
      default:
        break;
    }
  }

  /** The axe stroke: raise over the head, swing down onto the block, pull it out, again. */
  private axeGrip = new THREE.Vector3();
  private axeDir = new THREE.Vector3(0, 1, 0);
  private chop(a: Activity, pose: Body['pose']): void {
    const w = a.w;
    // he takes the axe out of the block, and leaves it there when done
    if (w > 0.5 && this.tool.state === 'block') this.tool.state = 'held';
    if (a.phase === 'leave' && w < 0.5 && this.tool.state === 'held') this.tool.state = 'block';
    const S = this.sites!;
    const b = this.body;
    const fwd = b.forward;
    const base = this.tmp.copy(b.pos);
    // where the hands must be for the axe head to land on the block, for a handle direction (front, up)
    const onBlock = (d0: number, d1: number) => {
      const len = Math.hypot(d0, d1), reach = 0.34 * HEIGHT;
      const front = (S.block.x - base.x) * fwd.x + (S.block.z - base.z) * fwd.z - (d0 / len) * reach;
      const up = S.block.y + 0.002 - base.y - (d1 / len) * reach;
      return [front / HEIGHT, up / HEIGHT];
    };
    // keyframes of (grip in front / up, handle direction in front / up), in body heights
    const K = [
      { u: 0, g: onBlock(0.45, -0.6), d: [0.45, -0.6] }, // axe resting in the block
      { u: 0.42, g: [0.0, 1.02], d: [-0.6, 0.6] }, // raised over the head
      { u: 0.52, g: [0.02, 1.05], d: [-0.4, 0.9] },
      { u: 0.62, g: onBlock(0.7, -0.5), d: [0.7, -0.5] }, // strike
      { u: 0.8, g: onBlock(0.55, -0.6), d: [0.55, -0.6] },
      { u: 1, g: onBlock(0.45, -0.6), d: [0.45, -0.6] },
    ];
    const u = (this.clock * 0.55) % 1;
    let i = 0;
    while (i < K.length - 2 && K[i + 1].u <= u) i++;
    const k0 = K[i], k1 = K[i + 1];
    const f = ease((u - k0.u) / (k1.u - k0.u));
    const g = [k0.g[0] + (k1.g[0] - k0.g[0]) * f, k0.g[1] + (k1.g[1] - k0.g[1]) * f];
    const d = [k0.d[0] + (k1.d[0] - k0.d[0]) * f, k0.d[1] + (k1.d[1] - k0.d[1]) * f];
    const strike = u > 0.55 && u < 0.85 ? 1 : 0;
    const grip = this.axeGrip.copy(base).addScaledVector(fwd, g[0] * HEIGHT);
    grip.y += g[1] * HEIGHT;
    this.axeDir.copy(fwd).multiplyScalar(d[0]).addScaledVector(UP, d[1]).normalize();
    if (w > 0.5) {
      pose.hands[0] = grip.clone();
      pose.hands[1] = grip.clone().addScaledVector(this.axeDir, 0.12 * HEIGHT);
    } else {
      // reach for it on the block
      const at = this.tmp2.copy(S.block);
      at.y += 0.3 * HEIGHT;
      pose.hands[1] = at.clone();
    }
    pose.lean = 0.1 + strike * 0.25 * w - (u > 0.35 && u < 0.55 ? 0.08 : 0);
    pose.crouch = 0.15 * w + strike * 0.15 * w;
    pose.look = S.block;
    for (let s = 0; s < 2; s++) pose.feet[s] = b.pos.clone().addScaledVector(b.right, (s ? 1 : -1) * 0.1 * HEIGHT).addScaledVector(fwd, (s ? -0.03 : 0.04) * HEIGHT);
  }

  private restAxe(): void {
    this.poseAxe();
  }

  /** Puts the axe where it is: in the block, in his hands (chopping or carried), or loose (its own physics). */
  private poseAxe(dt = 0): void {
    const S = this.sites;
    if (!S) return;
    const T = this.tool, b = this.body;
    const a = this.activity;
    if (T.state === 'held') {
      const chopping = a?.kind === 'chop' && (a.phase === 'act' || a.phase === 'leave') && a.w > 0.5;
      if (chopping) {
        // along the stroke's handle direction, from the lower hand
        const dir = this.tmp.copy(this.axeDir);
        T.place(this.tmp2.copy(b.hand[0]).addScaledVector(dir, -0.03 * HEIGHT), dir, b.right);
      } else {
        // carried in the right hand, hanging along the forearm, head down
        const dir = this.tmp.subVectors(b.hand[1], b.elbow[1]).normalize();
        T.place(this.tmp2.copy(b.hand[1]).addScaledVector(dir, -0.06 * HEIGHT), dir, b.forward);
      }
      T.object.visible = !this.indoors;
    } else if (T.state === 'block') {
      // stuck in the block: the head in it, the handle sticking up and out
      const up = this.tmp.set(-0.35, 1, 0.25).normalize();
      const at = this.tmp2.copy(S.block).addScaledVector(up, 0.36 * HEIGHT);
      at.y += 0.002;
      T.place(at, up.negate(), new THREE.Vector3(0, 0, 1));
      T.object.visible = true;
    } else T.update(dt, this.body.gravityUp, this.solids, this.width);
  }

  // ── walking

  private setRoute(r: Route): void {
    this.route = r;
    this.along = 0;
    const p = r.path;
    this.lengths = [0];
    for (let k = 2; k < p.length; k += 2) this.lengths.push(this.lengths[this.lengths.length - 1] + Math.hypot(p[k] - p[k - 2], p[k + 1] - p[k - 1]));
  }

  /** Point at distance s along the route. */
  private pointAt(s: number, out: THREE.Vector3): THREE.Vector3 {
    const p = this.route!.path, L = this.lengths;
    if (s >= L[L.length - 1]) return out.set(p[p.length - 2], 0, p[p.length - 1]);
    let i = 0;
    while (i < L.length - 2 && L[i + 1] < s) i++;
    const f = (s - L[i]) / Math.max(1e-9, L[i + 1] - L[i]);
    return out.set(p[2 * i] + (p[2 * i + 2] - p[2 * i]) * f, 0, p[2 * i + 1] + (p[2 * i + 3] - p[2 * i + 1]) * f);
  }

  /** Steers along the route towards a point a little ahead (pure pursuit). True once there. */
  private steer(dt: number, max: number): boolean {
    const b = this.body, r = this.route;
    if (!r) return true;
    const p = r.path, L = this.lengths;
    // progress: the closest point on the route, not going backwards
    let best = this.along, bd = Infinity;
    for (let i = 0; i < L.length - 1; i++) {
      if (L[i + 1] < this.along - 0.01) continue;
      const ax = p[2 * i], az = p[2 * i + 1], dx = p[2 * i + 2] - ax, dz = p[2 * i + 3] - az;
      const len2 = dx * dx + dz * dz || 1e-9;
      const f = THREE.MathUtils.clamp(((b.pos.x - ax) * dx + (b.pos.z - az) * dz) / len2, 0, 1);
      const d = Math.hypot(ax + dx * f - b.pos.x, az + dz * f - b.pos.z);
      if (d < bd - 1e-6) (bd = d), (best = L[i] + f * Math.sqrt(len2));
      if (L[i] > this.along + 0.15) break;
    }
    this.along = Math.max(this.along, best);
    const total = L[L.length - 1];
    const end = this.pointAt(total, this.tmp2);
    const left = Math.hypot(end.x - b.pos.x, end.z - b.pos.z);
    if (left < ARRIVE) {
      this.brake(dt);
      return this.speed < 0.01;
    }
    // the point ahead must be in clear sight, or he would cut a corner through something
    let ahead = (max > WALK ? 1.5 : 1) * LOOKAHEAD;
    this.pointAt(this.along + ahead, this.carrot);
    while (ahead > 0.004 && !Number.isFinite(this.nav.segmentCost(b.pos.x, b.pos.z, this.carrot.x, this.carrot.z))) {
      ahead *= 0.6;
      this.pointAt(this.along + ahead, this.carrot);
    }
    const want = Math.atan2(this.carrot.x - b.pos.x, this.carrot.z - b.pos.z);
    const err = wrap(want - b.heading);
    b.heading = wrap(b.heading + THREE.MathUtils.clamp(err, -TURN * dt, TURN * dt));
    // slow for sharp turns and on the way in
    const target = max * Math.max(0, Math.cos(err)) ** 2 * Math.min(1, 0.25 + left / 0.05);
    this.speed += THREE.MathUtils.clamp(target - this.speed, -ACCEL * 2 * dt, ACCEL * dt);
    this.move(b.forward.multiplyScalar(this.speed * dt));
    b.vel.copy(b.forward).multiplyScalar(this.speed);
    return false;
  }

  /** Moves by `d` (xz), never from walkable ground onto blocked: slides along the edge instead. */
  private move(d: THREE.Vector3): void {
    const p = this.body.pos, nav = this.nav;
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

  /** Turns towards a point; true once facing it. */
  private turnTo(p: THREE.Vector3, dt: number): boolean {
    const b = this.body;
    const err = wrap(Math.atan2(p.x - b.pos.x, p.z - b.pos.z) - b.heading);
    b.heading = wrap(b.heading + THREE.MathUtils.clamp(err, -TURN * 0.6 * dt, TURN * 0.6 * dt));
    return Math.abs(err) < 0.08;
  }

  /** For debug views: the steering target. */
  get lookahead(): THREE.Vector3 | null {
    return this.activity?.phase === 'travel' ? this.carrot : null;
  }

  dispose(): void {
    this.object.traverse((o) => (o as THREE.Mesh).geometry?.dispose());
  }
}
