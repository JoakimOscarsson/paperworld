/**
 * The people of the slab and their dog, and what they share: the walkable grid, the cabin door, the axe,
 * a stick to throw, the seats on the log. Each of them decides for themselves (character.ts, dog.ts); the
 * village only keeps them from doing the same one-person thing at once and from walking through each
 * other:
 *
 *  - claims: a one-person task (chopping, the door, a seat, a dry spot, fetching the axe, the dog's
 *    attention) is claimed by whoever starts it and freed when they stop; others see it taken and pick
 *    something else
 *  - keeping apart: bodies that come too close are pushed apart (never onto blocked ground); walkers dodge
 *    around each other (character.ts); everyone is a solid shape for the others' limbs (bodySolids.ts), so
 *    a falling villager can catch himself on another
 *  - the door and the loose things (axe, stick) are posed here, once, whoever uses them
 */
import * as THREE from 'three';
import { NavGrid, type Obstacle } from './nav';
import { BodySolids, type SolidShape } from './bodySolids';
import { Axe } from './axe';
import { BODY_RADIUS, HEIGHT, LOOKS } from './body';
import { Character, type CharacterEnv, type CharacterSites, type CharacterState } from './character';
import { Dog, type DogState, type KennelSite } from './dog';
import { WARDROBES } from './outfit';
import { ClimbScene } from './climb';
import type { Bushes } from './flora';
import type { SeasonState } from './season';
import type { Snow } from './snow';
import { OLD_ORIGIN, type View } from './terrain';

/** How far the door swings open (radians). */
const DOOR_OPEN = 1.45;
const ease = (t: number) => t * t * (3 - 2 * t);

/** Anyone who walks about: something to keep apart from and to see. */
export interface Agent {
  readonly name: string;
  readonly pos: THREE.Vector3;
  readonly radius: number;
  readonly indoors: boolean;
  /** Can be pushed aside now (walking or standing; not seated, down, or in a doorway). */
  readonly pushable: boolean;
  /** Moves by d (xz), staying on walkable ground. */
  nudge(d: THREE.Vector3): void;
  /** Its stand-in for the others' limbs, or null (indoors). */
  shape(): SolidShape | null;
}

/**
 * Something that happens now and then, not all the time: checked every few seconds while `when` holds, it
 * starts with `chance` per check, lasts `span` seconds (or until ended) and can not come back for `rest`.
 */
interface EventDef {
  name: string;
  chance: number;
  span: number;
  rest: number;
  when: (v: Village) => boolean;
}

/**
 * The outings start only with this much daylight left (seconds, as the clock runs): a whole climb takes
 * ~90 s, a ski outing ~60 s, and fetching and putting the gear away may run into the dusk.
 */
const CLIMB_NEEDS_S = 95;
const SKI_NEEDS_S = 65;

/** How far the shared ski outing has got: one is fetching the skis; handed over; on the loop. */
export type SkiStage = 'off' | 'gather' | 'handed' | 'tour';

export interface VillageState {
  width: number;
  /**
   * 1: the people's and the dog's positions are landscape coordinates (so they hold for any view of it).
   * Without it (saves from before the zoom) they are slab coordinates of the unzoomed view.
   */
  land?: 1;
  /** A fresh start not yet seen (everyone stays in until it is). */
  keepIn?: boolean;
  fuel: number;
  peeks: number;
  /** Events with the seconds left of them and until they may come again. */
  events: { name: string; left: number; rest: number }[];
  people: CharacterState[];
  dog: DogState;
}

export class Village {
  /** Seconds since the village was laid out. */
  clock = 0;
  private events = new Map<string, { until: number; next: number }>();
  private eventDefs: EventDef[] = [];
  private eventCheck = 0;
  /** Conditions the world knows (set each frame): daylight, snow, rain, night. */
  readonly world = { day: 1, night: 0, rain: 0, snow: 0, overcast: 0, hours: 14, worldHours: 0, daylightLeftS: Infinity };

  /** Whether everyone is on the slab or at home (the outings for two need both). */
  get allHere(): boolean {
    return this.people.every((p) => !p.away) && !this.dog.away;
  }

