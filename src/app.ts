/**
 * The app (index.html): the webcam picture filling the window, the world unfolding out of a drawn card,
 * a bar with the title, a help overlay and a settings overlay. Nothing else runs on the frame path: no
 * overlays, profiling or recording (those are the debug page's, debug.html).
 */
import './app.css';
import type { CaptureMode } from './capture';
import { CardPipeline } from './pipeline';
import { QuietProfiler } from './profiler';

// ─── settings (the camera's; kept apart from the debug page's) ─────────────────
interface AppSettings {
  deviceId: string;
  camRes: string;
  capture: CaptureMode;
  procW: number;
  mirror: boolean;
  /** The land beyond the paper, seen through the frame (off: the plain paper, and none of its cost). */
  farLand: boolean;
}
const SETTINGS_KEY = 'app-settings';
const defaults: AppSettings = { deviceId: '', camRes: '1280x720', capture: 'gpu', procW: 640, mirror: true, farLand: true };
const settings: AppSettings = { ...defaults };
try {
  Object.assign(settings, JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? '{}'));
} catch { /* ignore */ }
const save = () => {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch { /* ignore */ }
};

// ─── objects ─────────────────────────────────────────────────────────────────
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const view = $('view');
const stage = $('stage');
const video = $<HTMLVideoElement>('video');
const notice = $('notice');
const pipe = new CardPipeline(stage);
const prof = new QuietProfiler();
// The <video> is shown by the browser as soon as a frame arrives, ahead of the world drawn for it; the frame
// that was processed is drawn here instead, so the picture and the world never drift apart.
const frame = document.createElement('canvas');
stage.insertBefore(frame, video.nextSibling);
const fctx = frame.getContext('2d', { alpha: false })!;
video.style.opacity = '0';

let gen = 0;
let stream: MediaStream | null = null;
let busy = false;
let frameW = 0, frameH = 0;

function showNotice(msg: string | null): void {
  notice.hidden = !msg;
  notice.textContent = msg ?? '';
}

/** The picture as large as fits the window below the bar, in the camera's proportions. */
function fitStage(): void {
  if (!frameW || !frameH) return;
  const W = view.clientWidth, H = view.clientHeight;
  const k = Math.min(W / frameW, H / frameH);
  stage.style.width = `${Math.floor(frameW * k)}px`;
  stage.style.height = `${Math.floor(frameH * k)}px`;
}
addEventListener('resize', fitStage);

function setFrameSize(w: number, h: number): void {
  frameW = w;
  frameH = h;
  frame.width = w;
  frame.height = h;
  fitStage();
}

// ─── the camera ──────────────────────────────────────────────────────────────
function stopCamera(): void {
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
}

async function startCamera(): Promise<void> {
  const my = ++gen;
  stopCamera();
  pipe.reset();
  if (!navigator.mediaDevices?.getUserMedia) {
    showNotice('This browser cannot use a camera here (it needs a secure https:// page).');
    return;
  }
  showNotice(null);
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
    // let the camera keep focus, exposure and white balance adjusting by themselves where it can
    try {
      const caps = (track.getCapabilities?.() ?? {}) as Record<string, unknown>;
      const want: Record<string, string> = {};
      for (const k of ['focusMode', 'exposureMode', 'whiteBalanceMode']) if (Array.isArray(caps[k]) && (caps[k] as string[]).includes('continuous')) want[k] = 'continuous';
      if (Object.keys(want).length) await track.applyConstraints({ advanced: [want as MediaTrackConstraintSet] });
    } catch { /* not supported */ }
    pipe.useCamera('camera:' + (track.label || track.getSettings().deviceId || 'default'));
    setFrameSize(video.videoWidth, video.videoHeight);
    frameLoop(my);
  } catch (err) {
    const name = (err as Error).name;
    // the remembered camera is gone (unplugged, or its id changed): the default one
    if (name === 'OverconstrainedError' && settings.deviceId && my === gen) {
      settings.deviceId = '';
      save();
      return startCamera();
    }
    showNotice(
      name === 'NotAllowedError'
        ? 'The camera is blocked. Allow camera access for this page in your browser, then reload.'
        : name === 'NotFoundError'
          ? 'No camera was found. Connect one and reload.'
          : `The camera could not be started (${name || err}).`,
    );
  }
}

