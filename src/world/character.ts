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
import { Body, HEIGHT, type Look } from './body';
import { Outfit, type Wardrobe } from './outfit';
import type { Field, RowState } from './field';
import type { Route } from './nav';
import { BodySolids, type SolidShape } from './bodySolids';
import { Tumble } from './tumble';
import type { Axe } from './axe';
import { mat } from './build';
import { PartBatch } from './batch';
import type { Agent, Village } from './village';

export type ActivityKind = 'home' | 'fire' | 'chop' | 'meadow' | 'shelter' | 'goto' | 'fetch' | 'talk' | 'pet' | 'play' | 'forage' | 'ski' | 'tend' | 'water' | 'farm' | 'peek' | 'climb';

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
  /** Places to sit on the log by the fire (its top), and the fire. */
  seats: THREE.Vector3[];
  fire: THREE.Vector3;
  /** Whether the campfire and the woodpile are on the slab (a narrow card, or a close look, may leave them off it). */
  fireHere: boolean;
  pileHere: boolean;
  /** The woodpile (sticks to throw for the dog). */
  pile: THREE.Vector3;
  /** The top of the chopping block. */
  block: THREE.Vector3;
  /** The well (where to stand, the crank's handle, and winding it), and the rain barrel's top. */
  well: { at: THREE.Vector3; stand: THREE.Vector3; handle: THREE.Object3D; wind: (depth: number, angle: number) => void } | null;
  barrel: THREE.Vector3 | null;
  /** A tree near the front edge to tie a climbing rope to (its trunk's foot), if any. */
  climbTree: THREE.Vector3 | null;
  /** The ground they keep to (slab space): all of the slab, unless it shows more land than they would walk. */
  range: { x0: number; x1: number; z0: number; z1: number };
  /** Whether the slab's front edge is near enough to that ground to walk to (to look over it). */
  edgeNear: boolean;
  /** The field (field.ts), and turning its own coordinates into slab space. */
  field: { field: Field; toSlab: (v: THREE.Vector3) => THREE.Vector3 } | null;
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
  /** One-person things it has claimed (village.ts), freed when it ends. */
  claims: string[];
  /** On the log: where he sits. */
  seat?: THREE.Vector3;
  /** Foraging: which bush, and berries picked. */
  bush?: number;
  picked?: number;
  /** Talking: with whom. */
  partner?: Character;
  /** Playing with the dog: getting a stick, throwing it, waiting for it, picking it up. */
  stage?: 'stick' | 'throw' | 'wait' | 'pick' | 'on' | 'tour' | 'back' | 'off' | 'log' | 'carry' | 'lay' | 'light' | 'crank' | 'fill' | 'pour' | 'edge' | 'look' | 'retreat' | 'fetch' | 'tie' | 'belay' | 'coil' | 'wait' | 'turn' | 'over' | 'return' | 'give' | 'take' | 'ready' | 'collect' | 'stow';
  /** time in the stage; throws so far; where to throw */
  st?: number;
  throws?: number;
  target?: THREE.Vector3;
}

const UP = new THREE.Vector3(0, 1, 0);
/** What an outing they take together (skiing, climbing) scores: more than anything else does. */
const OUTING = 8;
const DOWN = new THREE.Vector3(0, -1, 0);
/** Work that needs both hands: after dark the lantern is set down beside him first (and picked up after). */
const HANDS_BUSY: ReadonlySet<ActivityKind> = new Set<ActivityKind>(['chop', 'tend', 'pet', 'forage', 'water', 'farm']);
/** The carried lantern's middle below his hand; its middle above the ground it stands on; bending to it and up (s). */
const LANTERN_HANG = 0.11 * HEIGHT;
const LANTERN_MID = 0.046 * HEIGHT;
const LANTERN_BEND_S = 1.3;
/** Where to set it down, tried in turn: (right, forward) of where he stands, in body heights (his left hand, so left first). */
const LANTERN_SPOTS = [[-0.24, 0.08], [-0.26, -0.08], [-0.16, -0.2], [0.24, 0.06], [0, -0.26], [-0.34, 0.2], [0.3, -0.12]];
const MARK_GEO = new THREE.SphereGeometry(0.0022, 8, 6);
const MARK_MATS = ['#3cff6e', '#ff3c3c'].map((c) => {
  const m = new THREE.MeshBasicMaterial({ color: c, depthTest: false, transparent: true });
  // drawn as they are (not graded or paper-tinted)
  m.userData.paperTint = true;
  return m;
});
/** How long opening and closing the door take. */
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

/**
 * Off the card: someone out when the card changed for a smaller one, standing where the slab no longer
 * reaches, stays there (unseen, not moving: nobody wanders in from beyond the edge) until a card shows that
 * place again; after this many hours of the world's time out there, they are home. (The dog too.)
 */
export const AWAY_HOURS = 24;

export interface CharacterState {
  indoors: boolean;
  x: number;
  z: number;
  heading: number;
  needs: Record<string, number>;
  wet: number;
  /** Off the card (out where the slab no longer reaches) since this hour of the world's time (AWAY_HOURS). */
  away?: number;
}

export class Character implements Agent {
  /** The body (add to the bridge surface). */
  readonly object = new THREE.Group();
  /** The axe, shared with the others (village.ts). */
  get tool(): Axe {
    return this.village.axe;
  }
  get nav() {
    return this.village.nav;
  }
  readonly body: Body;
  /** What is solid for his body (limbs stay out, hands land on it). */
  readonly solids = new BodySolids();
  /** Needs, 0..1. */
  readonly needs = { chores: 0.7, roam: 0.5, warmth: 0.25, rest: 0.1, social: 0.3, water: 0.5 };
  /** The latest scores, for the debug view. */
  scores: Partial<Record<ActivityKind, number>> = {};
  private _activity: Activity | null = null;
  /** What he is doing; changing it frees what the old one claimed. */
  get activity(): Activity | null {
    return this._activity;
  }
  set activity(a: Activity | null) {
    const old = this._activity;
    if (old && old !== a) {
      this.lastDone[old.kind] = this.clock;
      // interrupted while setting the lantern down: it stays where it got to (in his hand, or on the ground)
      if (this.lanternMove && !this.lanternFetch) this.lanternMove = null;
      if (old.kind === 'ski') (this.onSkis = false), (this.carrySkis = 0);
      if (old.kind === 'tend') this.carrying = false;
      if (old.kind === 'water') this.pailFull = 0;
      if (old.kind === 'climb') (this.carryingRope = false), (this.climbing = false);
      if (old.kind === 'farm' && this.farm && this.sites?.field) {
        // stopped half way: the row is left as it was (the work there is lost)
        this.sites.field.field.progress[this.farm.row] = 0;
        this.farm = null;
      }
      for (const k of old.claims) this.village.release(k, this);
      // a stick in hand is put down where he stands
      if (old.kind === 'play') {
        if (this.village.stick.holder === this) this.village.stick.drop(new THREE.Vector3(0, 0.02, 0));
        this.village.stickThrown = false;
      }
    }
    this._activity = a;
  }
  readonly radius = 0.009;
  /** Where he is: his feet, or his pelvis while down. */
  get pos(): THREE.Vector3 {
    return this.tumble ? this.body.pelvis : this.body.pos;
  }
  get pushable(): boolean {
    const a = this.activity;
    if (this.indoors || this.tumble || this.exit) return false;
    if (a && (a.kind === 'fire' || a.kind === 'home' || (a.kind === 'fetch' && this.fetchFrom === 'house')) && a.phase !== 'travel' && a.phase !== 'turn') return false;
    return true;
  }
  nudge(d: THREE.Vector3): void {
    this.move(d);
  }
  shape(): SolidShape | null {
    if (this.indoors || !this.object.visible) return null;
    const p = this.pos;
    if (this.tumble) return { kind: 'ell', x: p.x, y: p.y, z: p.z, rx: 0.12 * HEIGHT, ry: 0.08 * HEIGHT, rz: 0.12 * HEIGHT, rot: 0 };
    return { kind: 'cyl', x: p.x, z: p.z, r: 0.075 * HEIGHT, y0: p.y + 0.05 * HEIGHT, y1: p.y + 0.9 * HEIGHT };
  }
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
  private lastDone: Partial<Record<ActivityKind, number>> = {};
  private clock = 0;
  private dryFor = 0;
  private gotoTarget: THREE.Vector3 | null = null;
  private standAt: (x: number, z: number) => number = () => 0;
  exit: Exit | null = null;
  /** The cabin door, 0 shut .. 1 open (shared). */
  private get door(): number {
    return this.village.door;
  }
  private set door(v: number) {
    this.village.door = v;
  }
  /** Cuts him off at the doorway (world space), while he walks through it. */
  private clip = new THREE.Plane().copy(NO_CLIP);
  private clipping = false;
  private width = 1;
  /** The slab's depth (land units): its front edge. */
  private depth = 1;
  private readonly carrot = new THREE.Vector3();
  private tmp = new THREE.Vector3();
  private tmp2 = new THREE.Vector3();

  /** Seasonal clothes (outfit.ts). */
  readonly outfit: Outfit;
  private batch: PartBatch;

  constructor(readonly village: Village, readonly name: string, look: Look, wardrobe: Wardrobe) {
    this.body = new Body((x, z) => this.standAt(x, z), look);
    this.object.add(this.body.object);
    this.outfit = new Outfit(this.body, look, wardrobe);
    this.object.add(this.outfit.object);
    // clipped, shaded and wetted with him
    for (const m of this.outfit.materials) {
      Object.assign(m.userData, { porosity: 0.9, wetGloss: 0.15, wetSelf: this.body.wet });
      this.body.materials.push(m);
    }
    // one clip plane, always there (adding one later would recompile the shaders); far away unless needed
    for (const m of this.body.materials) m.clippingPlanes = [this.clip];
    // body and clothes are drawn as one (batch.ts); cut off at the doorway and wetted like them
    const whole = mat('#ffffff');
    Object.assign(whole.userData, { porosity: 0.85, wetGloss: 0.2, wetSelf: this.body.wet });
    whole.clippingPlanes = [this.clip];
    this.batch = new PartBatch(this.object, [this.body.object, this.outfit.object], whole);
    this.object.visible = false;
    // the skis and poles exist from the start (hidden), so every material is patched with the rest
    this.poseGear();
    this.poseSkiLoad();
    this.poseLog();
    this.poseLantern(0);
    this.posePail();
    this.poseTool();
    this.poseRope();
    this.poseRope();
  }

  /**
   * A new slab (the village has rebuilt the walkable grid). `stand` is what his feet stand on (the terrain
   * or a raised top: a step, the cabin floor).
   */
  layout(width: number, depth: number, stand: (x: number, z: number) => number, solids: SolidShape[], sites: CharacterSites): void {
    this.width = width;
    this.depth = depth;
    // feet sink most of the way into snow; skis ride on it
    this.standAt = (x, z) => {
      // on the rope over the edge, there is no ground under him
      if (this.climbing) return -10;
      const d = this.village.snow?.depthAt(x, z) ?? 0;
      return stand(x, z) + (this.onSkis ? d + 0.014 * HEIGHT : d * 0.2);
    };
    this.solids.ground = (x, z) => (this.climbing ? -10 : stand(x, z));
    this.solids.shapes = solids;
    this.body.solids = this.solids;
    this.sites = sites;
    this.ready = true;
    // start over from home
    this.indoors = true;
    this.activity = null;
    this.route = null;
    this.exit = null;
    this.tumble = null;
    this.resetLantern();
  }

  /** What to keep of him across a reload or a new layout (see world `saveState`). */
  saveState(): CharacterState {
    const b = this.body;
    // on the rope over the edge there is no putting him back: he starts at home
    if (this.away) return { indoors: false, ...this.away, needs: { ...this.needs }, wet: b.wet.value };
    return { indoors: this.indoors || !!this.exit || this.climbing, x: b.pos.x, z: b.pos.z, heading: b.heading, needs: { ...this.needs }, wet: b.wet.value };
  }

  /**
   * Off the card: where he stood (slab coordinates of this layout) and since when (world hours; -1: from the
   * next update). Unseen and still until a card shows that place again, or home after AWAY_HOURS.
   */
  away: { x: number; z: number; heading: number; away: number } | null = null;

  /**
   * Puts him back as saved (after `layout`): at home, or standing where he was (the nearest free spot), about
   * to choose what to do next. Places keep their place when the card changes (a smaller card shows less of the
   * world): if where he stood is now off the slab, he stays out there, unseen (`away`), until a card shows it
   * again; if nowhere free is near it, he starts at home.
   */
  loadState(s: CharacterState): void {
    Object.assign(this.needs, s.needs);
    this.body.wet.value = s.wet ?? 0;
    this.activity = null;
    this.route = null;
    this.exit = null;
    this.tumble = null;
    this.resetLantern();
    this.climbing = false;
    this.carryingRope = false;
    this.carrySkis = 0;
    this.onSkis = false;
    this.indoors = true;
    this.away = null;
    const inside = Math.abs(s.x) < this.width / 2 - 0.02 && s.z > 0.02 && s.z < this.depth - 0.02;
    if (!s.indoors && !inside) {
      this.away = { x: s.x, z: s.z, heading: s.heading, away: s.away ?? -1 };
      return;
    }
    const at = s.indoors || !this.nav ? null : this.nav.nearestFree(s.x, s.z, 0.03);
    if (!at) return;
    this.indoors = false;
    this.body.resume(at[0], at[1], s.heading);
    this.think = 0;
  }

