/**
 * The table app's debug page (table-debug.html): the same tracker as the app, with every setting, each
 * overlay switchable, the threshold view, the profiler, recordings uploaded from the phone (recorder.ts),
 * replaying video files frame by frame, and a benchmark on the synthetic table against the truth.
 *
 * Console: __tblDebug = { tracker, prof, settings, analyzeFile, benchmark, showFrame, fileLog }.
 */
import { CanvasCapture } from '../capture';
import { Profiler } from '../profiler';
import { ProfilerView } from '../profilerView';
import { TableTracker, type TableFrame } from './tableTracker';
import { drawOverlay } from './view';
import { SyntheticTable, poseInMarkerFrame, SYNTH_MARKERS, type SynthOptions } from './synthetic';
import { project, type Intrinsics, type Pose } from './math';
import { openBackCamera, cameraErrorText, videoFrameLoop } from './camera';
import { TableRecorder, type RecorderStatus } from './recorder';
import type { Gray } from '../image';
import { QualityDot } from './qualityDot';
import { CalibrationWalk } from './calibrationWalk';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const canvas = $<HTMLCanvasElement>('view');
const ctx = canvas.getContext('2d', { alpha: false })!;
const video = $<HTMLVideoElement>('video');
const hud = $('hud');
const notice = $('notice');
const results = $('results');

// ---------- settings ----------

type Source = 'camera' | 'synthetic' | 'file';
interface Settings {
  source: Source;
  camRes: string;
  procLong: number;
  videoUrl: string;
  token: string;
  view: { content: boolean; markers: boolean; map: boolean; candidates: boolean; edges: boolean; threshold: boolean; raw: boolean };
  tracker: { searchEvery: number; smooth: boolean; smoothPx: number; smoothMin: number; maxRms: number; edges: boolean; pickUp: boolean; sceneEdges: boolean };
  detector: { offset: number; winFrac: number; minContrast: number; minSide: number };
  map: { placeReadings: number; forgetAfter: number };
  synth: { speed: number; exposure: number; noise: number; shake: number; hand: boolean; benchSecs: number; path: SynthOptions['path']; light: boolean };
}
const tracker = new TableTracker();
const qdot = new QualityDot($('stageWrap'), tracker);
// the calibration walk (calibrationWalk.ts), live from the camera only: a file or the synthetic table is not
// the table the saved calibration is for
const walk = new CalibrationWalk(tracker);
const walkLine = $('walkLine'), walkText = $('walkText'), walkFinish = $<HTMLButtonElement>('walkFinish');
let walkDoneT = 0;
const walking = () => settings.source === 'camera' && (walk.state === 'start' || walk.state === 'walking');
const synth = new SyntheticTable();
const settings: Settings = {
  source: 'camera',
  camRes: '1280x720',
  procLong: 640,
  videoUrl: '',
  token: '',
  view: { content: true, markers: true, map: true, candidates: false, edges: true, threshold: false, raw: false },
  tracker: { ...pick(tracker.params, ['searchEvery', 'smooth', 'smoothPx', 'smoothMin', 'maxRms', 'edges', 'pickUp', 'sceneEdges']) },
  detector: { ...tracker.detector.params },
  map: { ...pick(tracker.map.params, ['placeReadings', 'forgetAfter']) },
  synth: { speed: 1, exposure: 0, noise: 3, shake: 0.004, hand: true, benchSecs: 30, path: 'orbit', light: false },
};
function pick<T extends object, K extends keyof T>(o: T, keys: K[]): Pick<T, K> {
  return Object.fromEntries(keys.map((k) => [k, o[k]])) as Pick<T, K>;
}
try {
  const s = JSON.parse(localStorage.getItem('tbl-debug-settings') ?? '{}');
  for (const k of Object.keys(settings) as (keyof Settings)[]) {
    if (s[k] === undefined) continue;
    const cur = settings[k];
    (settings as unknown as Record<string, unknown>)[k] = typeof cur === 'object' && cur ? { ...cur, ...s[k] } : s[k];
  }
} catch { /* ignore */ }
const q = new URLSearchParams(location.search);
if (q.get('source')) settings.source = q.get('source') as Source;
if (q.get('video')) settings.videoUrl = q.get('video')!;
const save = () => {
  try {
    localStorage.setItem('tbl-debug-settings', JSON.stringify(settings));
  } catch { /* ignore */ }
};
function applyParams(): void {
  Object.assign(tracker.params, settings.tracker);
  Object.assign(tracker.detector.params, settings.detector);
  Object.assign(tracker.map.params, settings.map);
  Object.assign(synth.opts, { speed: settings.synth.speed, exposure: settings.synth.exposure, noise: settings.synth.noise, shake: settings.synth.shake, hand: settings.synth.hand, path: settings.synth.path, light: settings.synth.light });
}
applyParams();