  /** Days gone by (counted at 2:00, when everyone is asleep), for each day's own bedtimes. */
  private dayNo = 0;
  private lastHours = -1;

  /**
   * Whether `who` is up and about now by the clock, 0 (asleep) .. 1, not by the sun: a dark winter evening
   * is still spent outside, with a lantern. Awake about 16 h in winter (2/3 of the day) and up to 18 h at
   * midsummer, around 14:00; each person's day is a little different (up to ±15% longer or shorter, a
   * little earlier or later), so they do not always turn in together.
   */
  awake(who: object): number {
    const i = Math.max(0, this.people.indexOf(who as Character));
    const rand = (k: number) => {
      const x = Math.sin(this.dayNo * 12.9898 + i * 78.233 + k * 37.719) * 43758.5453;
      return (x - Math.floor(x)) * 2 - 1;
    };
    // the length of the day: from the year (longest at midsummer)
    const summer = 0.5 + 0.5 * Math.sin(2 * Math.PI * (this.seasonT - 0.054));
    const A = (16 + 2 * summer) * (1 + 0.15 * rand(1));
    const mid = 14 + 0.6 * rand(2);
    const h = ((this.world.hours - mid + 36) % 24) - 12;
    return THREE.MathUtils.smoothstep(h, -A / 2 - 0.25, -A / 2 + 0.25) * (1 - THREE.MathUtils.smoothstep(h, A / 2 - 0.25, A / 2 + 0.25));
  }

  /** Whether anyone is up (for the dog). */
  get anyoneAwake(): number {
    return Math.max(...this.people.map((p) => this.awake(p)));
  }

  /** Registers something that happens now and then. */
  addEvent(def: EventDef): void {
    this.eventDefs.push(def);
  }
  /** Whether an event is on now. */
  event(name: string): boolean {
    const e = this.events.get(name);
    return !!e && this.clock < e.until;
  }
  /** Starts an event now (debug, or when something else sets it off). */
  startEvent(name: string, span?: number): void {
    const d = this.eventDefs.find((x) => x.name === name);
    this.events.set(name, { until: this.clock + (span ?? d?.span ?? 60), next: this.clock + (span ?? d?.span ?? 60) + (d?.rest ?? 60) });
  }
  endEvent(name: string): void {
    const e = this.events.get(name);
    if (e && this.clock < e.until) e.until = this.clock;
  }
  /** The names of the events. */
  get eventNames(): string[] {
    return this.eventDefs.map((d) => d.name);
  }
  /** Events on now, for the debug view. */
  get activeEvents(): string[] {
    return [...this.events].filter(([, e]) => this.clock < e.until).map(([n]) => n);
  }
  private rollEvents(dt: number): void {
    this.eventCheck -= dt;
    if (this.eventCheck > 0) return;
    this.eventCheck = 5;
    for (const d of this.eventDefs) {
      const e = this.events.get(d.name);
      if (e && (this.clock < e.until || this.clock < e.next)) continue;
      if (!d.when(this) || Math.random() > d.chance) continue;
      this.startEvent(d.name);
    }
  }

