import './style.css';
import { Profiler } from './profiler';
import { ProfilerView } from './profilerView';
import { RectTracker, type TrackerOutput } from './tracker';
import { CanvasCapture, VideoFrameCapture, type CaptureMode } from './capture';
import { SyntheticScene } from './synthetic';
import { OneEuro } from './filters';
import { drawTracking, drawGroundTruth } from './overlay';
import { ContentHost } from './content';
import { PaperColorSampler } from './paperColor';
import { CircleDetector, type CircleReading } from './circle';
import { DebugRecorder } from './debugRecorder';
import { FocalEstimator } from './focal';
import { PhotometricCalibrator } from './camcal';
import { homographyFromCorners, bestRotationDist, metricAspect } from './geometry';
import type { Gray } from './image';

// ─── settings ────────────────────────────────────────────────────────────────
interface Settings {
  source: 'camera' | 'synthetic' | 'file';
  deviceId: string;
  camRes: string;
  capture: CaptureMode;
  procW: number;
  synFps: number;
  synSpeed: number;
  synTilt: number;
  synOcc: boolean;
  synBlips: boolean;
  /** Something drawn in the synthetic rectangle (a filled circle: 'dot') and where across it (0..1), and how far the paper is held (1: 0.6 m). */
  synMark: 'none' | 'dot' | 'ring' | 'arrow' | 'scribble' | 'square';
  synMarkAt: number;
  synDist: number;
  mirror: boolean;
  smooth: boolean;
  /** Show the exact frame that was processed (drawn into a canvas) instead of the live <video>. */
  syncView: boolean;
  debug: boolean;
  binary: boolean;
  content: boolean;
  /** Time of day for the 3D world, hours. */
  timeOfDay: number;
  dayCycle: boolean;
  /** Wind for the 3D world, 0..1, and where it blows to (degrees). */
  wind: number;
  windDir: number;
  /** Rain for the 3D world, 0..1. */
  rain: number;
  /** Fair-weather cloud cover for the 3D world, 0..1. */
  clouds: number;
  /** The 3D world makes its own weather (the sliders follow it; touching one takes over). */
  autoWeather: boolean;
  /** Tune the tracker's thresholds to the camera's noise and contrast (camcal.ts). */
  autoCal: boolean;
}
const defaults: Settings = {
  source: 'camera', deviceId: '', camRes: '640x480', capture: 'gpu', procW: 640,
  synFps: 30, synSpeed: 1, synTilt: 1, synOcc: true, synBlips: true, synMark: 'none', synMarkAt: 0.5, synDist: 1,
  mirror: true, smooth: true, syncView: true, debug: true, binary: false, content: true,
  timeOfDay: 14, dayCycle: true, wind: 0.3, windDir: 20, rain: 0, clouds: 0.3, autoWeather: true, autoCal: true,
};
const settings: Settings = { ...defaults };
try {
  const saved = JSON.parse(localStorage.getItem('rt-settings') ?? '{}');
  // v2: the GPU canvas capture became the default (twice as fast on 1080p input); move old saves over once
  if (!saved.v || saved.v < 2) {
    if (saved.capture === 'cpu') saved.capture = 'gpu';
    saved.v = 2;
  }
  Object.assign(settings, saved);
} catch { /* ignore */ }
const qs = new URLSearchParams(location.search);
if (['synthetic', 'camera', 'file'].includes(qs.get('source') ?? '')) settings.source = qs.get('source') as Settings['source'];
// (for tests: ?mark=dot|ring|arrow|scribble|square|none draws it in the synthetic rectangle, ?at= where across it, ?dist= scales how far it is held)
if (['none', 'dot', 'ring', 'arrow', 'scribble', 'square'].includes(qs.get('mark') ?? '')) settings.synMark = qs.get('mark') as Settings['synMark'];
if (qs.get('at') !== null && Number(qs.get('at')) >= 0) settings.synMarkAt = Number(qs.get('at'));
if (Number(qs.get('dist')) > 0) settings.synDist = Number(qs.get('dist'));
/** Video file for the 'file' source: picked via the file input, ?video=<url>, or the bundled test recording. */
let fileUrl = qs.get('video') ?? '/test-media/recording.mov';
const save = () => {
  try { localStorage.setItem('rt-settings', JSON.stringify(settings)); } catch { /* ignore */ }
};

// ─── objects ─────────────────────────────────────────────────────────────────
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const prof = new Profiler();
const view = new ProfilerView($('profiler'), prof);
const tracker = new RectTracker();
const scene = new SyntheticScene();
const captures = { cpu: new CanvasCapture('cpu'), gpu: new CanvasCapture('gpu') };
const vfCapture = new VideoFrameCapture();
const video = $<HTMLVideoElement>('video');
const overlay = $<HTMLCanvasElement>('overlay');
const octx = overlay.getContext('2d')!;
const stage = $('stage');
const content = new ContentHost(stage);
const paperColor = new PaperColorSampler();
const circles = new CircleDetector();

/**
 * The world unfolds from the edge between the rectangle's 3rd and 4th corners (TL, TR, BR, BL as the 3D
 * expects them). The tracker keeps the order the corners had when the card was first found, so a card first
 * seen turned would unfold sideways. Each time the world is about to unfold, the corners are turned so the
 * edge lowest in the image (the camera is taken to be level) is that one: whatever is down is the hinge.
 */
