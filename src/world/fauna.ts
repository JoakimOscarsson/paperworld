/**
 * Visitors that come now and then (events, village.ts):
 *  - birds: a few small birds fly in, perch on roofs and treetops, hop down to peck on the ground, flit
 *    from place to place, scatter when someone comes near, and fly off again
 *  - an owl on some nights: glides in to a high perch, turns its head, now and then moves to another
 *  - deer: a pair steps out of the woods at the meadow's edge, grazes, looks up; they bolt back into the
 *    trees if someone (or the dog) comes close
 *  - a fox: trots about sniffing, sits, and slinks off; the dog chases it
 *
 * Everything is in slab space. Birds fly free (no route); deer and the fox walk the village's grid.
 */
import * as THREE from 'three';
import { mat } from './build';
import { DEER, DogBody, FOX, type Profile } from './dog';
import type { NavGrid, Route } from './nav';
import type { Agent } from './village';

const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));

// ── birds

interface BirdKind {
  size: number;
  body: string;
  belly: string;
  wing: string;
  owl?: boolean;
}
const SPARROW: BirdKind = { size: 1, body: '#7a5a3e', belly: '#d8c8a8', wing: '#5a4230' };
const TIT: BirdKind = { size: 0.9, body: '#5f7a4a', belly: '#e8d44a', wing: '#4a5a66' };
const OWL: BirdKind = { size: 2.8, body: '#7a6650', belly: '#c8b898', wing: '#5e4c3a', owl: true };

class Bird {
  readonly object = new THREE.Group();
  readonly pos = new THREE.Vector3();
  heading = 0;
  state: 'away' | 'fly' | 'perch' = 'away';
  /** where it is going, and whether it is a ground spot (pecking) */
  private from = new THREE.Vector3();
  private to = new THREE.Vector3();
  private toGround = false;
  private t = 0;
  private dur = 1;
  private idle = 0;
  private wings: THREE.Object3D[] = [];
  private head: THREE.Object3D;
  private phase = Math.random() * 6;
  leaving = false;

  constructor(readonly kind: BirdKind) {
    const s = 0.0045 * kind.size;
    const body = mat(kind.body), belly = mat(kind.belly), wing = mat(kind.wing);
    const torso = new THREE.Mesh(new THREE.SphereGeometry(s, 8, 6).scale(0.8, 0.8, 1.3), body);
    const under = new THREE.Mesh(new THREE.SphereGeometry(s * 0.82, 8, 6).scale(0.78, 0.7, 1.15).translate(0, -s * 0.18, s * 0.08), belly);
    this.head = new THREE.Group();
    this.head.position.set(0, s * 0.75, s * (kind.owl ? 0.3 : 0.95));
    const skull = new THREE.Mesh(new THREE.SphereGeometry(s * (kind.owl ? 0.72 : 0.55), 8, 6), kind.owl ? belly : body);
    const beak = new THREE.Mesh(new THREE.ConeGeometry(s * 0.15, s * 0.45, 4).rotateX(Math.PI / 2).translate(0, -s * 0.05, s * 0.6), mat('#3a3028'));
    this.head.add(skull, beak);
    for (const e of [-1, 1]) {
      const eye = new THREE.Mesh(new THREE.SphereGeometry(s * (kind.owl ? 0.2 : 0.1), 6, 4), kind.owl ? new THREE.MeshStandardMaterial({ color: '#f2c63a', emissive: '#a07a10', emissiveIntensity: 0.6 }) : mat('#111111'));
      eye.position.set(e * s * (kind.owl ? 0.28 : 0.32), s * 0.12, s * (kind.owl ? 0.58 : 0.4));
      this.head.add(eye);
    }
    const tail = new THREE.Mesh(new THREE.BoxGeometry(s * 0.7, s * 0.08, s * 1.1).translate(0, 0, -s * 0.55), wing);
    tail.position.set(0, s * 0.1, -s * 1.1);
    tail.rotation.x = -0.3;
    for (const sd of [-1, 1]) {
      const pivot = new THREE.Group();
      pivot.position.set(sd * s * 0.6, s * 0.3, s * 0.1);
      const w = new THREE.Mesh(new THREE.BoxGeometry(s * 1.9, s * 0.06, s * 1.1).translate(sd * s * 0.95, 0, -s * 0.2), wing);
      pivot.add(w);
      this.wings.push(pivot);
    }
    this.object.add(torso, under, this.head, tail, ...this.wings);
    // too small to cast a shadow worth drawing
    this.object.traverse((o) => ((o as THREE.Mesh).castShadow = false));
    this.object.visible = false;
  }