  readonly nav = new NavGrid();
  readonly people: Character[];
  readonly dog: Dog;
  readonly axe = new Axe('axe');
  readonly stick = new Axe('stick');
  /** The stick is in the air or lying where it was thrown (not just dropped): the dog goes after it. */
  stickThrown = false;
  /**
   * The campfire's fuel, 0..1: it burns down over ~4 minutes (faster in rain) and goes out; someone has to
   * put wood on, or light it again.
   */
  fuel = 0.7;
  /** How well it burns, 0 (out) .. 1. */
  get fireLevel(): number {
    return this.fuel <= 0 ? 0 : THREE.MathUtils.smoothstep(this.fuel, 0, 0.2) * 0.75 + 0.25 * Math.min(1, this.fuel * 2);
  }
  /** The well's bucket: how far down (0 up .. 1 in the water), the crank's angle, and whether it is let down. */
  wellDepth = 1;
  wellCrank = 0;
  wellLowering = false;
  /** The cabin door: 0 shut .. 1 open. */
  door = 0;
  sites: CharacterSites | null = null;
  /** The berry bushes to forage, and the time of year (set by the world). */
  bushes: Bushes | null = null;
  snow: Snow | null = null;
  /** The climbing outing (climb.ts), and how many times someone has gone to look over the edge. */
  readonly climb = new ClimbScene();
  /**
   * The ski outing they take together (character.ts `ski`): one fetches both pairs and hands one over at the
   * meeting spot, they put them on together, ski the loop together (one leading), take them off, and the
   * one who fetched them carries both pairs back.
   */
  readonly skiTrip = { stage: 'off' as SkiStage, meet: new THREE.Vector3(), tour: [] as THREE.Vector3[], tourAt: 0, handedBack: false, idle: 0 };
  peeks = 0;
  /** Wild animals about (fauna.ts), for the dog. */
  wild: () => { pos: THREE.Vector3; fleeing: boolean }[] = () => [];
  /** Time of year 0..1, and the wind in slab space (set by the world). */
  seasonT = 0.3;
  readonly windVec = new THREE.Vector3();
  season: SeasonState | null = null;
  kennel: KennelSite | null = null;
  /** The slab in land units, and where in the landscape its origin is (terrain.ts `View`). */
  width = 1;
  depth = 1;
  private origin = { x0: OLD_ORIGIN.x0, z0: OLD_ORIGIN.z0 };
  /** What loose things land on and slide against. */
  private things = new BodySolids();
  private claims = new Map<string, object>();
  private tmp = new THREE.Vector3();

  constructor() {
    this.people = [new Character(this, 'Tor', LOOKS[0], WARDROBES[0]), new Character(this, 'Ylva', LOOKS[1], WARDROBES[1])];
    // visitors (fauna.ts): birds by day, an owl some nights, deer at dawn and dusk, a fox at night
    this.addEvent({ name: 'birds', chance: 0.07, span: 120, rest: 160, when: (v) => v.world.day > 0.6 && v.world.rain < 0.2 });
    this.addEvent({ name: 'owl', chance: 0.08, span: 150, rest: 300, when: (v) => v.world.night > 0.8 && v.world.rain < 0.3 });
    this.addEvent({ name: 'deer', chance: 0.05, span: 100, rest: 360, when: (v) => (v.world.night > 0.2 && v.world.night < 0.85) || v.people.every((p) => p.indoors) });
    this.addEvent({ name: 'fox', chance: 0.05, span: 90, rest: 400, when: (v) => v.world.night > 0.4 });
    // someone goes to look over the edge now and then; after a few looks, they go climbing down there
    this.addEvent({ name: 'peek', chance: 0.05, span: 60, rest: 240, when: (v) => !!v.sites?.edgeNear && v.world.day > 0.6 && v.world.rain < 0.15 });
    this.addEvent({
      name: 'climb',
      chance: 0.15,
      span: 400,
      rest: 900,
      when: (v) =>
        v.peeks >= 3 &&
        v.allHere &&
        !!v.sites?.climbTree &&
        v.seasonT >= 0.125 &&
        v.seasonT < 0.625 &&
        v.world.daylightLeftS > CLIMB_NEEDS_S &&
        v.world.rain < 0.1 &&
        (v.snow?.mean ?? 0) < 0.002,
    });
    // thunderstorms now and then in heavy rain under an overcast sky
    this.addEvent({ name: 'storm', chance: 0.12, span: 70, rest: 240, when: (v) => v.world.overcast > 0.5 && v.world.rain > 0.35 && (v.snow?.mean ?? 0) < 0.003 });
    // skiing is an outing they take now and then when there is snow, not every time they go out
    // (the outing itself ends the event, when the skis are back by the door)
    this.addEvent({ name: 'ski', chance: 0.15, span: 300, rest: 360, when: (v) => v.allHere && (v.snow?.mean ?? 0) > 0.005 && v.world.daylightLeftS > SKI_NEEDS_S && v.world.rain < 0.2 });
    this.dog = new Dog(this);
    this.stick.state = 'block';
    // prints in the snow: boots and paws
    for (const p of this.people) p.body.onStep = (at, yaw) => this.snow?.stamp(at.x, at.z, yaw, 0.068 * HEIGHT, 0.032 * HEIGHT, 0.9);
    this.dog.body.onStep = (at, yaw) => this.snow?.stamp(at.x, at.z, yaw, 0.0032, 0.0028, 0.75);
    // bounding through deep snow: a hole the size of its body where it comes down
    this.dog.body.onPlunge = (at, yaw) => this.snow?.stamp(at.x, at.z, yaw, 0.012, 0.0055, 0.9);
  }