let hingeTurn = 0;
/** How far to turn the corners so the lowest edge (largest image y at its middle) comes 3rd → 4th. */
function lowestEdgeTurn(c: ArrayLike<number>): number {
  let best = 0, by = -Infinity;
  for (let k = 0; k < 4; k++) {
    const y = c[2 * k + 1] + c[2 * ((k + 1) % 4) + 1];
    if (y > by) (by = y), (best = k);
  }
  return (best + 2) % 4;
}
/** The corners with corner i taken from corner (i + turn) mod 4. */
function turnCorners(c: ArrayLike<number>, turn: number): Float64Array {
  const o = new Float64Array(8);
  for (let i = 0; i < 4; i++) {
    const j = (i + turn) % 4;
    o[2 * i] = c[2 * j];
    o[2 * i + 1] = c[2 * j + 1];
  }
  return o;
}
/** The last circle reading (dev: `__rt.circle`). */
let lastCircle: CircleReading | null = null;
let lastGray: Gray | null = null;
/** The rectangle's true width / height, from its corners in the processed image and the focal length (1.4 if it cannot be told). */
const cardAspect = (corners: ArrayLike<number>, g: Gray): number => {
  const a = metricAspect(corners, g.w / 2, g.h / 2, tracker.params.focalFrac * g.w);
  return a > 0.3 && a < 4 ? a : 1.4;
};
const recorder = new DebugRecorder();
/** Learns the camera's focal length from the tracked rectangle (see focal.ts). */
const focal = new FocalEstimator(tracker.params.focalFrac);
/** Learns the camera's noise and contrast and tunes the thresholds to them (see camcal.ts). */
const photo = new PhotometricCalibrator();
const DEFAULT_PHOTO = { offset: tracker.detector.params.offset, minContrast: tracker.detector.params.minContrast, minThr: tracker.edges.minThr };
let photoFrame = 0;
const hud = $('hud');
const notice = $('notice');
// Smoothing runs in processing px (so it behaves the same at any video resolution). beta 0.3 keeps
// the lag while moving to ~3 px on recording 1 (was ~11 px, up to 45 px, with beta 0.02 in video px).
const smoothers = Array.from({ length: 8 }, () => new OneEuro(1.5, 0.3));
const disp = new Float64Array(8);
const binCanvas = document.createElement('canvas');
// The <video> element is composited by the browser independently of our processing, so it shows new
// frames before the overlay for them is drawn. With syncView the processed frame itself is drawn here.
const viewCanvas = document.createElement('canvas');
viewCanvas.id = 'view';
stage.insertBefore(viewCanvas, overlay);
const vctx = viewCanvas.getContext('2d', { alpha: false })!;
scene.canvas.id = 'synth';
stage.insertBefore(scene.canvas, overlay);
scene.canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%';

let gen = 0; // bumps when the source changes; stale loops exit
let busy = false;
let stream: MediaStream | null = null;
let lastPresented = -1;
let frameIntervals: number[] = [];
let lastSourceT = 0;
let resetSmoothing = true;
/** Last homography and paper colour handed to the 3D layer (for the debug log). */
let lastH: Float64Array | null = null;
let lastPaper: [number, number, number] | null = null;
let synthRenderMs = 0;
let lastOut: TrackerOutput | null = null;
let gtError: number | null = null;
let gtRot = 0;
let lastMediaT = 0;
let latencyKind = 'n/a';

// ─── controls ────────────────────────────────────────────────────────────────
function bindControls(): void {
  for (const key of Object.keys(defaults) as (keyof Settings)[]) {
    const el = document.getElementById('s-' + key) as HTMLInputElement | HTMLSelectElement | null;
    if (!el) continue;
    const isBool = typeof defaults[key] === 'boolean';
    const isNum = typeof defaults[key] === 'number';
    if (isBool) (el as HTMLInputElement).checked = settings[key] as boolean;
    else el.value = String(settings[key]);
    el.addEventListener(el.type === 'range' ? 'input' : 'change', () => {
      const v = isBool ? (el as HTMLInputElement).checked : isNum ? Number(el.value) : el.value;
      (settings as unknown as Record<string, unknown>)[key] = v;
      // a weather slider moved by hand takes the weather over from the world
      if (settings.autoWeather && (key === 'wind' || key === 'windDir' || key === 'clouds' || key === 'rain')) {
        settings.autoWeather = false;
        ($('s-autoWeather') as HTMLInputElement).checked = false;
      }
      save();
      applySettings(key);
    });
  }
  $('reset').addEventListener('click', resetTracker);
  // dev: jump to a half-season (the menu follows the year as it moves on)
  const seasonPick = $<HTMLSelectElement>('seasonPick');
  seasonPick.addEventListener('change', () => content.world?.setSeason(Number(seasonPick.value)));
  setInterval(() => {
    const w = content.world;
    if (w && document.activeElement !== seasonPick) seasonPick.selectedIndex = Math.floor(w.season * 8) % 8;
  }, 1000);
  // dev: start an event in the 3D world (the world loads lazily: fill the menu when it is opened)
  const eventPick = $<HTMLSelectElement>('eventPick');
  const fillEvents = () => {
    const w = content.world;
    if (!w || eventPick.options.length > 1) return;
    for (const n of w.eventNames) eventPick.add(new Option(n, n));
  };
  eventPick.addEventListener('pointerdown', fillEvents);
  eventPick.addEventListener('focus', fillEvents);
  eventPick.addEventListener('change', () => {
    const w = content.world, n = eventPick.value;
    eventPick.value = '';
    if (!w || !n) return;
    const note = w.triggerEvent(n);
    $('eventNote').textContent = note ? n + ': ' + note : '';
  });
  // dev: how far away the card was when it was found, and the zoom the world got for that
  setInterval(() => {
    const z = content.zoomInfo;
    const c = z?.circle;
    $('zoomNote').textContent = z && c
      ? `card ${z.distance.toFixed(1)} heights away → zoom ${z.zoom.toFixed(2)}× (${z.min.toFixed(2)}–${z.max.toFixed(2)}) · circle ${c.at === null ? 'none' : 'at ' + c.at.toFixed(2)} (${c.found} of ${c.found + c.none} frames, last ${c.confidence.toFixed(2)} sure) → cabin at ${((1 - z.pan) / 2).toFixed(2)}`
      : '';
  }, 500);
  $('bench').addEventListener('click', () => runBenchmark(30));
  $('analyze').addEventListener('click', () => analyzeFile());
  ($('file') as HTMLInputElement).addEventListener('change', (e) => {
    const f = (e.target as HTMLInputElement).files?.[0];
    if (!f) return;
    fileUrl = URL.createObjectURL(f);
    settings.source = 'file';
    ($('s-source') as HTMLSelectElement).value = 'file';
    applySettings('source');
  });
  $('toggleProf').addEventListener('click', toggleProfiler);
  recorder.onStatus = (text) => ($('recStatus').textContent = text);
  $('recDebug').addEventListener('click', toggleRecording);
  // the arrow keys wind the 3D world's clock on and back while it is open (held: faster)
  addEventListener('keyup', (e) => {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') content.windClock(0);
  });
  addEventListener('blur', () => content.windClock(0));
  addEventListener('keydown', (e) => {
    if ((e.target as HTMLElement).tagName === 'SELECT' || (e.target as HTMLElement).tagName === 'INPUT') return;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      content.windClock(e.key === 'ArrowRight' ? 1 : -1);
    } else if (e.key === 'r' || e.key === 'R') resetTracker();
    else if ((e.key === 'm' || e.key === 'M') && recorder.recording) recorder.mark();
    else if (e.key === 'p' || e.key === 'P') toggleProfiler();
    else if (e.key === 'd' || e.key === 'D') {
      settings.debug = !settings.debug;
      ($('s-debug') as HTMLInputElement).checked = settings.debug;
      save();
    }
  });
}

