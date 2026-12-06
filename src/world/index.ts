/**
 * The 3D world that unfolds out of the tracked card. Self-contained: depends only on `three`, knows
 * nothing about tracking or cameras. See ./types.ts for the coordinate contract and README.md for how to
 * work on it in the sandbox (`npm run world`).
 */
import * as THREE from 'three';
import type { World, WorldState } from './types';
import { easeOutElastic, segment } from './anim';
import { DECK, Drawbridge } from './bridge';
import { SITES, DEPTH, INSET, BASE, EDGE_REACH, HOME_RANGE, maxZoom, minZoom, pathAt, toLand, toSlab, type Dress, type LandBox } from './terrain';
import { barrel, cabin, campfire, cherry, cliff, forest, kennel, rocks, storehouse, tufts, turf, well, windmill, woodpile, type Block, type Footprint, type Fringe, type Prop, type Scatter, type Solid, type Surface } from './scenery';
import type { SolidShape } from './bodySolids';
import type { CharacterSites } from './character';
import { Village } from './village';
import { Wetness } from './wet';
import { Seasons } from './season';
import { FallingLeaves, type LeafSource } from './leaves';
import { Bushes, Flowers } from './flora';
import { rng } from './build';
import { Snow } from './snow';
import { Weather, type WeatherNow } from './weather';
import { Field } from './field';
import { Storm } from './storm';
import { Fauna } from './fauna';
import { HEIGHT } from './body';
import { ObstacleGrid, type Obstacle } from './nav';
import { Sky, sunDirection } from './sky';
import { PaperTint } from './paper';
import { Beyond } from './beyond';
import { Smoke, type SmokeSource } from './smoke';
import { WorldSolids } from './solids';
import { BIRCH_SWAY, GRASS_SWAY, GrassField, Sway, TREE_SWAY } from './sway';
import { Wind } from './wind';
import { Rain } from './rain';
import { CloudLayer } from './clouds';
import { CloudShadows } from './cloudShadow';
import { GlowLights } from './glow';
import { GroundBlend, sunAndShade } from './groundBlend';
import { lively } from './style';
import { groundColour, groundHeight, groundRect, groundShade, groundTime, groundWet, smooth } from './terrain';

export type { World, WorldState } from './types';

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
  // the villager is cut off at the doorway as he walks in and out (character.ts)
  renderer.localClippingEnabled = true;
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

/**
 * Ground kept around the cabin at any zoom (land units): the doorstep and room to walk out of the door and
 * round the front of the house (nav.ts keeps 0.03 clear of the slab's edge).
 */
const CABIN_MARGIN = 0.06;

/** The ground a building takes up in the landscape: its roof's outline and whatever it stands on. */
function landBox(it: { prop: Prop; at: { x: number; z: number }; rot: number }, margin: number): LandBox {
  const u = it.prop.object.userData;
  const box = { x0: Infinity, x1: -Infinity, z0: Infinity, z1: -Infinity };
  const c = Math.cos(it.rot), s = Math.sin(it.rot);
  const add = (x: number, z: number, hx: number, hz: number) => {
    for (const sx of [-1, 1])
      for (const sz of [-1, 1]) {
        const px = x + sx * hx, pz = z + sz * hz;
        const lx = it.at.x + px * c + pz * s, lz = it.at.z - px * s + pz * c;
        box.x0 = Math.min(box.x0, lx - margin);
        box.x1 = Math.max(box.x1, lx + margin);
        box.z0 = Math.min(box.z0, lz - margin);
        box.z1 = Math.max(box.z1, lz + margin);
      }
  };
  const solid = u.solid as Solid | undefined;
  if (solid) add(0, 0, solid.halfX, solid.halfZ);
  for (const f of [...((u.footprint ?? []) as Footprint[]), ...((u.surfaces ?? []) as Surface[])]) {
    if ('r' in f) add(f.x, f.z, f.r, f.r);
    else add(f.x, f.z, f.hx, f.hz);
  }
  return box;
}

/** How long the life on the slab goes on unseen (folded, or the page away); after that only time passes. */
const LIVE_UNSEEN_S = 60;

const beyondHorizon = new THREE.Color(), beyondZenith = new THREE.Color(), NIGHT_ZENITH = new THREE.Color().setRGB(0.02, 0.035, 0.085);
let dtNow = 0;
const hazeC = new THREE.Color(), WHITE = new THREE.Color(1, 1, 1), hazeRGB = { r: 1, g: 1, b: 1 };