  /** What to keep across a reload or a new layout: the people, the dog, the fire, the well, the events. */
  saveState(): VillageState {
    const events: VillageState['events'] = [];
    for (const [name, e] of this.events) events.push({ name, left: e.until - this.clock, rest: e.next - this.clock });
    // where they are, in the landscape
    const { x0, z0 } = this.origin;
    const land = <T extends { x: number; z: number }>(p: T): T => ({ ...p, x: p.x + x0, z: p.z + z0 });
    return {
      width: this.width,
      land: 1,
      keepIn: this.keepIn,
      fuel: this.fuel,
      peeks: this.peeks,
      events,
      people: this.people.map((p) => land(p.saveState())),
      dog: land(this.dog.saveState()),
    };
  }

  /**
   * Puts things back as saved (after `layout`). Everything keeps its place in the landscape when the card or
   * the zoom changes; whoever is now off the slab (or was on the rope) starts at home.
   */
  loadState(s: VillageState): void {
    this.keepIn = s.keepIn ?? false;
    this.fuel = s.fuel ?? this.fuel;
    this.peeks = s.peeks ?? 0;
    this.events.clear();
    for (const e of s.events ?? []) this.events.set(e.name, { until: this.clock + e.left, next: this.clock + e.rest });
    this.claims.clear();
    this.climb.clear();
    this.skiTrip.stage = 'off';
    // from the landscape (or an old save's slab) onto this slab
    const from = s.land ? { x0: 0, z0: 0 } : OLD_ORIGIN;
    const dx = from.x0 - this.origin.x0, dz = from.z0 - this.origin.z0;
    const here = <T extends { x: number; z: number }>(p: T): T => ({ ...p, x: p.x + dx, z: p.z + dz });
    s.people?.forEach((p, i) => this.people[i]?.loadState(here(p)));
    if (s.dog) this.dog.loadState(here(s.dog));
  }

  /**
   * A long time has gone by unseen: everyone is at home (the dog in its kennel), the campfire has gone out
   * and the tools are back in their place. What they were doing is forgotten; their needs, the events and
   * the rest carry on.
   */
  settle(): void {
    this.keepIn = true;
    for (const p of this.people) p.goHome();
    this.dog.goHome();
    this.claims.clear();
    this.climb.clear();
    this.skiTrip.stage = 'off';
    this.door = 0;
    this.fuel = 0;
    this.axe.state = 'block';
    this.axe.holder = null;
    this.stick.state = 'block';
    this.stick.holder = null;
    this.stickThrown = false;
    this.poseThings(0);
  }

  /**
   * A fresh start (a new world, or after a long time away): everyone stays in (the dog in its kennel) until
   * the world has been open a moment, so the day is seen to begin with them coming out.
   */
  keepIn = true;
  private openFor = 0;
  /** Call with whether the world is open now. */
  watched(open: boolean, dt: number): void {
    this.openFor = open ? this.openFor + dt : 0;
    if (this.keepIn && this.openFor > 1.2) this.keepIn = false;
  }

  /** How much deep snow slows walking here (1: not at all). */
  wade(x: number, z: number): number {
    const d = this.snow ? this.snow.depthAt(x, z) : 0;
    return 1 - 0.45 * THREE.MathUtils.smoothstep(d, 0.004, 0.025);
  }

  /**
   * Lights the villagers carry (lanterns), always in the scene and always visible (at zero when not
   * needed): a light appearing or disappearing would recompile every lit material.
   */
  readonly lights = new THREE.Group();

  /** Everything to add to the land layer (bridge.ts `ground`). */
  get objects(): THREE.Object3D[] {
    return [this.lights, ...this.people.map((p) => p.object), this.dog.object, this.axe.object, this.stick.object, this.climb.object];
  }