const clock = (h: number) => `${String(Math.floor(h)).padStart(2, '0')}:${String(Math.floor((h % 1) * 60)).padStart(2, '0')}`;

/** While the day cycle runs the world drives the clock; keep the slider in step (saved when the user touches it). */
content.onTimeOfDay = (h) => {
  settings.timeOfDay = h;
  ($('s-timeOfDay') as HTMLInputElement).value = String(h);
  $('timeOut').textContent = clock(h);
};

/** While the world makes its own weather, the weather sliders show it (not saved: it is the world's). */
content.onWeather = (w) => {
  for (const [k, v] of Object.entries(w) as [keyof typeof w, number][]) {
    settings[k] = v;
    const el = $(('s-' + k) as string) as HTMLInputElement;
    if (document.activeElement !== el) el.value = String(v);
  }
};

const DEFAULT_FOCAL = tracker.params.focalFrac;
/** Switches the focal estimate to this camera / file, restoring what was learned for it before. */
function setFocalSource(id: string): void {
  focal.useCamera(id);
  photo.useCamera(id);
  tracker.params.focalFrac = focal.focalFrac;
}

async function toggleRecording(): Promise<void> {
  const btn = $<HTMLButtonElement>('recDebug');
  if (recorder.recording) {
    btn.disabled = true;
    await recorder.stop({ profile: prof.frames.length });
    btn.disabled = false;
    btn.textContent = '● Record debug';
    return;
  }
  // the raw input as a stream: the camera itself, or the video file / synthetic canvas being played
  const v = video as HTMLVideoElement & { captureStream?: () => MediaStream };
  const input = settings.source === 'camera' ? stream : settings.source === 'file' ? v.captureStream?.() ?? null : null;
  const track = stream?.getVideoTracks()[0];
  recorder.start(input, overlay.width || 640, overlay.height || 480, {
    settings: { ...settings },
    trackerParams: { ...tracker.params },
    edgeParams: { ...tracker.edges },
    camera: settings.source === 'camera' && track ? { label: track.label, settings: track.getSettings() } : null,
    video: settings.source === 'file' ? { url: fileUrl, width: video.videoWidth, height: video.videoHeight } : null,
    poseParams: (content as unknown as { layer?: { poseTracker?: { params: unknown } } }).layer?.poseTracker?.params ?? null,
    note: 'corners: tracker output in processing px (proc); disp: smoothed corners in source px (size) that drive the 3D; H maps the unit square onto disp; content.decomposed / content.fit: column-major card→camera matrices (Three.js camera space); the screen was shown mirrored when settings.mirror',
  });
  btn.textContent = '■ Stop recording';
}

function toggleProfiler(): void {
  const p = $('profiler');
  p.hidden = !p.hidden;
}

function resetTracker(): void {
  tracker.reset();
  resetSmoothing = true;
}

function applySettings(key?: keyof Settings): void {
  content.setVisible(settings.content);
  content.setTimeOfDay(settings.timeOfDay, settings.dayCycle);
  content.setWind(settings.wind);
  content.setWindDirection(settings.windDir);
  content.setRain(settings.rain);
  content.setClouds(settings.clouds);
  content.setAutoWeather(settings.autoWeather);
  $('timeOut').textContent = clock(settings.timeOfDay);
  document.body.className = 'src-' + settings.source;
  stage.classList.toggle('mirror', settings.mirror);
  updateViewMode();
  scene.speed = settings.synSpeed;
  scene.tilt = settings.synTilt;
  scene.occlusion = settings.synOcc;
  scene.blips = settings.synBlips;
  scene.mark = settings.synMark;
  // (tests: ?turn=1..3 holds the synthetic paper turned by that many quarter turns)
  scene.turn = Number(qs.get('turn') ?? 0) || 0;
  scene.markAt = settings.synMarkAt;
  scene.distance = settings.synDist;
  if (key === 'source' || key === 'camRes' || key === 'deviceId') startSource();
  if (key === 'procW' || key === 'capture') {
    resetTracker();
    prof.reset();
  }
}

function updateViewMode(): void {
  const sync = settings.syncView && settings.source !== 'synthetic';
  viewCanvas.hidden = !sync;
  // keep the video rendered (opacity, not display:none) so it keeps decoding and firing frame callbacks
  video.style.opacity = sync ? '0' : '';
}

