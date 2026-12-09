import type { Profiler } from './profiler';

export interface LiveInfo {
  state: string;
  confidence: number;
  inlierFrac: number;
  edges: number;
  ncc: number;
  rms: number;
  gtError: number | null;
  budgetMs: number;
  env: Record<string, string>;
  latencyKind: string;
  /**
   * Metrics of another tracker as [label, value, class?]: shown instead of the card tracker's confidence,
   * inliers, fit RMS and template NCC (the table app's debug page uses this).
   */
  metrics?: [string, string, string?][];
}

const COLORS: Record<string, string> = {
  capture: '#4e79a7',
  pyramid: '#f28e2b',
  track: '#59a14f',
  validate: '#edc948',
  template: '#76b7b2',
  detect: '#e15759',
  acquire: '#b07aa1',
  overlay: '#ff9da7',
  content: '#9c755f',
  debug: '#bab0ac',
  'profiler-ui': '#6b6b6b',
};
const fallback = ['#86bcb6', '#d37295', '#fabfd2', '#b6992d', '#499894', '#f1ce63'];
export function stageColor(top: string): string {
  if (COLORS[top]) return COLORS[top];
  let h = 0;
  for (const ch of top) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return fallback[h % fallback.length];
}

export class ProfilerView {
  private metrics: HTMLElement;
  private tbody: HTMLElement;
  private legend: HTMLElement;
  private tl: HTMLCanvasElement;
  private tlCtx: CanvasRenderingContext2D;
  private lastDom = 0;
  private lastTl = 0;
  private info: LiveInfo | null = null;

  constructor(
    private root: HTMLElement,
    private prof: Profiler,
  ) {
    root.innerHTML = `
      <div class="pv-head">
        <h2>Profiler</h2>
        <div class="pv-btns">
          <button data-a="pause">Pause</button>
          <button data-a="reset">Reset</button>
          <button data-a="copy">Copy report</button>
          <label title="Emit performance.measure() so stages appear in DevTools ▸ Performance"><input type="checkbox" data-a="marks"> DevTools marks</label>
        </div>
      </div>
      <div class="pv-metrics"></div>
      <div class="pv-sub">Per-frame pipeline time (last 300 frames) · dashed line = camera frame budget</div>
      <canvas class="pv-tl"></canvas>
      <div class="pv-legend"></div>
      <table class="pv-table">
        <thead><tr><th>stage</th><th>mean</th><th>p95</th><th>max</th><th>runs</th><th>share</th></tr></thead>
        <tbody></tbody>
      </table>
      <div class="pv-note">ms per frame. <b>mean</b> averages over all frames (0 where a stage didn't run), so the means add up to the frame total. p95/max are over frames where it ran.</div>`;
    this.metrics = root.querySelector('.pv-metrics')!;
    this.tbody = root.querySelector('tbody')!;
    this.legend = root.querySelector('.pv-legend')!;
    this.tl = root.querySelector('.pv-tl')!;
    this.tlCtx = this.tl.getContext('2d')!;
    root.querySelector('[data-a=pause]')!.addEventListener('click', (e) => {
      prof.paused = !prof.paused;
      (e.target as HTMLButtonElement).textContent = prof.paused ? 'Resume' : 'Pause';
    });
    root.querySelector('[data-a=reset]')!.addEventListener('click', () => prof.reset());
    root.querySelector('[data-a=copy]')!.addEventListener('click', (e) => this.copy(e.target as HTMLButtonElement));
    root.querySelector('[data-a=marks]')!.addEventListener('change', (e) => (prof.marks = (e.target as HTMLInputElement).checked));
  }

  private async copy(btn: HTMLButtonElement): Promise<void> {
    const text = this.prof.report(this.info?.env ?? {});
    try {
      await navigator.clipboard.writeText(text);
      btn.textContent = 'Copied ✓';
    } catch {
      console.log(text);
      btn.textContent = 'Logged to console';
    }
    setTimeout(() => (btn.textContent = 'Copy report'), 1500);
  }

  update(info: LiveInfo): void {
    this.info = info;
    if (this.root.hidden) return;
    const now = performance.now();
    if (now - this.lastTl > 100) {
      this.lastTl = now;
      this.drawTimeline(info.budgetMs);
    }
    if (now - this.lastDom > 250) {
      this.lastDom = now;
      this.renderStats(info);
    }
  }