async function listDevices(): Promise<void> {
  const sel = $<HTMLSelectElement>('s-deviceId');
  const devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
  sel.replaceChildren(new Option('Default', ''), ...devs.map((d, i) => new Option(d.label || `Camera ${i + 1}`, d.deviceId)));
  sel.value = settings.deviceId;
}

type VFMeta = { captureTime?: number; mediaTime: number };

function frameLoop(my: number): void {
  const v = video as HTMLVideoElement & { requestVideoFrameCallback?: (cb: (now: number, meta: VFMeta) => void) => number };
  const step = async (now: number, capT?: number) => {
    if (busy) return;
    busy = true;
    try {
      const w = video.videoWidth, h = video.videoHeight;
      if (!w || !h) return;
      if (w !== frameW || h !== frameH) setFrameSize(w, h);
      fctx.drawImage(video, 0, 0, w, h);
      await pipe.process(video, w, h, capT ?? now, prof, { procW: settings.procW, capture: settings.capture, autoCal: true, smooth: true, content: true, learnFocal: true });
      showCalibration();
    } finally {
      busy = false;
    }
  };
  if (v.requestVideoFrameCallback) {
    const cb = async (now: number, meta: VFMeta) => {
      if (my !== gen) return;
      await step(now, meta.captureTime);
      if (my === gen) v.requestVideoFrameCallback!(cb);
    };
    v.requestVideoFrameCallback(cb);
  } else {
    let last = -1;
    const tick = async (now: number) => {
      if (my !== gen) return;
      if (video.currentTime !== last) {
        last = video.currentTime;
        await step(now);
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }
}

// ─── calibrating the camera ──────────────────────────────────────────────────
const calib = $('calibrating');
const calibFill = calib.querySelector<HTMLElement>('.fill')!;
const calibText = calib.querySelector<HTMLElement>('.text')!;
let calibrating = false;

function startCalibration(): void {
  pipe.recalibrate();
  calibrating = true;
  calib.hidden = false;
  calibText.textContent = 'Hold your card up and slowly tilt it in different directions';
  calibFill.style.transform = 'scaleX(0)';
}

function showCalibration(): void {
  if (!calibrating) return;
  const f = pipe.calibration;
  calibFill.style.transform = `scaleX(${f})`;
  if (f >= 1) {
    calibrating = false;
    calibText.textContent = 'The camera is calibrated';
    setTimeout(() => (calib.hidden = true), 1800);
  }
}

// ─── overlays ────────────────────────────────────────────────────────────────
const help = $('help'), settingsPanel = $('settings');
let returnFocus: HTMLElement | null = null;

function open(panel: HTMLElement, from: HTMLElement): void {
  for (const p of [help, settingsPanel]) p.hidden = p !== panel;
  returnFocus = from;
  panel.querySelector<HTMLElement>('button.primary')?.focus();
}
function close(panel: HTMLElement): void {
  if (panel.hidden) return;
  panel.hidden = true;
  returnFocus?.focus();
  disarmReset();
}

$('helpBtn').addEventListener('click', (e) => open(help, e.currentTarget as HTMLElement));
$('settingsBtn').addEventListener('click', (e) => open(settingsPanel, e.currentTarget as HTMLElement));
$('helpClose').addEventListener('click', () => close(help));
$('settingsClose').addEventListener('click', () => close(settingsPanel));
// a click on the dimmed backdrop closes too
for (const p of [help, settingsPanel]) p.addEventListener('click', (e) => e.target === p && close(p));

// the settings
for (const key of ['deviceId', 'camRes', 'capture', 'procW'] as const) {
  const el = $<HTMLSelectElement>('s-' + key);
  el.value = String(settings[key]);
  el.addEventListener('change', () => {
    (settings as unknown as Record<string, unknown>)[key] = key === 'procW' ? Number(el.value) : el.value;
    save();
    if (key === 'deviceId' || key === 'camRes') startCamera();
    else pipe.reset();
  });
}
const mirrorEl = $<HTMLInputElement>('s-mirror');
mirrorEl.checked = settings.mirror;
stage.classList.toggle('mirror', settings.mirror);
mirrorEl.addEventListener('change', () => {
  settings.mirror = mirrorEl.checked;
  stage.classList.toggle('mirror', settings.mirror);
  save();
});
const farLandEl = $<HTMLInputElement>('s-farLand');
farLandEl.checked = settings.farLand;
pipe.content.setFarLand(settings.farLand);
farLandEl.addEventListener('change', () => {
  settings.farLand = farLandEl.checked;
  pipe.content.setFarLand(settings.farLand);
  save();
});
$('calibrate').addEventListener('click', () => {
  close(settingsPanel);
  startCalibration();
});
// resetting the world asks once more (a second click within a few seconds)
const resetBtn = $<HTMLButtonElement>('resetWorld'), resetNote = $('resetNote');
let resetArmed: ReturnType<typeof setTimeout> | null = null;
function disarmReset(): void {
  if (resetArmed) clearTimeout(resetArmed);
  resetArmed = null;
  resetBtn.classList.remove('armed');
  resetBtn.textContent = 'Reset world';
  resetNote.textContent = 'Starts a brand-new world. The one you have now is lost.';
}
resetBtn.addEventListener('click', () => {
  if (resetArmed) {
    disarmReset();
    pipe.content.resetWorld();
    return;
  }
  resetBtn.classList.add('armed');
  resetBtn.textContent = 'Yes, reset';
  resetNote.textContent = 'Click again to start a new world.';
  resetArmed = setTimeout(disarmReset, 5000);
});

// keys: Escape closes an overlay; the arrows wind the world's clock while it is open (held: faster)
addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    close(help);
    close(settingsPanel);
    return;
  }
  if (!help.hidden || !settingsPanel.hidden) return;
  if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    e.preventDefault();
    pipe.content.windClock(e.key === 'ArrowRight' ? 1 : -1);
  }
});
addEventListener('keyup', (e) => {
  if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') pipe.content.windClock(0);
});
addEventListener('blur', () => pipe.content.windClock(0));

// ─── start ───────────────────────────────────────────────────────────────────
// the world is built and made ready behind the loading screen, not on the first rectangle
{
  const box = $('loading'), fill = box.querySelector<HTMLElement>('.fill')!, step = box.querySelector<HTMLElement>('.step')!;
  const say = (f: number) => {
    fill.style.transform = `scaleX(${f})`;
    box.setAttribute('aria-valuenow', String(Math.round(f * 100)));
    step.textContent = f < 0.1 ? 'Loading' : f < 0.36 ? 'Building the world' : f < 0.68 ? 'Catching up on what happened while you were away' : f < 0.96 ? 'Getting the graphics ready' : 'Ready';
  };
  pipe.content.preload(say).then(
    () => {
      say(1);
      setTimeout(() => box.classList.add('done'), 150);
      setTimeout(() => box.remove(), 800);
      // the first visit: how it works
      let seen = false;
      try {
        seen = localStorage.getItem('app-seen-help') === '1';
        localStorage.setItem('app-seen-help', '1');
      } catch { /* ignore */ }
      if (!seen) open(help, $('helpBtn'));
    },
    (e) => {
      console.error(e);
      step.textContent = 'The world could not be loaded: ' + (e as Error).message;
    },
  );
}
startCamera();