function showNotice(msg: string | null): void {
  notice.hidden = !msg;
  notice.textContent = msg ?? '';
}

// ─── sources ─────────────────────────────────────────────────────────────────
async function startSource(): Promise<void> {
  const my = ++gen;
  stopCamera();
  resetTracker();
  prof.reset();
  lastPresented = -1;
  frameIntervals = [];
  lastSourceT = 0;
  if (settings.source === 'synthetic') {
    video.pause();
    video.hidden = true;
    scene.canvas.hidden = false;
    showNotice(null);
    tracker.params.focalFrac = DEFAULT_FOCAL;
    setStageSize(scene.W, scene.H);
    synthLoop(my);
    return;
  }
  video.hidden = false;
  scene.canvas.hidden = true;
  if (settings.source === 'file') {
    try {
      video.srcObject = null;
      video.src = fileUrl;
      setFocalSource('file:' + fileUrl);
      video.loop = true;
      video.muted = true;
      await video.play();
      if (my !== gen) return;
      showNotice(null);
      setStageSize(video.videoWidth, video.videoHeight);
      cameraLoop(my);
    } catch (err) {
      showNotice(`Could not play ${fileUrl}: ${(err as Error).message}`);
    }
    return;
  }
  video.removeAttribute('src');
  video.loop = false;
  try {
    const [w, h] = settings.camRes.split('x').map(Number);
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        width: { ideal: w },
        height: { ideal: h },
        frameRate: { ideal: 60 },
        ...(settings.deviceId ? { deviceId: { exact: settings.deviceId } } : { facingMode: 'user' }),
      },
    });
    if (my !== gen) return stopCamera();
    video.srcObject = stream;
    await video.play();
    await listDevices();
    const track = stream.getVideoTracks()[0];
    // let the camera keep focus, exposure and white balance adjusting by themselves where it can (some
    // default to fixed values, which suit neither a hand-held card nor changing light)
    try {
      const caps = (track.getCapabilities?.() ?? {}) as Record<string, unknown>;
      const want: Record<string, string> = {};
      for (const k of ['focusMode', 'exposureMode', 'whiteBalanceMode']) if (Array.isArray(caps[k]) && (caps[k] as string[]).includes('continuous')) want[k] = 'continuous';
      if (Object.keys(want).length) await track.applyConstraints({ advanced: [want as MediaTrackConstraintSet] });
    } catch (e) {
      console.info('camera: could not set continuous focus/exposure', e);
    }
    setFocalSource('camera:' + (track.label || track.getSettings().deviceId || 'default'));
    const st = stream.getVideoTracks()[0].getSettings();
    showNotice(null);
    console.info('camera settings', st);
    setStageSize(video.videoWidth, video.videoHeight);
    cameraLoop(my);
  } catch (err) {
    console.warn(err);
    // The remembered camera is gone (unplugged, or its id changed): forget it and use the default one.
    if ((err as Error).name === 'OverconstrainedError' && settings.deviceId && my === gen) {
      settings.deviceId = '';
      ($('s-deviceId') as HTMLSelectElement).value = '';
      save();
      return startSource();
    }
    showNotice(`Camera unavailable (${(err as Error).name || err}). Showing the synthetic scene instead — pick "Camera" again once access is granted.`);
    settings.source = 'synthetic';
    ($('s-source') as HTMLSelectElement).value = 'synthetic';
    document.body.className = 'src-synthetic';
    if (my === gen) {
      video.hidden = true;
      scene.canvas.hidden = false;
      setStageSize(scene.W, scene.H);
      synthLoop(my);
    }
  }
}

function stopCamera(): void {
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
}

async function listDevices(): Promise<void> {
  const sel = $('s-deviceId') as HTMLSelectElement;
  const devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
  sel.innerHTML = '<option value="">default</option>' + devs.map((d, i) => `<option value="${d.deviceId}">${d.label || 'Camera ' + (i + 1)}</option>`).join('');
  sel.value = settings.deviceId;
}

function setStageSize(w: number, h: number): void {
  stage.style.aspectRatio = `${w} / ${h}`;
  overlay.width = w;
  overlay.height = h;
  viewCanvas.width = w;
  viewCanvas.height = h;
}

type VFMeta = { presentedFrames: number; captureTime?: number; expectedDisplayTime: number; mediaTime: number };

