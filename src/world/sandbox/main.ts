/**
 * Standalone sandbox for the world: a virtual paper card with orbit controls, no camera or tracker.
 * `npm run world` opens it. Only imports the world module and three.
 */
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { createWorld, setupRenderer } from '../index';
import type { Character } from '../character';
import type { Village } from '../village';
import { CharMap } from './charMap';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const canvas = $<HTMLCanvasElement>('view');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, stencil: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
setupRenderer(renderer);

const scene = new THREE.Scene();
scene.background = new THREE.Color('#2a2622');
// same fov as the AR view with the tracker's default focal (0.85 × width) at 4:3
const camera = new THREE.PerspectiveCamera(47.6, 1, 0.02, 100);
const controls = new OrbitControls(camera, canvas);
controls.enableDamping = true;

// The card group stands in for the tracked pose: everything in it is in card space.
const card = new THREE.Group();
scene.add(card);

// ── stand-in paper with a hand-drawn rectangle
const paperTex = new THREE.CanvasTexture(document.createElement('canvas'));
paperTex.colorSpace = THREE.SRGBColorSpace;
paperTex.anisotropy = 8;
const paper = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({
    map: paperTex,
    toneMapped: false,
    // open inside the frame, where the world marks its window onto the land beyond the paper (beyond.ts)
    stencilWrite: true,
    stencilRef: 1,
    stencilFunc: THREE.NotEqualStencilFunc,
  }));
paper.position.z = -0.001;
card.add(paper);
const PAD = 0.35; // paper margin around the rectangle, card units

function drawPaper(aspect: number): void {
  const pw = aspect + 2 * PAD, ph = 1 + 2 * PAD;
  paper.scale.set(pw, ph, 1);
  const px = 512;
  const c = paperTex.image as HTMLCanvasElement;
  c.width = Math.round(px * pw);
  c.height = Math.round(px * ph);
  const g = c.getContext('2d')!;
  g.fillStyle = '#f4f1ea';
  g.fillRect(0, 0, c.width, c.height);
  g.strokeStyle = '#1b1b1b';
  g.lineWidth = px * 0.03;
  g.lineJoin = 'round';
  g.strokeRect(PAD * px, PAD * px, aspect * px, px);
  paperTex.dispose(); // the canvas changed size; the GPU texture must be reallocated
  paperTex.needsUpdate = true;
}

const world = createWorld();
card.add(world.root);
// the stand-in paper is drawn untone-mapped, so this is exactly its colour on screen
world.setPaperColor([0xf4 / 255, 0xf1 / 255, 0xea / 255]);

// ── debug map of the villager, from above
const charMap = new CharMap(world.root.userData.debug.village as Village);
document.body.appendChild(charMap.canvas);
const villager = world.root.userData.debug.character as Character;
const follow = $<HTMLInputElement>('follow');
const followAt = new THREE.Vector3();
/** Keeps the orbit target on the villager (the camera keeps its offset), so you can watch him up close. */
function followVillager(): void {
  if (!follow.checked || villager.indoors || !villager.object.visible) return;
  villager.object.parent!.localToWorld(followAt.copy(villager.body.pelvis));
  camera.position.add(followAt).sub(controls.target);
  controls.target.copy(followAt);
}
follow.onchange = () => {
  if (!follow.checked) return;
  // start close
  villager.object.parent!.localToWorld(followAt.copy(villager.body.pelvis));
  controls.target.copy(followAt);
  camera.position.copy(followAt).add(new THREE.Vector3(0.12, 0.08, 0.25));
};
const contactsToggle = $<HTMLInputElement>('contacts');
contactsToggle.onchange = () => (villager.showDebug = contactsToggle.checked);
villager.showDebug = contactsToggle.checked;
const mapToggle = $<HTMLInputElement>('charMap');
const showMap = () => (charMap.visible = mapToggle.checked);
mapToggle.onchange = showMap;
showMap();

