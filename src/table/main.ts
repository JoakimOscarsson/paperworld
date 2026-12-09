/**
 * The table page: the phone's back camera full screen, the markers on the table tracked, and a test grid
 * and cube drawn where the table is. `?source=synthetic` shows the made-up table (synthetic.ts) instead,
 * and the read-out then also shows how far the drawn pose is from the true one.
 */
import { CanvasCapture } from '../capture';
import { Profiler } from '../profiler';
import { TableTracker, type TableFrame } from './tableTracker';
import { drawOverlay } from './view';
import { SyntheticTable, poseInMarkerFrame } from './synthetic';
import { project } from './math';
import type { Gray } from '../image';
import { openBackCamera, cameraErrorText, videoFrameLoop } from './camera';
import { QualityDot } from './qualityDot';
import { CalibrationWalk } from './calibrationWalk';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const canvas = $<HTMLCanvasElement>('view');
const ctx = canvas.getContext('2d', { alpha: false })!;
const video = $<HTMLVideoElement>('video');
const hud = $<HTMLDivElement>('hud');
const notice = $<HTMLDivElement>('notice');
const startBtn = $<HTMLButtonElement>('startBtn');

interface Settings {
  camRes: string;
  procLong: number;
  smooth: boolean;
  debug: boolean;
}
const settings: Settings = { camRes: '1280x720', procLong: 640, smooth: true, debug: true };
try {
  Object.assign(settings, JSON.parse(localStorage.getItem('tbl-settings') ?? '{}'));
} catch { /* ignore */ }
const save = () => {
  try {
    localStorage.setItem('tbl-settings', JSON.stringify(settings));
  } catch { /* ignore */ }
};

const synthetic = new URLSearchParams(location.search).get('source') === 'synthetic';
const tracker = new TableTracker();
const capture = new CanvasCapture('gpu');
const prof = new Profiler();
const synth = synthetic ? new SyntheticTable() : null;
const synthCanvas = document.createElement('canvas');
const qdot = new QualityDot(document.body, tracker);
// the synthetic table is a different table every time: no saved calibration for it
const walk = new CalibrationWalk(tracker, synthetic ? null : undefined);
const walkBox = $<HTMLDivElement>('walk'), walkText = $('walkText'), walkBar = $('walkBar');
const walkFinish = $<HTMLButtonElement>('walkFinish');
let walkShownT = 0;
let lastFrame: TableFrame | null = null;
let stream: MediaStream | null = null;
let gen = 0;
// synthetic: error of the drawn pose against the truth, px
const errs: number[] = [];

function resize(): void {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = Math.round(innerWidth * dpr), h = Math.round(innerHeight * dpr);
  if (canvas.width !== w || canvas.height !== h) (canvas.width = w), (canvas.height = h);
}
addEventListener('resize', resize);
resize();

function showNotice(text: string | null): void {
  notice.hidden = !text;
  notice.textContent = text ?? '';
}

/** Draws a source `sw` × `sh` to cover the canvas; returns the scale and offset used. */
function drawCover(src: CanvasImageSource, sw: number, sh: number): { s: number; ox: number; oy: number } {
  const s = Math.max(canvas.width / sw, canvas.height / sh);
  const ox = (canvas.width - sw * s) / 2, oy = (canvas.height - sh * s) / 2;
  ctx.drawImage(src, ox, oy, sw * s, sh * s);
  return { s, ox, oy };
}