  get agents(): Agent[] {
    return [...this.people, this.dog];
  }

  // ── claims on one-person things

  /** Takes `key` for `who` if nobody else has it; true if `who` has it now. */
  claim(key: string, who: object): boolean {
    const h = this.claims.get(key);
    if (h && h !== who) return false;
    this.claims.set(key, who);
    return true;
  }
  /** Nobody else has `key`. */
  free(key: string, who: object): boolean {
    const h = this.claims.get(key);
    return !h || h === who;
  }
  holder(key: string): object | undefined {
    return this.claims.get(key);
  }
  release(key: string, who: object): void {
    if (this.claims.get(key) === who) this.claims.delete(key);
  }
  releaseAll(who: object): void {
    for (const [k, h] of this.claims) if (h === who) this.claims.delete(k);
  }

  /** The other villagers. */
  others(me: Character): Character[] {
    return this.people.filter((p) => p !== me);
  }

  /**
   * Rebuilds the walkable grid and tells everyone about the new slab: `view` the piece of land on it, `under`
   * the deck's underside (slab space y).
   */
  layout(
    view: View,
    under: number,
    height: (x: number, z: number) => number,
    stand: (x: number, z: number) => number,
    path: (x: number, z: number) => number,
    obstacles: Obstacle[],
    solids: SolidShape[],
    sites: CharacterSites,
    kennel: KennelSite,
  ): void {
    const { width, depth } = view;
    this.width = width;
    this.depth = depth;
    this.origin = { x0: view.x0, z0: view.z0 };
    this.sites = sites;
    this.kennel = kennel;
    this.climb.layout(depth, under);
    this.nav.build(width, depth, height, path, obstacles, BODY_RADIUS);
    this.things.ground = stand;
    this.things.shapes = solids;
    this.claims.clear();
    this.door = 0;
    this.axe.state = 'block';
    this.axe.holder = null;
    this.stick.state = 'block';
    this.stick.holder = null;
    // they start at home at different times of their day: one about to come out, one resting a while
    this.people.forEach((p, i) => {
      p.layout(width, depth, stand, solids, sites);
      if (i === 1) Object.assign(p.needs, { rest: 0.75, chores: 0.3, roam: 0.3, social: 0.2 });
    });
    this.dog.layout(stand, solids);
    this.keepIn = true;
    this.poseThings(0);
  }

  update(dt: number, env: CharacterEnv, active: boolean, rise: number): void {
    if (!this.sites) return;
    // a new day at 2:00
    const h2 = (this.world.hours - 2 + 24) % 24;
    if (this.lastHours >= 0 && h2 < this.lastHours - 12) this.dayNo++;
    this.lastHours = h2;
    // everyone is solid for the others' limbs
    for (const a of this.agents) {
      const moving: SolidShape[] = [];
      for (const o of this.agents) {
        if (o === a) continue;
        const s = o.shape();
        if (s) moving.push(s);
      }
      if (a instanceof Character) a.solids.moving = moving;
      else this.dog.solids.moving = moving;
    }
    if (active) {
      this.clock += dt;
      this.fuel = Math.max(0, this.fuel - (dt / 240) * (1 + 2.5 * env.rain));
      this.rollEvents(dt);
    }
    for (const p of this.people) {
      p.update(dt, env, active, rise);
      // someone down in the snow leaves the shape of a body
      const T = p.tumble;
      if (T && this.snow && active) {
        // rolling, sliding or lying: the body, and hands and feet where they touch the ground
        const b = p.body, mid = this.tmp.addVectors(b.pelvis, b.neck).multiplyScalar(0.5), S = this.snow;
        const ground = (v: THREE.Vector3) => v.y - (this.sites ? p.solids.ground(v.x, v.z) : 0) - S.depthAt(v.x, v.z);
        if (ground(mid) < 0.1 * HEIGHT) S.stamp(mid.x, mid.z, Math.atan2(b.neck.x - b.pelvis.x, b.neck.z - b.pelvis.z), 0.3 * HEIGHT, 0.13 * HEIGHT, 0.8);
        for (const v of [b.hand[0], b.hand[1], b.ankle[0], b.ankle[1], b.head])
          if (ground(v) < 0.06 * HEIGHT) S.stamp(v.x, v.z, 0, 0.045 * HEIGHT, 0.04 * HEIGHT, 0.85);
      }
    }
    this.dog.update(dt, env, active);
    // the dog sliding on its belly ploughs a furrow
    if (this.dog.sliding && this.snow && active) {
      const d = this.dog.body;
      this.snow.stamp(d.pos.x, d.pos.z, d.heading, 0.3 * HEIGHT, 0.1 * HEIGHT, 0.85);
    }
    if (active) this.keepApart();
    // a ski outing nobody is on any more (interrupted): over
    const T = this.skiTrip;
    if (T.stage !== 'off' && !this.people.some((p) => p.activity?.kind === 'ski')) {
      T.idle += dt;
      if (T.idle > 3) T.stage = 'off';
    } else T.idle = 0;
    this.sites.doorHinge.rotation.y = DOOR_OPEN * ease(this.door);
    // the bucket let down again: the crank spins back on its own
    if (this.wellLowering) {
      this.wellDepth = Math.min(1, this.wellDepth + dt / 1.8);
      this.wellCrank -= dt * 6;
      if (this.wellDepth >= 1) this.wellLowering = false;
    }
    this.sites.well?.wind(this.wellDepth, this.wellCrank);
    const climber = this.people.find((p) => p.climbing || p.activity?.kind === 'climb');
    this.climb.drawRope(climber && this.climb.roped ? climber.body.pelvis : null);
    if (this.climb.stage !== 'off' && !this.people.some((p) => p.activity?.kind === 'climb')) this.climb.clear();
    this.poseThings(dt, env.up);
  }