// ---------- state ----------

const capture = new CanvasCapture('gpu');
const prof = new Profiler();
const pview = new ProfilerView($('profiler'), prof);
const recorder = new TableRecorder();
let gen = 0;
let stream: MediaStream | null = null;
let paused = false;
let lastFrame: TableFrame | null = null;
let lastGray: Gray | null = null;
let lastSrc: { src: CanvasImageSource; w: number; h: number; t: number } | null = null;
let synthT = 0;
let frameNo = 0;
let lastMapSig = '';
const gtErrs: number[] = [];
let gtError: number | null = null;
const thrCanvas = document.createElement('canvas');
const synthCanvas = document.createElement('canvas');

function showNotice(text: string | null): void {
  notice.hidden = !text;
  notice.textContent = text ?? '';
}

function resize(): void {
  const dpr = Math.min(2, devicePixelRatio || 1);
  const w = Math.round(canvas.clientWidth * dpr), h = Math.round(canvas.clientHeight * dpr);
  if (w && h && (canvas.width !== w || canvas.height !== h)) (canvas.width = w), (canvas.height = h);
}

function procSize(sw: number, sh: number): [number, number] {
  const k = Math.min(1, settings.procLong / Math.max(sw, sh));
  return [Math.round(sw * k), Math.round(sh * k)];
}

// ---------- one frame ----------

/** Tracks one grey frame, draws it, logs it. `src` is what is shown (the camera frame, the file, the synthetic image). */
function processFrame(gray: Gray, src: CanvasImageSource, sw: number, sh: number, t: number): TableFrame {
  prof.start('track');
  const f = tracker.process(gray, t, prof);
  prof.end();
  lastFrame = f;
  qdot.update(f, gray, t);
  if (settings.source === 'camera') walk.update(f, t);
  // 'done' shows for two seconds
  if (walk.state === 'done') (walkDoneT ||= t), t - walkDoneT > 2000 && (walk.state = 'off');
  else walkDoneT = 0;
  walkLine.hidden = !walking() && !(settings.source === 'camera' && walk.state === 'done');
  if (!walkLine.hidden) {
    walkText.textContent = walk.state === 'done' ? 'Calibration done' : `${walk.instruction} (${Math.round(100 * walk.progress)} %)`;
    walkFinish.hidden = !walk.canFinish;
  }
  lastGray = gray;
  lastSrc = { src, w: sw, h: sh, t };
  frameNo++;
  gtError = null;
  if (settings.source === 'synthetic' && f.smooth && (tracker.map.anchor ?? -1) >= 0) {
    gtError = poseError(f.K, f.smooth, synth.poseAt(t), tracker.map.anchor!);
    gtErrs.push(gtError);
    if (gtErrs.length > 120) gtErrs.shift();
  }
  prof.start('draw');
  draw();
  prof.end();
  return f;
}

function draw(): void {
  if (!lastSrc || !lastFrame || !lastGray) return;
  resize();
  const { src, w: sw, h: sh } = lastSrc;
  const s = Math.min(canvas.width / sw, canvas.height / sh);
  const ox = (canvas.width - sw * s) / 2, oy = (canvas.height - sh * s) / 2;
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  if (settings.view.threshold) {
    const g = lastGray;
    if (thrCanvas.width !== g.w || thrCanvas.height !== g.h) (thrCanvas.width = g.w), (thrCanvas.height = g.h);
    const tctx = thrCanvas.getContext('2d')!;
    const img = tctx.createImageData(g.w, g.h);
    tracker.detector.thresholdView(g, new Uint32Array(img.data.buffer));
    tctx.putImageData(img, 0, 0);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(thrCanvas, ox, oy, sw * s, sh * s);
    ctx.imageSmoothingEnabled = true;
  } else ctx.drawImage(src, ox, oy, sw * s, sh * s);
  const v = settings.view;
  drawOverlay(ctx, lastFrame, tracker.map, { s: s * (sw / lastGray.w), ox, oy }, {
    content: v.content,
    markers: v.markers,
    map: v.map,
    raw: v.raw,
    candidates: v.candidates && lastFrame.searched ? tracker.detector.candidates : null,
    edges: v.edges,
    walk: walking() ? walk : null,
  }, Math.min(2, devicePixelRatio || 1));
  if (v.edges) drawSceneEdges(lastFrame, s * (sw / lastGray.w), ox, oy);
}

