/**
 * Dev tool: how steadily does the 3D world sit on the tracked rectangle? Feed it the per-frame corners from
 * `__rt.analyzeFile()` (`__rt.fileLog`) and it replays them through the AR pose path, projecting a few
 * points of the world (on the card and standing out of it) and reporting their frame-to-frame jitter
 * (second difference, px) next to the corners' own, plus how well the pose reproduces the corners.
 *
 *   const { comparePoses } = await import('/src/ar/poseEval.ts');
 *   comparePoses(__rt.fileLog, 640, 427)
 */
import { homographyFromCorners } from '../geometry';
import { OneEuro } from '../filters';
import { poseFromHomography } from './pose';
import { PoseTracker, type PoseParams } from './poseTracker';

export interface Frame {
  state: string;
  event?: string | null;
  t: number;
  corners: number[] | null;
}

type Method = 'decompose' | 'tracker';

export function evalPose(log: Frame[], w: number, h: number, method: Method, opts: { focalFrac?: number; params?: Partial<PoseParams> } = {}) {
  const f = (opts.focalFrac ?? 0.85) * w, cx = w / 2, cy = h / 2;
  // the world's aspect is locked: use the median decomposed aspect, as the AR layer settles on
  const asp: number[] = [];
  for (const fr of log) {
    if (fr.state !== 'tracking' || !fr.corners) continue;
    const p = poseFromHomography(homographyFromCorners(fr.corners), w, h, f);
    if (p) asp.push(p.aspect);
  }
  asp.sort((a, b) => a - b);
  const a = asp[asp.length >> 1];

  const smooth = Array.from({ length: 8 }, () => new OneEuro(1.5, 0.3)); // as main.ts does for display
  let tracker: PoseTracker | null = null;
  const seqs: { c: number[]; pts: number[][] }[][] = [];
  let cur: { c: number[]; pts: number[][] }[] = [];
  let flips = 0, frames = 0;
  let prevN: number[] | null = null;
  const reproj: number[] = [];
  const cut = () => {
    if (cur.length) seqs.push(cur);
    cur = [];
    smooth.forEach((s) => s.reset());
    tracker = null;
  };
  for (const fr of log) {
    if (fr.state !== 'tracking' || !fr.corners || fr.event) {
      cut();
      prevN = null;
      continue;
    }
    const c = fr.corners.map((v, k) => smooth[k].filter(v, fr.t));
    const H = homographyFromCorners(c);
    let M: number[] | null = null;
    if (method === 'decompose') M = poseFromHomography(H, w, h, f)?.matrix ?? null;
    else {
      if (!tracker) {
        tracker = new PoseTracker();
        Object.assign(tracker.params, opts.params ?? {});
      }
      M = tracker.update(c, a, w, h, f, H)?.matrix ?? null;
    }
    if (!M) {
      cut();
      continue;
    }
    const m = M;
    // card normal in camera space; a jump of > 25° between consecutive frames counts as a flip
    const nl = Math.hypot(m[8], m[9], m[10]);
    const n = [m[8] / nl, m[9] / nl, m[10] / nl];
    if (prevN && Math.acos(Math.min(1, n[0] * prevN[0] + n[1] * prevN[1] + n[2] * prevN[2])) > (25 * Math.PI) / 180) flips++;
    prevN = n;
    frames++;
    const proj = (p: number[]) => {
      const X = m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12];
      const Y = m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13];
      const Z = m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14];
      return [cx + (f * X) / -Z, cy - (f * Y) / -Z];
    };
    const model = [[-a / 2, 0.5, 0], [a / 2, 0.5, 0], [a / 2, -0.5, 0], [-a / 2, -0.5, 0]];
    reproj.push(Math.max(...model.map((p, k) => { const q = proj(p); return Math.hypot(q[0] - c[2 * k], q[1] - c[2 * k + 1]); })));
    // bridge front edge, cabin roof, a winch
    cur.push({ c, pts: [proj([0, -0.48, 0.96]), proj([0, -0.3, 0.45]), proj([a / 2 - 0.03, 0.56, 0.03])] });
  }
  cut();
  const q = (xs: number[]) => {
    xs.sort((x, y) => x - y);
    return [xs[xs.length >> 1], xs[Math.floor(xs.length * 0.95)], xs[xs.length - 1]].map((x) => +x.toFixed(1));
  };
  const acc = (get: (s: { c: number[]; pts: number[][] }) => number[]) => {
    const out: number[] = [];
    for (const s of seqs)
      for (let k = 2; k < s.length; k++) {
        const A = get(s[k - 2]), B = get(s[k - 1]), C = get(s[k]);
        out.push(Math.hypot(C[0] - 2 * B[0] + A[0], C[1] - 2 * B[1] + A[1]));
      }
    return q(out);
  };
  return {
    corner: acc((s) => [s.c[0], s.c[1]]),
    bridgeFront: acc((s) => s.pts[0]),
    roof: acc((s) => s.pts[1]),
    winch: acc((s) => s.pts[2]),
    cornerError: q(reproj),
    flips: [flips, frames],
  };
}

/** Jitter (median, p95, max px) of the current decomposition vs the PoseTracker, as a table. */
export function comparePoses(log: Frame[], w: number, h: number, focalFrac = 0.85, params: Partial<PoseParams> = {}) {
  const fmt = (r: ReturnType<typeof evalPose>) =>
    Object.entries(r).map(([k, v]) => `${k} ${v.join('/')}`).join(' | ');
  return {
    decompose: fmt(evalPose(log, w, h, 'decompose', { focalFrac })),
    tracker: fmt(evalPose(log, w, h, 'tracker', { focalFrac, params })),
  };
}