  /** Bodies that overlap are pushed apart; one that can not move (seated, down) pushes the other. */
  private keepApart(): void {
    const A = this.agents;
    for (let i = 0; i < A.length; i++) {
      for (let j = i + 1; j < A.length; j++) {
        const a = A[i], b = A[j];
        if (a.indoors || b.indoors) continue;
        const dx = b.pos.x - a.pos.x, dz = b.pos.z - a.pos.z, d = Math.hypot(dx, dz);
        const min = a.radius + b.radius + 0.003;
        if (d >= min) continue;
        const over = min - d;
        const nx = d > 1e-6 ? dx / d : 1, nz = d > 1e-6 ? dz / d : 0;
        const pa = a.pushable, pb = b.pushable;
        if (!pa && !pb) continue;
        const ka = pa && pb ? 0.5 : pa ? 1 : 0, kb = 1 - ka;
        // gently: a fraction of the overlap a frame
        if (ka) a.nudge(this.tmp.set(-nx * over * ka * 0.5, 0, -nz * over * ka * 0.5));
        if (kb) b.nudge(this.tmp.set(nx * over * kb * 0.5, 0, nz * over * kb * 0.5));
      }
    }
  }

  /** The axe in its block, and whatever is loose (falling, lying, fading); held things are posed by their holder. */
  private poseThings(dt: number, up = new THREE.Vector3(0, 1, 0)): void {
    const S = this.sites;
    if (!S) return;
    const ax = this.axe;
    if (ax.state === 'block') {
      // stuck in the block: the head in it, the handle sticking up and out
      const dir = this.tmp.set(-0.35, 1, 0.25).normalize();
      const at = new THREE.Vector3().copy(S.block).addScaledVector(dir, 0.36 * HEIGHT);
      at.y += 0.002;
      ax.place(at, dir.negate(), new THREE.Vector3(0, 0, 1));
      ax.object.visible = true;
    } else if (ax.state !== 'held') ax.update(dt, up, this.things, this.width, this.depth);
    const st = this.stick;
    if (st.state === 'loose' || st.state === 'gone') st.update(dt, up, this.things, this.width, this.depth);
    st.object.visible = st.state === 'held' ? st.object.visible : st.state === 'loose' || st.state === 'gone';
    if (st.state === 'house') st.state = 'block'; // lost: there are more sticks in the woodpile
  }

  dispose(): void {
    for (const o of this.objects) o.traverse((m) => (m as THREE.Mesh).geometry?.dispose());
  }
}