/** The table's other edges the tracker has learned (sceneEdges.ts): trusted ones solid, candidates dashed. */
function drawSceneEdges(f: TableFrame, k: number, ox: number, oy: number): void {
  const pose = f.pose;
  if (!pose) return;
  const { R, t } = pose, K = f.K;
  const pj = (x: number, y: number): [number, number] | null => {
    const Z = R[6] * x + R[7] * y + t[2];
    if (Z < 0.05) return null;
    return [ox + k * ((K.f * (R[0] * x + R[1] * y + t[0])) / Z + K.cx), oy + k * ((K.f * (R[3] * x + R[4] * y + t[1])) / Z + K.cy)];
  };
  ctx.save();
  ctx.lineWidth = 2;
  for (const l of tracker.scene.lines) {
    if (!l.trusted && l.hits < 2) continue;
    const a = pj(l.nx * l.c - l.ny * l.s0, l.ny * l.c + l.nx * l.s0), b = pj(l.nx * l.c - l.ny * l.s1, l.ny * l.c + l.nx * l.s1);
    if (!a || !b) continue;
    ctx.strokeStyle = l.trusted ? '#ff9f1a' : 'rgba(255,159,26,0.5)';
    ctx.setLineDash(l.trusted ? [] : [6, 6]);
    ctx.beginPath();
    ctx.moveTo(a[0], a[1]);
    ctx.lineTo(b[0], b[1]);
    ctx.stroke();
  }
  ctx.restore();
}

/** Mean screen distance (px) between the content drawn with `est` and with the true pose, over a few points. */
function poseError(K: Intrinsics, est: Pose, truthTable: Pose, anchor: number): number {
  const gt = poseInMarkerFrame(truthTable, anchor);
  if (!gt) return NaN;
  let e = 0;
  const pts = [[0, 0, 0], [0, 0, 1.5], [4, 4, 0], [-4, -4, 0]];
  for (const p of pts) {
    const a = project(K, est, p), b = project(K, gt, p);
    if (!a || !b) return NaN;
    e += Math.hypot(a[0] - b[0], a[1] - b[1]) / pts.length;
  }
  return e;
}

const r2 = (v: number) => Math.round(v * 100) / 100;
const r5 = (v: number) => Math.round(v * 1e5) / 1e5;
const poseArr = (p: Pose | null) => (p ? [...p.R.map(r5), ...p.t.map(r5)] : null);

/** What one frame logs (recordings and file analysis). */
function frameEntry(f: TableFrame, t: number): Record<string, unknown> {
  const pf = prof.frames[prof.frames.length - 1];
  return {
    t: r2(t),
    state: f.state,
    used: f.used,
    walk: settings.source === 'camera' && walk.state !== 'off' ? { state: walk.state, sectors: walk.seenSectors, say: walk.instruction } : undefined,
    rms: isFinite(f.rms) ? r2(f.rms) : null,
    searched: f.searched || undefined,
    edges: f.edgePoints || undefined,
    relocated: f.relocated || undefined,
    scene: f.scene || undefined,
    why: f.why || undefined,
    f: r2(f.K.f),
    pose: poseArr(f.pose),
    smooth: poseArr(f.smooth),
    markers: f.markers.map((m) => ({
      id: m.id,
      how: m.how,
      placed: m.placed,
      blur: m.outlineOnly || undefined,
      c: Array.from(m.corners, r2),
      side: r2(m.side),
      lineErr: r2(m.lineErr),
      res: isFinite(m.residual) ? r2(m.residual) : null,
      contrast: Math.round(m.contrast),
      stroke: r2(m.stroke * 100) / 100,
      corner: r2(m.corner),
    })),
    ...(gtError !== null ? { gtError: r2(gtError) } : {}),
    ms: pf ? r2(pf.total) : null,
    stages: pf ? Object.fromEntries([...pf.stages].map(([k, v]) => [k, r2(v)])) : null,
  };
}

function mapSnapshot() {
  return [...tracker.map.markers.values()].map((m) => ({ id: m.id, x: r5(m.x), y: r5(m.y), th: r5(m.th), placed: m.placed, weight: isFinite(m.weight) ? r2(m.weight) : 'anchor', readings: m.readings }));
}

/** After a live frame: recorder, read-outs. */
function afterFrame(now: number): void {
  const f = lastFrame;
  if (recorder.recording && f && lastSrc) {
    recorder.frame(frameEntry(f, lastSrc.t), [canvas]);
    const sig = [...tracker.map.markers.values()].map((m) => `${m.id}${m.placed ? 'P' : ''}`).join(',');
    if (sig !== lastMapSig || frameNo % 90 === 0) {
      lastMapSig = sig;
      recorder.note({ map: mapSnapshot() });
    }
  }
  updateReadouts(now);
}

