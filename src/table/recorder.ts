/**
 * Debug recordings for the table app, made on the phone and uploaded as they are made.
 *
 * A recording is a folder `rec-<date>-<time>` with:
 *   camera.(mp4|webm)  the raw camera stream: replay it through the tracker on the debug page (Video file)
 *   view.(mp4|webm)    what was on screen: the picture and every overlay
 *   log.ndjson         line 1: { meta } (settings, tracker parameters, device); then one line per processed
 *                      frame (what tableDebugFrame logs); `{"mark": n}` where Mark (or M) was pressed;
 *                      `{"map": …}` whenever the map changed; the last line `{"end": …}` with the final map
 *
 * The files go up in parts every few seconds to /api/rec (worker/index.ts on Cloudflare, the dev server
 * locally), one request at a time, in order. A dead tab loses only the last few seconds. Nothing large is
 * ever held in memory or sent at once. Where there is no API (or it refuses), the files are downloaded at
 * the end instead.
 */
export interface RecorderStatus {
  recording: boolean;
  dir: string;
  /** bytes sent, and still waiting to be sent */
  sent: number;
  pending: number;
  marks: number;
  error: string | null;
}

interface Track {
  name: string;
  rec: MediaRecorder;
  chunks: Blob[];
  part: number;
}

export class TableRecorder {
  /** Sent as `Authorization: Bearer <token>` (needed on Cloudflare; the dev server takes anything unless REC_TOKEN is set). */
  token = '';
  onStatus: ((s: RecorderStatus) => void) | null = null;
  recording = false;
  private dir = '';
  private tracks: Track[] = [];
  private lines: string[] = [];
  private logPart = 0;
  private queue: Promise<void> = Promise.resolve();
  private timer = 0;
  private sent = 0;
  private pending = 0;
  private marks = 0;
  private error: string | null = null;
  /** The API failed: keep everything here and download it at the end. */
  private local: { name: string; blobs: Blob[] }[] | null = null;
  private mime = '';
  private ext = 'webm';
  private view = document.createElement('canvas');
  private vctx = this.view.getContext('2d')!;
  private t0 = 0;

  get status(): RecorderStatus {
    return { recording: this.recording, dir: this.dir, sent: this.sent, pending: this.pending, marks: this.marks, error: this.error };
  }