  /** Off it goes to `to` (a perch, or the ground to peck at). */
  flyTo(to: THREE.Vector3, ground: boolean): void {
    this.from.copy(this.pos);
    this.to.copy(to);
    this.toGround = ground;
    this.t = 0;
    this.dur = Math.max(0.5, this.from.distanceTo(to) / (this.kind.owl ? 0.18 : 0.3));
    this.state = 'fly';
  }

  /** Arrives from far off, out of the sky. */
  arrive(from: THREE.Vector3, to: THREE.Vector3, ground: boolean): void {
    this.pos.copy(from);
    this.object.visible = true;
    this.leaving = false;
    this.flyTo(to, ground);
  }

  get perched(): boolean {
    return this.state === 'perch';
  }
  get onGround(): boolean {
    return this.state === 'perch' && this.toGround;
  }

  update(dt: number, time: number): void {
    if (this.state === 'away') return;
    const W = this.wings, owl = this.kind.owl;
    if (this.state === 'fly') {
      this.t += dt / this.dur;
      const f = Math.min(1, this.t);
      // an arc: up and over, dipping into the landing
      const e = f * f * (3 - 2 * f);
      const p = new THREE.Vector3().lerpVectors(this.from, this.to, e);
      p.y += Math.sin(Math.PI * f) * Math.min(0.12, this.from.distanceTo(this.to) * 0.35);
      const d = p.clone().sub(this.pos);
      if (d.lengthSq() > 1e-10) this.heading = Math.atan2(d.x, d.z);
      this.pos.copy(p);
      // flapping (an owl glides more), with glides between bursts
      const glide = owl ? 0.7 : Math.max(0, Math.sin(time * 1.3 + this.phase)) > 0.8 ? 1 : 0;
      const flap = Math.sin(time * (owl ? 9 : 28) + this.phase) * (glide ? 0.15 : 1);
      W[0].rotation.set(0, 0, 0.2 + flap * 0.9);
      W[1].rotation.set(0, 0, -0.2 - flap * 0.9);
      this.object.rotation.set(-d.y * 4, this.heading, 0);
      if (f >= 1) {
        if (this.leaving) {
          this.state = 'away';
          this.object.visible = false;
        } else {
          this.state = 'perch';
          this.idle = 1 + Math.random() * 4;
        }
      }
    } else {
      // perched: wings folded back along the body; hopping, pecking at the ground, turning the head
      W[0].rotation.set(0, -1.45, 0.1);
      W[1].rotation.set(0, 1.45, -0.1);
      this.idle -= dt;
      const peck = this.toGround && Math.sin(time * 6 + this.phase) > 0.6;
      this.object.rotation.set(peck ? 0.6 : 0, this.heading, 0);
      this.head.rotation.y = owl ? Math.sin(time * 0.4 + this.phase) * 1.6 : Math.sin(time * 2 + this.phase) * 0.5;
      if (this.toGround && Math.random() < dt * 0.6) {
        // a hop
        this.heading += (Math.random() - 0.5) * 2;
        this.pos.x += Math.sin(this.heading) * 0.004;
        this.pos.z += Math.cos(this.heading) * 0.004;
      }
    }
    this.object.position.copy(this.pos);
    this.object.position.y += this.state === 'perch' && this.toGround ? 0.0035 * this.kind.size : 0.003 * this.kind.size;
  }

  /** Ready for the next flight. */
  get restless(): boolean {
    return this.state === 'perch' && this.idle <= 0;
  }
}

// ── deer and fox

class Beast {
  readonly body: DogBody;
  state: 'away' | 'in' | 'graze' | 'go' | 'flee' = 'away';
  private route: Route | null = null;
  private lengths: number[] = [];
  private along = 0;
  private speed = 0;
  private t = 0;
  private wait = 0;
  exit = new THREE.Vector3();

  constructor(profile: Profile, ground: (x: number, z: number) => number) {
    this.body = new DogBody(ground, profile);
    this.body.object.visible = false;
  }

  get pos(): THREE.Vector3 {
    return this.body.pos;
  }

  enter(at: THREE.Vector3, nav: NavGrid, to: THREE.Vector3): void {
    this.exit.copy(at);
    this.body.place(at.x, at.z, Math.atan2(to.x - at.x, to.z - at.z));
    this.body.object.visible = true;
    this.state = 'in';
    if (!this.routeTo(nav, to)) this.state = 'graze';
  }

  leave(nav: NavGrid, flee = false): void {
    // already on the way out (or gone): no new route (this is called every frame while it lasts)
    if (this.state === 'away' || this.state === 'flee' || (this.state === 'go' && !flee)) return;
    this.state = flee ? 'flee' : 'go';
    if (!this.routeTo(nav, this.exit)) this.hide();
  }

