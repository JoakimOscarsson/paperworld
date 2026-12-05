/**
 * The 3D world that unfolds out of the tracked card. Self-contained: depends only on `three`, knows
 * nothing about tracking or cameras. See ./types.ts for the coordinate contract and README.md for how to
 * work on it in the sandbox (`npm run world`).
 */
import * as THREE from 'three';
import type { World } from './types';
import { easeOutElastic, segment } from './anim';
import { Drawbridge } from './bridge';
import { HUT_VIEW, SITES, DEPTH, toSlab } from './terrain';
import { cabin, campfire, forest, rocks, storehouse, tufts, woodpile, type Prop, type Scatter } from './scenery';
import { Sky } from './sky';
import { PaperTint } from './paper';
import { Smoke, type SmokeSource } from './smoke';
import { WorldSolids } from './solids';
import { BIRCH_SWAY, GRASS_SWAY, Sway, TREE_SWAY } from './sway';
import { Wind } from './wind';
import { smooth } from './terrain';

export type { World } from './types';

/** Seconds for a full unfold / fold back. */
const OPEN_S = 2.4;
const CLOSE_S = 0.8;

/** Renderer settings the world is designed for. Both hosts call this. */
export function setupRenderer(renderer: THREE.WebGLRenderer): void {
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.15;
}

interface Placed {
  prop: Prop;
  /** landscape position, rotation about y, footprint radius */
  at: { x: number; z: number };
  rot: number;
  r: number;
  appearAt: number;
  // slab placement, from layout
  x: number;
  y: number;
  z: number;
  inside: boolean;
}