let hudT = 0;
function updateReadouts(now: number): void {
  if (now - hudT < 250) return;
  hudT = now;
  const f = lastFrame;
  const s = prof.summary(60);
  const searchHit = s.stages.find((x) => x.path === 'track/search')?.hit ?? 0;
  const lens = tracker.fixedFocal ?? tracker.focal.frac;
  const gtMean = gtErrs.length ? gtErrs.reduce((a, b) => a + b, 0) / gtErrs.length : NaN;
  hud.textContent = [
    `${f?.state ?? '…'}  ${s.processedFps.toFixed(0)} fps  ${s.total.mean.toFixed(1)} ms${paused ? '  ‖ paused' : ''}`,
    `markers ${f?.markers.length ?? 0} seen · ${f?.used ?? 0} used · ${tracker.map.placedCount}/${tracker.map.markers.size} placed`,
    `fit ${f && isFinite(f.rms) ? f.rms.toFixed(2) + ' px' : '–'}  lens ${lens.toFixed(3)}${lastGray ? `  ${lastGray.w}×${lastGray.h}` : ''}`,
    `edges ${f?.edgePoints ?? 0} pts${f?.relocated ? '  · found again from the map' : ''}${f?.pickedUp ? '  · picked up from a cut marker' : ''}${f?.scene ? '  · carried by the table\'s edges' : ''}  · table edges ${tracker.scene.trusted.length}`,
    ...(settings.source === 'synthetic' && isFinite(gtMean) ? [`error vs truth ${gtMean.toFixed(2)} px`] : []),
  ].join('\n');
  pview.update({
    state: f?.state ?? '…',
    confidence: NaN,
    inlierFrac: NaN,
    edges: 0,
    ncc: NaN,
    rms: f?.rms ?? NaN,
    gtError: settings.source === 'synthetic' && isFinite(gtMean) ? gtMean : null,
    budgetMs: 1000 / 30,
    env: { page: 'table-debug', source: settings.source, proc: lastGray ? `${lastGray.w}x${lastGray.h}` : '', ua: navigator.userAgent },
    latencyKind: 'capture',
    metrics: [
      ['Markers seen / used', `${f?.markers.length ?? 0} / ${f?.used ?? 0}`],
      ['Placed on map', `${tracker.map.placedCount} / ${tracker.map.markers.size}`],
      ['Fit RMS', f && isFinite(f.rms) ? f.rms.toFixed(2) + ' px' : '–', f && f.rms < 1 ? 'ok' : f && f.rms < 2.5 ? 'warn' : 'bad'],
      ['Edge points', `${f?.edgePoints ?? 0}`],
      ['Full searches', `${(searchHit * 100).toFixed(0)}% of frames`],
      ['Lens (× long side)', `${lens.toFixed(3)}${tracker.fixedFocal ? ' fixed' : tracker.focal.samples ? '' : ` learning ${(tracker.focal.progress * 100).toFixed(0)}%`}`],
    ],
  });
  renderMap();
  const st = f?.state;
  if (!paused) showNotice(st === 'searching' ? 'Point the camera at a marker' : st === 'lost' ? 'Lost the table' : null);
}

function renderMap(): void {
  const seen = new Set(lastFrame?.markers.map((m) => m.id) ?? []);
  const rows = [...tracker.map.markers.values()]
    .sort((a, b) => a.id - b.id)
    .map((m) => `<tr class="${seen.has(m.id) ? 'seen' : ''}"><td>${m.id}</td><td>${m.id === tracker.map.anchor ? 'origin' : m.placed ? 'placed' : 'learning'}</td><td>${m.x.toFixed(2)}</td><td>${m.y.toFixed(2)}</td><td>${((m.th * 180) / Math.PI).toFixed(1)}</td><td>${isFinite(m.weight) ? m.weight.toFixed(1) : '∞'}</td><td>${m.readings}</td><td>${m.misses}</td></tr>`);
  $('mapTable').querySelector('tbody')!.innerHTML = rows.join('') || '<tr><td colspan="8" style="text-align:left">no markers yet</td></tr>';
  $('mapCount').textContent = `${tracker.map.placedCount} placed`;
}

// ---------- sources ----------

function stopSources(): void {
  gen++;
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
  video.pause();
  video.removeAttribute('src');
  video.srcObject = null;
}