export function createWorld(): World {
  const root = new THREE.Group();
  root.name = 'world';

  // ── sun / moon and sky light, fixed in the real world (see sky.ts)
  const sky = new Sky();
  root.add(...sky.objects);

  // Shadows fall only on the world itself, never on the paper or the room around it (nothing outside the
  // world receives them). The paper is not solid either: light and smoke pass it; only the frame of bars on
  // the drawn lines (bridge.ts) casts shadows and stops smoke.

  const bridge = new Drawbridge();
  root.add(bridge.group);
  /** The window of the landscape on the slab (terrain.ts `View`): set by each layout. */
  let view = bridge.view;
  // the land beyond the paper, seen through the frame (beyond.ts); added to the root once the slab's own
  // materials are patched (it has its own haze, and no cloud shadows, wetness or snow out there)
  const beyond = new Beyond();
  /** Whether the land beyond the paper is shown (a setting: off, the frame is the plain paper again and none of it costs anything). */
  let farLand = true;

  const place = (prop: Prop, at: { x: number; z: number }, rot: number, r: number, appearAt: number): Placed =>
    ({ prop, at, rot, r, appearAt, x: 0, y: 0, z: 0, inside: false });
  const field = new Field();
  const placed: Placed[] = [
    place(cabin(), SITES.cabin, 0, 0.2, 0.56),
    place(storehouse(), SITES.store, -0.45, 0.1, 0.64),
    place(campfire(), SITES.fire, 0, 0.06, 0.7),
    place(woodpile(), SITES.woodpile, 0, 0.05, 0.74),
    place(kennel(), SITES.kennel, 0, 0.04, 0.78),
    place(cherry(), SITES.cherry, 0.6, 0.06, 0.8),
    place(well(), SITES.well, 0.3, 0.03, 0.76),
    place(barrel(), SITES.barrel, 0, 0.015, 0.76),
    place(windmill(), SITES.mill, 0.4, 0.05, 0.6),
    place({ object: field.object }, SITES.field, 0.1, 0.09, 0.66),
  ];
  /** What every zoom keeps whole on the slab: the cabin, its doorstep and a little ground around. */
  const keepBox = landBox(placed[0], CABIN_MARGIN);
  const maxZoomFor = (a: number) => maxZoom(bridge.widthFor(a), keepBox);
  const minZoomFor = (a: number) => minZoom(bridge.widthFor(a));
  const trees = forest();
  const stones = rocks();
  // what tall grass grows up against: buildings, the well, bare trunks, stones
  const fringe: Fringe[] = [];
  {
    // (a building's box is its roof's outline: the walls are well inside the eaves)
    for (const i of [0, 1, 3, 4, 8]) fringe.push(landBox(placed[i], i < 2 ? -0.042 : -0.004));
    fringe.push({ lx: SITES.well.x, lz: SITES.well.z, r: 0.016 }, { lx: SITES.cherry.x, lz: SITES.cherry.z, r: 0.009 });
    for (const sc of trees) for (const it of sc.all) if (Math.abs(it.lx) < 1.4 && (it as { species?: string }).species !== 'spruce') fringe.push({ lx: it.lx, lz: it.lz, r: 0.008 });
    for (const it of stones.all) if (Math.abs(it.lx) < 1.4 && it.s[0] > 0.012) fringe.push({ lx: it.lx, lz: it.lz, r: Math.max(it.s[0], it.s[2]) * 0.8 });
  }
  const grass = tufts(fringe);
  const lawn = turf();
  const scatters: Scatter[] = [...trees, stones, cliff(), grass, lawn];

  // ── trees and grass bend under gravity and in the wind (see sway.ts); wind also carries the smoke
  const treeSway = new Sway(TREE_SWAY);
  const birchSway = new Sway(BIRCH_SWAY);
  // all the grass bends as one field (sway.ts `GrassField`): no spring a blade
  const grassSway = new GrassField(GRASS_SWAY, groundRect);
  trees.forEach((t, i) => (t.kind === 'birch' ? birchSway : treeSway).apply(t, 11 + i));
  // the year (season.ts): birch crowns thin out and fill in, shadows too
  const seasons = new Seasons();
  for (const t of trees) {
    if (t.kind !== 'birch') continue;
    const crown = t.meshes[1];
    const depth = birchSway.makeDepth();
    seasons.patchLeaves(depth, 'birch');
    crown.customDepthMaterial = depth;
  }
  grassSway.apply(grass);
  grassSway.apply(lawn);
  const wind = new Wind();
  /** Gravity, wind and light as seen from the bridge surface, where the props and plants live. */
  const env = { night: 0, up: new THREE.Vector3(0, 1, 0), wind: new THREE.Vector3(), season: seasons.state, fire: 1 };
  const windCard = new THREE.Vector3();
  const down = new THREE.Vector3();
  const toSurface = new THREE.Quaternion();
  /** The wind field where the plants stand and the smoke drifts (slab space), and where the clouds and rain are (card space). */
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
    grassSway.update(dt, down, windOnSurface, env.wind, time, view.width, view.depth);
  }

  // ── smoke from the chimney and the campfire, rising against real gravity (see smoke.ts); it is the land's
  // (puffs as big against the cabin at any zoom)
  const smoke = new Smoke();
  bridge.ground.add(smoke.object);
  // clouds over the world, lit by the sun: their cover from a few small clouds to overcast, and how rainy
  // they are (clouds.ts); rain falls from them along real gravity and drifts with the wind (rain.ts)
  const clouds = new CloudLayer();
  const rain = new Rain(clouds);
  root.add(clouds.object, rain.object, rain.flakes, rain.sleet);
  // lightning in a thunderstorm (storm.ts)
  const storm = new Storm();
  root.add(storm.object);
  // the clouds' shadows are computed on the surfaces (cloudShadow.ts); the card's world matrix must be
  // current when that happens, so an empty object refreshes it right before each render
  const cloudShadows = new CloudShadows();
  const shadowSync = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial({ colorWrite: false, depthWrite: false }));
  shadowSync.frustumCulled = false;
  // things get wet in the rain and dry after (wet.ts); which way is up for the water, in world space
  const wetness = new Wetness();
  // the fire's and the lanterns' light, added by the materials themselves (glow.ts)
  const glow = new GlowLights();
  // things blend into the ground they stand in (groundBlend.ts)
  const groundBlend = new GroundBlend(groundHeight, groundRect, groundColour);
  shadowSync.onBeforeRender = (_r, _s, camera) => {
    groundBlend.toSlab.copy(bridge.ground.matrixWorld).invert();
    paper.setHaze(camera, cloudShadows.worldToCard.copy(root.matrixWorld).invert(), DEPTH * 0.85);
    cloudShadows.worldToCard.copy(root.matrixWorld).invert();
    wetness.up.value.copy(sky.up).transformDirection(root.matrixWorld);
    snow.slabUp.value.set(0, 1, 0).transformDirection(bridge.surface.matrixWorld);
  };
  root.add(shadowSync);
  let cloudCover = 0.3;
  let rainAmount = 0;
  // the world's own weather, when it makes it (weather.ts)
  const weather = new Weather();
  let autoWeather = false;
  const weatherNow: WeatherNow = { cover: 0, rain: 0, wind: 0, heading: 0 };
  function makeWeather(): void {
    weather.at(seasons.hours, sky.hours, weatherNow);
    wind.strength = weatherNow.wind;
    wind.heading = THREE.MathUtils.degToRad(weatherNow.heading);
    // (its direction drifts by itself: only a little wavering on top)
    wind.wander = 0.3;
    cloudCover = weatherNow.cover;
    rainAmount = weatherNow.rain;
  }
  /** The morning: a little after sunrise, and not before `earliest`. */
  function morning(earliest = 8): number {
    let h = 0;
    while (h < 14 && sunDirection(h, sunTmp, seasons.t).y < 0.03) h += 0.05;
    return Math.max(earliest, Math.min(14, h + 0.6));
  }
  // it flows around the paper, the slab and the buildings instead of through them
  const solids = new WorldSolids(bridge);
  for (const p of placed) solids.addBuilding(p.prop.object);
  smoke.collide = solids.collideLand;
  // for poking at from the console (sandbox: __world.world.root.userData.debug)
  root.userData.debug = { smoke, solids, bridge, sky, rain, clouds, get wind() { return wind; }, get sways() { return { treeSway, birchSway, grassSway }; } };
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
  /** Smoke only once the world is fully open and the source has popped in; positions in slab space. */
  function updateSources(p: number): void {
    for (const c of chimneys) {
      const o = c.it.prop.object;
      c.src.active = p >= 0.97 && c.it.inside && o.visible && segment(p, c.it.appearAt, 0.3) >= 1 && (c.it !== placed[2] || village.fireLevel > 0.05);
      if (!c.src.active) continue;
      o.updateWorldMatrix(true, false);
      bridge.ground.worldToLocal(o.localToWorld(tmp.copy(c.from)));
      c.src.at.copy(tmp);
    }
  }
  // everything on the land goes into the land layer (bridge.ts `ground`: slab space, scaled by the zoom)
  for (const p of placed) bridge.ground.add(p.prop.object);
  for (const s of scatters) bridge.ground.add(s.object);

  // ── the people who live here and their dog (village.ts): they walk around the things on the slab and go
  // about their day
  const village = new Village();
  // the people, the dog and their things are drawn only while the world is open, but they live on while it is
  // folded (the lanterns' lights stay outside the group: hiding a light would change the light count and
  // recompile every shader; they are dimmed instead)
  const villageShown = new THREE.Group();
  for (const o of village.objects) (o === village.lights ? bridge.ground : villageShown).add(o);
  bridge.ground.add(villageShown);
  root.userData.debug.village = village;
  // the meadow's seasonal plants and the leaves coming down (flora.ts, leaves.ts)
  const flowers = new Flowers();
  const bushes = new Bushes();
  const leaves = new FallingLeaves();
  bridge.ground.add(flowers.object, bushes.object, leaves.object);
  // snow lying on the ground and on things (snow.ts); footprints, paw prints and bodies press into it
  const snow = new Snow();
  bridge.ground.add(snow.object);
  village.snow = snow;
  root.userData.debug.snow = snow;
  // birds, an owl, deer and a fox now and then (fauna.ts)
  const fauna = new Fauna((x, z) => bridge.land.sample(x, z));
  bridge.ground.add(fauna.object);
  village.wild = () => fauna.wild;
  root.userData.debug.fauna = fauna;
  let perches: THREE.Vector3[] = [], edges: THREE.Vector3[] = [];
  village.bushes = bushes;
  village.season = seasons.state;
  root.userData.debug.bushes = bushes;
  root.userData.debug.leaves = leaves;
  root.userData.debug.character = village.people[0];
  /** A point in a placed prop's own coordinates, on the slab. */
  const onSlab = (it: Placed, v: { x: number; y?: number; z: number }) => {
    const c = Math.cos(it.rot), s = Math.sin(it.rot);
    return new THREE.Vector3(it.x + v.x * c + v.z * s, it.y + (v.y ?? 0), it.z - v.x * s + v.z * c);
  };
  /** Everything that lives on the land, laid out in slab space (land units; `W` × `D` is the slab there). */
  function* layoutVillager(W: number, D: number): Generator<void, void> {
    // distances along the slab that were chosen as shares of its depth
    const far = D / DEPTH;
    // the ground the people keep to (terrain.ts `HOME_RANGE`), on this slab; and whether its front edge is
    // near enough to that for a walk to it
    const range = {
      x0: Math.max(-W / 2, HOME_RANGE.x0 - view.x0),
      x1: Math.min(W / 2, HOME_RANGE.x1 - view.x0),
      z0: Math.max(0, HOME_RANGE.z0 - view.z0),
      z1: Math.min(D, HOME_RANGE.z1 - view.z0),
    };
    edgeNear = view.z0 + D <= HOME_RANGE.z1 + EDGE_REACH;
    const obstacles: Obstacle[] = [];
    for (const it of placed) {
      if (!it.inside) continue;
      for (const f of (it.prop.object.userData.footprint ?? []) as Footprint[]) {
        const at = onSlab(it, f);
        if ('r' in f) obstacles.push({ x: at.x, z: at.z, r: f.r });
        else obstacles.push({ x: at.x, z: at.z, hx: f.hx, hz: f.hz, rot: it.rot + (f.rot ?? 0) });
      }
    }
    // trees: whatever of trunk and crown is lower than his head (a spruce's low branches reach far out,
    // a pine is bare up there); rocks: their size
    const treeRadius: number[][] = [];
    scatters.forEach((sc, si) => {
      treeRadius[si] = [];
      if (sc === grass || sc === lawn) return;
      const kind = (sc as Scatter & { kind?: string }).kind;
      sc.items.forEach((item, i) => {
        const at = sc.slab[i];
        if (!at.inside) return;
        let r: number;
        if (kind) {
          const below = (HEIGHT * 1.15) / item.s[1];
          r = sc.reachBelow(below) * Math.max(item.s[0], item.s[2]);
          // leaning moves the crown over; sway a little more
          r += HEIGHT * Math.hypot(...(item.lean ?? [0, 0])) + 0.003;
        } else r = 0.85 * Math.max(item.s[0], item.s[2]);
        treeRadius[si][i] = r;
        obstacles.push({ x: at.x, z: at.z, r });
      });
    });
    // berry bushes at the edge of the meadow, clear of everything else and off the path
    const bushAt: THREE.Vector3[] = [];
    {
      const R = rng(41);
      const clear = (x: number, z: number, d: number) =>
        obstacles.every((o) => Math.hypot(o.x - x, o.z - z) > d + ('r' in o ? o.r : Math.hypot(o.hx, o.hz)));
      for (let k = 0; k < 400 && bushAt.length < 5; k++) {
        // (in the ground the people keep to: all of the slab, unless it shows more land than that)
        const x = range.x0 + 0.08 + R() * (range.x1 - range.x0 - 0.16), z = range.z0 + ((0.15 + R() * 0.5) * (range.z1 - range.z0)) / DEPTH;
        const [lx, lz] = toLand(view, x, z);
        if (pathAt(lx, lz) > 0.02 || !clear(x, z, 0.04)) continue;
        if (bushAt.some((b) => Math.hypot(b.x - x, b.z - z) < 0.12)) continue;
        bushAt.push(new THREE.Vector3(x, bridge.land.sample(x, z), z));
      }
      for (const b of bushAt) obstacles.push({ x: b.x, z: b.z, r: 0.024 });
    }
    bushes.layout(bushAt);
    yield;
    // the ground is shaded under and round what stands on it
    bridge.land.shade(obstacles);
    yield;
    {
      const dress: Dress[] = [];
      scatters.forEach((sc) => {
        if (sc === grass || sc === lawn) return;
        const kind = (sc as Scatter & { kind?: string }).kind;
        if (!kind && sc !== stones) return;
        sc.items.forEach((item, i) => {
          const at = sc.slab[i];
          if (!at.inside) return;
          if (kind) dress.push({ x: at.x, z: at.z, r: Math.max(0.03, sc.reachBelow(1) * item.s[0] * 1.05), kind: kind === 'birch' ? 'leaf' : 'litter' });
          else dress.push({ x: at.x, z: at.z, r: 0.85 * Math.max(item.s[0], item.s[2]), kind: 'moss' });
        });
      });
      for (const o of obstacles) if ('hx' in o && o.hx > 0.02) dress.push({ ...o, kind: 'strip' });
      const spot = (it: Placed, x: number, z: number, r: number, kind: Dress['kind']) => {
        if (!it.inside) return;
        const at = onSlab(it, { x, z });
        dress.push({ x: at.x, z: at.z, r, kind });
      };
      spot(placed[6], 0, 0.035, 0.036, 'wear'); // the well
      spot(placed[4], 0, 0.04, 0.028, 'wear'); // before the kennel
      spot(placed[3], 0.01, 0.065, 0.03, 'wear'); // by the woodpile
      spot(placed[3], -0.045, 0.075, 0.034, 'chips'); // round the chopping block
      spot(placed[1], 0, 0.1, 0.032, 'wear'); // at the foot of the storehouse's ladder
      bridge.land.dress(dress);
    }
    yield;
    bridge.land.bakeColour();
    yield;
    // what is solid for his limbs (bodySolids.ts): props' blocks, trees as upright cylinders, rocks as ellipsoids
    const solidShapes: SolidShape[] = [];
    for (const it of placed) {
      if (!it.inside) continue;
      const blocks = (it.prop.object.userData.blocks ?? []) as Block[];
      for (const b of blocks) {
        const at = onSlab(it, b), y0 = it.y + (b.y0 ?? 0), y1 = it.y + b.h;
        if ('r' in b) solidShapes.push({ kind: 'cyl', x: at.x, z: at.z, r: b.r, y0, y1 });
        else solidShapes.push({ kind: 'box', x: at.x, z: at.z, hx: b.hx, hz: b.hz, rot: it.rot + (b.rot ?? 0), y0, y1 });
      }
    }
    scatters.forEach((sc, si) => {
      if (sc === grass || sc === lawn) return;
      const kind = (sc as Scatter & { kind?: string }).kind;
      sc.items.forEach((item, i) => {
        const at = sc.slab[i];
        if (!at.inside) return;
        if (kind) solidShapes.push({ kind: 'cyl', x: at.x, z: at.z, r: treeRadius[si][i] - 0.003, y0: at.y - 0.05, y1: at.y + item.s[1] });
        else solidShapes.push({ kind: 'ell', x: at.x, y: at.y, z: at.z, rx: item.s[0], ry: item.s[1], rz: item.s[2], rot: item.rot });
      });
    });
    for (const b of bushes.list) solidShapes.push({ kind: 'ell', x: b.at.x, y: b.at.y + 0.008, z: b.at.z, rx: b.r * 0.9, ry: 0.018, rz: b.r * 0.9, rot: 0 });
    const surfaces: (Surface & { rot: number })[] = [];
    for (const it of placed) {
      if (!it.inside) continue;
      for (const f of (it.prop.object.userData.surfaces ?? []) as Surface[]) {
        const at = onSlab(it, { x: f.x, y: f.y, z: f.z });
        surfaces.push({ x: at.x, z: at.z, hx: f.hx, hz: f.hz, y: at.y, rot: it.rot });
      }
    }
    const [cab, store, fire, pile, ken, cher, wel, bar, , fie] = placed;
    const sp = (it: Placed) => it.prop.object.userData.spots;
    const out = onSlab(cab, { x: 0, z: 1 }).sub(onSlab(cab, { x: 0, z: 0 }));
    const shelters: CharacterSites['shelters'] = [];
    for (const it of [cab, store]) {
      if (!it.inside) continue;
      const centre = onSlab(it, { x: 0, z: 0 });
      for (const e of sp(it).eaves as THREE.Vector3[]) {
        const at = onSlab(it, e);
        shelters.push({ at, face: at.clone().multiplyScalar(2).sub(centre) });
      }
    }
    // under trees he fits beneath (bare low down, a wide crown higher up), at the edge of the woods
    scatters.forEach((sc, si) => {
      if (!(sc as Scatter & { kind?: string }).kind) return;
      sc.items.forEach((item, i) => {
        const at = sc.slab[i], low = treeRadius[si][i];
        if (!at.inside || at.z < 0.15 * far || low > 0.02) return;
        if (at.x < range.x0 || at.x > range.x1 || at.z > range.z1 + 0.2) return;
        const crown = sc.reachBelow(1) * item.s[0];
        if (crown < low + 0.02) return;
        // beside the trunk, side on to it (a hand on it)
        const spot = new THREE.Vector3(at.x, 0, at.z + low + 0.011);
        shelters.push({ at: spot, face: spot.clone().add(new THREE.Vector3(1, 0, 0)), trunk: new THREE.Vector3(at.x, at.y + 0.04, at.z) });
      });
    });
    const door = cab.prop.object.userData.door;
    // two places on the log, along it either side of the middle
    const seatMid = sp(fire).seat as THREE.Vector3;
    const logRot = Math.atan2(-0.075, 0.025);
    const along = new THREE.Vector3(Math.cos(logRot), 0, -Math.sin(logRot));
    const seats = [-1, 1].map((s) => onSlab(fire, { x: seatMid.x + along.x * 0.019 * s, y: seatMid.y, z: seatMid.z + along.z * 0.019 * s }));
    const kOut = onSlab(ken, { x: 0, z: 1 }).sub(onSlab(ken, { x: 0, z: 0 }));
    fireAt = fire.inside ? onSlab(fire, { x: 0, z: 0 }) : null;
    village.layout(
      view,
      (-BASE - DECK) / view.zoom,
      (x, z) => bridge.land.sample(x, z),
      (x, z) => {
        // the terrain, or a raised top he can step onto (the cabin's footing, the step stone)
        let h = bridge.land.sample(x, z);
        for (const f of surfaces) {
          const dx = x - f.x, dz = z - f.z, c = Math.cos(f.rot), s = Math.sin(f.rot);
          if (Math.abs(dx * c - dz * s) < f.hx && Math.abs(dx * s + dz * c) < f.hz) h = Math.max(h, f.y);
        }
        return h;
      },
      (x, z) => pathAt(view.x0 + x, view.z0 + z),
      obstacles,
      solidShapes,
      {
        door: onSlab(cab, sp(cab).door),
        inside: onSlab(cab, sp(cab).inside),
        doorOut: new THREE.Vector2(out.x, out.z).normalize(),
        doorHinge: door.hinge,
        doorKnob: door.knob,
        doorKnobIn: door.knobIn,
        seats,
        fire: onSlab(fire, { x: 0, z: 0 }),
        fireHere: fire.inside,
        pileHere: pile.inside,
        pile: onSlab(pile, { x: 0, y: 0.03, z: 0 }),
        block: onSlab(pile, sp(pile).block),
        shelters,
        well: wel.inside ? { at: onSlab(wel, { x: 0, z: 0 }), stand: onSlab(wel, sp(wel).stand), handle: wel.prop.object.userData.handle, wind: wel.prop.object.userData.wind } : null,
        barrel: bar.inside ? onSlab(bar, sp(bar).top) : null,
        field: fie.inside ? { field, toSlab: (v: THREE.Vector3) => onSlab(fie, v) } : null,
        climbTree: cher.inside && edgeNear ? onSlab(cher, { x: 0, z: 0 }) : null,
        range,
        edgeNear,
      },
      {
        front: onSlab(ken, sp(ken).front),
        inside: onSlab(ken, sp(ken).inside),
        out: new THREE.Vector2(kOut.x, kOut.z).normalize(),
      },
    );
    yield;
    // flowers in patches over the open meadow, where he can walk (not on the path)
    {
      const R = rng(9), nav = village.nav;
      const spots = (n: number, z0: number) => {
        const out: THREE.Vector3[] = [];
        for (let k = 0; k < 600 && out.length < n; k++) {
          const cx = (R() - 0.5) * (W - 0.1), cz = z0 + R() * (D - 0.05 - z0);
          if (!nav.free(cx, cz) || nav.costAt(cx, cz) > 1.3) continue;
          for (let j = 0; j < 7 && out.length < n; j++) {
            const x = cx + (R() - 0.5) * 0.05, z = cz + (R() - 0.5) * 0.05;
            const [lx, lz] = toLand(view, x, z);
            if (!nav.free(x, z) || pathAt(lx, lz) > 0.05 || Math.abs(x) > W / 2 - 0.02 || z > D - 0.02) continue;
            out.push(new THREE.Vector3(x, bridge.land.sample(x, z) - 0.0005, z));
          }
        }
        return out;
      };
      // as thick on the land at any closer zoom (a closer look shows fewer of them, bigger); a wider view
      // than zoom 1 has as many on the card, thinner on the land, where they are specks
      const share = Math.min(1, (W * D) / (bridge.width * DEPTH));
      flowers.layout(spots(Math.round(70 * share), 0.35 * far), spots(Math.round(120 * share), 0.3 * far));
    }
    // where leaves and petals fall from: birch crowns, the bushes, the cherry
    const sources: LeafSource[] = [];
    scatters.forEach((sc) => {
      if ((sc as Scatter & { kind?: string }).kind !== 'birch') return;
      sc.items.forEach((item, i) => {
        const at = sc.slab[i];
        if (!at.inside) return;
        const h = item.s[1], w = item.s[0];
        sources.push({ x: at.x, z: at.z, y: at.y + h * 0.62, r: w * 0.28, kind: 'birch' });
      });
    });
    for (const b of bushes.list) sources.push({ x: b.at.x, z: b.at.z, y: b.at.y + 0.015, r: b.r, kind: 'bush' });
    if (cher.inside) {
      const c = onSlab(cher, { x: 0, y: cher.prop.object.userData.crown.y, z: 0 });
      sources.push({ x: c.x, z: c.z, y: c.y, r: cher.prop.object.userData.crown.r, kind: 'cherry' });
    }
    leaves.sources = sources;
    birches = sources.reduce((n, x) => n + (x.kind === 'birch' ? 1 : 0), 0);
    leaves.clear();
    // where birds perch: roof ridges and treetops; where wild animals step out of the woods
    perches = [];
    for (const it of [cab, store, wel, placed[8]]) {
      if (!it.inside) continue;
      it.prop.object.updateWorldMatrix(true, true);
      const box = new THREE.Box3().setFromObject(it.prop.object);
      bridge.ground.updateWorldMatrix(true, false);
      const inv = bridge.ground.matrixWorld.clone().invert();
      const c = box.getCenter(new THREE.Vector3()).applyMatrix4(inv), top = box.max.clone().applyMatrix4(inv);
      for (const dx of [-0.05, 0, 0.05]) perches.push(new THREE.Vector3(c.x + dx * (it === cab ? 1.5 : 0.3), top.y - 0.004, c.z));
    }
    scatters.forEach((sc) => {
      if (!(sc as Scatter & { kind?: string }).kind) return;
      sc.items.forEach((item, i) => {
        const at = sc.slab[i];
        if (at.inside && perches.length < 160 && Math.random() < 0.35) perches.push(new THREE.Vector3(at.x, at.y + item.s[1] * 0.93, at.z));
      });
    });
    // (out of the woods at the back, onto ground that joins up with the cabin's door)
    edges = [];
    const doorAt = village.nav.nearestFree(village.sites!.door.x, village.sites!.door.z + 0.03, 0.1) ?? [0, D * 0.7];
    for (let k = 0; k < 200 && edges.length < 6; k++) {
      const x = (Math.random() - 0.5) * (W - 0.1), z = 0.03 + Math.random() * 0.15 * far;
      if (village.nav.free(x, z) && village.nav.joined(x, z, doorAt[0], doorAt[1])) edges.push(new THREE.Vector3(x, 0, z));
    }
    yield;
    // where snow lies: not on solid things; less under roofs' eaves and tree crowns
    const trees = new ObstacleGrid(obstacles.filter((o) => 'r' in o && o.r > 0.006), 0.02);
    const buildings = new ObstacleGrid(obstacles.filter((o) => !('r' in o)), 0.035);
    snow.layout(
      view,
      (x, z) => bridge.land.sample(x, z),
      (x, z) => buildings.has(x, z, -0.004) || trees.has(x, z, -0.008),
      (x, z) => (buildings.has(x, z, 0.035) ? 0.25 : trees.has(x, z, 0.02) ? 0.5 : 1),
    );
  }

  let fireAt: THREE.Vector3 | null = null;
  /** How many birches on the slab drop leaves. */
  let birches = 0;
  /** Whether the slab's front edge is near enough to home for a walk to it (looking over it, climbing). */
  let edgeNear = true;
  /** The clock's speed (hours a second, measured), and the daylight left today in seconds at that speed. */
  let hoursPerS = 0, lastHours = 14, daylightLeftS = Infinity, daylightAt = 0;
  const sunTmp = new THREE.Vector3();
  function daylightLeft(): number {
    // full daylight (as the people count it): the sun a little above the horizon
    let h = 0;
    while (h < 24 && sunDirection(sky.hours + h, sunTmp, seasons.t).y > 0.03) h += 0.1;
    if (h === 0) return 0;
    return hoursPerS > 1e-4 ? h / hoursPerS : Infinity;
  }
  /** How long the world has been folded away, and whether its life stopped meanwhile (see update). */
  let foldedFor = 0;
  let stale = false;
  /** How hard it rains where they are (see update). */
  let rainFelt = 0;
  let aspect = 0;
  /** How much the land is magnified (minZoomFor(aspect) .. maxZoomFor(aspect)); chosen by the host, once per card. */
  let zoom = 1;
  /** How far the view is slid off the cabin (-1 all the way left .. 0 centred .. 1 right); the host's choice too. */
  let pan = 0;
  let open = false;
  let progress = 0;
  let pinned: number | null = null;
  let time = 0;

  /** Lays the world out for a card of aspect `a` (at the zoom it has, or `z`), all at once. */
  function setAspect(a: number, z = zoom, p = pan): void {
    for (const _ of layoutSteps(a, z, p));
  }

  /**
   * The same in steps of ~10-25 ms (the ground and props; the trees, rocks and grass of this window; the
   * village and where it can walk; flowers, perches and paths; the snow),
   * to run one a frame: a new card's layout then costs no single frame much. `z` is the zoom (kept within
   * what this card allows); a new zoom or pan is a new layout like a new aspect is.
   */
  function* layoutSteps(a: number, z = zoom, p = pan): Generator<void, void> {
    if (!(a > 0.2 && a < 5)) return;
    z = Math.min(maxZoomFor(a), Math.max(minZoomFor(a), z > 0 ? z : 1));
    p = Number.isFinite(p) ? Math.min(1, Math.max(-1, p)) : 0;
    if (Math.abs(a - aspect) < 1e-3 && Math.abs(z - zoom) < 1e-3 && Math.abs(p - pan) < 1e-3) return;
    // a new layout keeps what was going on (the people, the snow): only the ground is laid out anew
    const keep = aspect > 0 ? { village: village.saveState(), snow: snow.saveState() } : null;
    if (!bridge.layout(a, z, keepBox, p)) {
      aspect = a;
      return;
    }
    aspect = a;
    zoom = z;
    pan = p;
    view = bridge.view;
    yield;
    // (the plain beyond the paper is a step of its own: ~18 ms)
    beyond.layout(a, view);
    yield;
    // the slab on the card (card units), and the land on it (land units)
    const W = bridge.width;
    // shadows must cover the slab, the chains and the frame of bars on the drawn lines
    // …and the cloud layers above, which overhang the ground (their shadows fall on it)
    // …falling on the land and what stands on it (the tallest trees and the mill, with room to sway)
    sky.setBounds(
      new THREE.Vector3(0, -0.1, 0.5),
      Math.hypot(W * 0.65 + 0.12, 0.75, 0.8),
      new THREE.Box3(new THREE.Vector3(-W / 2 - 0.03, -0.5 - BASE - DECK - 0.02, -0.03), new THREE.Vector3(W / 2 + 0.03, -0.5 + Math.min(1, 0.45 * Math.max(1, z)), DEPTH + 0.05)),
    );
    const heightAt = (x: number, z: number) => bridge.land.heightAt(x, z);
    for (const p of placed) {
      const [x, z] = toSlab(view, p.at.x, p.at.z);
      const r = p.r;
      p.inside = Math.abs(x) + r <= view.width / 2 && z - r >= 0 && z + r <= view.depth;
      p.x = x;
      p.z = z;
      p.y = heightAt(x, z) - 0.003;
      p.prop.object.rotation.y = p.rot;
    }
    yield;
    for (const s of scatters) s.layout(view, heightAt);
    // lights on the land: three.js does not scale a point light's reach with its parents, and its falloff
    // goes by distance in the scene, so both are set for the zoom here (the one place). The lights are always
    // there (never added or removed: that would recompile every shader)
    bridge.ground.traverse((o) => {
      const l = o as THREE.PointLight;
      if (!l.isPointLight) return;
      l.userData.reach ??= l.distance;
      l.distance = l.userData.reach * zoom;
      l.userData.gain = Math.pow(zoom, l.decay);
    });
    smoke.clear();
    smoke.unit = zoom;
    rain.slabTop = -0.5 + INSET;
    rain.slabBottom = -0.5 + INSET - BASE - DECK;
    rain.layout(W, DEPTH);
    clouds.layout(W, DEPTH, (rain.slabTop + rain.slabBottom) / 2);
    yield;
    yield* layoutVillager(view.width, view.depth);
    if (keep) {
      village.loadState(keep.village);
      snow.loadState(keep.snow);
      fauna.reset();
    }
  }

  /** Everything worth keeping, as plain data (JSON): see World.saveState. */
  function saveState(): WorldState {
    return {
      v: 1,
      saved: Date.now(),
      aspect,
      zoom,
      pan,
      season: seasons.t,
      wet: { ground: wetness.ground.value, things: wetness.things.value },
      field: { rows: [...field.rows], progress: [...field.progress], fromEnd: [...field.fromEnd] },
      village: village.saveState(),
      snow: snow.saveState(),
      hours: sky.hours,
      years: seasons.years,
      weather: weather.saveState(),
    };
  }

  /** A long time unseen: everyone home, the campfire out, the wild animals gone (see Village.settle). */
  function settle(): void {
    village.settle();
    fauna.reset();
  }

  /**
   * The first day of the season after the one `from` (0..1) was in (spring, summer, autumn, winter); if the
   * year has already gone past that, of the season after the present one. The year never goes back.
   */
  function startNextSeason(from: number): void {
    const next = (t: number) => (Math.floor(t * 4 + 1e-6) + 1) / 4;
    const target = next(from);
    // how far the year has gone since `from`, and how far the target is from it (both forwards)
    const gone = (((seasons.t - from) % 1) + 1) % 1, ahead = target - from;
    seasons.set((gone >= ahead ? next(seasons.t) : target) % 1);
    sky.year = seasons.t;
  }

  /** Hours go by at once: the clock and the time of year move on (the rest of the world does not). */
  function passTime(hours: number): void {
    if (!(hours > 0)) return;
    sky.hours = (((sky.hours + hours) % 24) + 24) % 24;
    seasons.pass(hours, sky.hours);
    sky.year = seasons.t;
  }

  function loadState(s: WorldState): void {
    if (!s || s.v !== 1) return;
    // (a save from before there was a zoom: the unzoomed world)
    setAspect(s.aspect, s.zoom ?? 1, s.pan ?? 0);
    seasons.setYears(s.years ?? s.season);
    sky.year = seasons.t;
    weather.loadState(s.weather);
    // time has passed while nobody looked: the fire has burned down and things have dried a little
    const away = Math.max(0, (Date.now() - (s.saved ?? Date.now())) / 1000);
    wetness.ground.value = (s.wet?.ground ?? 0) * Math.exp(-away / 900);
    wetness.things.value = (s.wet?.things ?? 0) * Math.exp(-away / 400);
    if (s.field) {
      s.field.rows.forEach((r, i) => (field.rows[i] = r as Field['rows'][number]));
      s.field.progress.forEach((r, i) => (field.progress[i] = r));
      s.field.fromEnd.forEach((r, i) => (field.fromEnd[i] = r));
    }
    village.loadState(s.village);
    village.fuel = Math.max(0, village.fuel - away / 240);
    if (s.snow) snow.loadState(s.snow);
    // longer than the world lives on unseen: they are at home again, and the fire is out
    if (away > LIVE_UNSEEN_S) settle();
  }

  function apply(p: number): void {
    bridge.apply(p);
    sky.tight = p >= 0.42;
    // paper-coloured while folded; the real colours come in as it swings out
    paper.mix.value = 1 - smooth(0, 0.22, p);
    paper.grade.set(sky.grade.r, sky.grade.g, sky.grade.b);
    groundShade.value = smooth(0.6, 0.95, p);
    paper.lift.value = 1 + 0.6 * sky.lift;
    groundBlend.k.value = smooth(0.85, 1, p);
    groundBlend.sun.set(sky.light.color.r, sky.light.color.g, sky.light.color.b).multiplyScalar(sky.light.intensity * sky.sunOnGround * smooth(0.85, 1, p));
    // the air: the sky's light, pale by day and deep at night; thicker under a closed sky and in rain
    hazeC.copy(sky.hemi.color).lerp(WHITE, 0.45).multiplyScalar(0.3 + 0.7 * (1 - sky.night));
    hazeC.getRGB(hazeRGB, THREE.SRGBColorSpace);
    paper.haze.set(hazeRGB.r, hazeRGB.g, hazeRGB.b, smooth(0.5, 0.9, p) * (0.24 + 0.12 * clouds.overcast + 0.1 * sky.cover + 0.25 * rainFelt));
    if (farLand) {
      // out beyond the paper: the same air, the sky's own colour overhead (deeper than the haze)
      beyondHorizon.setRGB(hazeRGB.r, hazeRGB.g, hazeRGB.b);
      beyondZenith.copy(sky.hemi.color).multiplyScalar(0.25 + 0.75 * (1 - sky.night)).getRGB(hazeRGB, THREE.SRGBColorSpace);
      // (the sky light is pale: overhead it is drawn deeper, away from the haze, less so under cloud)
      beyondZenith.setRGB(hazeRGB.r, hazeRGB.g, hazeRGB.b).lerp(beyondHorizon, -1.4 * (1 - Math.max(sky.cover, clouds.overcast)));
      beyondZenith.setRGB(THREE.MathUtils.clamp(beyondZenith.r, 0, 1), THREE.MathUtils.clamp(beyondZenith.g, 0, 1), THREE.MathUtils.clamp(beyondZenith.b, 0, 1));
      // (by night, deep navy overhead, for the stars)
      beyondZenith.lerp(NIGHT_ZENITH, smooth(0.3, 0.9, sky.night));
      beyond.update(dtNow, { rise: bridge.rise, horizon: beyondHorizon, zenith: beyondZenith, up: sky.up, sun: sky.lightDir, sunColor: sky.light.color, wind: windCard, night: sky.night, start: paper.haze.w, hours: sky.hours,
        season: seasons.state, snow: Math.min(1, Math.max(snow.mean / 0.006, 0.5 * snow.props.value)), snowTrees: snow.props.value, wet: wetness.ground.value,
        cover: clouds.shown, overcast: clouds.overcast, rain: rainFelt, snowing: rain.snow,
      });
    }
    for (const it of placed) {
      const s = easeOutElastic(segment(p, it.appearAt, 0.3));
      const o = it.prop.object;
      // a prop with a light in it (the campfire) is never hidden, only shrunk to nothing, also when it is
      // not on this slab (a close look, a narrow card): a light leaving the scene changes the light count,
      // and every material would compile anew
      const shown = it.inside ? s : 0;
      o.visible = shown > 0.001 || !!o.userData.hasLight;
      o.position.set(it.x, it.y * bridge.rise, it.z);
      o.scale.setScalar(Math.max(1e-4, shown));
      it.prop.tick?.(time, Math.min(1, shown), env);
    }
    for (const s of scatters) s.apply(p, bridge.rise);
    root.visible = p > 0;
  }

  setAspect(1.4);
  const paper = new PaperTint();
  // props are shaded at their base through vertex colours (build.ts): whatever else uses one of their
  // materials needs colours too (white), or it would be drawn black
  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh || mesh.geometry.attributes.color) return;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    if (!mats.some((m) => m.vertexColors)) return;
    const n = mesh.geometry.attributes.position?.count ?? 0;
    mesh.geometry.setAttribute('color', new THREE.BufferAttribute(new Float32Array(n * 3).fill(1), 3));
  });
  groundBlend.apply(bridge.ground);
  sunAndShade(root);
  glow.apply(root);
  paper.apply(root);
  cloudShadows.apply(root);
  wetness.apply(root);
  snow.apply(root);
  seasons.apply(root);
  root.add(beyond.object);
  sunAndShade(beyond.object);
  paper.apply(beyond.object);
  root.userData.debug.beyond = beyond;
  root.userData.debug.seasons = seasons;
  root.userData.debug.wetness = wetness;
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
    get farLand() {
      return farLand;
    },
    setFarLand(on) {
      farLand = on;
      // (hidden, nothing of it is drawn, culled or updated: the window's mask is part of it, so the paper is
      // whole again)
      beyond.object.visible = on;
    },
    get windStrength() {
      return wind.strength;
    },
    setWind(strength) {
      wind.strength = Math.min(1, Math.max(0, strength));
    },
    get windDirection() {
      return THREE.MathUtils.radToDeg(wind.heading);
    },
    setWindDirection(deg) {
      // set by hand, it holds steadier
      wind.heading = THREE.MathUtils.degToRad(deg);
      wind.wander = 0.35;
    },
    get eventNames() {
      return village.eventNames;
    },
    get activeEvents() {
      return village.activeEvents;
    },
    triggerEvent(name) {
      const notes: string[] = [];
      const people = ['peek', 'climb', 'ski'].includes(name);
      if (people && sky.night > 0.4) notes.push('they only go by day');
      if (name === 'climb' && (seasons.t < 0.125 || seasons.t >= 0.625)) notes.push('(by itself, only from late spring to early autumn)');
      if (people && village.world.rain > 0.15) notes.push('not in the rain');
      if (name === 'ski' && snow.mean <= 0.005) notes.push('needs snow on the ground');
      if (name === 'climb' && snow.mean >= 0.002) notes.push('not with snow about');
      if ((name === 'climb' || name === 'peek') && !edgeNear) notes.push('the front edge is too far from home in this view');
      else if (name === 'climb' && !village.sites?.climbTree) notes.push('no tree near the front edge');
      // climbing only comes after a few looks over the edge: count them as done
      if (name === 'climb') village.peeks = Math.max(village.peeks, 3);
      village.startEvent(name);
      return notes.join('; ');
    },
    stopEvent(name) {
      village.endEvent(name);
    },
    get rainAmount() {
      return rainAmount;
    },
    setRain(amount) {
      rainAmount = Math.min(1, Math.max(0, amount));
    },
    get cloudCover() {
      return cloudCover;
    },
    setClouds(cover) {
      cloudCover = Math.min(1, Math.max(0, cover));
    },
    get autoWeather() {
      return autoWeather;
    },
    setAutoWeather(on) {
      autoWeather = on;
      if (on) makeWeather();
    },
    beginFresh(earliest) {
      weather.reseed();
      sky.hours = morning(earliest);
      seasons.update(sky.hours);
      weather.fairFrom(seasons.hours);
      if (autoWeather) makeWeather();
      return sky.hours;
    },
    morning,
    get season() {
      return seasons.t;
    },
    get seasonName() {
      return seasons.name;
    },
    get aspect() {
      return aspect;
    },
    get zoom() {
      return zoom;
    },
    maxZoom(a = aspect) {
      return maxZoomFor(a);
    },
    minZoom(a = aspect) {
      return minZoomFor(a);
    },
    setZoom(z) {
      setAspect(aspect, z);
    },
    get pan() {
      return pan;
    },
    setPan(p) {
      setAspect(aspect, zoom, p);
    },
    saveState,
    loadState,
    settle,
    passTime,
    startNextSeason,
    setSeason(t) {
      seasons.set(t);
      sky.year = seasons.t;
    },
    setAspect(a) {
      setAspect(a);
    },
    layoutSteps,
    setOpen(o) {
      open = o;
    },
    scrub(p) {
      pinned = p;
    },
    update(dt) {
      time += dt;
      dtNow = dt;
      if (open) progress = Math.min(1, progress + dt / OPEN_S);
      else progress = Math.max(0, progress - dt / CLOSE_S);
      // folded away for long, the life on the slab stops (only the clock and the year go on); opened again,
      // they start from home
      foldedFor = (pinned ?? progress) === 0 ? foldedFor + dt : 0;
      const dormant = foldedFor > LIVE_UNSEEN_S;
      if (dormant) stale = true;
      else if (stale) {
        stale = false;
        settle();
      }
      seasons.update(sky.hours);
      if (autoWeather) makeWeather();
      sky.snowGlow = Math.min(1, snow.mean / 0.006) * 0.8 + 0.2 * snow.props.value;
      sky.year = seasons.t;
      sky.update(dt);
      groundTime.value = (groundTime.value + dt) % 3600;
      groundWet.value = wetness.ground.value;
      // lively at midsummer, muted in midwinter and under a closed sky
      lively.value = Math.max(0, Math.min(1, 0.55 + 0.45 * Math.cos(2 * Math.PI * (seasons.t - 0.3)))) * (1 - 0.8 * Math.max(sky.cover, 0.6 * clouds.overcast));
      updateEnv(dt);
      const p = pinned ?? progress;
      apply(p);
      updateSources(p);
      if (p === 0) {
        smoke.clear();
        rain.clear();
        clouds.shown = 0;
        cloudShadows.count.value = 0;
        cloudShadows.bake();
      } else {
        solids.update();
        // once the world starts folding, let the smoke fade out quickly rather than linger over the card
        smoke.update(dt, env.up, sky.night, windOnSurface, p < 0.97 ? 6 : 1);
        const open = p >= 0.97;
        clouds.cover = open ? cloudCover : 0;
        clouds.rain = rainAmount;
        clouds.update(dt, windInCard, sky.lightDir, sky.directLight, sky.ambientLight, sky.night, sky.grade, time);
        // the clouds over the land beyond the paper: the same sky
        if (farLand) {
          beyond.clouds.cover = clouds.cover;
          beyond.clouds.rain = clouds.rain;
          beyond.clouds.update(dt, windInCard, sky.lightDir, sky.directLight, sky.ambientLight, sky.night, sky.grade, time);
        }
        rain.update(dt, sky.up, windInCard, open, solids.collide);
        cloudShadows.count.value = clouds.writeShadows(cloudShadows, 0);
        cloudShadows.light.copy(sky.lightDir);
        cloudShadows.bake();
      }
      // how hard it rains (on average over the world), for the villager. Folded, the clouds are not drawn and
      // cannot tell: the weather goes on as set (the rain the clouds would bring, roughly)
      if (p >= 0.97) rainFelt = Math.pow(Math.max(0, (clouds.wet - 0.05) / 0.95), 1.2) * Math.min(1, clouds.visibleClouds / 2.5);
      else rainFelt += (Math.pow(rainAmount, 1.2) * smooth(0.15, 0.5, cloudCover) - rainFelt) * Math.min(1, dt / 15);
      // snow does not send them running for cover the way rain does
      const snowing = smooth(0.42, 0.55, seasons.state.cold + 0.12 * sky.night - 0.1 * (1 - sky.night) * (1 - clouds.overcast));
      env.fire = village.fireLevel;
      village.seasonT = seasons.t;
      // the life on the slab goes on as if it were open (folded, the slab is turned into the card, and they
      // would feel it as a 90° slope): up and the wind on the open slab, which sits unrotated in card space
      village.windVec.copy(windCard);
      // how fast the clock runs (the host drives it), and so how many seconds of daylight are left
      if (dt > 0) {
        const dh = ((((sky.hours - lastHours) % 24) + 36) % 24) - 12;
        if (Math.abs(dh) < 2) hoursPerS += (dh / dt - hoursPerS) * Math.min(1, dt / 2);
        lastHours = sky.hours;
      }
      if ((daylightAt -= dt) <= 0) {
        daylightAt = 1;
        daylightLeftS = daylightLeft();
      }
      Object.assign(village.world, { day: 1 - sky.night, night: sky.night, rain: rainFelt, snow: snow.mean, overcast: clouds.overcast, hours: sky.hours, worldHours: seasons.hours, daylightLeftS });
      // they go on with their day while the world is folded (opened again, things have moved on)
      if (!dormant) village.update(dt, { night: sky.night, rain: rainFelt * (1 - 0.75 * snowing), wind: wind.strength, up: sky.up }, true, bridge.rise);
      villageShown.visible = p >= 0.97;
      village.watched(p >= 0.97 && pinned === null, dt);
      glow.take(village.lights);
      if (p < 0.97) for (const l of village.lights.children) (l as THREE.PointLight).intensity = 0;
      glow.sync();
      // cold enough, it snows instead; mild, snow melts (season.ts: how cold; colder at night, milder in sun)
      const sun = (1 - sky.night) * (1 - clouds.overcast);
      const cold = seasons.state.cold + 0.12 * sky.night - 0.1 * sun;
      const snowy = smooth(0.42, 0.55, cold);
      rain.snow = snowy;
      const melt = THREE.MathUtils.clamp((0.5 - cold) * 3, 0, 1);
      const fallen = rainFelt;
      if (!dormant) snow.update(dt, { fall: fallen * snowy, melt, sun, wind: windCard, windStrength: wind.strength, fires: fireAt && village.fireLevel > 0.1 ? [fireAt] : [] });
      // melting snow wets the ground
      const wetFrom = fallen * (1 - snowy) + (melt > 0 && snow.mean > 0.001 ? 0.4 : 0) + (melt > 0 && snow.props.value > 0.05 ? 0.3 : 0);
      wetness.update(dt, wetFrom, sun, wind.strength);
      // the year's plants: berries on the bushes, leaves and petals coming down
      const st = seasons.state;
      bushes.update(st, dt, env.wind);
      field.update(seasons.t);
      leaves.update(
        dt,
        { birch: st.leafFall * 1.1 * birches, bush: st.leafFall * 0.8 * bushes.list.length, cherry: st.leafFall * 1.5, petal: st.petalFall * 5 },
        { birch: st.birchTurnColor, bush: st.bushTurnColor, cherry: st.cherryTurnColor },
        env.up,
        env.wind,
        (x, z) => bridge.land.sample(x, z),
        view.width,
        view.depth,
        p >= 0.97,
      );
      flowers.object.visible = bushes.object.visible = leaves.object.visible = p > 0.5;
      fauna.object.visible = p >= 0.97;
      if (!dormant) fauna.update(dt, {
          nav: village.nav,
          width: view.width,
          depth: view.depth,
          ground: (x, z) => bridge.land.sample(x, z),
          up: sky.up,
          perches,
          edges,
          threats: village.agents,
          events: { birds: village.event('birds'), owl: village.event('owl'), deer: village.event('deer'), fox: village.event('fox') },
        });
      // a closed, dark deck makes it overcast; scattered white clouds hardly dim the sun
      sky.overcast = clouds.overcast;
      sky.cover = smooth(0.55, 1, clouds.shown);
      // lightning: somewhere on (or just off) the ground, from the cloud base; its flash lights everything
      storm.update(
        dt,
        p >= 0.97 && village.event('storm'),
        sky.up,
        (out) => {
          // (a point on the land, in slab space, then into card space)
          const x = (Math.random() - 0.5) * view.width * 1.05, z = (0.05 + Math.random() * 0.9) * view.depth;
          out.set(x, bridge.land.sample(Math.max(-view.width / 2, Math.min(view.width / 2, x)), Math.max(0, Math.min(view.depth, z))), z);
          bridge.ground.updateWorldMatrix(true, false);
          return root.worldToLocal(bridge.ground.localToWorld(out));
        },
        0.75,
      );
      if (storm.flash > 0) {
        sky.hemi.intensity += 2.2 * storm.flash;
        sky.fill.intensity += 1.6 * storm.flash;
        paper.grade.lerp(new THREE.Vector3(1.15, 1.18, 1.3), 0.5 * storm.flash);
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