// ── UI
const toggle = $<HTMLButtonElement>('toggle');
const progress = $<HTMLInputElement>('progress');
const scrub = $<HTMLInputElement>('scrub');
const aspect = $<HTMLInputElement>('aspect');
const loop = $<HTMLInputElement>('loop');
const wobble = $<HTMLInputElement>('wobble');
const time = $<HTMLInputElement>('time');
const cycle = $<HTMLInputElement>('cycle');
const clock = (h: number) => `${String(Math.floor(h)).padStart(2, '0')}:${String(Math.floor((h % 1) * 60)).padStart(2, '0')}`;
function setTime(h: number): void {
  world.setTimeOfDay(h);
  time.value = String(h);
  $('timeOut').textContent = clock(h);
}
time.oninput = () => setTime(parseFloat(time.value));
const season = $<HTMLInputElement>('season');
season.oninput = () => world.setSeason(parseFloat(season.value));
/** The slider follows the year as the days go by. */
function showSeason(): void {
  if (document.activeElement !== season) season.value = String(world.season);
  $('seasonOut').textContent = world.seasonName;
}
world.setSeason(parseFloat(season.value));
const windIn = $<HTMLInputElement>('wind');
windIn.oninput = () => {
  world.setWind(parseFloat(windIn.value));
  $('windOut').textContent = parseFloat(windIn.value).toFixed(2);
};
world.setWind(parseFloat(windIn.value));
const windDir = $<HTMLInputElement>('windDir');
windDir.oninput = () => {
  world.setWindDirection(parseFloat(windDir.value));
  $('windDirOut').textContent = windDir.value + '°';
};
world.setWindDirection(parseFloat(windDir.value));

// ── dev: start an event by hand; the note shows what is on and anything that keeps it from showing
const eventSel = $<HTMLSelectElement>('event');
const eventNote = $('eventNote');
for (const n of world.eventNames) eventSel.add(new Option(n, n));
let eventMsg = '';
const showEvents = () => {
  const on = world.activeEvents;
  eventNote.textContent = (on.length ? 'on: ' + on.join(', ') : '') + (eventMsg ? (on.length ? ' — ' : '') + eventMsg : '');
};
eventSel.onchange = () => {
  const n = eventSel.value;
  if (!n) return;
  const note = world.triggerEvent(n);
  eventMsg = note ? n + ': ' + note : '';
  eventSel.value = '';
  showEvents();
};
$('eventStop').onclick = () => {
  for (const n of world.activeEvents) world.stopEvent(n);
  eventMsg = '';
  showEvents();
};
setInterval(showEvents, 1000);
const cloudsIn = $<HTMLInputElement>('clouds');
cloudsIn.oninput = () => {
  world.setClouds(parseFloat(cloudsIn.value));
  $('cloudsOut').textContent = parseFloat(cloudsIn.value).toFixed(2);
};
world.setClouds(parseFloat(cloudsIn.value));
const rainIn = $<HTMLInputElement>('rain');
rainIn.oninput = () => {
  world.setRain(parseFloat(rainIn.value));
// (experiment: the haze over the land beyond the paper, beyond.ts)
const farHaze = $<HTMLInputElement>('farHaze');
farHaze.oninput = () => {
  (world.root.userData.debug.beyond as { air: number }).air = parseFloat(farHaze.value);
  $('farHazeOut').textContent = parseFloat(farHaze.value).toFixed(2);
};
// (soft veils per pixel or sheets; ?haze=sheets to start with the sheets)
const hazeStyle = $<HTMLSelectElement>('hazeStyle');
hazeStyle.onchange = () => ((world.root.userData.debug.beyond as { style: string }).style = hazeStyle.value);
if (new URLSearchParams(location.search).get('haze') === 'sheets') {
  hazeStyle.value = 'sheets';
  hazeStyle.onchange(new Event('change'));
}
  $('rainOut').textContent = parseFloat(rainIn.value).toFixed(2);
};
world.setRain(parseFloat(rainIn.value));
const tilt = $<HTMLInputElement>('tilt');
const roll = $<HTMLInputElement>('roll');
for (const [el, out] of [[tilt, 'tiltOut'], [roll, 'rollOut']] as const) el.addEventListener('input', () => ($(out).textContent = el.value + '°'));
let open = false;

