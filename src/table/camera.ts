/** The phone's back camera, and a loop that calls back once per new video frame. Shared by the table app and its debug page. */

/** Opens the back camera (`res` like "1280x720") into `video`. Throws the browser's error. */
export async function openBackCamera(video: HTMLVideoElement, res: string): Promise<MediaStream> {
  if (!navigator.mediaDevices?.getUserMedia) throw Object.assign(new Error('no camera API (the page needs https://)'), { name: 'NoApi' });
  const [w, h] = res.split('x').map(Number);
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: { facingMode: { ideal: 'environment' }, width: { ideal: w }, height: { ideal: h }, frameRate: { ideal: 30 } },
  });
  video.srcObject = stream;
  await video.play();
  const track = stream.getVideoTracks()[0];
  // let focus, exposure and white balance keep adjusting where the camera allows it
  try {
    const caps = (track.getCapabilities?.() ?? {}) as Record<string, unknown>;
    const want: Record<string, string> = {};
    for (const k of ['focusMode', 'exposureMode', 'whiteBalanceMode']) if (Array.isArray(caps[k]) && (caps[k] as string[]).includes('continuous')) want[k] = 'continuous';
    if (Object.keys(want).length) await track.applyConstraints({ advanced: [want as MediaTrackConstraintSet] });
  } catch { /* not supported */ }
  return stream;
}

export function cameraErrorText(err: unknown): string {
  const name = (err as Error)?.name;
  if (name === 'NotAllowedError') return 'The camera is blocked: allow it for this page, then press Start.';
  if (name === 'NotFoundError') return 'No camera was found.';
  if (name === 'NoApi') return 'This browser cannot use the camera here (the page needs https://).';
  return `The camera could not be started (${name || err}).`;
}

type VFMeta = { captureTime?: number; mediaTime: number };

/**
 * Calls `step(now, captureTime)` once per new frame of `video` (requestVideoFrameCallback where there is
 * one, else polling on animation frames) while `alive()` holds. A step still running skips the frame.
 */
export function videoFrameLoop(video: HTMLVideoElement, alive: () => boolean, step: (now: number, capT?: number) => void | Promise<void>): void {
  const v = video as HTMLVideoElement & { requestVideoFrameCallback?: (cb: (now: number, meta: VFMeta) => void) => number };
  let busy = false;
  const run = async (now: number, capT?: number) => {
    if (busy) return;
    busy = true;
    try {
      await step(now, capT);
    } finally {
      busy = false;
    }
  };
  if (v.requestVideoFrameCallback) {
    const cb = (now: number, meta: VFMeta) => {
      if (!alive()) return;
      run(now, meta.captureTime);
      v.requestVideoFrameCallback!(cb);
    };
    v.requestVideoFrameCallback(cb);
  } else {
    let last = -1;
    const tick = (now: number) => {
      if (!alive()) return;
      if (video.currentTime !== last) (last = video.currentTime), run(now);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }
}
