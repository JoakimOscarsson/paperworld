/**
 * Is there an arrow drawn inside the tracked rectangle, and does it point left or right?
 *
 * An arrow in the rectangle tells the 3D world which way to look: pointing left, the view is slid to the left
 * (the cabin by the right edge), pointing right the other way (World.setPan, arLayer.ts). It is read while
 * the world is still a paper-coloured flap, a vote a frame, like the card's aspect and distance.
 *
 * One frame:
 *  1. The rectangle's inside is read through the homography onto a small grid (GW × GH), leaving a margin
 *     for the drawn border itself.
 *  2. Ink: a cell darker than its neighbourhood (a box mean: lighting falls off across a sheet of paper) by
 *     a threshold from the photometric calibration (camcal.ts), so noise is not ink on a noisy camera and
 *     a faint line still is on a flat one. Lone cells are dropped.
 *  3. The biggest connected blot of ink must be most of it, long enough, and long and thin: its principal
 *     axis is the shaft. It must lie within 30° of the rectangle's horizontal; an arrow pointing up or down
 *     or askew says nothing.
 *  4. The head: the ink spreads away from the axis at the end that has the two barbs. The spread across the
 *     axis in the last quarter of its length against the first: the bigger one is the head, if it is clearly
 *     bigger (a plain line has no head and says nothing) and the ink's centre of mass does not say otherwise.
 *
 * Cheap (a few thousand samples) and it only runs while a card is being taken in.
 */
import { homographyFromCorners } from './geometry';
import { bilinear, type Gray } from './image';

const GW = 72, GH = 48;
/** Share of the rectangle left out on every side: the drawn line, and what leans over it. */
const MARGIN = 0.1;
/** Half-size of the neighbourhood a cell is compared with (cells). */
const BOX = 9;
/** The least an arrow's shaft spans, as a share of the rectangle's width. */
const MIN_LENGTH = 0.14;
/** How much longer than wide the ink must be (ratio of standard deviations along and across its axis). */
const MIN_ELONGATION = 2.2;
/** How much more the head end spreads across the axis than the tail end. */
const MIN_HEAD_RATIO = 1.45;

export interface ArrowReading {
  /** -1: an arrow pointing left; 1: pointing right; 0: none, or nothing clear */
  dir: -1 | 0 | 1;
  /** why (dev readout) */
  note: string;
}

const NONE = (note: string): ArrowReading => ({ dir: 0, note });

export class ArrowDetector {
  private v = new Float32Array(GW * GH);
  private sum = new Float64Array((GW + 1) * (GH + 1));
  private ink = new Uint8Array(GW * GH);
  private label = new Int32Array(GW * GH);
  private stack = new Int32Array(GW * GH);
  private H = new Float64Array(9);