function setOpen(o: boolean): void {
  open = o;
  world.setOpen(o);
  toggle.textContent = o ? 'Fold back' : 'Fold out';
}
const zoom = $<HTMLInputElement>('zoom');
/** The zoom the world took (it keeps within what the card allows). */
function showZoom(): void {
  $('zoomOut').textContent = world.zoom.toFixed(2) + '×' + (world.zoom >= world.maxZoom() - 1e-3 ? ' max' : world.zoom <= world.minZoom() + 1e-3 ? ' min' : '');
}
function setAspect(): void {
  const a = parseFloat(aspect.value);
  $('aspectOut').textContent = a.toFixed(2);
  // (with the zoom the slider asks for: a narrower card may have allowed less of it)
  const steps = world.layoutSteps(a, parseFloat(zoom.value), panOf());
  while (!steps.next().done);
  drawPaper(a);
  showZoom();
}
zoom.oninput = () => {
  world.setZoom(parseFloat(zoom.value));
  showZoom();
};
// where the cabin is across the slab (0 left .. 1 right): the world's pan is the other way round, -1 .. 1
const pan = $<HTMLInputElement>('pan');
const panOf = () => 1 - 2 * parseFloat(pan.value);
pan.oninput = () => {
  world.setPan(panOf());
  $('panOut').textContent = parseFloat(pan.value).toFixed(2);
};
function arView(): void {
  camera.position.set(0.35, 0.55, 2.6);
  controls.target.set(0, -0.35, 0.35);
  controls.update();
}

toggle.onclick = () => setOpen(!open);
$('arView').onclick = arView;
aspect.oninput = setAspect;
progress.oninput = () => {
  scrub.checked = true;
  world.scrub(parseFloat(progress.value));
};
scrub.onchange = () => world.scrub(scrub.checked ? parseFloat(progress.value) : null);
addEventListener('keydown', (e) => {
  if (e.code === 'Space' && !(e.target instanceof HTMLInputElement && e.target.type !== 'checkbox' && e.target.type !== 'range')) {
    e.preventDefault();
    setOpen(!open);
  }
});

function resize(): void {
  const w = innerWidth, h = innerHeight;
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
}
addEventListener('resize', resize);

setAspect();
arView();
resize();
setTimeout(() => setOpen(true), 400);

const orient = new THREE.Quaternion();

// ── loop
let t = 0, loopT = 0, last = performance.now();
renderer.setAnimationLoop((now: number) => {
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  t += dt;
  if (loop.checked) {
    loopT += dt;
    if (loopT > (open ? 3.5 : 1.2)) {
      loopT = 0;
      setOpen(!open);
    }
  }
  // tilt leans the card back (top away from the viewer), roll turns it in its own plane; wobble adds hand shake
  const rad = THREE.MathUtils.degToRad;
  card.rotation.set(-rad(parseFloat(tilt.value)), 0, rad(parseFloat(roll.value)));
  card.position.set(0, 0, 0);
  if (wobble.checked) {
    card.rotation.x += Math.sin(t * 0.7) * 0.08;
    card.rotation.y += Math.sin(t * 0.5 + 1) * 0.12;
    card.rotation.z += Math.sin(t * 0.33) * 0.05;
    card.position.set(Math.sin(t * 0.6) * 0.03, Math.sin(t * 0.8 + 2) * 0.02, 0);
  }
  if (cycle.checked) setTime((world.timeOfDay + (dt * 24) / 240) % 24);
  showSeason();
  // the scene's frame stands in for the real world (y up); the world wants real → card
  card.updateMatrixWorld();
  world.setOrientation(orient.copy(card.quaternion).invert());
  world.update(dt);
  if (!scrub.checked) progress.value = String(world.progress);
  $('progressOut').textContent = world.progress.toFixed(2);
  followVillager();
  controls.update();
  renderer.render(scene, camera);
  charMap.draw();
});