  private hide(): void {
    this.state = 'away';
    this.body.object.visible = false;
  }

  private routeTo(nav: NavGrid, to: THREE.Vector3): boolean {
    const b = this.body;
    const r = nav.findPath(b.pos.x, b.pos.z, to.x, to.z);
    if (!r) return false;
    this.route = r;
    this.along = 0;
    this.lengths = [0];
    const P = r.path;
    for (let k = 2; k < P.length; k += 2) this.lengths.push(this.lengths[this.lengths.length - 1] + Math.hypot(P[k] - P[k - 2], P[k + 1] - P[k - 1]));
    return true;
  }

  /** Walks the route; true at its end. */
  private travel(dt: number, nav: NavGrid, max: number): boolean {
    const b = this.body, r = this.route;
    if (!r) return true;
    const P = r.path, L = this.lengths, total = L[L.length - 1];
    this.along = Math.min(total, this.along + this.speed * dt);
    this.speed += THREE.MathUtils.clamp(max - this.speed, -0.6 * dt, 0.4 * dt);
    // the point along the route
    let i = 0;
    while (i < L.length - 2 && L[i + 1] < this.along) i++;
    const f = (this.along - L[i]) / Math.max(1e-9, L[i + 1] - L[i]);
    const x = P[2 * i] + (P[2 * i + 2] - P[2 * i]) * f, z = P[2 * i + 1] + (P[2 * i + 3] - P[2 * i + 1]) * f;
    const want = Math.atan2(x - b.pos.x, z - b.pos.z);
    if (Math.hypot(x - b.pos.x, z - b.pos.z) > 1e-5) b.heading = wrap(b.heading + THREE.MathUtils.clamp(wrap(want - b.heading), -5 * dt, 5 * dt));
    b.vel.set(x - b.pos.x, 0, z - b.pos.z).divideScalar(Math.max(dt, 1e-4));
    b.pos.x = x;
    b.pos.z = z;
    void nav;
    return this.along >= total - 1e-4;
  }

  update(dt: number, nav: NavGrid, up: THREE.Vector3, threats: Agent[], spot: () => THREE.Vector3 | null, isFox: boolean): void {
    if (this.state === 'away') return;
    const b = this.body, p = b.pose;
    this.t += dt;
    b.gravityUp.copy(up);
    Object.assign(p, { sit: 0, lie: 0, crouch: 0, sniff: 0, widen: 0, scrabble: 0, sleep: 0, shake: 0, look: null, wag: 0.1, tail: isFox ? -0.1 : 0.6 });
    // someone coming: away!
    const near = threats.some((a) => !a.indoors && a.pos.distanceTo(b.pos) < (isFox ? 0.18 : 0.15));
    if (near && this.state !== 'flee') this.leave(nav, true);
    switch (this.state) {
      case 'in':
      case 'go':
      case 'flee': {
        const run = this.state === 'flee' ? (isFox ? 0.2 : 0.24) : isFox ? 0.07 : 0.045;
        if (this.state === 'flee') p.tail = 1;
        if (this.travel(dt, nav, run)) {
          if (this.state === 'in') (this.state = 'graze'), (this.wait = 3 + Math.random() * 4);
          else this.hide();
        }
        break;
      }
      case 'graze': {
        b.vel.set(0, 0, 0);
        this.speed = 0;
        this.wait -= dt;
        // head down grazing (or nosing about), up now and then to look and listen
        const up = Math.sin(this.t * 0.6) > 0.5;
        p.sniff = up ? 0 : 1;
        if (isFox && Math.sin(this.t * 0.3) > 0.7) p.sit = 1;
        if (up) p.look = new THREE.Vector3(b.pos.x + Math.sin(this.t) * 0.3, b.pos.y + 0.06, b.pos.z + 0.3);
        if (this.wait <= 0) {
          const s = spot();
          if (s && this.routeTo(nav, s)) this.state = 'in';
          else this.wait = 2;
        }
        break;
      }
    }
    b.update(dt);
  }
}

// ── all of them

export interface FaunaWorld {
  nav: NavGrid;
  width: number;
  depth: number;
  ground: (x: number, z: number) => number;
  up: THREE.Vector3;
  /** high places to perch (roof ridges, treetops), and whether ground spots are clear */
  perches: THREE.Vector3[];
  /** where wild animals step out of the woods */
  edges: THREE.Vector3[];
  threats: Agent[];
  events: { birds: boolean; owl: boolean; deer: boolean; fox: boolean };
}

