/**
 * Debug recording: captures a session in a form that can be analysed afterwards.
 *
 * Writes into debug/rec-<time>/ (via the dev server, see vite.config.ts; downloads instead elsewhere):
 *   camera.(webm|mp4)  the raw camera stream: replayable through the tracker
 *                      (?source=file&video=/debug/rec-…/camera.webm)
 *   view.(webm|mp4)    what was on screen: the processed frame, the tracking overlay and the 3D world
 *   log.json           press M while recording to mark a moment (the frame gets `mark: n`);
 *                      one entry per processed frame: tracker output (raw corners, state, inliers…),
 *                      the smoothed display corners and homography that drove the 3D, both pose estimates
 *                      (homography decomposition and the fitted pose), the pose solver's decisions, the
 *                      world's aspect and fold progress, timings; plus session metadata
 */
export interface DebugFrame {
  [key: string]: unknown;
}

export class DebugRecorder {
  recording = false;
  private dir = '';
  private frames: DebugFrame[] = [];
  private meta: Record<string, unknown> = {};
  private recorders: { name: string; rec: MediaRecorder; chunks: Blob[] }[] = [];
  private view = document.createElement('canvas');
  private vctx = this.view.getContext('2d')!;
  private t0 = 0;
  private mime = '';
  private marks = 0;
  private pendingMark = 0;

  /** Called with a status line while starting, saving and when done. */
  onStatus: ((text: string) => void) | null = null;

  start(camera: MediaStream | null, width: number, height: number, meta: Record<string, unknown>): void {
    if (this.recording) return;
    const d = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    this.dir = `rec-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
    this.frames = [];
    this.marks = 0;
    this.pendingMark = 0;
    this.t0 = performance.now();
    this.mime = ['video/mp4;codecs=avc1', 'video/webm;codecs=vp9', 'video/webm'].find((m) => MediaRecorder.isTypeSupported(m)) ?? '';
    this.meta = { ...meta, startedAt: d.toISOString(), mime: this.mime, userAgent: navigator.userAgent };

    // what was on screen, composited per processed frame; 640 wide keeps the cost of recording low
    const scale = Math.min(1, 640 / width);
    this.view.width = Math.round(width * scale);
    this.view.height = Math.round(height * scale);
    this.recorders = [];
    const add = (name: string, stream: MediaStream, bps: number) => {
      const rec = new MediaRecorder(stream, { mimeType: this.mime || undefined, videoBitsPerSecond: bps });
      const entry = { name, rec, chunks: [] as Blob[] };
      rec.ondataavailable = (e) => e.data.size && entry.chunks.push(e.data);
      rec.start(1000);
      this.recorders.push(entry);
    };
    if (camera) add('camera', camera, 6_000_000);
    add('view', this.view.captureStream(30), 1_500_000);
    this.recording = true;
    this.onStatus?.(`● recording ${this.dir}`);
  }

  /**
   * Log one processed frame, and composite what was shown. `layers` are drawn in order (the frame, the
   * overlay, the 3D canvas); a WebGL canvas must be drawn in the same task it was rendered in.
   */
  frame(entry: DebugFrame, layers: (CanvasImageSource | null)[]): void {
    if (!this.recording) return;
    this.frames.push({ ms: +(performance.now() - this.t0).toFixed(1), ...(this.pendingMark ? { mark: this.pendingMark } : {}), ...entry });
    this.pendingMark = 0;
    const { width, height } = this.view;
    for (const l of layers) if (l) this.vctx.drawImage(l, 0, 0, width, height);
  }

  /** Marks this moment ("it looks wrong now"): the next logged frame carries `mark: n`. */
  mark(): void {
    if (!this.recording) return;
    this.marks++;
    this.pendingMark = this.marks;
    this.onStatus?.(`● recording ${this.dir} · mark ${this.marks}`);
  }

  /** Stops, then saves everything; resolves with the folder (or download note). */
  async stop(extraMeta: Record<string, unknown> = {}): Promise<string> {
    if (!this.recording) return '';
    this.recording = false;
    this.onStatus?.('saving…');
    const ext = this.mime.startsWith('video/mp4') ? 'mp4' : 'webm';
    const blobs = await Promise.all(
      this.recorders.map(
        ({ name, rec, chunks }) =>
          new Promise<{ name: string; blob: Blob }>((res) => {
            rec.onstop = () => res({ name: `${name}.${ext}`, blob: new Blob(chunks, { type: this.mime || 'video/webm' }) });
            rec.stop();
          }),
      ),
    );
    const log = {
      meta: { ...this.meta, ...extraMeta, frames: this.frames.length, marks: this.marks, durationMs: +(performance.now() - this.t0).toFixed(0) },
      frames: this.frames,
    };
    const files = [...blobs, { name: 'log.json', blob: new Blob([JSON.stringify(log)], { type: 'application/json' }) }];
    let where = `debug/${this.dir}/`;
    try {
      for (const f of files) {
        const r = await fetch(`/__debug/save?dir=${this.dir}&name=${f.name}`, { method: 'POST', body: f.blob });
        if (!r.ok) throw new Error(await r.text());
      }
    } catch {
      // no dev server: hand the files to the browser instead
      for (const f of files) {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(f.blob);
        a.download = `${this.dir}-${f.name}`;
        a.click();
      }
      where = 'your downloads';
    }
    this.frames = [];
    this.recorders = [];
    const msg = `saved ${log.meta.frames} frames to ${where}`;
    this.onStatus?.(msg);
    return msg;
  }
}
