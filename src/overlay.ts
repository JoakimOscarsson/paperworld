import type { TrackerOutput } from './tracker';
import { N_INK, PAPER_SAMPLES, type EdgeTracker } from './edgeTracker';

const STATE_COLOR: Record<string, string> = { tracking: '#3ddc84', coasting: '#ffb020', searching: '#9aa0a6' };

export function drawTracking(
  ctx: CanvasRenderingContext2D,
  out: TrackerOutput,
  disp: Float64Array | null,
  sx: number,
  sy: number,
  debug: boolean,
  edges: EdgeTracker,
): void {
  if (debug && out.state !== 'tracking') {
    ctx.save();
    ctx.setLineDash([6, 4]);
    ctx.lineWidth = 1.5;
    out.candidates.forEach((cand, i) => {
      ctx.strokeStyle = cand.strict ? 'rgba(255,255,255,0.9)' : 'rgba(255,255,255,0.45)';
      ctx.beginPath();
      for (let k = 0; k < 4; k++) ctx.lineTo(cand.corners[2 * k] * sx, cand.corners[2 * k + 1] * sy);
      ctx.closePath();
      ctx.stroke();
      if (i > 6) return;
    });
    ctx.restore();
  }

  if (debug && out.state !== 'searching') {
    // edge samples: model point → matched ridge. green = inlier, red = rejected, grey dot = no match
    ctx.save();
    // learned paper border (model prediction for this frame)
    ctx.strokeStyle = 'rgba(80,200,255,0.6)';
    ctx.lineWidth = 1.5;
    ctx.setLineDash([4, 4]);
    for (let e = 0; e < 4; e++) {
      if (!edges.usePaper || !edges.paper.known[e]) continue;
      ctx.beginPath();
      for (let k = 0; k < PAPER_SAMPLES; k++) ctx.lineTo(edges.px[N_INK + e * PAPER_SAMPLES + k] * sx, edges.py[N_INK + e * PAPER_SAMPLES + k] * sy);
      ctx.stroke();
    }
    ctx.setLineDash([]);
    ctx.lineWidth = 1;
    for (let i = 0; i < edges.px.length; i++) {
      if (i >= N_INK && (!edges.usePaper || !edges.paper.known[edges.edgeOf[i]])) continue;
      const x = edges.px[i] * sx, y = edges.py[i] * sy;
      if (!edges.valid[i]) {
        ctx.fillStyle = 'rgba(160,160,160,0.8)';
        ctx.fillRect(x - 1, y - 1, 2, 2);
        continue;
      }
      // paper-border samples: cyan inliers
      ctx.strokeStyle = edges.wt[i] > 0 ? (i >= N_INK ? 'rgba(80,200,255,0.95)' : 'rgba(61,220,132,0.95)') : 'rgba(255,70,70,0.95)';
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(edges.mx[i] * sx, edges.my[i] * sy);
      ctx.stroke();
      ctx.fillStyle = ctx.strokeStyle;
      ctx.fillRect(edges.mx[i] * sx - 1.5, edges.my[i] * sy - 1.5, 3, 3);
    }
    ctx.restore();
  }

  if (!disp) return;
  const col = STATE_COLOR[out.state];
  ctx.save();
  ctx.strokeStyle = col;
  ctx.lineWidth = 3;
  if (out.state === 'coasting') ctx.setLineDash([10, 6]);
  ctx.beginPath();
  for (let k = 0; k < 4; k++) ctx.lineTo(disp[2 * k], disp[2 * k + 1]);
  ctx.closePath();
  ctx.stroke();
  ctx.setLineDash([]);
  for (let k = 0; k < 4; k++) {
    ctx.fillStyle = k === 0 ? '#f72585' : col;
    ctx.beginPath();
    ctx.arc(disp[2 * k], disp[2 * k + 1], k === 0 ? 7 : 5, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

/** Draw a GT quad (synthetic scene only). */
export function drawGroundTruth(ctx: CanvasRenderingContext2D, gt: Float64Array): void {
  ctx.save();
  ctx.strokeStyle = 'rgba(255,0,255,0.7)';
  ctx.lineWidth = 1;
  ctx.setLineDash([2, 3]);
  ctx.beginPath();
  for (let k = 0; k < 4; k++) ctx.lineTo(gt[2 * k], gt[2 * k + 1]);
  ctx.closePath();
  ctx.stroke();
  ctx.restore();
}
