/**
 * Lightweight hierarchical frame profiler.
 *   prof.beginFrame(); prof.start('track'); prof.start('fine'); ...; prof.end(); prof.end(); prof.endFrame()
 * Stage paths are joined with '/', e.g. 'track/fine'.
 * Optionally emits performance.measure() entries so stages show up in the DevTools Performance panel.
 */

export interface FrameRecord {
  t: number; // frame start (performance.now)
  total: number; // ms for whole pipeline
  stages: Map<string, number>;
  latency: number; // capture → result, ms (NaN if unknown)
  state: string;
}

export interface StageStat {
  path: string;
  name: string;
  depth: number;
  mean: number; // averaged over ALL frames in the window (0 where the stage didn't run)
  p95: number; // over frames where it ran
  max: number;
  hit: number; // fraction of frames where it ran
}

export interface Summary {
  frames: number;
  stages: StageStat[];
  total: { mean: number; p95: number; max: number };
  other: number;
  processedFps: number;
  sourceFps: number;
  droppedPerSec: number;
  dropped5s: number;
  latency: { mean: number; p95: number } | null;
}

function pct(vals: number[], p: number): number {
  if (!vals.length) return 0;
  const s = vals.slice().sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * (s.length - 1) + 0.5))];
}

export class Profiler {
  marks = false;
  paused = false;
  readonly capacity = 300;
  readonly frames: FrameRecord[] = [];
  readonly stageOrder: string[] = [];
  private known = new Set<string>();
  private stack: string[] = [];
  private t0s: number[] = [];
  private cur = new Map<string, number>();
  private fstart = 0;
  private sourceTimes: number[] = [];
  private dropTimes: number[] = [];

  beginFrame(): void {
    this.cur = new Map();
    this.stack.length = 0;
    this.t0s.length = 0;
    this.fstart = performance.now();
  }

  start(name: string): void {
    const path = this.stack.length ? this.stack[this.stack.length - 1] + '/' + name : name;
    if (!this.known.has(path)) {
      this.known.add(path);
      this.stageOrder.push(path);
    }
    this.stack.push(path);
    this.t0s.push(performance.now());
  }

  end(): void {
    const t = performance.now();
    const path = this.stack.pop();
    const t0 = this.t0s.pop();
    if (path === undefined || t0 === undefined) return;
    this.cur.set(path, (this.cur.get(path) ?? 0) + (t - t0));
    if (this.marks) {
      try {
        performance.measure('rt:' + path, { start: t0, end: t });
      } catch {
        /* ignore */
      }
    }
  }

  endFrame(extra: { latency?: number; state?: string } = {}): void {
    while (this.stack.length) this.end(); // close unbalanced stages defensively
    if (this.paused) return;
    const rec: FrameRecord = {
      t: this.fstart,
      total: performance.now() - this.fstart,
      stages: this.cur,
      latency: extra.latency ?? NaN,
      state: extra.state ?? '',
    };
    this.frames.push(rec);
    if (this.frames.length > this.capacity) this.frames.shift();
  }

  noteSourceFrame(t: number): void {
    this.sourceTimes.push(t);
    while (this.sourceTimes.length && t - this.sourceTimes[0] > 2000) this.sourceTimes.shift();
  }

  noteDropped(n: number, t = performance.now()): void {
    for (let i = 0; i < n; i++) this.dropTimes.push(t);
    while (this.dropTimes.length && t - this.dropTimes[0] > 5000) this.dropTimes.shift();
  }

  reset(): void {
    this.frames.length = 0;
    this.sourceTimes.length = 0;
    this.dropTimes.length = 0;
  }