async function startSource(): Promise<void> {
  stopSources();
  const my = gen;
  // the saved calibration is for the real table
  if (settings.source === 'camera') walk.load();
  else tracker.importCalibration(null);
  (tracker.reset(), qdot.reset());
  prof.reset();
  gtErrs.length = 0;
  paused = false;
  syncPause();
  document.body.className = `src-${settings.source}`;
  tracker.fixedFocal = settings.source === 'synthetic' ? synth.focalFrac : null;
  showNotice(null);
  if (settings.source === 'synthetic') return synthLoop(my);
  try {
    if (settings.source === 'camera') {
      stream = await openBackCamera(video, settings.camRes);
      if (my !== gen) return;
      tracker.focal.useCamera(stream.getVideoTracks()[0].label || 'back');
    } else {
      const url = settings.videoUrl || '/test-media/table.mp4';
      tracker.focal.useCamera('file:' + url.split('/').slice(-2).join('/'));
      video.loop = true;
      video.src = url;
      await video.play();
      if (my !== gen) return;
    }
  } catch (err) {
    showNotice(settings.source === 'camera' ? cameraErrorText(err) : `The video could not be played (${(err as Error).name || err}).`);
    return;
  }
  startVideoLoop(my);
}

let videoLoopGen = -1;
function startVideoLoop(my: number): void {
  videoLoopGen = my;
  videoFrameLoop(video, () => my === gen, (now, capT) => {
    if (paused) return;
    videoStep(now, capT ?? now);
  });
}

function videoStep(now: number, t: number): void {
  const sw = video.videoWidth, sh = video.videoHeight;
  if (!sw || !sh) return;
  prof.beginFrame();
  prof.noteSourceFrame(now);
  const [pw, ph] = procSize(sw, sh);
  prof.start('capture');
  const gray = capture.grab(video, pw, ph, prof);
  prof.end();
  processFrame(gray, video, sw, sh, t);
  prof.endFrame({ state: lastFrame?.state });
  afterFrame(now);
}

function synthStep(now: number): void {
  const gray = synth.render(synthT); // stands in for the camera: not timed
  if (synthCanvas.width !== gray.w || synthCanvas.height !== gray.h) (synthCanvas.width = gray.w), (synthCanvas.height = gray.h);
  const sctx = synthCanvas.getContext('2d')!;
  const img = sctx.createImageData(gray.w, gray.h);
  const px = new Uint32Array(img.data.buffer);
  for (let i = 0; i < px.length; i++) {
    const v = gray.data[i];
    px[i] = 0xff000000 | (v << 16) | (v << 8) | v;
  }
  sctx.putImageData(img, 0, 0);
  prof.beginFrame();
  prof.noteSourceFrame(now);
  processFrame(gray, synthCanvas, gray.w, gray.h, synthT);
  prof.endFrame({ state: lastFrame?.state });
  afterFrame(now);
}

let synthGen = -1;
function synthLoop(my: number): void {
  synthGen = my;
  let last = performance.now();
  const tick = (now: number) => {
    if (my !== gen) return;
    if (!paused) {
      synthT += Math.min(100, now - last);
      synthStep(now);
    }
    last = now;
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

const seek = (t: number) =>
  new Promise<void>((res) => {
    video.addEventListener('seeked', () => res(), { once: true });
    video.currentTime = t;
  });

/** One frame on, while paused. */
async function step(): Promise<void> {
  if (!paused) setPaused(true);
  if (settings.source === 'synthetic') {
    synthT += 1000 / 30;
    synthStep(performance.now());
  } else if (settings.source === 'file') {
    await seek(Math.min(video.duration || 0, video.currentTime + 1 / 30));
    videoStep(performance.now(), video.currentTime * 1000);
  }
}

/** Processes the file's frame at `t` s (paused). */
async function showFrame(t: number): Promise<void> {
  setPaused(true);
  await seek(t);
  videoStep(performance.now(), t * 1000);
}

function setPaused(p: boolean): void {
  paused = p;
  // after an analysis or a benchmark the live loop has stopped: start it again
  if (!p && settings.source === 'synthetic' && synthGen !== gen) synthLoop(++gen);
  if (!p && settings.source !== 'synthetic' && videoLoopGen !== gen) startVideoLoop(++gen);
  if (settings.source === 'file') p ? video.pause() : video.play();
  syncPause();
  showNotice(p ? 'Paused' : null);
}
function syncPause(): void {
  $('pauseBtn').textContent = paused ? 'Play' : 'Pause';
}

// ---------- analysis and benchmark ----------

let fileLog: Record<string, unknown>[] = [];
const yieldNow = () => new Promise<void>((r) => setTimeout(r, 0));

/** Screen motion of the content between frames that a still table should not have: 2nd difference of projected points, px. */
function jitterOf(poses: (Pose | null)[], K: Intrinsics): number[] {
  const out: number[] = [];
  const pts = [[0, 0, 0], [0, 0, 1.5]];
  for (let k = 2; k < poses.length; k++) {
    const [a, b, c] = [poses[k - 2], poses[k - 1], poses[k]];
    if (!a || !b || !c) continue;
    let m = 0;
    for (const p of pts) {
      const A = project(K, a, p), B = project(K, b, p), C = project(K, c, p);
      if (!A || !B || !C) continue;
      m = Math.max(m, Math.hypot(C[0] - 2 * B[0] + A[0], C[1] - 2 * B[1] + A[1]));
    }
    out.push(m);
  }
  return out;
}
const pct = (a: number[], p: number) => {
  if (!a.length) return NaN;
  const s = a.slice().sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor(p * (s.length - 1) + 0.5))];
};
const mean = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN);
const fx = (v: number, d = 2) => (isFinite(v) ? +v.toFixed(d) : null);