  /**
   * `corners`: the rectangle in `g`'s pixels (TL, TR, BR, BL as first acquired, flat x, y); `offset` the
   * calibrated ink threshold (PhotoParams.offset) and `spread` the camera's contrast (grey levels between
   * its darkest and brightest). Returns null if the rectangle is not all in the picture.
   */
  read(g: Gray, corners: ArrayLike<number>, offset: number, spread: number): ArrowReading | null {
    const { v, sum, ink, label, stack } = this;
    const H = homographyFromCorners(corners, this.H);
    // 1. the inside, onto the grid
    for (let j = 0; j < GH; j++) {
      const tv = MARGIN + ((j + 0.5) / GH) * (1 - 2 * MARGIN);
      for (let i = 0; i < GW; i++) {
        const tu = MARGIN + ((i + 0.5) / GW) * (1 - 2 * MARGIN);
        const w = H[6] * tu + H[7] * tv + H[8];
        const s = bilinear(g, (H[0] * tu + H[1] * tv + H[2]) / w, (H[3] * tu + H[4] * tv + H[5]) / w);
        if (s < 0) return null;
        v[j * GW + i] = s;
      }
    }
    // 2. ink: darker than the neighbourhood (summed-area table for the box means)
    const SW = GW + 1;
    for (let j = 0; j < GH; j++) {
      let row = 0;
      for (let i = 0; i < GW; i++) {
        row += v[j * GW + i];
        sum[(j + 1) * SW + i + 1] = sum[j * SW + i + 1] + row;
      }
    }
    const thr = offset + 0.05 * spread;
    let n = 0;
    for (let j = 0; j < GH; j++) {
      const j0 = Math.max(0, j - BOX), j1 = Math.min(GH, j + BOX + 1);
      for (let i = 0; i < GW; i++) {
        const i0 = Math.max(0, i - BOX), i1 = Math.min(GW, i + BOX + 1);
        const mean = (sum[j1 * SW + i1] - sum[j0 * SW + i1] - sum[j1 * SW + i0] + sum[j0 * SW + i0]) / ((j1 - j0) * (i1 - i0));
        const k = j * GW + i;
        ink[k] = v[k] < mean - thr ? 1 : 0;
        n += ink[k];
      }
    }
    if (n < 12) return NONE('no ink');
    if (n > 0.2 * GW * GH) return NONE('too much ink');
    // 3. the biggest blot (8-connected)
    label.fill(0);
    let best = 0, bestN = 0, blots = 0;
    for (let k0 = 0; k0 < GW * GH; k0++) {
      if (!ink[k0] || label[k0]) continue;
      const id = ++blots;
      let top = 0, count = 0;
      stack[top++] = k0;
      label[k0] = id;
      while (top) {
        const k = stack[--top], i = k % GW, j = (k - i) / GW;
        count++;
        for (let dj = -1; dj <= 1; dj++)
          for (let di = -1; di <= 1; di++) {
            const ii = i + di, jj = j + dj;
            if (ii < 0 || jj < 0 || ii >= GW || jj >= GH) continue;
            const q = jj * GW + ii;
            if (ink[q] && !label[q]) (label[q] = id), (stack[top++] = q);
          }
      }
      if (count > bestN) (bestN = count), (best = id);
    }
    if (bestN < 12) return NONE('specks');
    if (bestN < 0.7 * n) return NONE('scattered ink');
    // its shape, in the rectangle's own proportions (x across in units of its height)
    const c = corners;
    const aspect =
      (Math.hypot(c[2] - c[0], c[3] - c[1]) + Math.hypot(c[4] - c[6], c[5] - c[7])) / Math.max(1e-6, Math.hypot(c[6] - c[0], c[7] - c[1]) + Math.hypot(c[4] - c[2], c[5] - c[3]));
    const sx = (aspect * (1 - 2 * MARGIN)) / GW, sy = (1 - 2 * MARGIN) / GH;
    let mx = 0, my = 0;
    for (let k = 0; k < GW * GH; k++) if (label[k] === best) (mx += (k % GW) * sx), (my += Math.floor(k / GW) * sy);
    mx /= bestN;
    my /= bestN;
    let cxx = 0, cxy = 0, cyy = 0;
    for (let k = 0; k < GW * GH; k++) {
      if (label[k] !== best) continue;
      const dx = (k % GW) * sx - mx, dy = Math.floor(k / GW) * sy - my;
      cxx += dx * dx;
      cxy += dx * dy;
      cyy += dy * dy;
    }
    // principal axis (ax, ay), pointing towards +x
    const th = 0.5 * Math.atan2(2 * cxy, cxx - cyy);
    const ax = Math.cos(th), ay = Math.sin(th);
    const along = Math.sqrt(Math.max(0, cxx * ax * ax + 2 * cxy * ax * ay + cyy * ay * ay) / bestN);
    const across = Math.sqrt(Math.max(0, cxx * ay * ay - 2 * cxy * ax * ay + cyy * ax * ax) / bestN);
    if (along < MIN_ELONGATION * Math.max(across, 0.5 * sy)) return NONE('not a line');
    if (Math.abs(ay) > 0.5) return NONE('not level');
    // 4. its two ends
    let t0 = Infinity, t1 = -Infinity;
    for (let k = 0; k < GW * GH; k++) {
      if (label[k] !== best) continue;
      const t = ((k % GW) * sx - mx) * ax + (Math.floor(k / GW) * sy - my) * ay;
      if (t < t0) t0 = t;
      if (t > t1) t1 = t;
    }
    const len = t1 - t0;
    if (len < MIN_LENGTH * aspect) return NONE('too short');
    let s0 = 0, n0 = 0, s1 = 0, n1 = 0;
    for (let k = 0; k < GW * GH; k++) {
      if (label[k] !== best) continue;
      const dx = (k % GW) * sx - mx, dy = Math.floor(k / GW) * sy - my;
      const t = (dx * ax + dy * ay - t0) / len, s = Math.abs(-dx * ay + dy * ax);
      if (t < 0.28) (s0 += s), n0++;
      else if (t > 0.72) (s1 += s), n1++;
    }
    if (!n0 || !n1) return NONE('no ends');
    // (a cell's own size is spread too: without it a hairline's ends would compare as 0 to 0)
    const e0 = s0 / n0 + 0.5 * sy, e1 = s1 / n1 + 0.5 * sy;
    const ratio = e1 > e0 ? e1 / e0 : e0 / e1;
    if (ratio < MIN_HEAD_RATIO) return NONE('no head');
    const dir = e1 > e0 ? 1 : -1;
    // the barbs add ink at their end: the centre of mass lies on that side of the shaft's middle, or near it
    const mid = -(t0 + t1) / 2 / len;
    if (mid * dir < -0.04) return NONE('ends disagree');
    return { dir, note: `head ×${ratio.toFixed(1)}` };
  }
}