  summary(n = 120): Summary {
    const fr = this.frames.slice(-n);
    const now = performance.now();
    const totals = fr.map((f) => f.total);
    const tMean = totals.reduce((a, b) => a + b, 0) / Math.max(1, totals.length);
    const stages: StageStat[] = [];
    let topSum = 0;
    for (const path of this.stageOrder) {
      const present: number[] = [];
      let sum = 0;
      for (const f of fr) {
        const v = f.stages.get(path);
        if (v !== undefined) {
          present.push(v);
          sum += v;
        }
      }
      if (!present.length) continue;
      const depth = path.split('/').length - 1;
      const mean = sum / fr.length;
      if (depth === 0) topSum += mean;
      stages.push({
        path,
        name: path.slice(path.lastIndexOf('/') + 1),
        depth,
        mean,
        p95: pct(present, 0.95),
        max: Math.max(...present),
        hit: present.length / fr.length,
      });
    }
    // keep children directly below their parents
    stages.sort((a, b) => (a.path < b.path ? -1 : 1));
    const order = new Map(this.stageOrder.map((p, i) => [p, i]));
    const tree = (parent: string): StageStat[] =>
      stages
        .filter((s) => (s.path.includes('/') ? s.path.slice(0, s.path.lastIndexOf('/')) : '') === parent)
        .sort((a, b) => order.get(a.path)! - order.get(b.path)!)
        .flatMap((s) => [s, ...tree(s.path)]);
    const lat = fr.map((f) => f.latency).filter((v) => !Number.isNaN(v));
    const span = fr.length > 1 ? fr[fr.length - 1].t - fr[0].t : 0;
    const srcSpan = this.sourceTimes.length > 1 ? this.sourceTimes[this.sourceTimes.length - 1] - this.sourceTimes[0] : 0;
    const drops = this.dropTimes.filter((t) => now - t < 5000).length;
    return {
      frames: fr.length,
      stages: tree(''),
      total: { mean: tMean, p95: pct(totals, 0.95), max: totals.length ? Math.max(...totals) : 0 },
      other: Math.max(0, tMean - topSum),
      processedFps: span > 0 ? ((fr.length - 1) * 1000) / span : 0,
      sourceFps: srcSpan > 0 ? ((this.sourceTimes.length - 1) * 1000) / srcSpan : 0,
      droppedPerSec: drops / 5,
      dropped5s: drops,
      latency: lat.length ? { mean: lat.reduce((a, b) => a + b, 0) / lat.length, p95: pct(lat, 0.95) } : null,
    };
  }

  /** Markdown report for pasting into an issue/chat. */
  report(env: Record<string, string>): string {
    const s = this.summary(this.capacity);
    const f = (v: number) => v.toFixed(2);
    const lines = [
      `## Rect tracker profile — ${new Date().toISOString()}`,
      '',
      ...Object.entries(env).map(([k, v]) => `- **${k}:** ${v}`),
      `- **Frames in window:** ${s.frames}`,
      `- **Source fps:** ${s.sourceFps.toFixed(1)} · **Processed fps:** ${s.processedFps.toFixed(1)} · **Dropped (5 s):** ${s.dropped5s}`,
      `- **Pipeline ms:** mean ${f(s.total.mean)} · p95 ${f(s.total.p95)} · max ${f(s.total.max)}`,
      s.latency ? `- **Capture→result latency ms:** mean ${f(s.latency.mean)} · p95 ${f(s.latency.p95)}` : '- **Latency:** n/a',
      '',
      '| stage | mean ms | p95 ms | max ms | runs % | % of frame |',
      '| --- | ---: | ---: | ---: | ---: | ---: |',
      ...s.stages.map(
        (st) =>
          `| ${'&nbsp;&nbsp;'.repeat(st.depth)}${st.name} | ${f(st.mean)} | ${f(st.p95)} | ${f(st.max)} | ${(st.hit * 100).toFixed(0)} | ${((st.mean / Math.max(1e-9, s.total.mean)) * 100).toFixed(1)} |`,
      ),
      `| (untracked) | ${f(s.other)} | | | | ${((s.other / Math.max(1e-9, s.total.mean)) * 100).toFixed(1)} |`,
    ];
    return lines.join('\n');
  }
}

/** A profiler that measures nothing (the app: no timing work on the frame path). */
export class QuietProfiler extends Profiler {
  override beginFrame(): void {}
  override start(): void {}
  override end(): void {}
  override endFrame(): void {}
  override noteSourceFrame(): void {}
  override noteDropped(): void {}
}