function processFrame(gray: Gray, src: CanvasImageSource, sw: number, sh: number, t: number): void {
  prof.start('track');
  const f = tracker.process(gray, t, prof);
  prof.end();
  lastFrame = f;
  qdot.update(f, gray, t);
  walk.update(f, t);
  prof.start('draw');
  const tc = drawCover(src, sw, sh);
  const k = sw / gray.w;
  drawOverlay(ctx, f, tracker.map, { s: tc.s * k, ox: tc.ox, oy: tc.oy }, { content: true, markers: settings.debug, map: settings.debug, walk: walking() ? walk : null }, canvas.width / innerWidth);
  prof.end();
  if (synth && f.smooth && tracker.map.anchor !== null && tracker.map.anchor >= 0) {
    const gt = poseInMarkerFrame(synth.poseAt(t), tracker.map.anchor);
    if (gt) {
      let e = 0;
      for (const p of [[0, 0, 0], [0, 0, 1.5], [4, 4, 0], [-4, -4, 0]]) {
        const a = project(f.K, f.smooth, p), b = project(f.K, gt, p);
        if (a && b) e += Math.hypot(a[0] - b[0], a[1] - b[1]) / 4;
      }
      errs.push(e);
      if (errs.length > 120) errs.shift();
    }
  }
  showWalk();
  if (walking() && f.state !== 'tracking' && tracker.startHint !== 'closer') showNotice(null);
  else if (f.state === 'searching') {
    const which = tracker.calibrated ? 'a marker' : 'the main marker';
    showNotice(tracker.startHint === 'closer' ? `Come a little closer to ${which}` : tracker.calibrated ? 'Point the camera at any marker' : 'Point the camera at the main marker (no dots)');
  }
  else if (f.state === 'lost') showNotice('Lost the table: point at a marker');
  else showNotice(null);
}

const walking = () => walk.state === 'start' || walk.state === 'walking';
let walkDoneT = 0;
function showWalk(): void {
  const now = performance.now();
  if (walk.state === 'done' && !walkDoneT) walkDoneT = now;
  // 'done' stays up for two seconds, then the walk is put away
  if (walk.state === 'done' && now - walkDoneT > 2000) walk.state = 'off';
  const show = walking() || walk.state === 'done';
  walkBox.hidden = !show;
  if (!show || now - walkShownT < 250) return;
  walkShownT = now;
  walkText.textContent = walk.state === 'done' ? 'Calibration done: all markers learned' : walk.instruction;
  walkBar.style.width = `${Math.round(100 * (walk.state === 'done' ? 1 : walk.progress))}%`;
  walkFinish.hidden = !walk.canFinish;
}
walkFinish.onclick = () => {
  walk.finish();
  walkDoneT = 0;
};
$('walkLater').onclick = () => (walk.state = 'off');

let hudT = 0;
function updateHud(t: number): void {
  if (t - hudT < 400) return;
  hudT = t;
  if (!settings.debug) {
    hud.textContent = '';
    return;
  }
  const s = prof.summary(60);
  const st = (p: string) => s.stages.find((x) => x.path === p);
  const ms = (p: string) => (st(p) ? st(p)!.mean.toFixed(2) : '–');
  const f = lastFrame;
  const lines = [
    `${f?.state ?? '…'}  ${s.processedFps.toFixed(0)} fps  ${s.total.mean.toFixed(1)} ms (p95 ${s.total.p95.toFixed(1)})`,
    `capture ${ms('capture')}  track ${ms('track')}  draw ${ms('draw')}`,
    `  follow ${ms('track/follow')}  search ${ms('track/search')} (${((st('track/search')?.hit ?? 0) * 100).toFixed(0)}%)  pose ${ms('track/pose')}`,
    `markers ${f?.markers.length ?? 0} seen, ${f?.used ?? 0} used, ${tracker.map.placedCount}/${tracker.map.markers.size} placed`,
    `fit ${f && isFinite(f.rms) ? f.rms.toFixed(2) + ' px' : '–'}  f ${(tracker.fixedFocal ?? tracker.focal.frac).toFixed(3)}${tracker.focal.samples ? '' : tracker.fixedFocal ? '' : ` (learning ${(tracker.focal.progress * 100).toFixed(0)}%)`}`,
  ];
  if (f) lines.push(`frame ${f.K.cx * 2}×${f.K.cy * 2}`);
  if (synth && errs.length) lines.push(`error vs truth ${(errs.reduce((a, b) => a + b, 0) / errs.length).toFixed(2)} px`);
  hud.textContent = lines.join('\n');
}

// ---------- sources ----------

function procSize(sw: number, sh: number): [number, number] {
  const k = Math.min(1, settings.procLong / Math.max(sw, sh));
  return [Math.round(sw * k), Math.round(sh * k)];
}