/**
 * Console helpers for stepping the world by hand (e.g. from an automated browser whose page is throttled):
 * `__world.manual()` stops the render loop; `step(s)` advances s seconds at 30 fps; `shot(from, at)` renders
 * from a camera at `from` looking at `at`, both in slab space (the land layer: land units, zoomed with it).
 */
const manual = {
  manual: () => renderer.setAnimationLoop(null),
  step: (s: number) => {
    for (let i = 0; i < Math.round(s * 30); i++) world.update(1 / 30);
  },
  /** Sets the tilt and roll sliders (degrees) and the card to match, at once. */
  tilt: (t: number, r: number) => {
    tilt.value = String(t);
    roll.value = String(r);
    wobble.checked = false;
    card.rotation.set(-THREE.MathUtils.degToRad(t), 0, THREE.MathUtils.degToRad(r));
    card.updateMatrixWorld();
    world.setOrientation(orient.copy(card.quaternion).invert());
  },
  shot: (from: [number, number, number], at: [number, number, number]) => {
    const surface = villager.object.parent!;
    camera.position.copy(surface.localToWorld(new THREE.Vector3(...from)));
    camera.lookAt(surface.localToWorld(new THREE.Vector3(...at)));
    camera.updateMatrixWorld();
    renderer.render(scene, camera);
    charMap.draw();
  },
};
/** Dev tools for looking at the visuals and what they cost (used from the console). */
const dev = {
  /** Hides (or shows) the panel and the map, for a clean picture. */
  clean: (on = true) => {
    $('panel').style.display = on ? 'none' : '';
    mapToggle.checked = !on;
    showMap();
  },
  /** Sets a slider of the panel and fires its handler. */
  set: (id: string, v: number | boolean) => {
    const el = $<HTMLInputElement>(id);
    if (typeof v === 'boolean') el.checked = v;
    else el.value = String(v);
    el.dispatchEvent(new Event('input'));
    el.dispatchEvent(new Event('change'));
  },
  /**
   * Renders `n` frames as fast as possible, each finished on the GPU before the next (a pixel is read back),
   * and returns the milliseconds of the world's update (mean) and of the draw (`draw`: the median frame, steady
   * against a busy machine; `mean`), and what was drawn.
   */
  bench: (n = 60) => {
    const gl = renderer.getContext();
    const px = new Uint8Array(4);
    const sync = () => gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    renderer.render(scene, camera);
    sync();
    let up = 0, draw = 0;
    const frames: number[] = [], draws: number[] = [];
    for (let i = 0; i < n; i++) {
      const t0 = performance.now();
      world.update(1 / 30);
      const t1 = performance.now();
      renderer.render(scene, camera);
      sync();
      const t2 = performance.now();
      up += t1 - t0;
      draw += t2 - t1;
      frames.push(t2 - t0);
      draws.push(t2 - t1);
    }
    frames.sort((a, b) => a - b);
    draws.sort((a, b) => a - b);
    const r = renderer.info.render;
    const round = (x: number) => Math.round(x * 100) / 100;
    return {
      update: round(up / n), draw: round(draws[n >> 1]), mean: round(draw / n), frame: round((up + draw) / n), p95: round(frames[Math.floor(n * 0.95)]),
      calls: r.calls, tris: r.triangles, programs: renderer.info.programs!.length,
      px: [renderer.domElement.width, renderer.domElement.height],
    };
  },
  /**
   * What a frame costs, steadier than `bench` on a busy machine: `gpu` is the least time the graphics card
   * took over a frame of `n` (a timer query round the draw; the least, since other programs' drawing gets
   * into the others), `cpu` the median time of the draw call on this thread, `update` of the world's step.
   */
  cost: async (n = 60) => {
    const gl = renderer.getContext() as WebGL2RenderingContext;
    const ext = gl.getExtension('EXT_disjoint_timer_query_webgl2');
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const queries: WebGLQuery[] = [], cpu: number[] = [], up: number[] = [];
    for (let i = 0; i < n; i++) {
      const t0 = performance.now();
      world.update(1 / 30);
      const t1 = performance.now();
      const q = ext ? gl.createQuery()! : null;
      if (q) gl.beginQuery(ext.TIME_ELAPSED_EXT, q);
      renderer.render(scene, camera);
      if (q) {
        gl.endQuery(ext.TIME_ELAPSED_EXT);
        queries.push(q);
      }
      cpu.push(performance.now() - t1);
      up.push(t1 - t0);
      gl.flush();
      await wait(0);
    }
    await wait(120);
    const gpu: number[] = [];
    for (const q of queries) {
      for (let k = 0; k < 40 && !gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE); k++) await wait(10);
      if (gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE)) gpu.push(gl.getQueryParameter(q, gl.QUERY_RESULT) / 1e6);
      gl.deleteQuery(q);
    }
    const sorted = (a: number[]) => a.sort((x, y) => x - y);
    const round = (x: number) => Math.round(x * 100) / 100;
    sorted(gpu);
    const r = renderer.info.render;
    return { gpu: round(gpu[0] ?? NaN), gpuMedian: round(gpu[gpu.length >> 1] ?? NaN), cpu: round(sorted(cpu)[n >> 1]), update: round(sorted(up)[n >> 1]), calls: r.calls, tris: r.triangles };
  },
  /** Renders a frame and saves it as debug/<dir>/<name>.png (dev server only). */
  save: async (name: string, dir = 'visuals') => {
    renderer.render(scene, camera);
    const blob = await new Promise<Blob | null>((res) => renderer.domElement.toBlob(res, 'image/png'));
    if (!blob) return 'no image';
    const r = await fetch(`/__debug/save?dir=${dir}&name=${name}.png`, { method: 'POST', body: blob });
    return r.ok ? `debug/${dir}/${name}.png` : 'failed: ' + r.status;
  },
  /** The standard looks (the AR-like view and a close one of the yard), saved as <prefix>-wide / -close, and what the wide one costs. */
  shots: async (prefix: string) => {
    dev.clean();
    dev.set('wobble', false);
    card.rotation.set(0, 0, 0);
    card.position.set(0, 0, 0);
    dev.view([0.35, 0.3, 2.1], [0, -0.3, 0.35]);
    await new Promise((r) => setTimeout(r, 300));
    const cost = dev.bench(90);
    const files = [await dev.save(prefix + '-wide')];
    dev.view([0.1, -0.25, 0.9], [0, -0.42, 0.3]);
    files.push(await dev.save(prefix + '-close'));
    dev.view([0.35, 0.3, 2.1], [0, -0.3, 0.35]);
    return { cost, files };
  },
  /** A close look at the first villager who is out (stepping the world until one is), saved as <name>. */
  person: async (name: string, from: [number, number, number] = [0.05, 0.02, 0.14]) => {
    const people = (world.root.userData.debug.village as Village).people;
    for (let i = 0; i < 120 && people.every((p) => p.indoors); i++) manual.step(1);
    const who = people.find((p) => !p.indoors) ?? people[0];
    const p = who.body.pelvis;
    manual.shot([p.x + from[0], p.y + from[1], p.z + from[2]], [p.x, p.y + 0.004, p.z]);
    const blob = await new Promise<Blob | null>((res) => renderer.domElement.toBlob(res, 'image/png'));
    const r = await fetch(`/__debug/save?dir=visuals&name=${name}.png`, { method: 'POST', body: blob });
    return r.ok ? name : 'failed';
  },
  /** Camera at `from` looking at `at`, in card space (the orbit controls carry on from there). */
  view: (from: [number, number, number], at: [number, number, number]) => {
    camera.position.set(...from);
    controls.target.set(...at);
    controls.update();
  },
};
Object.assign(window, { __world: { ...dev, world, scene, camera, renderer, controls, charMap, ...manual } });