/** Gaps in tracking: "1.20–1.87 s lost". */
function gaps(states: { t: number; state: string }[]): string[] {
  const out: string[] = [];
  let from = -1;
  for (let k = 0; k <= states.length; k++) {
    const bad = k < states.length && states[k].state !== 'tracking';
    if (bad && from < 0) from = k;
    if (!bad && from >= 0) {
      out.push(`${(states[from].t / 1000).toFixed(2)}–${(states[k - 1].t / 1000).toFixed(2)} s ${states[from].state}`);
      from = -1;
    }
  }
  return out;
}

/** Seeks through every frame of the video file (at `fps`), so each is processed whatever the speed. */
async function analyzeFile(fps = 30, from = 0, to = Infinity): Promise<Record<string, unknown>> {
  if (settings.source !== 'file') throw new Error('choose Video file first');
  gen++; // stops the live loop
  const my = gen;
  video.pause();
  paused = true;
  syncPause();
  (tracker.reset(), qdot.reset());
  prof.reset();
  fileLog = [];
  const raw: (Pose | null)[] = [], smooth: (Pose | null)[] = [];
  const end = Math.min(to, video.duration);
  let K: Intrinsics | null = null;
  for (let i = 0, t = from; t < end; t = from + ++i / fps) {
    if (my !== gen) break;
    await seek(t);
    videoStep(performance.now(), t * 1000);
    const f = lastFrame!;
    K = f.K;
    fileLog.push(frameEntry(f, t * 1000));
    raw.push(f.pose);
    smooth.push(f.smooth);
    if (i % 10 === 0) {
      showNotice(`Analyzing ${t.toFixed(1)} / ${end.toFixed(1)} s…`);
      await yieldNow();
    }
  }
  const n = fileLog.length;
  const states = fileLog.map((e) => ({ t: e.t as number, state: e.state as string }));
  const ms = fileLog.map((e) => (e.stages as Record<string, number> | null)?.track ?? 0);
  const res = {
    frames: n,
    trackingPct: fx((100 * states.filter((s) => s.state === 'tracking').length) / n, 1),
    notTracking: gaps(states),
    fitRmsMedianPx: fx(pct(fileLog.map((e) => e.rms as number).filter((v) => v != null), 0.5)),
    markersUsedMean: fx(mean(fileLog.map((e) => e.used as number)), 2),
    jitterRawPx: K ? { median: fx(pct(jitterOf(raw, K), 0.5), 3), p95: fx(pct(jitterOf(raw, K), 0.95), 3) } : null,
    jitterSmoothPx: K ? { median: fx(pct(jitterOf(smooth, K), 0.5), 3), p95: fx(pct(jitterOf(smooth, K), 0.95), 3) } : null,
    trackMs: { mean: fx(mean(ms)), p95: fx(pct(ms, 0.95)) },
    map: mapSnapshot(),
  };
  console.log('file analysis', res, '(per frame: __tblDebug.fileLog)');
  results.textContent = 'File analysis\n' + JSON.stringify(res, null, 1);
  showNotice(`Analysis: ${n} frames, tracking ${res.trackingPct}%`);
  return res;
}