  private renderStats(info: LiveInfo): void {
    const s = this.prof.summary(120);
    const f = (v: number, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : '–');
    const budget = info.budgetMs;
    const headroom = budget > 0 ? Math.max(0, budget - s.total.p95) : NaN;
    const cls = s.total.p95 > budget ? 'bad' : s.total.p95 > 0.7 * budget ? 'warn' : 'ok';
    const m = (k: string, v: string, c = '') => `<div class="m ${c}"><span>${k}</span><b>${v}</b></div>`;
    this.metrics.innerHTML =
      m('Source fps', f(s.sourceFps, 1)) +
      m('Processed fps', f(s.processedFps, 1), s.processedFps < s.sourceFps * 0.95 ? 'warn' : 'ok') +
      m('Dropped / 5 s', String(s.dropped5s), s.dropped5s ? 'warn' : 'ok') +
      m('Pipeline mean', f(s.total.mean) + ' ms') +
      m('Pipeline p95', f(s.total.p95) + ' ms', cls) +
      m('Budget / headroom', `${f(budget, 1)} / ${f(headroom, 1)} ms`) +
      m(`Latency (${info.latencyKind})`, s.latency ? `${f(s.latency.mean, 1)} / p95 ${f(s.latency.p95, 1)}` : '–') +
      m('State', info.state, info.state === 'tracking' ? 'ok' : info.state === 'coasting' ? 'warn' : '') +
      (info.metrics
        ? info.metrics.map(([k, v, c]) => m(k, v, c ?? '')).join('')
        : m('Confidence', f(info.confidence)) +
      m('Inliers / edges', `${f(info.inlierFrac * 100, 0)}% / ${info.edges}`) +
      m('Fit RMS', f(info.rms) + ' px') +
          m('Template NCC', f(info.ncc))) +
      (info.gtError !== null ? m('GT error', f(info.gtError, 2) + ' px', info.gtError < 3 ? 'ok' : info.gtError < 8 ? 'warn' : 'bad') : '');

    const tot = Math.max(1e-9, s.total.mean);
    const rows = s.stages.map((st) => {
      const top = st.path.split('/')[0];
      const share = (st.mean / tot) * 100;
      return `<tr class="d${st.depth}">
        <td><i style="background:${stageColor(top)}"></i>${st.name}</td>
        <td>${f(st.mean)}</td><td>${f(st.p95)}</td><td>${f(st.max)}</td>
        <td>${(st.hit * 100).toFixed(0)}%</td>
        <td><div class="bar"><div style="width:${Math.min(100, share)}%;background:${stageColor(top)}"></div></div>${share.toFixed(1)}%</td></tr>`;
    });
    rows.push(`<tr class="d0 other"><td><i style="background:#444"></i>(untracked)</td><td>${f(s.other)}</td><td></td><td></td><td></td><td>${((s.other / tot) * 100).toFixed(1)}%</td></tr>`);
    rows.push(`<tr class="d0 total"><td>total</td><td>${f(s.total.mean)}</td><td>${f(s.total.p95)}</td><td>${f(s.total.max)}</td><td></td><td></td></tr>`);
    this.tbody.innerHTML = rows.join('');
  }

  private drawTimeline(budget: number): void {
    const c = this.tl, ctx = this.tlCtx, dpr = devicePixelRatio || 1;
    const W = c.clientWidth, H = c.clientHeight;
    if (c.width !== Math.round(W * dpr) || c.height !== Math.round(H * dpr)) {
      c.width = Math.round(W * dpr);
      c.height = Math.round(H * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    const frames = this.prof.frames;
    const cap = this.prof.capacity;
    let maxT = budget * 1.25;
    for (const fr of frames) maxT = Math.max(maxT, fr.total);
    maxT = Math.min(maxT, budget * 4 || maxT);
    const bw = W / cap;
    const tops = new Set<string>();
    frames.forEach((fr, i) => {
      const x = W - (frames.length - i) * bw;
      let y = H;
      let acc = 0;
      for (const [path, ms] of fr.stages) {
        if (path.includes('/')) continue;
        tops.add(path);
        const h = (ms / maxT) * H;
        ctx.fillStyle = stageColor(path);
        ctx.fillRect(x, y - h, Math.max(1, bw - 0.3), h);
        y -= h;
        acc += ms;
      }
      const rest = fr.total - acc;
      if (rest > 0) {
        ctx.fillStyle = '#444';
        ctx.fillRect(x, y - (rest / maxT) * H, Math.max(1, bw - 0.3), (rest / maxT) * H);
      }
      if (fr.state === 'coasting' || fr.state === 'searching') {
        ctx.fillStyle = fr.state === 'coasting' ? '#ffb020' : '#e15759';
        ctx.fillRect(x, 0, Math.max(1, bw - 0.3), 3);
      }
    });
    if (budget > 0) {
      const y = H - (budget / maxT) * H;
      ctx.strokeStyle = '#ddd';
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(W, y);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = '#ddd';
      ctx.font = '10px ui-monospace, monospace';
      ctx.fillText(`${budget.toFixed(1)} ms`, 4, Math.max(10, y - 3));
    }
    ctx.fillStyle = '#999';
    ctx.font = '10px ui-monospace, monospace';
    ctx.fillText(`${maxT.toFixed(1)} ms`, W - 52, 12);
    this.legend.innerHTML =
      [...tops].map((t) => `<span><i style="background:${stageColor(t)}"></i>${t}</span>`).join('') +
      '<span><i style="background:#ffb020"></i>coasting</span><span><i style="background:#e15759"></i>searching</span>';
  }
}