export class Fauna {
  readonly object = new THREE.Group();
  readonly birds: Bird[] = [new Bird(SPARROW), new Bird(SPARROW), new Bird(TIT)];
  readonly owl = new Bird(OWL);
  readonly deer: Beast[];
  readonly fox: Beast;
  private time = 0;

  constructor(ground: (x: number, z: number) => number) {
    this.deer = [new Beast(DEER, ground), new Beast({ ...DEER, antlers: true, size: 1.35 }, ground)];
    this.fox = new Beast(FOX, ground);
    for (const b of [...this.birds, this.owl]) this.object.add(b.object);
    for (const d of [...this.deer, this.fox]) this.object.add(d.body.object);
  }

  /** Everyone away (after the world is laid out anew: their spots may be gone); events bring them back. */
  reset(): void {
    for (const b of [...this.birds, this.owl]) {
      b.state = 'away';
      b.leaving = false;
      b.object.visible = false;
    }
    for (const d of [...this.deer, this.fox]) {
      d.state = 'away';
      d.body.object.visible = false;
    }
  }

  /** Wild animals out now (for the dog to chase). */
  get wild(): { pos: THREE.Vector3; fleeing: boolean }[] {
    return [...this.deer, this.fox].filter((d) => d.state !== 'away').map((d) => ({ pos: d.pos, fleeing: d.state === 'flee' }));
  }

  update(dt: number, w: FaunaWorld): void {
    this.time += dt;
    const t = this.time;
    const meadow = (): THREE.Vector3 | null => {
      for (let k = 0; k < 30; k++) {
        const x = (Math.random() - 0.5) * (w.width - 0.12), z = 0.2 + Math.random() * (w.depth - 0.28);
        if (w.nav.free(x, z) && w.nav.costAt(x, z) < 1.4) return new THREE.Vector3(x, w.ground(x, z), z);
      }
      return null;
    };
    const sky = () => new THREE.Vector3((Math.random() < 0.5 ? -1 : 1) * (w.width / 2 + 0.3), 0.35 + Math.random() * 0.2, Math.random() * w.depth);
    const perch = () => w.perches[Math.floor(Math.random() * w.perches.length)];
    // birds: in while the event lasts, then away
    for (const b of this.birds) {
      if (w.events.birds && b.state === 'away' && w.perches.length && Math.random() < dt * 0.5) b.arrive(sky(), perch(), false);
      if (!w.events.birds && b.state !== 'away' && !b.leaving) {
        b.leaving = true;
        b.flyTo(sky(), false);
      }
      if (b.restless && !b.leaving) {
        const g = Math.random() < 0.5 ? meadow() : null;
        if (g) b.flyTo(g, true);
        else if (w.perches.length) b.flyTo(perch(), false);
      }
      // scattered by anyone coming close to them on the ground
      if (b.onGround && w.threats.some((a) => !a.indoors && a.pos.distanceTo(b.pos) < 0.07) && w.perches.length) b.flyTo(perch(), false);
      b.update(dt, t);
    }
    // the owl, on its night
    const o = this.owl;
    if (w.events.owl && o.state === 'away' && w.perches.length && Math.random() < dt * 0.3) o.arrive(sky(), perch(), false);
    if (!w.events.owl && o.state !== 'away' && !o.leaving) {
      o.leaving = true;
      o.flyTo(sky(), false);
    }
    if (o.restless && !o.leaving && Math.random() < dt * 0.05) o.flyTo(perch(), false);
    o.update(dt, t);
    // deer and the fox: out of the woods, about, back in
    const edge = () => w.edges[Math.floor(Math.random() * w.edges.length)];
    if (w.events.deer && this.deer[0].state === 'away' && w.edges.length && Math.random() < dt * 0.3) {
      const e = edge(), s = meadow();
      if (e && s) this.deer.forEach((d, i) => d.enter(e.clone().add(new THREE.Vector3(i * 0.03, 0, i * 0.02)), w.nav, s.clone().add(new THREE.Vector3(i * 0.05, 0, i * 0.03))));
    }
    if (!w.events.deer) for (const d of this.deer) d.leave(w.nav);
    if (w.events.fox && this.fox.state === 'away' && w.edges.length && Math.random() < dt * 0.3) {
      const e = edge(), s = meadow();
      if (e && s) this.fox.enter(e, w.nav, s);
    }
    if (!w.events.fox) this.fox.leave(w.nav);
    for (const d of this.deer) d.update(dt, w.nav, w.up, w.threats, meadow, false);
    this.fox.update(dt, w.nav, w.up, w.threats, meadow, true);
  }
}