/** Replays the synthetic table at a fixed frame step against the truth, as fast as it renders. */
async function benchmark(secs = settings.synth.benchSecs): Promise<Record<string, unknown>> {
  if (settings.source !== 'synthetic') throw new Error('choose Synthetic table first');
  gen++;
  const my = gen;
  paused = true;
  syncPause();
  (tracker.reset(), qdot.reset());
  prof.reset();
  const errs: number[] = [], states: { t: number; state: string }[] = [], ms: number[] = [];
  const smooth: (Pose | null)[] = [];
  let K: Intrinsics | null = null;
  const dt = 1000 / 30;
  for (let i = 0; i * dt < secs * 1000; i++) {
    if (my !== gen) break;
    synthT = i * dt;
    synthStep(performance.now());
    const f = lastFrame!;
    K = f.K;
    states.push({ t: synthT, state: f.state });
    smooth.push(f.state === 'tracking' ? f.smooth : null);
    if (gtError !== null && isFinite(gtError)) errs.push(gtError);
    const pf = prof.frames[prof.frames.length - 1];
    ms.push(pf?.stages.get('track') ?? 0);
    if (i % 5 === 0) {
      showNotice(`Benchmark ${(synthT / 1000).toFixed(1)} / ${secs} s…`);
      await yieldNow();
    }
  }
  // the learned map against the true layout, in the anchor's frame (marker sides)
  const a = SYNTH_MARKERS.find((m) => m.id === tracker.map.anchor);
  const mapErr = a
    ? [...tracker.map.markers.values()]
        .filter((m) => m.placed)
        .map((m) => {
          const tm = SYNTH_MARKERS.find((s) => s.id === m.id)!;
          const c = Math.cos(-a.th), s = Math.sin(-a.th), dx = tm.x - a.x, dy = tm.y - a.y;
          return { id: m.id, posErr: fx(Math.hypot(c * dx - s * dy - m.x, s * dx + c * dy - m.y), 4) };
        })
    : [];
  const res = {
    frames: states.length,
    options: { ...settings.synth },
    trackingPct: fx((100 * states.filter((s) => s.state === 'tracking').length) / states.length, 1),
    notTracking: gaps(states),
    errorPx: { mean: fx(mean(errs)), p95: fx(pct(errs, 0.95)), max: fx(Math.max(...errs)), over5px: errs.filter((e) => e > 5).length },
    jitterSmoothPx: K ? { median: fx(pct(jitterOf(smooth, K), 0.5), 3), p95: fx(pct(jitterOf(smooth, K), 0.95), 3) } : null,
    trackMs: { mean: fx(mean(ms)), p95: fx(pct(ms, 0.95)) },
    mapErrorSides: mapErr,
  };
  console.log('benchmark', res);
  results.textContent = 'Benchmark\n' + JSON.stringify(res, null, 1);
  showNotice(`Benchmark: tracking ${res.trackingPct}%, error ${res.errorPx.mean} px`);
  if (my === gen) setPaused(false);
  return res;
}

// ---------- recording ----------

const recBtn = $<HTMLButtonElement>('recBtn');
const recStatus = $('recStatus');
const mbs = (n: number) => (n / 1e6).toFixed(1) + ' MB';
recorder.onStatus = (s: RecorderStatus) => {
  recBtn.textContent = s.recording ? '■ Stop recording' : '● Record debug';
  recBtn.classList.toggle('on', s.recording);
  if (s.recording || s.sent || s.pending)
    recStatus.textContent = `${s.recording ? '● ' : ''}${s.dir} · ${mbs(s.sent)} sent${s.pending ? ` · ${mbs(s.pending)} waiting` : ''}${s.marks ? ` · ${s.marks} marks` : ''}${s.error ? ` · ${s.error}` : ''}`;
};
recBtn.onclick = async () => {
  if (recorder.recording) {
    const where = await recorder.stop({ map: mapSnapshot(), focal: tracker.focal.frac, frames: frameNo });
    recStatus.textContent += `\nsaved to ${where}`;
    return;
  }
  recorder.token = settings.token;
  resize();
  recorder.start(settings.source === 'camera' ? stream : null, canvas.width, canvas.height, {
    settings: { ...settings, token: undefined },
    source: settings.source === 'file' ? settings.videoUrl : settings.source,
    tracker: tracker.params,
    detector: tracker.detector.params,
    map: tracker.map.params,
    focal: tracker.fixedFocal ?? tracker.focal.frac,
    video: settings.source === 'synthetic' ? [synth.w, synth.h] : [video.videoWidth, video.videoHeight],
    proc: lastGray ? [lastGray.w, lastGray.h] : null,
    track: stream?.getVideoTracks()[0]?.getSettings?.() ?? null,
  });
  lastMapSig = '';
};
$('markBtn').onclick = () => recorder.mark();

// ---------- controls ----------