export function createWorld(): World {
  const root = new THREE.Group();
  root.name = 'world';

  // ── sun / moon and sky light, fixed in the real world (see sky.ts)
  const sky = new Sky();
  root.add(...sky.objects);

  // Shadows fall only on the world itself, never on the paper or the room around it (nothing outside the
  // world receives them). The paper does block light though: when the sun is behind the card, the world
  // lies in the paper's shadow. The blocker is invisible and only casts.
  const blocker = new THREE.Mesh(
    new THREE.PlaneGeometry(1, 1),
    new THREE.MeshBasicMaterial({ colorWrite: false, depthWrite: false, side: THREE.DoubleSide }),
  );
  blocker.castShadow = true;
  blocker.position.set(0, -0.15, -0.004);
  root.add(blocker);

  const bridge = new Drawbridge();
  root.add(bridge.group);
  const view = HUT_VIEW;

  const place = (prop: Prop, at: { x: number; z: number }, rot: number, r: number, appearAt: number): Placed =>
    ({ prop, at, rot, r, appearAt, x: 0, y: 0, z: 0, inside: false });
  const placed: Placed[] = [
    place(cabin(), SITES.cabin, 0, 0.2, 0.56),
    place(storehouse(), SITES.store, -0.45, 0.1, 0.64),
    place(campfire(), SITES.fire, 0, 0.06, 0.7),
    place(woodpile(), SITES.woodpile, 0, 0.05, 0.74),
  ];
  const trees = forest();
  const grass = tufts();
  const scatters: Scatter[] = [...trees, rocks(), grass];

  // ── trees and grass bend under gravity and in the wind (see sway.ts); wind also carries the smoke
  const treeSway = new Sway(TREE_SWAY);
  const birchSway = new Sway(BIRCH_SWAY);
  const grassSway = new Sway(GRASS_SWAY);
  trees.forEach((t, i) => (t.kind === 'birch' ? birchSway : treeSway).apply(t, 11 + i));
  grassSway.apply(grass, 5);
  const wind = new Wind();
  /** Gravity, wind and light as seen from the bridge surface, where the props and plants live. */
  const env = { night: 0, up: new THREE.Vector3(0, 1, 0), wind: new THREE.Vector3() };
  const windCard = new THREE.Vector3();
  const down = new THREE.Vector3();
  const toSurface = new THREE.Quaternion();
  /** The wind field where the plants stand (surface space) and where the smoke drifts (card space). */
  const windOnSurface = (p: THREE.Vector3, out: THREE.Vector3) => wind.sample(p, env.wind, env.up, out);
  const windInCard = (p: THREE.Vector3, out: THREE.Vector3) => wind.sample(p, windCard, sky.up, out);
  function updateEnv(dt: number): void {
    wind.update(dt);
    windCard.copy(wind.velocity).applyQuaternion(sky.orientation);
    // card → surface: undo the bridge's fold (the bridge group itself sits unrotated in card space)
    toSurface.copy(bridge.surface.quaternion).invert();
    env.up.copy(sky.up).applyQuaternion(toSurface);
    env.wind.copy(windCard).applyQuaternion(toSurface);
    env.night = sky.night;
    down.copy(env.up).negate();
    treeSway.update(dt, down, windOnSurface, env.wind, time);
    birchSway.update(dt, down, windOnSurface, env.wind, time);
    grassSway.update(dt, down, windOnSurface, env.wind, time);
  }

  // ── smoke from the chimney and the campfire, rising against real gravity (see smoke.ts)
  const smoke = new Smoke();
  root.add(smoke.object);
  // it flows around the paper, the slab and the buildings instead of through them
  const solids = new WorldSolids(bridge);
  for (const p of placed) solids.addBuilding(p.prop.object);
  smoke.collide = solids.collide;
  // for poking at from the console (sandbox: __world.world.root.userData.debug)
  root.userData.debug = { smoke, solids, bridge, sky, get wind() { return wind; }, get sways() { return { treeSway, birchSway, grassSway }; } };
  const puff = (it: Placed, src: Omit<SmokeSource, 'at' | 'active'>) => ({
    it,
    from: it.prop.object.userData.smokeFrom as THREE.Vector3,
    src: smoke.add({ at: new THREE.Vector3(), active: false, ...src }),
  });
  const chimneys = [
    puff(placed[0], { rate: 10, life: 4.5, size: [0.025, 0.16], speed: 0.06, buoyancy: 0.16, spread: 0.012 }),
    puff(placed[2], { rate: 12, life: 3.2, size: [0.015, 0.11], speed: 0.09, buoyancy: 0.22, spread: 0.01 }),
  ];
  const tmp = new THREE.Vector3();
  /** Smoke only once the world is fully open and the source has popped in; positions in card space. */
  function updateSources(p: number): void {
    for (const c of chimneys) {
      const o = c.it.prop.object;
      c.src.active = p >= 0.97 && c.it.inside && o.visible && segment(p, c.it.appearAt, 0.3) >= 1;
      if (!c.src.active) continue;
      o.updateWorldMatrix(true, false);
      root.worldToLocal(o.localToWorld(tmp.copy(c.from)));
      c.src.at.copy(tmp);
    }
  }
  for (const p of placed) bridge.surface.add(p.prop.object);
  for (const s of scatters) bridge.surface.add(s.object);

  let aspect = 0;
  let open = false;
  let progress = 0;
  let pinned: number | null = null;
  let time = 0;

  function setAspect(a: number): void {
    if (!(a > 0.2 && a < 5) || Math.abs(a - aspect) < 1e-3) return;
    aspect = a;
    blocker.scale.set(a * 1.6 + 0.4, 2.3, 1);
    if (!bridge.layout(a, view)) return;
    const W = bridge.width;
    // shadows must cover the slab, the chains and winches, and the paper right around them
    sky.setBounds(new THREE.Vector3(0, -0.15, 0.45), Math.hypot(W / 2 + 0.12, 0.75, 0.6));
    const heightAt = (x: number, z: number) => bridge.land.heightAt(x, z);
    for (const p of placed) {
      const [x, z] = toSlab(view, p.at.x, p.at.z);
      const r = p.r * view.zoom;
      p.inside = Math.abs(x) + r <= W / 2 && z - r >= 0 && z + r <= DEPTH;
      p.x = x;
      p.z = z;
      p.y = heightAt(x, z) - 0.003;
      p.prop.object.rotation.y = p.rot;
    }
    for (const s of scatters) s.layout(view, W, heightAt);
  }

  function apply(p: number): void {
    bridge.apply(p);
    // paper-coloured while folded; the real colours come in as it swings out
    paper.mix.value = 1 - smooth(0, 0.22, p);
    for (const it of placed) {
      const s = easeOutElastic(segment(p, it.appearAt, 0.3));
      const o = it.prop.object;
      o.visible = it.inside && s > 0.001;
      o.position.set(it.x, it.y * bridge.rise, it.z);
      o.scale.setScalar(Math.max(1e-4, s) * view.zoom);
      it.prop.tick?.(time, Math.min(1, s), env);
    }
    for (const s of scatters) s.apply(p, bridge.rise);
    root.visible = p > 0;
  }

  setAspect(1.4);
  const paper = new PaperTint();
  paper.apply(root);
  apply(0);

  return {
    root,
    get progress() {
      return pinned ?? progress;
    },
    get timeOfDay() {
      return sky.hours;
    },
    setOrientation(q) {
      sky.setOrientation(q);
    },
    setPaperColor([r, g, b]) {
      paper.color.set(r, g, b);
    },
    setTimeOfDay(h) {
      sky.hours = ((h % 24) + 24) % 24;
    },
    get windStrength() {
      return wind.strength;
    },
    setWind(strength) {
      wind.strength = Math.min(1, Math.max(0, strength));
    },
    setAspect,
    setOpen(o) {
      open = o;
    },
    scrub(p) {
      pinned = p;
    },
    update(dt) {
      time += dt;
      if (open) progress = Math.min(1, progress + dt / OPEN_S);
      else progress = Math.max(0, progress - dt / CLOSE_S);
      sky.update(dt);
      updateEnv(dt);
      const p = pinned ?? progress;
      apply(p);
      updateSources(p);
      if (p === 0) smoke.clear();
      else {
        solids.update();
        smoke.update(dt, sky.up, sky.night, windInCard);
      }
    },
    dispose() {
      root.traverse((o) => {
        if (o instanceof THREE.Mesh || o instanceof THREE.LineSegments || o instanceof THREE.Points) {
          o.geometry.dispose();
          (Array.isArray(o.material) ? o.material : [o.material]).forEach((m) => m.dispose());
        }
      });
      root.removeFromParent();
    },
  };
}