  /** Starts recording. `camera`: the camera stream (null for the synthetic table or a file: only the view is recorded). */
  start(camera: MediaStream | null, viewW: number, viewH: number, meta: Record<string, unknown>): void {
    if (this.recording) return;
    const d = new Date();
    const p = (n: number) => String(n).padStart(2, '0');
    this.dir = `rec-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
    this.sent = this.pending = this.marks = this.logPart = 0;
    this.error = null;
    this.local = null;
    this.lines = [];
    this.queue = Promise.resolve();
    this.t0 = performance.now();
    this.mime = ['video/mp4;codecs=avc1', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm'].find((m) => MediaRecorder.isTypeSupported(m)) ?? '';
    this.ext = this.mime.startsWith('video/mp4') ? 'mp4' : 'webm';
    const scale = Math.min(1, 640 / Math.max(viewW, viewH));
    this.view.width = Math.round(viewW * scale) & ~1;
    this.view.height = Math.round(viewH * scale) & ~1;
    this.tracks = [];
    const add = (name: string, stream: MediaStream, bps: number) => {
      const rec = new MediaRecorder(stream, { mimeType: this.mime || undefined, videoBitsPerSecond: bps });
      const t: Track = { name: `${name}.${this.ext}`, rec, chunks: [], part: 0 };
      rec.ondataavailable = (e) => {
        if (e.data.size) t.chunks.push(e.data);
      };
      rec.start(1000);
      this.tracks.push(t);
    };
    if (camera) add('camera', camera, 3_000_000);
    add('view', this.view.captureStream(30), 1_000_000);
    this.lines.push(JSON.stringify({ meta: { ...meta, dir: this.dir, startedAt: d.toISOString(), mime: this.mime, userAgent: navigator.userAgent, screen: [screen.width, screen.height, devicePixelRatio] } }));
    this.recording = true;
    this.timer = window.setInterval(() => this.flush(), 4000);
    this.report();
  }

  /** Logs one frame and adds what is on screen (`layers`, drawn in order) to the view video. */
  frame(entry: Record<string, unknown>, layers: CanvasImageSource[]): void {
    if (!this.recording) return;
    this.lines.push(JSON.stringify({ ms: +(performance.now() - this.t0).toFixed(1), ...entry }));
    const { width, height } = this.view;
    for (const l of layers) this.vctx.drawImage(l, 0, 0, width, height);
  }

  /** Any other line for the log (a map snapshot, an event). */
  note(entry: Record<string, unknown>): void {
    if (this.recording) this.lines.push(JSON.stringify({ ms: +(performance.now() - this.t0).toFixed(1), ...entry }));
  }

  /** "It looks wrong now": a numbered mark in the log. */
  mark(): void {
    if (!this.recording) return;
    this.marks++;
    this.note({ mark: this.marks });
    this.report();
  }

  /** Stops and sends what is left. Resolves with where it went. */
  async stop(final: Record<string, unknown> = {}): Promise<string> {
    if (!this.recording) return '';
    this.recording = false;
    clearInterval(this.timer);
    this.lines.push(JSON.stringify({ ms: +(performance.now() - this.t0).toFixed(1), end: final }));
    // the recorders hand over their last data when stopped
    await Promise.all(this.tracks.map((t) => new Promise<void>((res) => ((t.rec.onstop = () => res()), t.rec.stop()))));
    this.flush();
    await this.queue;
    let where = `${location.origin}/api/rec/${this.dir}`;
    if (this.local) {
      for (const f of this.local) {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob(f.blobs));
        a.download = `${this.dir}-${f.name}`;
        a.click();
      }
      where = 'your downloads (upload failed: ' + this.error + ')';
    }
    this.report();
    return where;
  }

  /** Queues everything gathered since the last flush as the next part of each file. */
  private flush(): void {
    for (const t of this.tracks) {
      if (!t.chunks.length) continue;
      const blob = new Blob(t.chunks, { type: this.mime || 'video/webm' });
      t.chunks = [];
      this.send(t.name, t.part++, blob);
    }
    if (this.lines.length) {
      const blob = new Blob([this.lines.join('\n') + '\n'], { type: 'application/x-ndjson' });
      this.lines = [];
      this.send('log.ndjson', this.logPart++, blob);
    }
  }

  private send(name: string, part: number, blob: Blob): void {
    this.pending += blob.size;
    this.report();
    this.queue = this.queue.then(async () => {
      if (!this.local) {
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            const r = await fetch(`/api/rec/${this.dir}/${name}?part=${part}`, {
              method: 'PUT',
              body: blob,
              headers: { 'content-type': blob.type, ...(this.token ? { authorization: `Bearer ${this.token}` } : {}) },
            });
            if (r.ok) {
              this.sent += blob.size;
              this.pending -= blob.size;
              this.report();
              return;
            }
            this.error = `${r.status} ${(await r.text()).slice(0, 120)}`;
            // a wrong token or no API: retrying will not help
            if (r.status === 401 || r.status === 404 || r.status === 405 || r.status === 503) break;
          } catch (e) {
            this.error = String(e);
          }
          await new Promise((res) => setTimeout(res, 800 * (attempt + 1)));
        }
        // from here on everything stays on the phone and is downloaded at the end
        this.local = [];
      }
      let f = this.local.find((x) => x.name === name);
      if (!f) this.local.push((f = { name, blobs: [] }));
      f.blobs.push(blob);
      this.pending -= blob.size;
      this.report();
    });
  }

  private report(): void {
    this.onStatus?.(this.status);
  }
}