async function startCamera(): Promise<void> {
  const my = ++gen;
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
  if (!synthetic && walk.load()) walkDoneT = 0;
  else tracker.reset();
  qdot.reset();
  startBtn.hidden = true;
  try {
    const s = await openBackCamera(video, settings.camRes);
    if (my !== gen) return s.getTracks().forEach((t) => t.stop());
    stream = s;
    tracker.focal.useCamera(s.getVideoTracks()[0].label || 'back');
    videoFrameLoop(video, () => my === gen, (now, capT) => {
      const sw = video.videoWidth, sh = video.videoHeight;
      if (!sw || !sh) return;
      resize();
      prof.beginFrame();
      prof.noteSourceFrame(now);
      const [pw, ph] = procSize(sw, sh);
      prof.start('capture');
      const gray = capture.grab(video, pw, ph, prof);
      prof.end();
      processFrame(gray, video, sw, sh, capT ?? now);
      prof.endFrame({ state: lastFrame?.state });
      updateHud(now);
    });
  } catch (err) {
    startBtn.hidden = false;
    showNotice(cameraErrorText(err));
  }
}

function startSynthetic(): void {
  const s = synth!;
  tracker.fixedFocal = s.focalFrac;
  synthCanvas.width = s.w;
  synthCanvas.height = s.h;
  const sctx = synthCanvas.getContext('2d')!;
  const img = sctx.createImageData(s.w, s.h);
  const px = new Uint32Array(img.data.buffer);
  const t0 = performance.now();
  const tick = (now: number) => {
    resize();
    const t = now - t0;
    const gray = s.render(t); // not timed: it stands in for the camera
    for (let i = 0; i < px.length; i++) {
      const v = gray.data[i];
      px[i] = 0xff000000 | (v << 16) | (v << 8) | v;
    }
    sctx.putImageData(img, 0, 0);
    prof.beginFrame();
    prof.noteSourceFrame(now);
    processFrame(gray, synthCanvas, s.w, s.h, t);
    prof.endFrame({ state: lastFrame?.state });
    updateHud(now);
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

// ---------- controls ----------

const debugBtn = $<HTMLButtonElement>('debugBtn');
const syncDebug = () => debugBtn.setAttribute('aria-pressed', String(settings.debug));
syncDebug();
debugBtn.onclick = () => {
  settings.debug = !settings.debug;
  syncDebug();
  save();
  hudT = 0;
};
$('resetBtn').onclick = () => {
  tracker.reset();
  qdot.reset();
};
$('calibBtn').onclick = () => {
  walk.restart();
  walkDoneT = 0;
  qdot.reset();
  dlg.hidden = true;
};
const dlg = $('settings');
const camRes = $<HTMLSelectElement>('s-camRes'), procLong = $<HTMLSelectElement>('s-procLong'), smooth = $<HTMLInputElement>('s-smooth');
const focalNote = $('focalNote');
$('settingsBtn').onclick = () => {
  camRes.value = settings.camRes;
  procLong.value = String(settings.procLong);
  smooth.checked = settings.smooth;
  focalNote.textContent = `now ${(tracker.fixedFocal ?? tracker.focal.frac).toFixed(3)} × long side`;
  dlg.hidden = false;
};
$('settingsClose').onclick = () => (dlg.hidden = true);
camRes.onchange = () => {
  settings.camRes = camRes.value;
  save();
  if (!synthetic) startCamera();
};
procLong.onchange = () => {
  settings.procLong = +procLong.value;
  save();
  tracker.reset();
};
smooth.onchange = () => {
  settings.smooth = tracker.params.smooth = smooth.checked;
  save();
};
$('focalBtn').onclick = () => {
  tracker.focal.forget();
  tracker.reset();
  focalNote.textContent = 'learning: look at the markers from a slant';
};
startBtn.onclick = () => startCamera();
tracker.params.smooth = settings.smooth;

// console access for tuning
(window as unknown as { __tbl: unknown }).__tbl = { tracker, prof, settings, synth, walk };

if (synthetic) startSynthetic();
else startCamera();