  /** Back at home, doing nothing yet (after a long time unseen). */
  goHome(): void {
    this.away = null;
    this.activity = null;
    this.carrySkis = 0;
    this.onSkis = false;
    this.route = null;
    this.exit = null;
    this.tumble = null;
    this.resetLantern();
    this.climbing = false;
    this.carryingRope = false;
    this.indoors = true;
  }

  /** Debug: walk to (x, z) and stand there a while. */
  goTo(x: number, z: number): void {
    this.gotoTarget = new THREE.Vector3(x, 0, z);
    this.think = 0;
  }

  /**
   * `active` false hides him (the world is folding) and pauses him; he carries on where he was when it opens. `rise` is how far
   * the hills have risen (1 when open), for his height.
   */
  update(dt: number, env: CharacterEnv, active: boolean, rise: number): void {
    if (!this.ready || !this.sites) return;
    this.clock += dt;
    if (!active) {
      // the world is folded away: he waits where he is, doing what he was doing, until it opens again
      // (like looking away and back), with his lantern out while it is folded
      this.object.visible = false;
      if (this.lanternLight) this.lanternLight.intensity = 0;
      return;
    }
    if (this.away) {
      // off the card: out of sight where he was, until a card shows the place again or a day has gone by
      this.object.visible = false;
      if (this.lanternLight) this.lanternLight.intensity = 0;
      const now = this.village.world.worldHours, A = this.away;
      if (A.away < 0 || now < A.away) A.away = now;
      if (now - A.away > AWAY_HOURS) this.goHome();
      this.finishFrame(dt);
      return;
    }
    this.object.position.y = 0;
    this.object.scale.y = 1;
    void rise;

    this.growNeeds(dt, env);
    this.night = env.night;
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

    // on the rope: the climb scene poses him along the route (climb.ts)
    if (this.climbing) {
      const C = this.village.climb, b = this.body;
      if (!C.climb(dt)) {
        // back over the lip and up: standing at the edge again
        this.climbing = false;
        b.resume(C.edge.x, C.edge.z - 0.004, Math.PI);
        const a = this.activity;
        if (a?.kind === 'climb') (a.stage = 'return'), (a.st = 0);
      } else b.limp(dt, C.pose());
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
    else if (this.lanternFetch) this.fetchLantern(dt, env);
    else if (a) this.run(a, dt, env);
    else this.brake(dt);
    if (!this.indoors) this.balance(dt);
    if (this.tumble) {
      this.finishFrame(dt);
      return;
    }

    if (!this.indoors) {
      // the lantern hand held a little out from the side
      const pose = this.body.pose;
      if (this.lanternOn > 0.05 && this.handFree() && !pose.hands[0]) {
        const b = this.body;
        const h = this.handGoal[0].copy(b.shoulder[0]).addScaledVector(b.forward, 0.08 * HEIGHT).addScaledVector(b.right, -0.06 * HEIGHT);
        h.y -= 0.27 * HEIGHT;
        pose.hands[0] = h;
      }
      this.body.update(dt);
      this.object.visible = true;
    } else this.object.visible = false;
    this.finishFrame(dt);
  }

  private finishFrame(dt: number): void {
    const V = this.village;
    this.outfit.update(dt, V.seasonT, V.season?.cold ?? 0.3, V.windVec, this.object.visible && !this.indoors);
    if (this.baseColors) this.baseColors[0].copy(this.outfit.tunic);
    this.updateClip();
    this.shade();
    this.drawDebug();
    this.poseAxe();
    this.poseStick();
    this.poseGear();
    this.poseSkiLoad();
    this.poseLog();
    this.poseLantern(dt);
    this.posePail();
    this.poseTool();
    if (this.object.visible) this.batch.update();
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
    this.dropLantern();
    this.tumble = new Tumble(this.solids, this.width, this.depth, b.pelvis, b.neck, b.forward, b.footPositions, b.vel, push);
    // whatever he holds flies out of his hands
    if (this.tool.state === 'held' && this.tool.holder === this) {
      this.poseAxe();
      this.tool.drop(this.tmp2.copy(b.vel).addScaledVector(push, 1.4).addScaledVector(b.gravityUp, 0.06));
    }
    const st = this.village.stick;
    if (st.state === 'held' && st.holder === this) st.drop(this.tmp2.copy(b.vel).addScaledVector(push, 1.2).addScaledVector(b.gravityUp, 0.05));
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
    // out in the rain his clothes soak (not under shelter); they dry at home, faster by the fire, slowly
    // outside. Wet, he feels the cold more.
    const wet = this.body.wet;
    const a0 = this.activity;
    const sheltered = this.indoors || (a0?.kind === 'shelter' && a0.phase !== 'travel' && a0.phase !== 'turn');
    if (!sheltered && env.rain > 0.02) wet.value = Math.min(1, wet.value + env.rain * 0.07 * dt);
    else {
      const byFire = a0?.kind === 'fire' && a0.phase === 'act';
      wet.value = Math.max(0, wet.value - (this.indoors ? 1 / 90 : byFire ? 1 / 35 : 1 / 300) * dt);
    }
    n.warmth = Math.min(1, n.warmth + 0.012 * wet.value * dt);
    // tired from being out and about; rested at home. Wanting company grows while alone.
    n.rest = THREE.MathUtils.clamp(n.rest + (this.indoors ? -0.012 : 0.0035) * dt, 0, 1);
    n.social = Math.min(1, n.social + 0.006 * dt);
    n.water = Math.min(1, n.water + 0.0035 * dt);
    const a = this.activity;
    if (a?.phase === 'act') {
      if (a.kind === 'fire') n.warmth = Math.max(0, n.warmth - 0.05 * dt);
      if (a.kind === 'chop') n.chores = Math.max(0, n.chores - 0.035 * dt);
      if (a.kind === 'meadow') n.roam = Math.max(0, n.roam - 0.03 * dt);
      if (a.kind === 'forage') (n.chores = Math.max(0, n.chores - 0.03 * dt)), (n.roam = Math.max(0, n.roam - 0.01 * dt));
      if (a.kind === 'talk' || (a.kind === 'fire' && this.company())) n.social = Math.max(0, n.social - 0.04 * dt);
      if (a.kind === 'pet' || a.kind === 'play') (n.social = Math.max(0, n.social - 0.02 * dt)), (n.roam = Math.max(0, n.roam - 0.01 * dt));
    }
    if (this.indoors) n.warmth = Math.max(0, n.warmth - 0.03 * dt);
  }

  /** Someone else sitting on the log too. */
  private company(): Character | null {
    for (const o of this.village.others(this)) {
      const a = o.activity;
      if (a?.kind === 'fire' && a.phase === 'act' && a.w > 0.9) return o;
    }
    return null;
  }

  /** Free for a word: outside, on his feet, not busy with something he can not just stop. */
  available(): boolean {
    if (this.indoors || this.tumble || this.exit || this.brace > 0.3) return false;
    const a = this.activity;
    return !a || a.kind === 'meadow';
  }

  /** Someone wants a word: stop and turn to them; they come over. */
  invite(from: Character): boolean {
    if (!this.available()) return false;
    this.route = null;
    this.activity = { kind: 'talk', phase: 'act', t: 0, goal: this.body.pos.clone(), face: from.body.pos, run: false, span: Infinity, w: 0, claims: [], partner: from };
    return true;
  }

  /** The other villager he could talk to now, if any. */
  private talkable(): Character | null {
    for (const o of this.village.others(this)) if (o.available() && o.needs.social > 0.25) return o;
    return null;
  }

  /** The nearest berry bush with ripe berries that nobody else is picking (index), or -1. */
  private forageBush(): number {
    const V = this.village, B = V.bushes, s = V.season;
    if (!B || !s) return -1;
    let best = -1, bd = Infinity;
    B.list.forEach((b, i) => {
      if (B.ripe(i, s) <= 0 || !V.free('bush:' + i, this)) return;
      const d = Math.hypot(b.at.x - this.body.pos.x, b.at.z - this.body.pos.z);
      if (d < bd) (bd = d), (best = i);
    });
    return best;
  }

  /** How much he cares to keep the fire going now: little on a summer's day, much at night and in the cold. */
  private fireCare(env: CharacterEnv): number {
    const cold = this.village.season?.cold ?? 0.3;
    const day = 1 - smooth(0.35, 0.6, env.night);
    const summerDay = day * (1 - smooth(0.02, 0.3, cold));
    return Math.max(0.15, 1 - 0.85 * summerDay + 0.3 * this.needs.warmth);
  }

  /** A free place on the log (index), nearest first; -1 if all taken. */
  private freeSeat(): number {
    const S = this.sites!, b = this.body.pos;
    let best = -1, bd = Infinity;
    S.seats.forEach((p, i) => {
      if (!this.village.free('seat:' + i, this)) return;
      const d = Math.hypot(p.x - b.x, p.z - b.z);
      if (d < bd) (bd = d), (best = i);
    });
    return best;
  }

  private score(env: CharacterEnv): Record<ActivityKind, number> {
    const n = this.needs;
    // daylight (for the outings and looking over the edge), and whether he is up by the clock (for the rest:
    // dark winter afternoons and evenings are spent outside too, with a lantern)
    const day = 1 - smooth(0.35, 0.6, env.night);
    const up = this.village.awake(this);
    const dry = 1 - smooth(0.08, 0.3, env.rain);
    const evening = smooth(0.1, 0.3, env.night) * (1 - smooth(0.5, 0.7, env.night));
    const V = this.village;
    // tired: home; and if everyone else is out, he is all the readier to go in (they are not all out at once)
    const othersOut = V.others(this).every((o) => !o.indoors);
    const dog = V.dog;
    const dogFree = dog.available() && V.free('dog', this);
    const cur = this.activity?.kind;
    const s: Record<ActivityKind, number> = {
      // once in, he settles: stays until rested
      home: (V.event('storm') ? 1.6 : 0) + 2.5 * (1 - up) + (env.rain > 0.6 ? 1.4 : 0) + 0.05 + 1.5 * n.rest * n.rest + (othersOut ? 0.3 * n.rest : 0) + (this.indoors ? 0.9 * smooth(0.15, 0.45, n.rest) : 0),
      shelter: env.rain > 0.15 ? 1 + env.rain : 0,
      fire: (0.1 + n.warmth + evening * 0.6 + (this.company() ? 0.3 * n.social : 0)) * dry * (cur === 'fire' || this.freeSeat() >= 0 ? 1 : 0),
      chop: n.chores * up * dry * (V.free('chop', this) ? 1 : 0),
      meadow: n.roam * up * dry * (1 - 0.3 * env.wind),
      goto: this.gotoTarget || cur === 'goto' ? 5 : 0,
      fetch: 0,
      // company: a word with the other villager, a scratch for the dog, a stick thrown for it
      talk: cur === 'talk' ? 1 : this.talkable() ? n.social * 1.1 * up * dry : 0,
      pet: cur === 'pet' ? 1 : dogFree ? (0.25 + 0.5 * n.social + 0.4 * (1 - smooth(0.06, 0.2, dog.pos.distanceTo(this.body.pos)))) * up * dry * (1 - 0.6 * n.rest) : 0,
      // with snow on the ground, getting out means skiing rather than strolling
      // the outings they take together (skiing, climbing) come before everything else while they are on
      ski: cur === 'ski' ? OUTING : V.event('ski') && (V.snow?.mean ?? 0) > 0.005 && this.skiRole() ? OUTING * smooth(0.1, 0.4, day) * (1 - smooth(0.1, 0.4, env.rain)) : 0,
      // the fire: wood on when it burns low, lit again when it is out. On a summer's day hardly anyone
      // bothers; in the evening, at night and in the cold they do
      peek: cur === 'peek' ? 1.5 : V.event('peek') && !!this.sites?.edgeNear && V.free('peek', this) && !V.people.some((o) => o !== this && o.activity?.kind === 'peek') ? 1.6 * day * dry : 0,
      climb: cur === 'climb' ? OUTING : V.event('climb') && this.climbRole() ? OUTING * smooth(0.1, 0.4, day) * smooth(0.1, 0.4, dry) : 0,
      farm: cur === 'farm' ? 1.1 : this.farmRow() ? (0.3 + 0.75 * n.chores) * up * dry : 0,
      water: cur === 'water' ? 1.1 : this.sites?.well && this.sites.barrel && V.free('well', this) ? (0.1 + 0.9 * n.water * n.water) * up * dry : 0,
      tend: cur === 'tend' ? 1.3 : V.free('fire', this) && V.fuel < 0.3 && env.rain < 0.6 ? (0.35 + 0.9 * (1 - V.fuel / 0.3)) * this.fireCare(env) : 0,
      forage: cur === 'forage' ? 1 : this.forageBush() >= 0 ? (0.3 + 0.6 * n.chores) * up * dry : 0,
      play: cur === 'play' ? 1.2 : dogFree && (V.stick.state === 'block' || V.stick.still) && V.free('stick', this) ? (0.2 + 0.4 * n.roam + 0.55 * dog.playful) * up * dry * (1 - 0.6 * n.rest) : 0,
    };
    if ((V.snow?.mean ?? 0) > 0.005 && cur !== 'meadow') s.meadow *= 0.4;
    // what is not on this slab is not there to go to
    const here = this.sites;
    if (here && !here.fireHere) s.fire = s.tend = 0;
    if (here && !here.pileHere) s.chop = s.tend = 0;
    // a cold fire is no place to warm up
    if (cur !== 'fire') s.fire *= 0.25 + 0.75 * V.fireLevel;
    // something done a moment ago is less tempting (so the day is not the same loop over and over)
    for (const k of ['fire', 'chop', 'meadow', 'talk', 'pet', 'play', 'forage', 'ski', 'water', 'farm'] as ActivityKind[]) {
      if (k === cur) continue;
      const last = this.lastDone[k];
      if (last !== undefined) s[k] -= 0.35 * Math.exp(-(this.clock - last) / 90);
    }
    // chopping needs the axe: if it is lying somewhere he goes for it once up (he wants his tool back);
    // if it is lost, he takes the spare from the cabin when he next wants to chop
    const axe = this.tool.state;
    if (V.free('fetch', this)) {
      if (axe === 'loose') s.fetch = Math.max(0.6, s.chop) * up * dry;
      else if (axe === 'house') s.fetch = s.chop;
    }
    if (axe !== 'block' && !(axe === 'held' && this.tool.holder === this)) s.chop = 0;
    if (n.social < 0.05 && cur !== 'talk') s.talk = 0;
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
    // the lantern left on the ground: back for it before anything else
    if (this.goForLantern()) return;
    // going in: see it through
    if ((cur?.kind === 'home' || cur?.kind === 'fetch') && (cur.phase === 'open' || cur.phase === 'enter' || cur.phase === 'close')) return;
    // playing with the dog: see the game through (it ends itself)
    if (cur?.kind === 'play' && cur.phase === 'act' && !(env.rain > 0.3 || this.village.awake(this) < 0.5) && !this.village.event('ski') && !this.village.event('climb')) return;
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
      // (a fresh start: they stay in until the world is open and someone is looking)
      if (kind !== 'home' && !this.village.keepIn) this.exit = { phase: 'open', t: 0, next: kind };
      return;
    }
    const V = this.village;
    const doorStep = this.tmp.set(S.door.x + S.doorOut.x * 0.035, 0, S.door.z + S.doorOut.y * 0.035);
    let goal: THREE.Vector3 | null = null, face: THREE.Vector3 | null = null;
    let span = 20 + Math.random() * 10;
    const claims: string[] = [];
    let seat: THREE.Vector3 | undefined, partner: Character | undefined;
    let stage: Activity['stage'];
    switch (kind) {
      case 'home':
        goal = doorStep.clone();
        face = S.door.clone();
        span = Infinity;
        break;
      case 'fire': {
        // in front of the log, back to it, facing the fire; then sit down onto it
        const i = this.freeSeat();
        if (i < 0) break;
        seat = S.seats[i];
        claims.push('seat:' + i);
        const toFire = this.tmp2.subVectors(S.fire, seat).setY(0).normalize();
        goal = seat.clone().addScaledVector(toFire, 0.03);
        face = S.fire.clone().addScaledVector(this.tmp2.subVectors(seat, S.seats[0]).setY(0), 1);
        break;
      }
      case 'chop': {
        claims.push('chop');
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
        let bd = Infinity, bi = -1;
        S.shelters.forEach((sh, i) => {
          if (!V.free('shelter:' + i, this)) return;
          const d = Math.hypot(sh.at.x - b.pos.x, sh.at.z - b.pos.z);
          if (d < bd) (bd = d), (bi = i), (goal = sh.at.clone()), (face = sh.face.clone()), (this.trunk = sh.trunk ?? null);
        });
        if (bi >= 0) claims.push('shelter:' + bi);
        span = Infinity;
        break;
      }
      case 'talk': {
        // over to the other one, who stops and waits; stand a little apart, facing them
        const o = this.talkable();
        if (!o || !o.invite(this)) break;
        partner = o;
        const away = this.tmp2.subVectors(b.pos, o.body.pos).setY(0);
        if (away.lengthSq() < 1e-8) away.set(1, 0, 0);
        goal = o.body.pos.clone().addScaledVector(away.normalize(), 0.042);
        face = o.body.pos;
        span = 10 + Math.random() * 8;
        break;
      }
      case 'pet': {
        // to the dog's side; it waits, wagging
        if (!V.claim('dog', this)) break;
        claims.push('dog');
        const d = V.dog;
        goal = d.pos.clone().addScaledVector(d.right, (Math.random() < 0.5 ? 1 : -1) * 0.034);
        face = d.pos;
        span = 6 + Math.random() * 5;
        break;
      }
      case 'play': {
        // a stick from the woodpile first
        if (!V.claim('dog', this) || !V.claim('stick', this)) {
          V.release('dog', this);
          break;
        }
        claims.push('dog', 'stick');
        // the one lying about from last time, or a new one from the pile
        const from = V.stick.state === 'loose' ? V.stick.middle : S.pile;
        const at = this.nav.nearestFree(from.x, from.z, 0.12);
        if (!at) break;
        goal = new THREE.Vector3(at[0], 0, at[1]);
        if (V.stick.state === 'loose') goal.addScaledVector(this.tmp2.subVectors(goal, from).setY(0).normalize(), 0.02);
        face = from.clone();
        stage = 'stick';
        span = Infinity;
        break;
      }
      case 'forage': {
        // up to a bush, facing it
        const i = this.forageBush();
        if (i < 0) break;
        const bush = V.bushes!.list[i];
        claims.push('bush:' + i);
        const away = this.tmp2.subVectors(b.pos, bush.at).setY(0);
        if (away.lengthSq() < 1e-8) away.set(0, 0, 1);
        const at = bush.at.clone().addScaledVector(away.normalize(), bush.r + 0.022);
        const f = this.nav.nearestFree(at.x, at.z, 0.05);
        if (!f) break;
        goal = new THREE.Vector3(f[0], 0, f[1]);
        face = bush.at.clone();
        span = 30;
        this.forageI = i;
        break;
      }
      case 'ski': {
        // together: one fetches both pairs from the door, the other waits at the meeting spot out front
        const role = this.skiRole();
        if (!role) break;
        const T = V.skiTrip;
        claims.push('ski:' + role);
        const out = this.tmp2.set(S.doorOut.x, 0, S.doorOut.y);
        if (role === 'fetch') {
          const m = this.nav.nearestFree(S.door.x + out.x * 0.11, S.door.z + out.z * 0.11, 0.08);
          if (!m) break;
          T.meet.set(m[0], 0, m[1]);
          T.stage = 'gather';
          T.handedBack = false;
          goal = doorStep.clone();
          face = S.door.clone();
          stage = 'fetch';
        } else {
          const side = this.tmp.set(-out.z, 0, out.x);
          const f = this.nav.nearestFree(T.meet.x + side.x * 0.03, T.meet.z + side.z * 0.03, 0.05);
          if (!f) break;
          goal = new THREE.Vector3(f[0], 0, f[1]);
          face = T.meet.clone().addScaledVector(side, -1);
          stage = 'wait';
        }
        span = Infinity;
        break;
      }
      case 'farm': {
        // to the nearer end of a row that needs the season's work
        const job = this.farmRow();
        if (!job) break;
        claims.push('row:' + job.row);
        const F = S.field!;
        const [a0, b0] = F.field.rowEnds(job.row).map((v) => F.toSlab(v));
        const near = a0.distanceTo(b.pos) < b0.distanceTo(b.pos);
        this.farm = { row: job.row, work: job.work, from: near ? a0 : b0, to: near ? b0 : a0, flip: !near };
        goal = this.farm.from.clone();
        face = this.farm.to.clone();
        stage = 'tour';
        span = Infinity;
        break;
      }
      case 'peek': {
        // somewhere along the front edge: to the last safe ground before it
        claims.push('peek');
        for (let k = 0; k < 20 && !goal; k++) {
          const x = S.range.x0 + 0.1 + Math.random() * (S.range.x1 - S.range.x0 - 0.2);
          const f = this.nav.nearestFree(x, this.depth - 0.07, 0.05);
          if (f && f[1] > this.depth - 0.12) {
            goal = new THREE.Vector3(f[0], 0, f[1]);
            this.edgeAt.set(f[0], 0, this.depth - 0.016);
          }
        }
        face = this.edgeAt.clone();
        stage = 'edge';
        span = Infinity;
        break;
      }
      case 'climb': {
        const role = this.climbRole();
        const C = V.climb, T = S.climbTree;
        if (!role || !T) break;
        claims.push('climb:' + role);
        if (role === 'belay') {
          C.setup(T, this.standAt);
          // the rope is in the cabin: from the doorstep
          goal = doorStep.clone();
          face = S.door.clone();
          stage = 'fetch';
        } else {
          const f = this.nav.nearestFree(C.edge.x, this.depth - 0.07, 0.06);
          if (!f) break;
          goal = new THREE.Vector3(f[0], 0, f[1]);
          face = C.tree.clone();
          stage = 'wait';
        }
        span = Infinity;
        break;
      }
      case 'water': {
        // to the well, beside the crank
        const W = S.well;
        if (!W) break;
        claims.push('well');
        const f = this.nav.nearestFree(W.stand.x, W.stand.z, 0.05);
        if (!f) break;
        goal = new THREE.Vector3(f[0], 0, f[1]);
        face = W.at.clone();
        stage = 'crank';
        span = Infinity;
        break;
      }
      case 'tend': {
        // wood from the pile first
        const at = this.nav.nearestFree(S.pile.x, S.pile.z, 0.12);
        if (!at) break;
        claims.push('fire');
        goal = new THREE.Vector3(at[0], 0, at[1]);
        face = S.pile.clone();
        stage = 'log';
        span = Infinity;
        break;
      }
      case 'fetch':
        claims.push('fetch');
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
    const release = () => {
      for (const k of claims) V.release(k, this);
      if (partner?.activity?.partner === this) partner.activity = null;
    };
    // taken by someone else since he chose it (he chose it before putting the axe down, or coming out of the
    // house): a one-person thing stays one person's; he thinks again
    if (claims.some((k) => !V.free(k, this))) {
      if (partner?.activity?.partner === this) partner.activity = null;
      this.think = 0.3;
      return;
    }
    if (!goal) {
      release();
      this.lastFail[kind] = this.clock;
      return;
    }
    const route = this.nav.findPath(b.pos.x, b.pos.z, goal.x, goal.z);
    if (!route || (kind === 'fetch' && this.fetchFrom === 'ground' && Math.hypot(route.path[route.path.length - 2] - goal.x, route.path[route.path.length - 1] - goal.z) > 0.04)) {
      // an axe he can not get to is as good as lost: he will take the spare
      if (kind === 'fetch' && this.fetchFrom === 'ground') this.tool.lose();
      else this.lastFail[kind] = this.clock;
      release();
      return;
    }
    const end = route.path.length - 2;
    goal.set(route.path[end], 0, route.path[end + 1]);
    this.setRoute(route);
    for (const k of claims) V.claim(k, this);
    this.activity = { kind, phase: 'travel', t: 0, goal, face, run: kind === 'shelter', span, w: 0, claims, seat, partner, stage, st: 0, throws: 0, bush: kind === 'forage' ? this.forageI : undefined, picked: 0 };
  }

  private meadowSpot(): THREE.Vector3 | null {
    const b = this.body.pos;
    for (let t = 0; t < 60; t++) {
      // (anywhere in the front half of the slab; of the ground they keep to, if the slab shows more than that)
      const G = this.sites!.range;
      const x = G.x0 + 0.06 + Math.random() * (G.x1 - G.x0 - 0.12), z = G.z0 + (G.z1 - G.z0) * (0.45 + Math.random() * 0.5);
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
        // carrying a log in both hands, in front of him
        if (this.carrying)
          for (let s = 0; s < 2; s++) {
            const h = this.handGoal[s].copy(b.neck).addScaledVector(b.forward, 0.13 * HEIGHT).addScaledVector(b.right, (s ? 1 : -1) * 0.055 * HEIGHT);
            h.y -= 0.24 * HEIGHT;
            pose.hands[s] = h;
          }
        if (arrived) this.phase(a, 'turn');
        break;
      }
      case 'turn': {
        this.brake(dt);
        const done = !a.face || this.turnTo(a.face, dt);
        const door = a.kind === 'home' || (a.kind === 'fetch' && this.fetchFrom === 'house');
        // the door is one person's at a time: wait for whoever is going through it
        if ((done || a.t > 2) && (!door || this.village.claim('door', this))) this.phase(a, door ? 'open' : 'act');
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
          this.village.release('door', this);
          // in for the spare axe: he has it when he comes out
          if (a.kind === 'fetch' && this.tool.state === 'house') (this.tool.state = 'held'), (this.tool.holder = this);
          this.phase(a, 'act');
        }
        break;
      case 'act':
        // the lantern down first, out of the way
        if (this.setLanternDown(a, dt)) break;
        a.w = Math.min(1, a.w + dt / (a.kind === 'fire' ? SIT_S : 0.8));
        if ((a.kind !== 'ski' && a.kind !== 'farm') || a.stage !== 'tour') this.brake(dt);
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
          // (the lantern left on the ground first)
          if (next && !this.lanternDown) this.start(next, env);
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
        // someone else is going through: wait inside
        if (!this.village.claim('door', this)) {
          e.t = 0;
          break;
        }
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
          this.village.release('door', this);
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
    p.glide = false;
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
        const seat = a.seat ?? S.seats[0];
        pose.seat = seat;
        pose.sit = w;
        pose.rising = a.phase === 'leave';
        for (let s = 0; s < 2; s++) pose.feet[s] = this.sitFeet[s].copy(seat).addScaledVector(fwd, 0.26 * HEIGHT).addScaledVector(right, (s ? 1 : -1) * 0.075 * HEIGHT);
        // a hand back onto the log while lowering onto it, and pushing off it to get up
        const steady = a.phase === 'act' ? w > 0.08 && w < 0.92 : w > 0.45;
        if (steady) {
          if (!this.touchAt) {
            const from = this.tmp2.copy(seat).addScaledVector(right, 0.12 * HEIGHT).addScaledVector(fwd, -0.02 * HEIGHT);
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
            const h = this.handGoal[s].copy(seat).addScaledVector(fwd, (0.2 + 0.14 * this.warm) * HEIGHT).addScaledVector(right, (s ? 1 : -1) * 0.06 * HEIGHT);
            h.y += (0.3 + 0.1 * this.warm) * HEIGHT;
            pose.hands[s] = h;
          }
        }
        pose.look = S.fire;
        // someone beside him: now and then a word, turned to them
        const mate = w >= 1 ? this.company() : null;
        if (mate && Math.sin(this.clock * 0.25 + (this.name < mate.name ? 0 : 2)) > 0.3) {
          pose.look = mate.body.head;
          if (this.talking() && this.warm < 0.05) this.gesture(pose, 0.5);
        }
        break;
      }
      case 'talk':
        this.talk(a, pose, _dt);
        break;
      case 'pet':
        this.pet(a, pose);
        break;
      case 'play':
        this.play(a, pose, _dt);
        break;
      case 'forage':
        this.forage(a, pose, _dt);
        break;
      case 'ski':
        this.ski(a, pose, _dt);
        break;
      case 'tend':
        this.tend(a, pose, _dt);
        break;
      case 'water':
        this.water(a, pose, _dt);
        break;
      case 'farm':
        this.work(a, pose, _dt);
        break;
      case 'peek':
        this.peek(a, pose, _dt);
        break;
      case 'climb':
        this.climbing ? void 0 : this.climbAct(a, pose, _dt);
        break;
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
          if (a.t > 1.1) (this.tool.state = 'held'), (this.tool.holder = this);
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
    if (w > 0.5 && this.tool.state === 'block') (this.tool.state = 'held'), (this.tool.holder = this);
    if (a.phase === 'leave' && w < 0.5 && this.tool.state === 'held' && this.tool.holder === this) (this.tool.state = 'block'), (this.tool.holder = null);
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

  /** The axe while he has it: in both hands chopping, or carried in the right hand. */
  private poseAxe(): void {
    const T = this.tool, b = this.body;
    if (T.state !== 'held' || T.holder !== this) return;
    const a = this.activity;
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
    T.object.visible = !this.indoors && this.object.visible;
  }

  /** A stick in his right hand, held by its end. */
  private poseStick(): void {
    const st = this.village.stick, b = this.body;
    if (st.state !== 'held' || st.holder !== this) return;
    const dir = this.tmp.subVectors(b.hand[1], b.elbow[1]).normalize();
    st.place(this.tmp2.copy(b.hand[1]).addScaledVector(dir, -0.04 * HEIGHT), dir, b.forward);
    st.object.visible = !this.indoors && this.object.visible;
  }

  // ── company

  /** His turn to speak (they take turns; the other one listens). */
  private talking(): boolean {
    const mate = this.activity?.partner ?? this.company();
    const first = !mate || this.name < mate.name;
    return Math.sin(this.clock * 0.8 + (first ? 0 : Math.PI)) > 0;
  }

  /** Talking with his hands: in front of the chest, moving with the words. */
  private gesture(pose: Body['pose'], k: number): void {
    const b = this.body, fwd = b.forward, right = b.right, t = this.clock;
    for (let s = 0; s < 2; s++) {
      if (s === 0 && Math.sin(t * 0.7) < 0) continue; // often only one hand
      const h = this.handGoal[s].copy(b.neck).addScaledVector(fwd, (0.13 + 0.04 * Math.sin(t * 4.3 + s)) * HEIGHT * k);
      h.addScaledVector(right, (s ? 1 : -1) * (0.08 + 0.03 * Math.sin(t * 2.9 + 2 * s)) * HEIGHT);
      h.y -= (0.16 - 0.05 * Math.sin(t * 3.7 + s)) * HEIGHT;
      pose.hands[s] = h;
    }
  }

  private talk(a: Activity, pose: Body['pose'], dt: number): void {
    const o = a.partner;
    const theirs = o?.activity;
    const together = !!o && theirs?.kind === 'talk' && theirs.partner === this && theirs.phase !== 'leave' && !o.tumble;
    if (!together && a.phase === 'act') this.phase(a, 'leave');
    if (!o) return;
    this.turnTo(o.body.pos, dt);
    const near = Math.hypot(o.body.pos.x - this.body.pos.x, o.body.pos.z - this.body.pos.z) < 0.07;
    const look = this.tmp2.copy(o.body.head);
    if (near && a.phase === 'act' && theirs?.phase === 'act') {
      if (this.talking()) this.gesture(pose, a.w);
      // the listener nods now and then
      else look.y += Math.max(0, Math.sin(this.clock * 5)) * 0.012 * HEIGHT * smooth(0.6, 1, Math.sin(this.clock * 0.9));
    }
    pose.look = look.clone();
  }

  /** Scratching the dog: crouched beside it, a hand stroking its back. */
  private pet(a: Activity, pose: Body['pose']): void {
    const d = this.village.dog, b = this.body, w = a.w;
    if (a.phase === 'act' && (a.t > 1.5 && Math.hypot(d.pos.x - b.pos.x, d.pos.z - b.pos.z) > 0.06)) return this.phase(a, 'leave');
    this.turnTo(d.pos, 0.016);
    pose.crouch = 1.25 * w;
    pose.lean = 0.55 * w;
    pose.look = d.head;
    if (w > 0.3) {
      const side = b.right.dot(this.tmp.subVectors(d.pos, b.pos)) > 0 ? 1 : 0;
      const at = d.backPoint(0.5 + 0.35 * Math.sin(this.clock * 2.4), this.handGoal[side]);
      pose.hands[side] = at;
      this.contacts.push(at);
    }
  }

  /**
   * Playing fetch: a stick from the woodpile, out into the open, wait for the dog to sit, throw; it runs
   * after it and brings it back to his feet; he picks it up and throws again, a few times.
   */
  private play(a: Activity, pose: Body['pose'], dt: number): void {
    const V = this.village, st = V.stick, d = V.dog, b = this.body, S = this.sites!;
    const fwd = b.forward, w = a.w;
    a.st = (a.st ?? 0) + dt;
    const end = (): void => {
      if (a.phase === 'act') this.phase(a, 'leave');
    };
    if (a.phase === 'leave') return;
    switch (a.stage) {
      case 'stick': {
        // bend down to the pile and take one (or pick up the one lying here)
        pose.crouch = 1.2 * w;
        pose.lean = 0.8 * w;
        const lying = st.state === 'loose';
        if (lying) this.touchAt = st.middle;
        else if (!this.touchAt) {
          const from = this.tmp2.copy(b.pos).addScaledVector(fwd, 0.2 * HEIGHT);
          from.y += 0.5 * HEIGHT;
          this.touchAt = b.reach(from, this.tmp.subVectors(S.pile, from).normalize(), 0.8 * HEIGHT)?.clone() ?? null;
        }
        if (this.touchAt) pose.hands[1] = this.touchAt;
        pose.look = lying ? st.middle : S.pile;
        if (a.t > 1.1 && a.phase === 'act') {
          this.touchAt = null;
          st.state = 'held';
          st.holder = this;
          // out into the open to throw it
          const spot = this.meadowSpot();
          const route = spot && this.nav.findPath(b.pos.x, b.pos.z, spot.x, spot.z);
          if (!route) return end();
          this.setRoute(route);
          a.goal.set(route.path[route.path.length - 2], 0, route.path[route.path.length - 1]);
          a.face = null;
          a.stage = 'throw';
          a.target = undefined;
          this.phase(a, 'travel');
          a.st = 0;
        }
        break;
      }
      case 'throw': {
        if (st.holder !== this) return end();
        if (!a.target) {
          a.target = this.throwSpot() ?? undefined;
          if (!a.target) return end();
          a.st = 0;
        }
        const ready = d.readyFor(this);
        if (!ready) {
          // wait for the dog to come and sit; hold the stick up for it to see
          this.turnTo(a.target, dt);
          pose.look = d.head;
          pose.hands[1] = this.handGoal[1].copy(b.shoulder[1]).addScaledVector(fwd, 0.12 * HEIGHT).addScaledVector(UP, 0.05 * HEIGHT);
          if (a.st > 14) end();
          this.windUp = 0;
          break;
        }
        // wind up, and throw
        if (!this.turnTo(a.target, dt) && this.windUp === 0) break;
        this.windUp += dt;
        const u = this.windUp;
        const back = smooth(0, 0.4, u) * (1 - smooth(0.45, 0.6, u));
        const over = smooth(0.42, 0.6, u);
        const h = this.handGoal[1].copy(b.shoulder[1]);
        h.addScaledVector(fwd, (-0.16 * back + 0.28 * over) * HEIGHT).addScaledVector(UP, (0.22 * back + 0.12 * over) * HEIGHT);
        pose.hands[1] = h;
        pose.lean = -0.1 * back + 0.25 * over;
        pose.look = a.target;
        if (u > 0.56) {
          st.drop(this.lob(b.hand[1], a.target));
          V.stickThrown = true;
          a.throws = (a.throws ?? 0) + 1;
          a.stage = 'wait';
          a.st = 0;
          this.windUp = 0;
        }
        break;
      }
      case 'wait': {
        // watch it fly and the dog run; it comes back to his feet
        pose.look = st.state === 'held' ? d.head : st.middle;
        this.turnTo(st.state === 'held' ? d.pos : st.middle, dt);
        if (st.state === 'block' || st.state === 'house' || d.gaveUp || a.st > 30) return end();
        if (st.state === 'loose' && st.still && st.middle.distanceTo(b.pos) < 0.07) {
          a.stage = 'pick';
          a.st = 0;
          this.touchAt = null;
        }
        break;
      }
      case 'pick': {
        const at = st.middle;
        if (st.state !== 'loose' || at.distanceTo(b.pos) > 0.09) {
          a.stage = 'wait';
          break;
        }
        this.turnTo(at, dt);
        pose.crouch = 1.4 * Math.min(1, a.st * 2);
        pose.lean = 0.9 * Math.min(1, a.st * 2);
        pose.hands[1] = at;
        pose.look = at;
        this.contacts.push(at);
        if (a.st > 1.1) {
          st.state = 'held';
          st.holder = this;
          // enough? then put it down and go on with the day
          if ((a.throws ?? 0) >= 3 + Math.floor(this.needs.roam * 3)) return end();
          a.stage = 'throw';
          a.target = undefined;
          a.st = 0;
        }
        break;
      }
    }
  }
  private windUp = 0;
  /**
   * A lantern he carries after dark, hanging from his left hand and swinging (a pendulum under real
   * gravity), lighting the ground around him. Its light always exists (at zero by day): adding a light later
   * would recompile every shader.
   */
  private lantern: THREE.Group | null = null;
  private lanternLight: THREE.PointLight | null = null;
  private lanternBob = new THREE.Vector3();
  private lanternVel = new THREE.Vector3();
  private lanternOn = 0;
  private night = 0;
  private buildLantern(): void {
    const g = new THREE.Group();
    const frame = mat('#2e2925', { metalness: 0.4, roughness: 0.6 });
    const glass = new THREE.MeshStandardMaterial({ color: '#ffd9a0', emissive: '#ffb050', emissiveIntensity: 0 });
    glass.userData.lanternGlass = true;
    const s = HEIGHT;
    const body = new THREE.Mesh(new THREE.CylinderGeometry(0.035 * s, 0.035 * s, 0.07 * s, 6), glass);
    const top = new THREE.Mesh(new THREE.ConeGeometry(0.045 * s, 0.03 * s, 6).translate(0, 0.05 * s, 0), frame);
    const base = new THREE.Mesh(new THREE.CylinderGeometry(0.04 * s, 0.04 * s, 0.012 * s, 6).translate(0, -0.04 * s, 0), frame);
    const handle = new THREE.Mesh(new THREE.TorusGeometry(0.025 * s, 0.004 * s, 4, 8, Math.PI).translate(0, 0.065 * s, 0), frame);
    for (const m of [body, top, base, handle]) {
      m.castShadow = false;
      g.add(m);
    }
    this.lanternLight = new THREE.PointLight('#ffb468', 0, 0.15, 1.8);
    // not on the lantern: the village keeps it always visible (see Village.lights)
    this.village.lights.add(this.lanternLight);
    g.visible = false;
    this.lantern = g;
    this.object.add(g);
  }

  /** Whether his left hand is free to carry the lantern now. */
  private handFree(): boolean {
    const a = this.activity;
    if (this.lanternDown || this.tumble || this.indoors || this.exit) return false;
    if (!a) return true;
    if (a.kind === 'ski' || this.carrying) return false;
    // work for both hands: carried there, then set down beside him (or, if it can not be, put away)
    if (HANDS_BUSY.has(a.kind)) return a.phase === 'travel' || a.phase === 'turn';
    return true;
  }

  /**
   * The lantern on the ground: set down beside him before work that needs both hands (still lit, lighting
   * the spot), dropped when he falls; he goes back for it and picks it up before he does anything else.
   */
  private lanternDown = false;
  /** Where it stands (slab space, the lantern's middle); and, dropped, how high it still is and how fast it falls. */
  private lanternSpot = new THREE.Vector3();
  private lanternDrop = { y: 0, v: 0 };
  /** Bending to set it down or to pick it up (s into it). */
  private lanternMove: { take: boolean; t: number } | null = null;
  /** Going back for it. */
  private lanternFetch: { stage: 'walk' | 'turn' | 'take'; t: number } | null = null;

  /** Puts it back in his hand (a new start: home, a reload, a new slab). */
  private resetLantern(): void {
    this.lanternDown = false;
    this.lanternMove = null;
    this.lanternFetch = null;
  }

  /** The ground under the lantern at (x, z), its middle that high above it (it sits on the snow). */
  private lanternGround(x: number, z: number): number {
    return this.solids.ground(x, z) + 0.8 * (this.village.snow?.depthAt(x, z) ?? 0) + LANTERN_MID;
  }

  /** A clear spot on the ground beside him for the lantern, out of the way of the work in front. */
  private lanternPlace(): boolean {
    const b = this.body;
    for (const [r, f] of LANTERN_SPOTS) {
      const x = b.pos.x + (b.right.x * r + b.forward.x * f) * HEIGHT, z = b.pos.z + (b.right.z * r + b.forward.z * f) * HEIGHT;
      // on walkable ground, with room round it (not in the woodpile, the block, a bush or the well)
      if (![[0, 0], [0.006, 0], [-0.006, 0], [0, 0.006], [0, -0.006]].every(([dx, dz]) => this.nav.free(x + dx, z + dz))) continue;
      this.lanternSpot.set(x, this.lanternGround(x, z), z);
      return true;
    }
    return false;
  }

  /**
   * Before work for both hands, after dark: bends and sets the lantern down beside him first (true while
   * at it; the work waits).
   */
  private setLanternDown(a: Activity, dt: number): boolean {
    if (!this.lanternMove) {
      if (this.lanternDown || this.lanternOn < 0.05 || a.w > 0 || !HANDS_BUSY.has(a.kind) || !this.lanternPlace()) return false;
      this.lanternMove = { take: false, t: 0 };
    }
    a.t = 0;
    this.brake(dt);
    this.bendForLantern(dt);
    return true;
  }

  /** Bending down to the lantern and up again, its handle in his left hand at the bottom (true while at it). */
  private bendForLantern(dt: number): boolean {
    const M = this.lanternMove!, b = this.body, pose = b.pose, at = this.lanternSpot;
    M.t += dt;
    const u = M.t / LANTERN_BEND_S, k = Math.sin(Math.PI * Math.min(1, u));
    pose.crouch = 1.3 * k;
    pose.lean = 0.8 * k;
    pose.look = at;
    const h = this.handGoal[0].copy(at);
    h.y += LANTERN_HANG;
    pose.hands[0] = h.lerp(b.shoulder[0], 1 - k);
    // let go at the bottom (or took hold)
    if (u > 0.5) this.lanternDown = !M.take;
    if (!this.lanternDown) this.lanternDrop.v = 0;
    this.lanternDrop.y = at.y;
    if (u < 1) return true;
    this.lanternMove = null;
    return false;
  }

  /** Back to the lantern, if it is on the ground and his hands are free of work: before anything else. */
  private goForLantern(): boolean {
    if (!this.lanternDown || this.lanternFetch) return !!this.lanternFetch;
    const cur = this.activity;
    if (cur && HANDS_BUSY.has(cur.kind) && cur.phase !== 'leave') return false;
    const b = this.body, L = this.lanternSpot;
    // to beside it, on his side of it
    const away = this.tmp2.subVectors(b.pos, L).setY(0);
    if (away.lengthSq() < 1e-10) away.set(1, 0, 0);
    const at = this.tmp.copy(L).addScaledVector(away.normalize(), 0.2 * HEIGHT);
    const f = this.nav.nearestFree(at.x, at.z, 0.05);
    const route = f && this.nav.findPath(b.pos.x, b.pos.z, f[0], f[1]);
    this.activity = null;
    if (!route) {
      // nowhere he can get to it from (it should not happen: it was set down where he stood): taken up anyway
      this.lanternDown = false;
      return false;
    }
    this.setRoute(route);
    this.lanternFetch = { stage: 'walk', t: 0 };
    return true;
  }

  /** Walking to the lantern, facing it, bending to pick it up. */
  private fetchLantern(dt: number, env: CharacterEnv): void {
    const F = this.lanternFetch!;
    F.t += dt;
    if (F.stage === 'walk') {
      const arrived = this.brace > 0.6 ? (this.brake(dt), false) : this.steer(dt, WALK * (1 - 0.65 * this.widen));
      if (env.rain > 0.15) this.body.pose.lean = 0.1;
      if (arrived) (F.stage = 'turn'), (F.t = 0);
    } else if (F.stage === 'turn') {
      this.brake(dt);
      if (this.turnTo(this.lanternSpot, dt) || F.t > 2) {
        F.stage = 'take';
        F.t = 0;
        this.lanternMove = { take: true, t: 0 };
      }
    } else {
      this.brake(dt);
      if (!this.lanternMove || !this.bendForLantern(dt)) {
        this.lanternFetch = null;
        this.lanternDown = false;
        this.think = 0;
      }
    }
  }

  /** Falling: the lantern in his hand drops to the ground under it, and stays lit there. */
  private dropLantern(): void {
    this.lanternMove = null;
    this.lanternFetch = null;
    if (this.lanternDown || !this.lantern?.visible) return;
    const p = this.lantern.position;
    const f = this.nav.nearestFree(p.x, p.z, 0.04) ?? [this.body.pos.x, this.body.pos.z];
    this.lanternSpot.set(f[0], this.lanternGround(f[0], f[1]), f[1]);
    this.lanternDrop.y = Math.max(p.y, this.lanternSpot.y);
    this.lanternDrop.v = 0;
    this.lanternDown = true;
  }

  private poseLantern(dt: number): void {
    if (!this.lantern) this.buildLantern();
    const L = this.lantern!, b = this.body;
    // lit at dusk when out and about; put down (out) at home
    const want = this.night > 0.45 && !this.indoors ? 1 : 0;
    this.lanternOn += (want - this.lanternOn) * Math.min(1, dt * 2);
    // on the ground (or on its way there or back up) it shows lit or not; carried, only while lit
    const grounded = this.lanternDown || !!this.lanternMove;
    const inHand = !grounded && this.lanternOn > 0.05 && this.handFree();
    const show = this.object.visible && (grounded || inHand);
    const lit = show && this.lanternOn > 0.05;
    L.visible = show;
    // (`gain`: the world's, for the zoom its land is shown at; see index.ts)
    this.lanternLight!.intensity = lit ? 0.08 * this.lanternOn * (0.92 + 0.08 * Math.sin(this.clock * 13)) * (this.lanternLight!.userData.gain ?? 1) : 0;
    const glass = (L.children[0] as THREE.Mesh).material as THREE.MeshStandardMaterial;
    glass.emissiveIntensity = lit ? 1.4 * this.lanternOn : 0;
    const hand = b.hand[0], down = this.tmp.copy(b.gravityUp).negate(), len = LANTERN_HANG;
    if (grounded) {
      // standing on the ground (snow comes and goes under it); a dropped one falls there first
      const S = this.lanternSpot;
      S.y = this.lanternGround(S.x, S.z);
      const D = this.lanternDrop;
      D.v -= 0.5 * dt;
      D.y = Math.max(S.y, D.y + D.v * dt);
      if (D.y <= S.y) D.v = 0;
      L.position.set(S.x, D.y, S.z);
      L.quaternion.identity();
      // set down or picked up: from hanging straight under his hand to standing there, as his hand lowers
      // it to the ground or lifts it off
      if (this.lanternMove) {
        const M = this.lanternMove, u = M.t / LANTERN_BEND_S;
        const held = M.take ? smooth(0.5, 0.75, u) : 1 - smooth(0.25, 0.5, u);
        L.position.lerp(this.tmp2.copy(hand).addScaledVector(down, len), held);
      }
      this.lanternBob.set(0, 0, 0);
      this.lanternLight!.position.copy(L.position);
      return;
    }
    if (!show) {
      this.lanternBob.set(0, 0, 0);
      return;
    }
    // hanging from the hand: a pendulum under real gravity, swinging as he walks
    if (!this.lanternBob.lengthSq()) this.lanternBob.copy(hand).addScaledVector(down, len), this.lanternVel.set(0, 0, 0);
    this.lanternVel.addScaledVector(down, 0.5 * dt).multiplyScalar(Math.exp(-2.5 * dt));
    this.lanternBob.addScaledVector(this.lanternVel, dt);
    const d = this.tmp2.subVectors(this.lanternBob, hand);
    const l = d.length() || 1e-6;
    const fixed = this.tmp2.multiplyScalar(len / l).add(hand);
    this.lanternVel.addScaledVector(fixed.clone().sub(this.lanternBob), 1 / Math.max(dt, 1e-3));
    this.lanternBob.copy(fixed);
    L.position.copy(this.lanternBob);
    this.lanternLight!.position.copy(this.lanternBob);
    L.quaternion.setFromUnitVectors(UP, this.tmp.subVectors(hand, this.lanternBob).normalize());
  }

  /** Where he goes to look over the edge. */
  private edgeAt = new THREE.Vector3();
  /** On the rope, over the edge (posed by the climb scene, climb.ts). */
  climbing = false;
  private rope: THREE.Mesh | null = null;
  private carryingRope = false;

  /** Which part of the climbing outing is his to take: belaying (first), or climbing; null if neither is free. */
  private climbRole(): 'belay' | 'climber' | null {
    const V = this.village;
    if (!this.sites?.climbTree || !V.allHere) return null;
    if (V.free('climb:belay', this) && V.climb.stage === 'off') return 'belay';
    if (V.free('climb:climber', this) && (V.climb.stage === 'gather' || V.climb.stage === 'rigged') && V.holder('climb:belay') !== this) return 'climber';
    return null;
  }

  /** Inching up to the edge: crouched low, arms out, small steps with pauses; back on his heels a little. */
  private careful(pose: Body['pose'], k: number): void {
    const b = this.body;
    pose.crouch = 0.45 + 0.55 * k;
    pose.lean = -0.08 + 0.2 * k;
    for (let s = 0; s < 2; s++) {
      const h = this.handGoal[s].copy(b.shoulder[s]).addScaledVector(b.right, (s ? 1 : -1) * 0.22 * HEIGHT).addScaledVector(b.forward, 0.05 * HEIGHT);
      h.y -= (0.08 - 0.04 * Math.sin(this.clock * 2.3 + s)) * HEIGHT;
      pose.hands[s] = h;
    }
  }

  /** Walks slowly and carefully to `to` (off the walkable grid: to the very edge); true once there. */
  private inch(to: THREE.Vector3, dt: number): boolean {
    // stop-and-go: a little shuffle, a pause to steady himself
    const go = Math.sin(this.clock * 1.4) > -0.2;
    if (!go) {
      this.brake(dt);
      return false;
    }
    return this.walkStraight(to, dt, 0.008);
  }

  /** Going to look over the edge of the world, very carefully; kneeling there, looking down; back again. */
  private peek(a: Activity, pose: Body['pose'], dt: number): void {
    const b = this.body;
    a.st = (a.st ?? 0) + dt;
    if (a.phase === 'leave') return;
    const start = a.goal;
    switch (a.stage) {
      case 'edge': {
        const k = 1 - Math.min(1, Math.abs(this.depth - 0.016 - b.pos.z) / 0.06);
        this.careful(pose, k);
        pose.look = this.tmp2.set(this.edgeAt.x, this.edgeAt.y - 0.1, this.depth + 0.05);
        if (this.inch(this.edgeAt, dt)) (a.stage = 'look'), (a.st = 0);
        break;
      }
      case 'look': {
        // down on one knee, a hand on the ground at the lip, peering over
        pose.crouch = 1.35;
        pose.lean = 0.55;
        pose.hands[1] = this.handGoal[1].copy(b.pos).addScaledVector(b.forward, 0.16 * HEIGHT).addScaledVector(b.right, 0.05 * HEIGHT);
        pose.hands[1].y = this.standAt(pose.hands[1].x, pose.hands[1].z) + 0.03 * HEIGHT;
        pose.hands[0] = this.handGoal[0].copy(b.shoulder[0]).addScaledVector(b.right, -0.15 * HEIGHT);
        pose.look = this.tmp2.set(b.pos.x + Math.sin(a.st * 0.5) * 0.05, -0.3, this.depth + 0.06);
        if (a.st > 7) (a.stage = 'retreat'), (a.st = 0);
        break;
      }
      case 'retreat': {
        this.careful(pose, 0.3);
        if (this.walkStraight(start, dt, 0.012) || a.st > 15) {
          this.village.peeks++;
          this.phase(a, 'leave');
        }
        break;
      }
    }
  }

  /** The belayer's and the climber's parts of the climbing outing. */
  private climbAct(a: Activity, pose: Body['pose'], dt: number): void {
    const C = this.village.climb, S = this.sites!, b = this.body;
    a.st = (a.st ?? 0) + dt;
    if (a.phase === 'leave') return;
    const goTo = (to: THREE.Vector3, face: THREE.Vector3, next: Activity['stage']) => {
      const f = this.nav.nearestFree(to.x, to.z, 0.06);
      const r = f && this.nav.findPath(b.pos.x, b.pos.z, f[0], f[1]);
      if (!r) return this.phase(a, 'leave');
      this.setRoute(r);
      a.goal.set(f![0], 0, f![1]);
      a.face = face.clone();
      a.stage = next;
      a.st = 0;
      this.phase(a, 'travel');
    };
    switch (a.stage) {
      // ── the belayer
      case 'fetch': {
        // the coiled rope from just inside the door
        pose.crouch = 0.8 * Math.sin(Math.PI * Math.min(1, a.st / 1.4));
        if (a.st > 0.7) this.carryingRope = true;
        if (a.st > 1.4) {
          const toEdge = this.tmp.set(C.edge.x - C.tree.x, 0, C.edge.z - C.tree.z).normalize();
          goTo(this.tmp2.copy(C.tree).addScaledVector(toEdge, 0.035), C.tree, 'tie');
        }
        break;
      }
      case 'tie': {
        // round the trunk and knotted
        this.turnTo(C.tree, dt);
        pose.crouch = 0.9;
        pose.lean = 0.5;
        for (let s = 0; s < 2; s++) pose.hands[s] = this.handGoal[s].copy(C.tree).addScaledVector(b.right, (s ? 1 : -1) * 0.04 * HEIGHT).setY(C.tree.y + (0.25 + 0.05 * Math.sin(a.st * 6 + s)) * HEIGHT);
        if (a.st > 2.5) {
          this.carryingRope = false;
          C.roped = true;
          C.stage = 'rigged';
          a.stage = 'belay';
          a.st = 0;
        }
        break;
      }
      case 'belay': {
        // facing the edge, the rope through both hands, paying out and taking in
        this.turnTo(C.edge, dt);
        pose.lean = -0.1;
        pose.crouch = 0.3;
        const k = Math.sin(this.clock * 1.7);
        for (let s = 0; s < 2; s++) {
          const h = this.handGoal[s].copy(b.neck).addScaledVector(b.forward, (0.14 + 0.04 * k * (s ? 1 : -1)) * HEIGHT).addScaledVector(b.right, (s ? 0.03 : -0.03) * HEIGHT);
          h.y -= 0.22 * HEIGHT;
          pose.hands[s] = h;
        }
        C.belay.addVectors(b.hand[0], b.hand[1]).multiplyScalar(0.5);
        pose.look = this.village.people.find((p) => p !== this)?.body.head ?? C.edge;
        if (C.stage === 'done' || (C.stage === 'rigged' && a.st > 60)) (a.stage = 'coil'), (a.st = 0), (C.roped = false);
        break;
      }
      case 'coil': {
        pose.crouch = 0.8;
        pose.lean = 0.5;
        this.carryingRope = a.st > 1;
        if (a.st > 2.5) {
          this.carryingRope = false;
          C.clear();
          // that was the outing
          this.village.endEvent('climb');
          this.phase(a, 'leave');
        }
        break;
      }
      // ── the climber
      case 'wait': {
        pose.look = C.tree;
        if (C.stage === 'rigged' && a.st > 1) {
          (a.stage = 'edge'), (a.st = 0);
          this.edgeAt.copy(C.edge);
        }
        if (a.st > 70) this.phase(a, 'leave');
        break;
      }
      case 'edge': {
        const k = 1 - Math.min(1, Math.abs(C.edge.z - b.pos.z) / 0.06);
        this.careful(pose, k);
        pose.look = C.edge;
        if (this.inch(C.edge, dt)) (a.stage = 'turn'), (a.st = 0);
        break;
      }
      case 'turn': {
        // back to the void, ready to lower over
        this.turnTo(this.tmp.copy(b.pos).add(new THREE.Vector3(0, 0, -1)), dt);
        this.careful(pose, 1);
        if (a.st > 1.6) {
          this.climbing = true;
          C.stage = 'over';
          C.s = 0;
        }
        break;
      }
      case 'return': {
        this.careful(pose, 0.4);
        if (this.walkStraight(a.goal, dt, 0.012) || a.st > 20) {
          C.stage = 'done';
          this.phase(a, 'leave');
        }
        break;
      }
    }
    void S;
  }

  /** The coiled rope over his shoulder while it is carried. */
  private poseRope(): void {
    if (!this.rope) {
      this.rope = new THREE.Mesh(new THREE.TorusGeometry(0.11 * HEIGHT, 0.025 * HEIGHT, 5, 12), mat('#d4682a'));
      this.rope.castShadow = true;
      this.object.add(this.rope);
    }
    const b = this.body;
    this.rope.visible = this.carryingRope && !this.indoors && !this.tumble && this.object.visible;
    if (!this.rope.visible) return;
    this.rope.position.copy(b.shoulder[1]).addScaledVector(b.spine, -0.08 * HEIGHT);
    this.rope.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), b.forward);
    this.rope.rotateY(0.3);
  }

  /** The row he is working, the work, and which way along it. */
  private farm: { row: number; work: RowState; from: THREE.Vector3; to: THREE.Vector3; flip: boolean } | null = null;
  private farmTool: THREE.Group | null = null;

  /** The season's work on the field and a free row needing it, if any. */
  private farmRow(): { row: number; work: RowState } | null {
    const F = this.sites?.field, s = this.village.season;
    if (!F || !s) return null;
    const work = F.field.workNow(this.village.seasonT, s);
    if (!work) return null;
    const rows = F.field.rowFor(work).filter((i) => this.village.free('row:' + i, this));
    return rows.length ? { row: rows[0], work } : null;
  }

  /**
   * Working a row of the field, walking slowly along it: digging it over with a hoe (raised and struck
   * into the ground ahead), sowing (a handful flung out in an arc), or cutting the ripe grain with a sickle,
   * stooped low. The row shows the work as he goes.
   */
  private work(a: Activity, pose: Body['pose'], dt: number): void {
    const J = this.farm, F = this.sites?.field, b = this.body;
    if (!J || !F) return this.phase(a, 'leave');
    if (a.phase === 'leave') return;
    if ((a.st ?? 0) === 0 && a.t < dt * 1.5) this.setRoute({ path: [J.from.x, J.from.z, J.to.x, J.to.z], raw: [] });
    a.st = (a.st ?? 0) + dt;
    const arrived = this.steer(dt, J.work === 'sown' ? 0.03 : 0.018);
    const along = J.from.distanceTo(b.pos) / Math.max(1e-6, J.from.distanceTo(J.to));
    // the row shows the work from the end he started at
    F.field.progress[J.row] = THREE.MathUtils.clamp(along, 0, 1);
    F.field.fromEnd[J.row] = J.flip;
    const t = this.clock, fwd = b.forward, right = b.right;
    const u = (t * (J.work === 'dug' ? 1.1 : 0.8)) % 1;
    if (J.work === 'dug') {
      // up over the shoulder, and down into the earth ahead
      const up = Math.sin(Math.PI * Math.min(1, u / 0.6)), strike = u > 0.6 ? 1 : 0;
      for (let s = 0; s < 2; s++) {
        const h = this.handGoal[s].copy(b.shoulder[s]).addScaledVector(fwd, (0.12 + 0.06 * strike) * HEIGHT).addScaledVector(right, (s ? 0.02 : -0.02) * HEIGHT);
        h.y += (-0.18 + 0.32 * up - 0.12 * strike) * HEIGHT;
        pose.hands[s] = h;
      }
      pose.lean = 0.25 + 0.25 * strike;
      pose.crouch = 0.25;
    } else if (J.work === 'sown') {
      // a handful from the bag at his hip, flung out in an arc
      const fling = Math.sin(Math.PI * u);
      pose.hands[1] = this.handGoal[1].copy(b.shoulder[1]).addScaledVector(fwd, (0.05 + 0.15 * fling) * HEIGHT).addScaledVector(right, (0.15 * fling - 0.05) * HEIGHT);
      pose.hands[1].y -= (0.2 - 0.12 * fling) * HEIGHT;
      pose.hands[0] = this.handGoal[0].copy(b.pelvis).addScaledVector(right, -0.08 * HEIGHT).addScaledVector(fwd, 0.04 * HEIGHT);
      pose.lean = 0.1;
    } else {
      // stooped, the sickle sweeping low through the stalks, the other hand gathering
      const sweep = Math.sin(u * Math.PI * 2);
      pose.crouch = 0.85;
      pose.lean = 0.65;
      pose.hands[1] = this.handGoal[1].copy(b.pos).addScaledVector(fwd, 0.25 * HEIGHT).addScaledVector(right, sweep * 0.12 * HEIGHT);
      pose.hands[1].y += 0.12 * HEIGHT;
      pose.hands[0] = this.handGoal[0].copy(b.pos).addScaledVector(fwd, 0.22 * HEIGHT).addScaledVector(right, -0.06 * HEIGHT);
      pose.hands[0].y += 0.18 * HEIGHT;
    }
    pose.look = this.tmp2.copy(b.pos).addScaledVector(fwd, 0.4 * HEIGHT).setY(b.pos.y);
    if (arrived) {
      F.field.rows[J.row] = J.work;
      F.field.progress[J.row] = 0;
      this.farm = null;
      this.needs.chores = Math.max(0, this.needs.chores - 0.25);
      this.phase(a, 'leave');
    }
  }

  /** The hoe or the sickle in his right hand while he works the field. */
  private poseTool(): void {
    if (!this.farmTool) {
      const g = new THREE.Group(), wood = mat('#7a5a3c'), iron = mat('#5a5753', { metalness: 0.5, roughness: 0.5 });
      const hoe = new THREE.Group();
      hoe.add(new THREE.Mesh(new THREE.CylinderGeometry(0.012 * HEIGHT, 0.012 * HEIGHT, 0.55 * HEIGHT, 5).translate(0, -0.15 * HEIGHT, 0), wood));
      hoe.add(new THREE.Mesh(new THREE.BoxGeometry(0.07 * HEIGHT, 0.012 * HEIGHT, 0.05 * HEIGHT).translate(0, -0.42 * HEIGHT, 0.025 * HEIGHT), iron));
      const sickle = new THREE.Group();
      sickle.add(new THREE.Mesh(new THREE.CylinderGeometry(0.012 * HEIGHT, 0.012 * HEIGHT, 0.12 * HEIGHT, 5), wood));
      sickle.add(new THREE.Mesh(new THREE.TorusGeometry(0.07 * HEIGHT, 0.008 * HEIGHT, 4, 10, Math.PI * 1.1).translate(0.07 * HEIGHT, 0.06 * HEIGHT, 0), iron));
      g.add(hoe, sickle);
      g.visible = false;
      this.farmTool = g;
      this.object.add(g);
    }
    const J = this.farm, g = this.farmTool, b = this.body;
    const working = !!J && this.activity?.kind === 'farm' && this.activity.phase === 'act' && !this.indoors && !this.tumble;
    g.visible = working && J!.work !== 'sown';
    if (!g.visible) return;
    g.children[0].visible = J!.work === 'dug';
    g.children[1].visible = J!.work === 'cut';
    g.position.copy(b.hand[1]);
    const dir = this.tmp.subVectors(b.hand[1], b.elbow[1]).normalize();
    g.quaternion.setFromUnitVectors(UP, J!.work === 'dug' ? this.tmp2.copy(dir).negate().lerp(b.forward, 0.3).normalize().negate() : dir);
  }

  /** A pail of water he carries from the well (0 none, 1 full; shown in his right hand). */
  private pailFull = 0;
  private pail: THREE.Group | null = null;
  private pailTilt = 0;

  /**
   * Fetching water: winding the bucket up from the well by the crank, tipping it into his pail, carrying
   * the pail to the rain barrel by the cabin and pouring it in.
   */
  private water(a: Activity, pose: Body['pose'], dt: number): void {
    const V = this.village, S = this.sites!, W = S.well, b = this.body;
    a.st = (a.st ?? 0) + dt;
    if (!W || !S.barrel) return this.phase(a, 'leave');
    this.pailTilt = 0;
    if (a.phase === 'leave') return;
    switch (a.stage) {
      case 'crank': {
        // right hand round with the handle, left on the post
        this.turnTo(W.at, dt);
        V.wellLowering = false;
        V.wellCrank += dt * 3.2;
        V.wellDepth = Math.max(0, V.wellDepth - dt / 3.4);
        W.wind(V.wellDepth, V.wellCrank);
        pose.hands[1] = this.knob(W.handle);
        pose.hands[0] = this.handGoal[0].copy(W.at).addScaledVector(b.right, -0.03).setY(W.at.y + 0.04);
        pose.lean = 0.15 + 0.08 * Math.sin(V.wellCrank);
        pose.look = W.at;
        if (V.wellDepth <= 0) (a.stage = 'fill'), (a.st = 0);
        break;
      }
      case 'fill': {
        // the bucket up: tip it into the pail
        const bucket = this.tmp2.copy(W.at).setY(W.at.y + 0.034);
        for (let s = 0; s < 2; s++) pose.hands[s] = this.handGoal[s].copy(bucket).addScaledVector(b.right, (s ? 1 : -1) * 0.006);
        pose.lean = 0.3;
        pose.look = bucket;
        if (a.st > 0.7) this.pailFull = 1;
        if (a.st > 1.3) {
          V.wellLowering = true;
          // to the barrel
          const away = this.tmp2.subVectors(b.pos, S.barrel).setY(0);
          if (away.lengthSq() < 1e-8) away.set(1, 0, 0);
          const at = S.barrel.clone().addScaledVector(away.normalize(), 0.03);
          const f = this.nav.nearestFree(at.x, at.z, 0.05);
          const route = f && this.nav.findPath(b.pos.x, b.pos.z, f[0], f[1]);
          if (!route) return this.phase(a, 'leave');
          this.setRoute(route);
          a.goal.set(f![0], 0, f![1]);
          a.face = S.barrel.clone();
          a.stage = 'pour';
          a.st = 0;
          this.phase(a, 'travel');
        }
        break;
      }
      case 'pour': {
        // over the barrel, tipping the pail
        const k = Math.min(1, a.st / 0.6);
        pose.hands[1] = this.handGoal[1].copy(S.barrel).addScaledVector(b.forward, -0.008).setY(S.barrel.y + 0.02 + 0.012 * k);
        pose.look = S.barrel;
        this.pailTilt = k * 1.6;
        if (a.st > 0.8) this.pailFull = Math.max(0, 1 - (a.st - 0.8) / 1);
        if (a.st > 2) {
          this.pailFull = 0;
          this.needs.water = 0;
          this.phase(a, 'leave');
        }
        break;
      }
    }
  }

  /** The pail: hanging from his right hand while carried, tipped when pouring. */
  private posePail(): void {
    if (!this.pail) {
      const g = new THREE.Group();
      const wood = mat('#8a6e52');
      const tub = new THREE.Mesh(new THREE.CylinderGeometry(0.085 * HEIGHT, 0.07 * HEIGHT, 0.12 * HEIGHT, 10).translate(0, -0.1 * HEIGHT, 0), wood);
      const water = new THREE.Mesh(new THREE.CircleGeometry(0.075 * HEIGHT, 10).rotateX(-Math.PI / 2).translate(0, -0.05 * HEIGHT, 0), new THREE.MeshStandardMaterial({ color: '#4d6470', roughness: 0.15 }));
      const bail = new THREE.Mesh(new THREE.TorusGeometry(0.08 * HEIGHT, 0.006 * HEIGHT, 4, 10, Math.PI).translate(0, -0.04 * HEIGHT, 0), mat('#3a3330'));
      tub.castShadow = true;
      g.add(tub, water, bail);
      g.visible = false;
      this.pail = g;
      this.object.add(g);
    }
    const b = this.body, P = this.pail;
    P.visible = this.pailFull > 0 && !this.indoors && !this.tumble && this.object.visible;
    if (!P.visible) return;
    P.position.copy(b.hand[1]);
    P.rotation.set(0, b.heading, 0);
    P.rotateX(this.pailTilt);
    P.children[1].visible = this.pailFull > 0.05;
  }

  /** A log he carries to the fire (shown between his hands). */
  private log: THREE.Mesh | null = null;
  private carrying = false;

  /**
   * Tending the fire: a log from the woodpile, carried in both hands to the fire, laid on; if it was out,
   * crouched low striking a light and blowing on it until it catches.
   */
  private tend(a: Activity, pose: Body['pose'], dt: number): void {
    const V = this.village, S = this.sites!, b = this.body, fwd = b.forward;
    a.st = (a.st ?? 0) + dt;
    if (a.phase === 'leave') {
      this.carrying = false;
      return;
    }
    const bend = (k: number, at: THREE.Vector3) => {
      pose.crouch = 1.2 * k;
      pose.lean = 0.75 * k;
      pose.look = at;
    };
    switch (a.stage) {
      case 'log': {
        const k = Math.sin(Math.PI * Math.min(1, a.t / 1.4));
        bend(k, S.pile);
        for (let s = 0; s < 2; s++) pose.hands[s] = this.handGoal[s].copy(S.pile).addScaledVector(b.right, (s ? 1 : -1) * 0.05 * HEIGHT).lerp(b.shoulder[s], 1 - k);
        if (a.t > 0.75) this.carrying = true;
        if (a.t > 1.4) {
          // to the fire, to the side of it facing him
          const away = this.tmp2.subVectors(b.pos, S.fire).setY(0);
          if (away.lengthSq() < 1e-8) away.set(1, 0, 0);
          const at = S.fire.clone().addScaledVector(away.normalize(), 0.075);
          const f = this.nav.nearestFree(at.x, at.z, 0.06);
          const route = f && this.nav.findPath(b.pos.x, b.pos.z, f[0], f[1]);
          if (!route) return this.phase(a, 'leave');
          this.setRoute(route);
          a.goal.set(f![0], 0, f![1]);
          a.face = S.fire.clone();
          a.stage = 'carry';
          this.phase(a, 'travel');
        }
        break;
      }
      case 'carry': {
        // arrived: lay it on
        a.stage = 'lay';
        a.st = 0;
        break;
      }
      case 'lay': {
        const k = Math.sin(Math.PI * Math.min(1, a.st / 1.6));
        bend(k, S.fire);
        for (let s = 0; s < 2; s++) pose.hands[s] = this.handGoal[s].copy(S.fire).addScaledVector(fwd, -0.03).addScaledVector(b.right, (s ? 1 : -1) * 0.04 * HEIGHT).lerp(b.shoulder[s], 1 - k);
        if (a.st > 0.8 && this.carrying) {
          this.carrying = false;
          const out = V.fuel <= 0;
          V.fuel = Math.min(1, V.fuel + 0.55);
          // it had gone out: it needs lighting
          if (out) {
            V.fuel = Math.min(V.fuel, 0.001);
            this.relight = 0.6;
            a.stage = 'light';
            a.st = 0;
          }
        }
        if (a.st > 1.6 && a.stage === 'lay') this.phase(a, 'leave');
        break;
      }
      case 'light': {
        // low over it, striking sparks into the tinder, then blowing until it takes
        bend(1, S.fire);
        pose.crouch = 1.5;
        pose.lean = 0.95;
        const strike = a.st < 2.2;
        for (let s = 0; s < 2; s++) {
          const h = this.handGoal[s].copy(S.fire).addScaledVector(fwd, -0.035).addScaledVector(b.right, (s ? 1 : -1) * 0.02 * HEIGHT);
          h.y += (0.08 + (strike ? 0.04 * Math.max(0, Math.sin(a.st * 14 + s * Math.PI)) : 0)) * HEIGHT;
          pose.hands[s] = h;
        }
        if (a.st > 2.2) V.fuel = Math.min(this.relight, 0.02 + (a.st - 2.2) * 0.12);
        if (a.st > 7) this.phase(a, 'leave');
        break;
      }
    }
    this.poseLog();
  }
  private relight = 0.6;

  /** The log he carries, between his hands. */
  private poseLog(): void {
    if (!this.log) {
      this.log = new THREE.Mesh(new THREE.CylinderGeometry(0.011, 0.011, 0.048, 8).rotateZ(Math.PI / 2), mat('#7c6249'));
      this.log.castShadow = true;
      this.object.add(this.log);
    }
    const b = this.body;
    this.log.visible = this.carrying && !this.indoors && !this.tumble;
    if (!this.log.visible) return;
    this.log.position.addVectors(b.hand[0], b.hand[1]).multiplyScalar(0.5);
    this.log.rotation.set(0, b.heading, 0);
  }

  /** Wearing skis (they show, and he glides on the snow). */
  onSkis = false;
  private tour: THREE.Vector3[] = [];
  private stride = 0;
  private gear: THREE.Group | null = null;

  /**
   * Skiing, together (the shared outing; village.ts `skiTrip`). The one who fetches carries both pairs from
   * the door to the meeting spot and hands one over; they put them on at the same time and ski a loop over
   * the meadow in a kick-and-glide stride (legs sliding, never lifted, poles planted in turn), one leading
   * and the other following, the leader easing off when the other falls behind. Back at the spot, skis off;
   * the other hands their pair back and the one who fetched them carries both to the door. Two tracks and
   * pole holes are left behind.
   */
  private ski(a: Activity, pose: Body['pose'], dt: number): void {
    const V = this.village, T = V.skiTrip, S = this.sites!, b = this.body, snow = V.snow;
    a.st = (a.st ?? 0) + dt;
    if (a.phase === 'leave') return;
    const fetcher = a.claims.includes('ski:fetch');
    const other = V.people.find((p) => p !== this) ?? null;
    const oa = other?.activity?.kind === 'ski' ? other.activity : null;
    const stage = (st: Activity['stage']): void => {
      a.stage = st;
      a.st = 0;
    };
    const end = () => {
      this.onSkis = false;
      this.phase(a, 'leave');
    };
    // a pair held out to (or taken from) the other, both hands
    const handOver = () => {
      if (other) {
        this.turnTo(other.body.pos, dt);
        pose.look = other.body.head;
      }
      for (let s = 0; s < 2; s++) {
        const h = this.handGoal[s].copy(b.shoulder[s]).addScaledVector(b.forward, 0.2 * HEIGHT).addScaledVector(b.right, (s ? -0.04 : 0.04) * HEIGHT);
        h.y -= 0.12 * HEIGHT;
        pose.hands[s] = h;
      }
    };
    const bindings = (on: boolean) => {
      // bent down to the bindings
      const st = a.st ?? 0;
      const k = Math.sin(Math.PI * Math.min(1, st / 1.4));
      pose.crouch = 1.1 * k;
      pose.lean = 0.7 * k;
      if (st > 0.7) {
        if (on && !this.onSkis) (this.onSkis = true), (this.carrySkis = Math.max(0, this.carrySkis - 1));
        if (!on && this.onSkis) (this.onSkis = false), (this.carrySkis += 1);
      }
      return st >= 1.4;
    };
    switch (a.stage) {
      case 'fetch':
        // both pairs from just inside the door
        pose.crouch = 0.8 * Math.sin(Math.PI * Math.min(1, a.st / 1.4));
        if (a.st > 0.7) this.carrySkis = 2;
        if (a.st > 1.4) {
          const side = this.tmp.set(-S.doorOut.y, 0, S.doorOut.x);
          this.goToStage(a, this.tmp2.copy(T.meet).addScaledVector(side, -0.03), T.meet, 'give');
        }
        return;
      case 'give': {
        // after the loop: his pair handed back to the one carrying them home
        if (!fetcher) {
          handOver();
          if (a.st > 1) (this.carrySkis = 0), (T.handedBack = true), end();
          return;
        }
        // at the meeting spot: waits for the other, then holds a pair out
        const there = oa?.stage === 'wait' && oa.phase === 'act';
        if (!there) {
          if (other) pose.look = other.body.head;
          // nobody coming: off alone
          if (a.st > 40) (T.stage = 'handed'), stage('on');
          return;
        }
        handOver();
        if (a.st > 1.2) (T.stage = 'handed'), (this.carrySkis = 1), stage('on');
        return;
      }
      case 'wait':
        if (other) pose.look = other.body.head;
        if (T.stage === 'handed' || T.stage === 'tour') stage('take');
        if (a.st > 60) end();
        return;
      case 'take':
        handOver();
        if (a.st > 0.5) (this.carrySkis = 1), stage('on');
        return;
      case 'on':
        // the two put them on together: the one who handed them over waits for the other to have them
        if (fetcher && oa?.stage === 'take') {
          a.st = 0;
          pose.look = other!.body.head;
          return;
        }
        if (bindings(true)) stage('ready');
        return;
      case 'ready': {
        // off together: the one who fetched them leads
        const both = !oa || oa.stage === 'ready' || oa.stage === 'tour';
        if (fetcher && both && T.stage !== 'tour') {
          T.tour = [];
          for (let i = 0; i < 3; i++) {
            const p = this.meadowSpot();
            if (p) T.tour.push(p);
          }
          T.tour.push(T.meet.clone());
          T.stage = 'tour';
          T.tourAt = this.clock;
        }
        // the follower sets off a moment after the leader
        if (T.stage === 'tour' && (fetcher || this.clock - T.tourAt > 1.3)) {
          this.tour = T.tour.map((p, i) => (!fetcher && i === T.tour.length - 1 ? p.clone().add(this.tmp.set(-S.doorOut.y * 0.03, 0, S.doorOut.x * 0.03)) : p));
          a.throws = 0;
          stage('tour');
          if (!this.nextLeg(a)) stage('off');
        }
        if (a.st > 30) stage('off');
        return;
      }
      case 'tour': {
        // gliding along: the stride follows the distance covered; the leader eases off when the other falls
        // behind, the follower when close behind
        let pace = 1;
        if (other && oa?.stage === 'tour') {
          const d = other.body.pos.distanceTo(b.pos);
          if (fetcher && d > 0.14) pace = 0.3;
          if (!fetcher && d < 0.06) pace = 0.5;
        }
        const arrived = this.steer(dt, 0.085 * pace * (1 - 0.6 * this.widen));
        this.stride += (this.speed * dt) / (0.55 * HEIGHT) * Math.PI;
        const s = Math.sin(this.stride), fwd = b.forward, right = b.right;
        pose.glide = true;
        pose.lean = 0.28;
        pose.crouch = 0.25;
        const moving = Math.min(1, this.speed / 0.04);
        for (let i = 0; i < 2; i++) {
          const sg = i ? 1 : -1;
          const foot = this.sitFeet[i].copy(b.pos).addScaledVector(right, sg * 0.06 * HEIGHT).addScaledVector(fwd, sg * s * 0.13 * HEIGHT * moving);
          pose.feet[i] = foot;
          // the opposite arm reaches forward and plants its pole
          const hand = this.handGoal[i].copy(b.shoulder[i]).addScaledVector(fwd, (0.06 - sg * s * 0.14 * moving) * HEIGHT).addScaledVector(right, sg * 0.04 * HEIGHT);
          hand.y -= 0.24 * HEIGHT;
          pose.hands[i] = hand;
        }
        // tracks: two grooves under the skis, and the pole holes
        if (snow && this.speed > 0.005) {
          for (let i = 0; i < 2; i++) {
            const f = b.footPositions[i];
            snow.stamp(f.x + fwd.x * 0.1 * HEIGHT, f.z + fwd.z * 0.1 * HEIGHT, b.heading, 0.3 * HEIGHT, 0.02 * HEIGHT, 0.75);
          }
          if (Math.abs(s) > 0.95) {
            const tip = this.poleTip(s > 0 ? 0 : 1);
            snow.stamp(tip.x, tip.z, 0, 0.0022, 0.0022, 0.9);
          }
        }
        if (arrived && !this.nextLeg(a)) stage('off');
        return;
      }
      case 'off':
        if (!bindings(false)) return;
        // the one who fetched them takes the other's pair back; the other hands it over
        if (fetcher) stage('collect');
        else if (oa?.stage === 'collect' || oa?.stage === 'off') stage('give');
        // nobody to take them: back to the door with his own
        else this.goToStage(a, this.tmp2.set(S.door.x + S.doorOut.x * 0.035, 0, S.door.z + S.doorOut.y * 0.035), S.door, 'stow');
        return;
      case 'collect': {
        // waits for the other's pair (or carries his own alone)
        const handing = oa?.stage === 'give' && oa.phase === 'act';
        if (handing) handOver();
        else if (other) pose.look = other.body.head;
        if (T.handedBack || !oa || a.st > 20) {
          if (T.handedBack) this.carrySkis = 2;
          this.goToStage(a, this.tmp2.set(S.door.x + S.doorOut.x * 0.035, 0, S.door.z + S.doorOut.y * 0.035), S.door, 'stow');
        }
        return;
      }
      case 'stow':
        // back by the door, just inside
        pose.crouch = 0.8 * Math.sin(Math.PI * Math.min(1, a.st / 1.4));
        if (a.st > 0.7) this.carrySkis = 0;
        if (a.st > 1.4) {
          if (fetcher || !oa) {
            T.stage = 'off';
            V.endEvent('ski');
          }
          end();
        }
        return;
    }
  }

  /** His part in a ski outing about to start: fetching the skis (first), or going along (once they are). */
  private skiRole(): 'fetch' | 'mate' | null {
    const V = this.village, T = V.skiTrip;
    if (!V.allHere) return null;
    if (T.stage === 'off' && V.free('ski:fetch', this)) return 'fetch';
    if (T.stage === 'gather' && V.free('ski:mate', this) && V.holder('ski:fetch') !== this) return 'mate';
    return null;
  }

  /** Walks to (near) `to` for the next stage of an activity, facing `face` there; leaves if there is no way. */
  private goToStage(a: Activity, to: THREE.Vector3, face: THREE.Vector3, next: Activity['stage']): void {
    const b = this.body;
    const f = this.nav.nearestFree(to.x, to.z, 0.06);
    const r = f && this.nav.findPath(b.pos.x, b.pos.z, f[0], f[1]);
    if (!r) return this.phase(a, 'leave');
    this.setRoute(r);
    a.goal.set(f![0], 0, f![1]);
    a.face = face.clone();
    a.stage = next;
    a.st = 0;
    this.phase(a, 'travel');
  }

  /** Pairs of skis (with their poles) he carries on his shoulder: 0, 1 or 2. */
  carrySkis = 0;
  private skiLoad: THREE.Group | null = null;

  /** The skis he carries, upright against his shoulder, a pair to each bundle. */
  private poseSkiLoad(): void {
    if (!this.skiLoad) {
      const wood = mat('#7a5a3c'), dark = mat('#3a3330');
      this.skiLoad = new THREE.Group();
      for (let p = 0; p < 2; p++) {
        const pair = new THREE.Group();
        for (let i = 0; i < 2; i++) {
          const ski = new THREE.Mesh(new THREE.BoxGeometry(0.028 * HEIGHT, 1.05 * HEIGHT, 0.008 * HEIGHT), wood);
          ski.position.x = (i - 0.5) * 0.03 * HEIGHT;
          const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.006 * HEIGHT, 0.006 * HEIGHT, 0.95 * HEIGHT, 5), dark);
          pole.position.set((i - 0.5) * 0.05 * HEIGHT, -0.04 * HEIGHT, 0.02 * HEIGHT);
          ski.castShadow = pole.castShadow = true;
          pair.add(ski, pole);
        }
        pair.position.x = (p ? -0.06 : 0.06) * HEIGHT;
        this.skiLoad.add(pair);
      }
      this.object.add(this.skiLoad);
    }
    const g = this.skiLoad, b = this.body;
    g.visible = this.carrySkis > 0 && !this.indoors && !this.tumble && this.object.visible;
    if (!g.visible) return;
    g.children[0].visible = true;
    g.children[1].visible = this.carrySkis > 1;
    // upright beside him, leaning back over the shoulder
    g.position.copy(b.shoulder[1]).addScaledVector(b.right, 0.04 * HEIGHT).addScaledVector(b.forward, 0.03 * HEIGHT);
    g.position.y -= 0.12 * HEIGHT;
    g.rotation.set(-0.25, b.heading, 0, 'YXZ');
  }

  /** On to the next spot of the ski loop; false when there is none left. */
  private nextLeg(a: Activity): boolean {
    const b = this.body;
    while ((a.throws ?? 0) < this.tour.length) {
      const to = this.tour[a.throws ?? 0];
      a.throws = (a.throws ?? 0) + 1;
      const r = this.nav.findPath(b.pos.x, b.pos.z, to.x, to.z);
      if (r) {
        this.setRoute(r);
        return true;
      }
    }
    return false;
  }

  /** Where a ski pole's tip is: below and behind the hand. */
  private poleTip(i: number, out = new THREE.Vector3()): THREE.Vector3 {
    const b = this.body;
    out.copy(b.hand[i]).addScaledVector(b.forward, -0.12 * HEIGHT);
    out.y = this.standAt(out.x, out.z);
    return out;
  }

  /** The skis under his feet and the poles in his hands, while he wears them. */
  private poseGear(): void {
    if (!this.gear) {
      const wood = mat('#7a5a3c'), dark = mat('#3a3330');
      this.gear = new THREE.Group();
      for (let i = 0; i < 2; i++) {
        const ski = new THREE.Mesh(new THREE.BoxGeometry(0.028 * HEIGHT, 0.008 * HEIGHT, 1.05 * HEIGHT), wood);
        // the tip turned up
        const tip = new THREE.Mesh(new THREE.BoxGeometry(0.028 * HEIGHT, 0.008 * HEIGHT, 0.09 * HEIGHT).translate(0, 0, 0.045 * HEIGHT), wood);
        tip.position.set(0, 0, 0.52 * HEIGHT);
        tip.rotation.x = -0.6;
        ski.add(tip);
        ski.castShadow = tip.castShadow = true;
        this.gear.add(ski);
      }
      for (let i = 0; i < 2; i++) {
        const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.006 * HEIGHT, 0.006 * HEIGHT, 1, 5).translate(0, 0.5, 0), dark);
        pole.castShadow = true;
        this.gear.add(pole);
      }
      this.object.add(this.gear);
    }
    const g = this.gear, b = this.body;
    g.visible = this.onSkis && !this.indoors && !this.tumble;
    if (!g.visible) return;
    const fwd = b.forward;
    for (let i = 0; i < 2; i++) {
      const ski = g.children[i], f = b.footPositions[i];
      ski.position.copy(f).addScaledVector(fwd, 0.12 * HEIGHT);
      ski.position.y = this.standAt(ski.position.x, ski.position.z) - 0.008 * HEIGHT;
      ski.rotation.set(0, b.heading, 0);
      // the poles: from the tip up through the hand
      const pole = g.children[2 + i];
      const tip = this.poleTip(i), hand = b.hand[i];
      const len = tip.distanceTo(hand) + 0.05 * HEIGHT;
      pole.position.copy(tip);
      pole.scale.set(1, len, 1);
      pole.quaternion.setFromUnitVectors(UP, this.tmp.subVectors(hand, tip).normalize());
    }
  }
  private forageI = -1;

  /** Picking berries: crouched at the bush, a hand reaching to one berry after another. */
  private forage(a: Activity, pose: Body['pose'], dt: number): void {
    const V = this.village, B = V.bushes, s = V.season, b = this.body;
    if (!B || !s || a.bush === undefined) return;
    const bush = B.list[a.bush];
    this.turnTo(bush.at, dt);
    pose.crouch = 0.9 * a.w;
    pose.lean = 0.45 * a.w;
    pose.look = bush.at;
    if (a.phase !== 'act') return;
    const berry = B.nextBerry(a.bush, s);
    if (!berry || (a.picked ?? 0) >= 8) return this.phase(a, 'leave');
    // reach in, pick, bring the hand back up; again
    const u = (a.t % 1.2) / 1.2;
    const reach = Math.sin(Math.PI * Math.min(1, u / 0.7));
    const hand = this.handGoal[1].copy(b.shoulder[1]).lerp(berry, 0.25 + 0.75 * reach);
    pose.hands[1] = hand;
    if (reach > 0.9) this.contacts.push(berry);
    pose.look = berry;
    if (u > 0.55 && a.st !== Math.floor(a.t / 1.2) + 1) {
      a.st = Math.floor(a.t / 1.2) + 1;
      B.pick(a.bush, s);
      a.picked = (a.picked ?? 0) + 1;
    }
    // the other hand holds what is picked
    pose.hands[0] = this.handGoal[0].copy(b.neck).addScaledVector(b.forward, 0.12 * HEIGHT).addScaledVector(b.right, -0.05 * HEIGHT);
    pose.hands[0].y -= 0.25 * HEIGHT;
  }

  /** Somewhere open, 0.1 to 0.17 off, the dog can get to. */
  private throwSpot(): THREE.Vector3 | null {
    const b = this.body.pos;
    for (let k = 0; k < 30; k++) {
      const ang = Math.random() * Math.PI * 2, r = 0.1 + Math.random() * 0.07;
      const x = b.x + Math.sin(ang) * r, z = b.z + Math.cos(ang) * r;
      if (Math.abs(x) > this.width / 2 - 0.05 || z < 0.08 || z > this.depth - 0.05) continue;
      if (!this.nav.free(x, z) || !this.nav.free(x + 0.02, z) || !this.nav.free(x - 0.02, z) || !this.nav.free(x, z + 0.02) || !this.nav.free(x, z - 0.02)) continue;
      return new THREE.Vector3(x, this.standAt(x, z), z);
    }
    return null;
  }

  /** The velocity that lobs something from `from` to land at `to` (real gravity, as loose things fall). */
  private lob(from: THREE.Vector3, to: THREE.Vector3): THREE.Vector3 {
    const up = this.body.gravityUp;
    const h = this.tmp.subVectors(to, from);
    const rise = h.dot(up);
    h.addScaledVector(up, -rise);
    const d = h.length(), T = 0.45 + d * 1.6;
    return h.divideScalar(T).addScaledVector(up, (rise + 0.5 * 0.44 * T * T) / T).clone();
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
    let want = Math.atan2(this.carrot.x - b.pos.x, this.carrot.z - b.pos.z);
    // round whoever is in the way
    const dodge = this.dodge(want);
    want += dodge.turn;
    const err = wrap(want - b.heading);
    b.heading = wrap(b.heading + THREE.MathUtils.clamp(err, -TURN * dt, TURN * dt));
    // slow for sharp turns and on the way in
    const target = max * Math.max(0, Math.cos(err)) ** 2 * Math.min(1, 0.25 + left / 0.05) * dodge.slow * this.village.wade(b.pos.x, b.pos.z);
    this.speed += THREE.MathUtils.clamp(target - this.speed, -ACCEL * 2 * dt, ACCEL * dt);
    this.move(b.forward.multiplyScalar(this.speed * dt));
    b.vel.copy(b.forward).multiplyScalar(this.speed);
    return false;
  }

  /**
   * Others ahead, near his line: turn aside (away from the side they are on), and slow if one is right in
   * front. Who gives way on a head-on meeting is settled by name, so they do not both step the same way.
   */
  private dodge(want: number): { turn: number; slow: number } {
    const b = this.body;
    const fx = Math.sin(want), fz = Math.cos(want);
    let turn = 0, slow = 1;
    for (const o of this.village.agents) {
      if (o === this || o.indoors) continue;
      const rx = o.pos.x - b.pos.x, rz = o.pos.z - b.pos.z;
      const ahead = rx * fx + rz * fz;
      if (ahead <= 0 || ahead > 0.07) continue;
      // positive: on his right
      const lat = -rx * Math.cos(want) + rz * Math.sin(want);
      const need = this.radius + o.radius + 0.008;
      if (Math.abs(lat) >= need) continue;
      const side = Math.abs(lat) > 0.001 ? Math.sign(lat) : this.name < o.name ? 1 : -1;
      turn += side * Math.atan2(need - Math.abs(lat), ahead) * 0.9;
      if (ahead < need + 0.006) slow = Math.min(slow, 0.35);
    }
    return { turn: THREE.MathUtils.clamp(turn, -0.9, 0.9), slow };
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