function bindSelect(id: string, get: () => string, set: (v: string) => void): void {
  const el = $<HTMLSelectElement | HTMLInputElement>(id);
  el.value = get();
  el.onchange = () => {
    set(el.value);
    save();
  };
}
function bindNum<T extends object>(id: string, obj: T, key: keyof T, after = applyParams): void {
  const el = $<HTMLInputElement>(id);
  const out = document.getElementById(id + 'Out');
  const show = () => out && (out.textContent = String(obj[key]));
  el.value = String(obj[key]);
  show();
  el.oninput = () => {
    const v = parseFloat(el.value);
    if (!isFinite(v)) return;
    (obj as Record<string, unknown>)[key as string] = v;
    show();
    after();
    save();
  };
}
function bindCheck<T extends object>(id: string, obj: T, key: keyof T, after: () => void = applyParams): void {
  const el = $<HTMLInputElement>(id);
  el.checked = !!obj[key];
  el.onchange = () => {
    (obj as Record<string, unknown>)[key as string] = el.checked;
    after();
    save();
  };
}

bindSelect('s-source', () => settings.source, (v) => ((settings.source = v as Source), startSource()));
bindSelect('s-camRes', () => settings.camRes, (v) => ((settings.camRes = v), settings.source === 'camera' && startSource()));
bindSelect('s-procLong', () => String(settings.procLong), (v) => ((settings.procLong = +v), (tracker.reset(), qdot.reset())));
bindSelect('videoUrl', () => settings.videoUrl, (v) => ((settings.videoUrl = v.trim()), settings.source === 'file' && startSource()));
bindSelect('recToken', () => settings.token, (v) => (settings.token = v.trim()));
$<HTMLInputElement>('file').onchange = (e) => {
  const f = (e.target as HTMLInputElement).files?.[0];
  if (!f) return;
  settings.videoUrl = URL.createObjectURL(f);
  startSource();
};
const redraw = () => draw();
for (const k of Object.keys(settings.view) as (keyof Settings['view'])[]) bindCheck(`v-${k}`, settings.view, k, redraw);
bindNum('p-searchEvery', settings.tracker, 'searchEvery');
bindCheck('p-smooth', settings.tracker, 'smooth');
bindNum('p-smoothPx', settings.tracker, 'smoothPx');
bindNum('p-smoothMin', settings.tracker, 'smoothMin');
bindNum('p-maxRms', settings.tracker, 'maxRms');
bindCheck('p-edges', settings.tracker, 'edges');
bindCheck('p-pickUp', settings.tracker, 'pickUp');
bindCheck('p-sceneEdges', settings.tracker, 'sceneEdges');
for (const k of ['offset', 'winFrac', 'minContrast', 'minSide'] as const) bindNum(`d-${k}`, settings.detector, k);
bindNum('m-placeReadings', settings.map, 'placeReadings');
bindNum('m-forgetAfter', settings.map, 'forgetAfter');
for (const k of ['speed', 'exposure', 'noise', 'shake'] as const) bindNum(`y-${k}`, settings.synth, k);
bindCheck('y-hand', settings.synth, 'hand');
bindCheck('y-light', settings.synth, 'light');
bindSelect('y-path', () => settings.synth.path, (v) => ((settings.synth.path = v as SynthOptions['path']), applyParams(), (synthT = 0), tracker.reset(), qdot.reset()));
bindNum('y-benchSecs', settings.synth, 'benchSecs');

$('pauseBtn').onclick = () => setPaused(!paused);
$('stepBtn').onclick = () => step();
$('analyzeBtn').onclick = () => analyzeFile().catch((e) => showNotice(String(e)));
$('benchBtn').onclick = () => benchmark().catch((e) => showNotice(String(e)));
$('resetBtn').onclick = () => (tracker.reset(), qdot.reset());
$('calibBtn').onclick = () => (walk.restart(), qdot.reset());
walkFinish.onclick = () => walk.finish();
$('copyMapBtn').onclick = async () => {
  const text = JSON.stringify(mapSnapshot(), null, 1);
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    console.log(text);
  }
};
$('focalBtn').onclick = () => {
  tracker.focal.forget();
  (tracker.reset(), qdot.reset());
  $('focalNote').textContent = 'learning: look at the markers from a slant';
};
addEventListener('keydown', (e) => {
  if ((e.target as HTMLElement).closest('input, select, textarea')) return;
  if (e.key === ' ') (setPaused(!paused), e.preventDefault());
  else if (e.key === 'ArrowRight') step();
  else if (e.key === 'r' || e.key === 'R') (tracker.reset(), qdot.reset());
  else if (e.key === 'm' || e.key === 'M') recorder.mark();
  else if (e.key === 't' || e.key === 'T') {
    settings.view.threshold = !settings.view.threshold;
    $<HTMLInputElement>('v-threshold').checked = settings.view.threshold;
    save();
    draw();
  }
});
addEventListener('resize', () => draw());

Object.assign(window, { __tblDebug: { tracker, prof, settings, synth, recorder, analyzeFile, benchmark, showFrame, get fileLog() { return fileLog; }, get gray() { return lastGray; } } });

startSource();