function cameraLoop(my: number): void {
  updateViewMode();
  const v = video as HTMLVideoElement & { requestVideoFrameCallback?: (cb: (now: number, meta: VFMeta) => void) => number };
  if (v.requestVideoFrameCallback) {
    const cb = async (now: number, meta: VFMeta) => {
      if (my !== gen) return;
      noteSourceFrame(now);
      if (lastPresented >= 0 && meta.presentedFrames > lastPresented + 1) prof.noteDropped(meta.presentedFrames - lastPresented - 1);
      lastPresented = meta.presentedFrames;
      const capT = meta.captureTime;
      latencyKind = capT ? 'capture→result' : 'callback→result';
      let tTrack = capT ?? now;
      if (settings.source === 'file') {
        tTrack = meta.mediaTime * 1000;
        if (tTrack < lastMediaT) resetTracker(); // looped
        lastMediaT = tTrack;
      }
      await runPipeline(video, video.videoWidth, video.videoHeight, tTrack, capT ?? now, null);
      if (my === gen) v.requestVideoFrameCallback!(cb);
    };
    v.requestVideoFrameCallback(cb);
  } else {
    // Fallback: poll on rAF and process when the video time advances.
    let lastTime = -1;
    latencyKind = 'rAF→result';
    const tick = async (now: number) => {
      if (my !== gen) return;
      if (video.currentTime !== lastTime) {
        lastTime = video.currentTime;
        noteSourceFrame(now);
        await runPipeline(video, video.videoWidth, video.videoHeight, now, now, null);
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }
}

function synthLoop(my: number): void {
  updateViewMode();
  let next = performance.now();
  latencyKind = 'render→result';
  const tick = (now: number) => {
    if (my !== gen) return;
    const interval = 1000 / settings.synFps;
    if (now >= next - 2) {
      const behind = Math.floor((now - next) / interval);
      if (behind > 0) prof.noteDropped(behind);
      next = Math.max(next + interval, now + interval * 0.5);
      const t0 = performance.now();
      scene.render(now);
      synthRenderMs = performance.now() - t0;
      noteSourceFrame(now);
      runPipeline(scene.canvas, scene.W, scene.H, t0, t0, scene.gt);
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

function noteSourceFrame(now: number): void {
  prof.noteSourceFrame(now);
  if (lastSourceT) {
    frameIntervals.push(now - lastSourceT);
    if (frameIntervals.length > 60) frameIntervals.shift();
  }
  lastSourceT = now;
}

function budgetMs(): number {
  if (!frameIntervals.length) return settings.source === 'synthetic' ? 1000 / settings.synFps : 33.3;
  const s = frameIntervals.slice().sort((a, b) => a - b);
  return s[s.length >> 1];
}

// ─── pipeline ────────────────────────────────────────────────────────────────
async function runPipeline(
  src: HTMLVideoElement | HTMLCanvasElement,
  sw: number,
  sh: number,
  t: number,
  originT: number,
  gt: Float64Array | null,
): Promise<void> {
  if (busy) {
    prof.noteDropped(1);
    return;
  }
  if (!sw || !sh) return;
  busy = true;
  try {
    if (overlay.width !== sw || overlay.height !== sh) setStageSize(sw, sh);
    const pw = settings.procW > 0 ? Math.min(settings.procW, sw) : sw;
    const ph = Math.round((sh * pw) / sw);

    prof.beginFrame();
    if (settings.syncView && src instanceof HTMLVideoElement) {
      prof.start('view');
      vctx.drawImage(src, 0, 0, sw, sh);
      prof.end();
    }
    prof.start('capture');
    let gray: Gray | null = null;
    if (settings.capture === 'videoframe' && src instanceof HTMLVideoElement && VideoFrameCapture.supported()) {
      gray = await vfCapture.grab(src, pw, prof);
    }
    if (!gray) gray = captures[settings.capture === 'gpu' ? 'gpu' : 'cpu'].grab(src, pw, ph, prof);
    prof.end();

    // the thresholds follow the camera's noise and contrast (camcal.ts), measured every few frames
    if (settings.autoCal) {
      if (photoFrame++ % 6 === 0) photo.add(gray);
      const P = photo.params;
      tracker.detector.params.offset = P.offset;
      tracker.detector.params.minContrast = P.minContrast;
      tracker.edges.minThr = P.minThr;
    } else {
      tracker.detector.params.offset = DEFAULT_PHOTO.offset;
      tracker.detector.params.minContrast = DEFAULT_PHOTO.minContrast;
      tracker.edges.minThr = DEFAULT_PHOTO.minThr;
    }
    const out = tracker.process(gray, t, prof);
    lastGray = gray;
    // learn the focal length from confidently tracked frames (synthetic: its focal is known)
    if (settings.source !== 'synthetic' && out.state === 'tracking' && !out.event && out.corners && out.confidence > 0.8 && out.inlierFrac > 0.9) {
      if (focal.add(homographyFromCorners(out.corners), gray.w, gray.h)) {
        tracker.params.focalFrac = focal.focalFrac;
        console.info(`focal length: ${focal.focalFrac.toFixed(3)} × width (${focal.samples} views)`);
      }
    }
    lastOut = out;
    const sx = sw / gray.w, sy = sh / gray.h;

    prof.start('overlay');
    octx.clearRect(0, 0, sw, sh);
    let dispCorners: Float64Array | null = null;
    if (out.corners) {
      if (out.event === 'acquired' || out.event === 'reacquired' || resetSmoothing) {
        smoothers.forEach((s) => s.reset());
        resetSmoothing = false;
      }
      const ts = t / 1000;
      for (let k = 0; k < 8; k++) {
        const v = out.corners[k];
        disp[k] = (settings.smooth ? smoothers[k].filter(v, ts) : v) * (k & 1 ? sy : sx);
      }
      dispCorners = disp;
    } else resetSmoothing = true;
    if (settings.binary) {
      prof.start('debug');
      drawBinary(sw, sh);
      prof.end();
    }
    if (gt && settings.debug) drawGroundTruth(octx, gt);
    drawTracking(octx, out, dispCorners, sx, sy, settings.debug, tracker.edges);
    prof.end();

    if (settings.content) {
      prof.start('content');
      // whatever edge is down is the hinge: chosen while the world is folded flat, held while it is out
      if (out.corners && (content.world?.progress ?? 0) === 0) hingeTurn = lowestEdgeTurn(out.corners);
      const corners = out.corners ? turnCorners(out.corners, hingeTurn) : null;
      const disp = dispCorners ? turnCorners(dispCorners, hingeTurn) : null;
      const H = disp ? homographyFromCorners(disp) : null;
      lastH = H;
      if (out.event === 'acquired') paperColor.reset();
      // a filled circle drawn in the rectangle (circle.ts): read on the processed grey image, only while the
      // card is being taken in (across the card as the world will stand on it)
      lastCircle = corners && content.wantsCircle ? circles.read(gray, corners, tracker.detector.params.offset, settings.autoCal ? photo.spread : 150, cardAspect(corners, gray)) : null;
      content.update(
        disp && H
          ? {
              corners: [0, 1, 2, 3].map((k) => ({ x: disp[2 * k], y: disp[2 * k + 1] })),
              homography: H,
              paperColor: (lastPaper = paperColor.sample(src, sw, sh, H, settings.capture === 'videoframe' ? null : captures[settings.capture === 'gpu' ? 'gpu' : 'cpu'].lastRGBA)),
              width: sw,
              height: sh,
              focal: tracker.params.focalFrac * sw,
              confidence: out.confidence,
              circle: lastCircle,
              state: out.state,
              time: t,
            }
          : null,
        t,
      );
      prof.end();
    }

    if (recorder.recording) {
      const r2 = (a: ArrayLike<number> | null | undefined) => (a ? Array.from(a, (v) => +v.toFixed(2)) : null);
      recorder.frame(
        {
          t: +t.toFixed(1),
          size: [sw, sh],
          proc: [gray.w, gray.h],
          state: out.state,
          event: out.event ?? null,
          confidence: +out.confidence.toFixed(3),
          inliers: +out.inlierFrac.toFixed(3),
          edges: out.edgesSupported,
          ncc: out.ncc === null || out.ncc === undefined ? null : +out.ncc.toFixed(3),
          why: tracker.failReason ?? null,
          corners: r2(out.corners),
          disp: r2(dispCorners),
          H: settings.content && dispCorners ? r2(lastH) : null,
          focal: tracker.params.focalFrac * sw,
          focalFrac: +tracker.params.focalFrac.toFixed(4),
          focalViews: focal.samples,
          paperColor: settings.content && lastPaper ? lastPaper.map((v) => +v.toFixed(3)) : null,
          timeOfDay: settings.content ? +settings.timeOfDay.toFixed(2) : null,
          wind: settings.content ? settings.wind : null,
          rain: settings.content ? settings.rain : null,
          clouds: settings.content ? settings.clouds : null,
          content: settings.content ? content.debug : null,
          pipeMs: +(prof.frames[prof.frames.length - 1]?.total ?? 0).toFixed(2),
        },
        [src, overlay, settings.content ? content.canvas : null],
      );
    }

    if (gt && out.corners) {
      const sc = new Float64Array(8);
      for (let k = 0; k < 8; k++) sc[k] = out.corners[k] * (k & 1 ? sy : sx);
      const b = bestRotationDist(sc, gt);
      gtError = b.dist;
      gtRot = b.rot;
    } else gtError = null;

    prof.start('profiler-ui');
    updateHud(out);
    view.update({
      state: out.state,
      confidence: out.confidence,
      inlierFrac: out.inlierFrac,
      edges: out.edgesSupported,
      ncc: out.ncc,
      rms: out.rms,
      gtError,
      budgetMs: budgetMs(),
      latencyKind,
      env: envInfo(sw, sh, gray),
    });
    prof.end();
    prof.endFrame({ latency: performance.now() - originT, state: out.state });
  } finally {
    busy = false;
  }
}

function drawBinary(sw: number, sh: number): void {
  const det = tracker.detector;
  if (!det.W) return;
  if (binCanvas.width !== det.W || binCanvas.height !== det.H) {
    binCanvas.width = det.W;
    binCanvas.height = det.H;
  }
  const bctx = binCanvas.getContext('2d')!;
  const id = bctx.createImageData(det.W, det.H);
  const px = new Uint32Array(id.data.buffer);
  for (let i = 0; i < det.bin.length; i++) px[i] = det.bin[i] ? 0xd0ff40ff : 0x00000000;
  bctx.putImageData(id, 0, 0);
  octx.imageSmoothingEnabled = false;
  octx.drawImage(binCanvas, 0, 0, sw, sh);
  octx.imageSmoothingEnabled = true;
}

let hudLast = 0;
function updateHud(out: TrackerOutput): void {
  const now = performance.now();
  if (now - hudLast < 150) return;
  hudLast = now;
  const s = prof.summary(60);
  hud.innerHTML =
    `<span style="color:${out.state === 'tracking' ? '#3ddc84' : out.state === 'coasting' ? '#ffb020' : '#aaa'}">${out.state.toUpperCase()}</span>` +
    ` · ${s.processedFps.toFixed(0)} fps · ${s.total.mean.toFixed(1)} ms` +
    (gtError !== null ? ` · err ${gtError.toFixed(1)} px` : '');
}

function envInfo(sw: number, sh: number, g: Gray): Record<string, string> {
  const st = stream?.getVideoTracks()[0]?.getSettings();
  return {
    Source:
      settings.source === 'file'
        ? `file ${sw}x${sh} (${decodeURIComponent(fileUrl.split('/').pop() ?? '')})`
        : settings.source === 'camera'
        ? `camera ${sw}x${sh} @ ${st?.frameRate ?? '?'} fps (requested ${settings.camRes})`
        : `synthetic ${sw}x${sh} @ ${settings.synFps} fps, speed ${settings.synSpeed}, tilt ${settings.synTilt}, occluders ${settings.synOcc}, full occlusions ${settings.synBlips}` +
          ` (scene render ${synthRenderMs.toFixed(2)} ms, not counted)`,
    Processing: `${g.w}x${g.h}, detect level ${lastOut?.detectLevel ?? 0}, capture ${settings.capture}${settings.capture === 'videoframe' ? ' (' + (vfCapture.lastFormat || 'n/a') + ')' : ''}`,
    Overlays: `debug ${settings.debug}, threshold view ${settings.binary}, smoothing ${settings.smooth}, sync view ${settings.syncView}, content ${settings.content}`,
    Browser: navigator.userAgent,
    Screen: `${screen.width}x${screen.height} @${devicePixelRatio}x`,
    ...(lastBench
      ? {
          'Last benchmark': `${lastBench.frames} frames, tracking ${lastBench.trackedPct.toFixed(1)}%, coasting ${lastBench.coastingPct.toFixed(1)}%, err median ${lastBench.errMedian.toFixed(2)} / p90 ${lastBench.errP90.toFixed(2)} / max ${lastBench.errMax.toFixed(1)} px, wrong-lock ${lastBench.bad}, ${lastBench.msMean.toFixed(2)} ms mean`,
        }
      : {}),
  };
}

// ─── frame-stepped file analysis ──────────────────────────────────────────────
export interface FrameLog {
  t: number; // media time, s
  state: string;
  event: string | null;
  inliers: number;
  edges: number;
  /** paper-border edges supporting the fit */
  paper: number;
  ncc: number;
  corners: number[] | null; // processing px
  ms: number;
  /** per-stage ms of this frame (top-level and nested paths, e.g. 'track/fine') */
  stages: Record<string, number>;
  why: string | null;
}
let fileLog: FrameLog[] = [];

/**
 * Seeks through the video file frame by frame (fixed step), so every frame is processed regardless
 * of speed. No ground truth: reports coverage, events, jitter (2nd difference of corners) and timings.
 */
async function analyzeFile(fps = 30, from = 0, to = Infinity, resume = true): Promise<Record<string, unknown>> {
  if (settings.source !== 'file') {
    settings.source = 'file';
    ($('s-source') as HTMLSelectElement).value = 'file';
    document.body.className = 'src-file';
    await startSource();
  }
  const my = ++gen;
  video.pause();
  resetTracker();
  prof.reset();
  fileLog = [];
  const end = Math.min(to, video.duration);
  const seek = (t: number) =>
    new Promise<void>((res) => {
      video.addEventListener('seeked', () => res(), { once: true });
      video.currentTime = t;
    });
  let i = 0;
  for (let t = from; t < end; t = from + ++i / fps) {
    if (my !== gen) break;
    tracker.failReason = null;
    await seek(t);
    showNotice(`Analyzing ${t.toFixed(1)} / ${end.toFixed(1)} s…`);
    await runPipeline(video, video.videoWidth, video.videoHeight, t * 1000, performance.now(), null);
    const o = lastOut!;
    fileLog.push({
      t,
      state: o.state,
      event: o.event,
      inliers: o.inlierFrac,
      edges: o.edgesSupported,
      paper: tracker.lastFit?.paperEdges ?? 0,
      ncc: o.ncc,
      corners: o.corners ? Array.from(o.corners) : null,
      why: tracker.failReason,
      ms: prof.frames[prof.frames.length - 1]?.total ?? 0,
      stages: Object.fromEntries(prof.frames[prof.frames.length - 1]?.stages ?? []),
    });
  }
  // summary
  const n = fileLog.length;
  const cnt = (s: string) => fileLog.filter((f) => f.state === s).length;
  const jit: number[] = [];
  for (let k = 2; k < n; k++) {
    const a = fileLog[k - 2], b = fileLog[k - 1], c = fileLog[k];
    if (a.state !== 'tracking' || b.state !== 'tracking' || c.state !== 'tracking' || b.event || c.event) continue;
    let m = 0;
    for (let j = 0; j < 8; j++) m = Math.max(m, Math.abs(c.corners![j] - 2 * b.corners![j] + a.corners![j]));
    jit.push(m);
  }
  jit.sort((a, b) => a - b);
  const segs: string[] = [];
  let segStart = -1;
  for (let k = 0; k <= n; k++) {
    const bad = k < n && fileLog[k].state !== 'tracking';
    if (bad && segStart < 0) segStart = k;
    if (!bad && segStart >= 0) {
      segs.push(`${fileLog[segStart].t.toFixed(2)}–${fileLog[k - 1].t.toFixed(2)}s ${fileLog[segStart].state}`);
      segStart = -1;
    }
  }
  const ms = fileLog.map((f) => f.ms).sort((a, b) => a - b);
  const res = {
    frames: n,
    trackingPct: +((100 * cnt('tracking')) / n).toFixed(1),
    coastingPct: +((100 * cnt('coasting')) / n).toFixed(1),
    searchingPct: +((100 * cnt('searching')) / n).toFixed(1),
    snaps: fileLog.filter((f) => f.event === 'snapped').length,
    events: fileLog.filter((f) => f.event && f.event !== 'snapped').map((f) => `${f.t.toFixed(2)}s ${f.event}`),
    notTracking: segs,
    jitterMedianPx: jit.length ? +jit[jit.length >> 1].toFixed(2) : NaN,
    jitterP95Px: jit.length ? +jit[Math.floor(jit.length * 0.95)].toFixed(2) : NaN,
    msMean: +(ms.reduce((a, b) => a + b, 0) / Math.max(1, n)).toFixed(2),
    msP95: +(ms[Math.floor(n * 0.95)] ?? 0).toFixed(2),
    /** mean ms per frame of each stage, over all analyzed frames */
    stageMs: (() => {
      const acc: Record<string, number> = {};
      for (const f of fileLog) for (const [k, v] of Object.entries(f.stages)) acc[k] = (acc[k] ?? 0) + v;
      for (const k in acc) acc[k] = +(acc[k] / Math.max(1, n)).toFixed(3);
      return acc;
    })(),
    paperFrames: fileLog.filter((f) => f.paper > 0).length,
  };
  console.log('file analysis', res);
  showNotice(
    `Analysis: ${n} frames · tracking ${res.trackingPct}% · coasting ${res.coastingPct}% · searching ${res.searchingPct}% · ` +
      `detection-assist snaps ${res.snaps} · jitter (corner accel.) median ${res.jitterMedianPx} / p95 ${res.jitterP95Px} px · pipeline ${res.msMean} ms mean, ${res.msP95} p95 · ` +
      `events: ${res.events.join(', ') || 'none'}`,
  );
  if (my === gen && resume) {
    video.play();
    gen++;
    cameraLoop(gen);
  }
  return res;
}

/** Process one frame at time t (s) without running the tracker loop — for inspection. */
async function showFrame(t: number): Promise<void> {
  gen++;
  video.pause();
  await new Promise<void>((res) => {
    video.addEventListener('seeked', () => res(), { once: true });
    video.currentTime = t;
  });
  await runPipeline(video, video.videoWidth, video.videoHeight, t * 1000, performance.now(), null);
}

// ─── benchmark ───────────────────────────────────────────────────────────────
const yieldNow = () => new Promise<void>((r) => { const ch = new MessageChannel(); ch.port1.onmessage = () => r(); ch.port2.postMessage(0); });

export interface BenchResult {
  frames: number;
  trackedPct: number;
  coastingPct: number;
  searchingPct: number;
  errMedian: number;
  errP90: number;
  errMax: number;
  bad: number; // frames with error > 10 px while claiming to track
  flips: number; // frames whose corner labeling differs from the first acquisition
  events: string[];
  msMean: number;
  msP95: number;
}

/**
 * Deterministic run of the synthetic scene: fixed frame step (synFps), not paced in real time.
 * Reports tracking coverage and accuracy vs. ground truth plus pipeline timings.
 */
async function runBenchmark(seconds: number): Promise<BenchResult> {
  if (settings.source !== 'synthetic') {
    settings.source = 'synthetic';
    ($('s-source') as HTMLSelectElement).value = 'synthetic';
    document.body.className = 'src-synthetic';
  }
  const my = ++gen; // stops live loops
  stopCamera();
  video.hidden = true;
  scene.canvas.hidden = false;
  updateViewMode();
  setStageSize(scene.W, scene.H);
  resetTracker();
  prof.reset();
  scene.reset();
  showNotice(`Benchmark running (${seconds} s of scene time)…`);
  const dt = 1000 / settings.synFps;
  let simT = performance.now();
  const errs: number[] = [];
  const st: Record<string, number> = { tracking: 0, coasting: 0, searching: 0 };
  const events: string[] = [];
  const totals: number[] = [];
  let bad = 0, flips = 0, rot0 = -1;
  const n = Math.round(seconds * settings.synFps);
  for (let i = 0; i < n; i++) {
    if (my !== gen) break;
    simT += dt;
    scene.render(simT);
    await runPipeline(scene.canvas, scene.W, scene.H, simT, performance.now(), scene.gt);
    const o = lastOut!;
    st[o.state]++;
    if (o.event) events.push(`${scene.time.toFixed(1)}s ${o.event}`);
    if (gtError !== null) {
      errs.push(gtError);
      if (gtError > 10 && o.state === 'tracking') bad++;
      if (rot0 < 0) rot0 = gtRot;
      else if (gtRot !== rot0 && gtError < 10) flips++;
    }
    totals.push(prof.frames[prof.frames.length - 1]?.total ?? 0);
    if (i % 10 === 0) await yieldNow();
  }
  errs.sort((a, b) => a - b);
  totals.sort((a, b) => a - b);
  const q = (a: number[], p: number) => (a.length ? a[Math.min(a.length - 1, Math.floor(p * a.length))] : NaN);
  const res: BenchResult = {
    frames: n,
    trackedPct: (100 * st.tracking) / n,
    coastingPct: (100 * st.coasting) / n,
    searchingPct: (100 * st.searching) / n,
    errMedian: q(errs, 0.5),
    errP90: q(errs, 0.9),
    errMax: errs.length ? errs[errs.length - 1] : NaN,
    bad,
    flips,
    events,
    msMean: totals.reduce((a, b) => a + b, 0) / Math.max(1, totals.length),
    msP95: q(totals, 0.95),
  };
  lastBench = res;
  console.table(res);
  showNotice(
    `Benchmark: ${res.frames} frames · tracking ${res.trackedPct.toFixed(1)}% · coasting ${res.coastingPct.toFixed(1)}% · searching ${res.searchingPct.toFixed(1)}% · ` +
      `error median ${res.errMedian.toFixed(2)} / p90 ${res.errP90.toFixed(2)} / max ${res.errMax.toFixed(1)} px · wrong-lock frames ${res.bad} · corner-label flips ${res.flips} · ` +
      `pipeline ${res.msMean.toFixed(2)} ms mean, ${res.msP95.toFixed(2)} p95 · events: ${res.events.join(', ') || 'none'}`,
  );
  if (my === gen) {
    gen++;
    synthLoop(gen);
  }
  return res;
}
let lastBench: BenchResult | null = null;

// debugging handle
Object.assign(window, { __rt: { prof, tracker, content, settings, scene, runBenchmark, analyzeFile, showFrame, get fileLog() { return fileLog; }, get out() { return lastOut; }, get gtError() { return gtError; }, get circle() { return lastCircle; },
  /** Reads the circle in the last processed frame, whether or not the world wants it now (tests). */
  readCircle: () => (lastGray && lastOut?.corners ? circles.read(lastGray, lastOut.corners, tracker.detector.params.offset, settings.autoCal ? photo.spread : 150, cardAspect(lastOut.corners, lastGray)) : null) } });

bindControls();
// the 3D world is built and made ready behind a loading screen (content.ts preload), not on the first rectangle
{
  const box = $('loading'), fill = box.querySelector<HTMLElement>('.fill')!, step = box.querySelector<HTMLElement>('.step')!;
  const say = (f: number) => {
    fill.style.transform = `scaleX(${f})`;
    box.setAttribute('aria-valuenow', String(Math.round(f * 100)));
    step.textContent = f < 0.1 ? 'Loading code' : f < 0.36 ? 'Building the world' : f < 0.68 ? 'Catching up on what happened while you were away' : f < 0.96 ? 'Preparing shaders' : 'Ready';
  };
  content.preload(say).then(
    () => {
      performance.mark('world-ready');
      say(1);
      setTimeout(() => box.classList.add('done'), 150);
      setTimeout(() => box.remove(), 800);
    },
    (e) => {
      console.error(e);
      step.textContent = 'The world could not be loaded: ' + (e as Error).message;
    },
  );
}
applySettings();
startSource();
