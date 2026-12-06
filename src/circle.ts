/**
 * Is there a filled circle drawn inside the tracked rectangle, and where across it?
 *
 * A filled (inked-in) circle in the rectangle tells the 3D world where the cabin goes across the slab: the
 * circle on the left, the cabin on the left and the land to its right in view; on the right, the land to
 * its left (the bluff's side). Only its horizontal place counts (World.setPan, arLayer.ts). It is read while
 * the world is still a paper-coloured flap, a reading a frame, like the card's aspect and distance.
 *
 * One frame:
 *  1. The rectangle's inside is read through the homography onto a small grid (GW × GH), leaving a margin
 *     for the drawn border itself.
 *  2. Ink: the paper's level is the grid's upper-middle grey, the ink's its darkest few cells. They must be
 *     far enough apart for the camera (the photometric calibration's threshold and contrast, camcal.ts:
 *     noise is not ink on a noisy camera); a cell nearer the ink's level than the paper's is ink. (Against
 *     one paper level for the whole grid, not against its neighbourhood: the middle of a filled circle is
 *     not darker than what is around it.)
 *  3. Ink touching the grid's rim is left out (the border line reaching in, a finger over the edge); of
 *     the rest, the biggest connected blot must be most of the ink, and neither tiny nor huge.
 *  4. A filled circle is compact, round and solid. Round: the blot's spread is about the same along both
 *     of its principal axes. Solid: a disc's area is 4π × the product of those spreads (its standard
 *     deviations), a ring's or a scribble's far less; and it fills π/4 of its bounding box. The worst of
 *     these scores is the reading's confidence.
 *
 * Cheap (a few thousand samples) and it only runs while a card is being taken in.
 */
import { homographyFromCorners } from './geometry';
import { bilinear, type Gray } from './image';

const GW = 72, GH = 48;
/**
 * Share of the rectangle left out on every side: the drawn line (~2 % of the width) and a little for the
 * corners' fit. (It was 10 %: a circle drawn a little in from a side was cut by it and thrown away.)
 */
const MARGIN = 0.04;
/** The circle's diameter, as a share of the rectangle's height: least and most. */
const MIN_DIAMETER = 0.07, MAX_DIAMETER = 0.6;
/** A reading counts from this confidence. */
export const CIRCLE_CONFIDENT = 0.5;

export interface CircleReading {
  /** whether a filled circle was found with enough confidence */
  found: boolean;
  /** where its centre is across the rectangle, 0 (the left edge) .. 1 (the right edge); 0.5 if none */
  at: number;
  /** 0..1: how round and solid the blot is (0 if there is none to judge) */
  confidence: number;
  /** why (dev readout) */
  note: string;
}

const none = (note: string, confidence = 0, at = 0.5): CircleReading => ({ found: false, at, confidence, note });
/** 1 inside lo..hi, falling to 0 at lo0 and hi0. */
const band = (v: number, lo0: number, lo: number, hi: number, hi0: number) => Math.min(1, Math.max(0, Math.min((v - lo0) / (lo - lo0), (hi0 - v) / (hi0 - hi))));

export class CircleDetector {
  private v = new Float32Array(GW * GH);
  private hist = new Uint32Array(256);
  private ink = new Uint8Array(GW * GH);
  private label = new Int32Array(GW * GH);
  private stack = new Int32Array(GW * GH);
  private H = new Float64Array(9);

  /**
   * `corners`: the rectangle in `g`'s pixels (TL, TR, BR, BL as first acquired, flat x, y); `offset` the
   * calibrated ink threshold (PhotoParams.offset) and `spread` the camera's contrast (grey levels between
   * its darkest and brightest); `aspect` the rectangle's true width / height (from the pose: its outline in
   * the picture is skewed by the viewing angle, and a circle seen in the wrong proportions is not round).
   * Returns null if the rectangle is not all in the picture.
   */
  read(g: Gray, corners: ArrayLike<number>, offset: number, spread: number, aspect: number): CircleReading | null {
    const { v, hist, ink, label, stack } = this;
    const H = homographyFromCorners(corners, this.H);
    // 1. the inside, onto the grid
    hist.fill(0);
    for (let j = 0; j < GH; j++) {
      const tv = MARGIN + ((j + 0.5) / GH) * (1 - 2 * MARGIN);
      for (let i = 0; i < GW; i++) {
        const tu = MARGIN + ((i + 0.5) / GW) * (1 - 2 * MARGIN);
        const w = H[6] * tu + H[7] * tv + H[8];
        const s = bilinear(g, (H[0] * tu + H[1] * tv + H[2]) / w, (H[3] * tu + H[4] * tv + H[5]) / w);
        if (s < 0) return null;
        v[j * GW + i] = s;
        hist[Math.min(255, Math.round(s))]++;
      }
    }
    // 2. ink: nearer the darkest cells' level than the paper's
    const N = GW * GH;
    let paper = 255, dark = 0;
    for (let k = 255, acc = 0; k >= 0; k--) if ((acc += hist[k]) >= 0.35 * N) { paper = k; break; }
    for (let k = 0, acc = 0; k < 256; k++) if ((acc += hist[k]) >= 6) { dark = k; break; }
    if (paper - dark < 2.5 * (offset + 0.05 * spread)) return none('no ink');
    const thr = (paper + dark) / 2;
    let n = 0;
    for (let k = 0; k < N; k++) n += ink[k] = v[k] < thr ? 1 : 0;
    if (n < 10) return none('no ink');
    // 3. the biggest blot (4-connected: a scribble's loops stay apart from what they only touch at a corner)
    label.fill(0);
    let best = 0, bestN = 0, blots = 0, rimInk = 0;
    for (let k0 = 0; k0 < N; k0++) {
      if (!ink[k0] || label[k0]) continue;
      const id = ++blots;
      let top = 0, count = 0, onRim = false;
      stack[top++] = k0;
      label[k0] = id;
      while (top) {
        const k = stack[--top], i = k % GW, j = (k - i) / GW;
        count++;
        if (i === 0 || j === 0 || i === GW - 1 || j === GH - 1) onRim = true;
        if (i > 0 && ink[k - 1] && !label[k - 1]) (label[k - 1] = id), (stack[top++] = k - 1);
        if (i < GW - 1 && ink[k + 1] && !label[k + 1]) (label[k + 1] = id), (stack[top++] = k + 1);
        if (j > 0 && ink[k - GW] && !label[k - GW]) (label[k - GW] = id), (stack[top++] = k - GW);
        if (j < GH - 1 && ink[k + GW] && !label[k + GW]) (label[k + GW] = id), (stack[top++] = k + GW);
      }
      // ink touching the grid's rim is the border line (or a finger) reaching in: left out, not a drawing
      if (onRim) rimInk += count;
      else if (count > bestN) (bestN = count), (best = id);
    }
    n -= rimInk;
    if (bestN < 10) return none(rimInk ? 'over the edge' : 'specks');
    // its shape, in the rectangle's own proportions (x across in units of its height)
    const sx = (aspect * (1 - 2 * MARGIN)) / GW, sy = (1 - 2 * MARGIN) / GH;
    let mi = 0, mj = 0, i0 = GW, i1 = -1, j0 = GH, j1 = -1;
    for (let k = 0; k < N; k++) {
      if (label[k] !== best) continue;
      const i = k % GW, j = (k - i) / GW;
      mi += i;
      mj += j;
      if (i < i0) i0 = i;
      if (i > i1) i1 = i;
      if (j < j0) j0 = j;
      if (j > j1) j1 = j;
    }
    mi /= bestN;
    mj /= bestN;
    const at = MARGIN + ((mi + 0.5) / GW) * (1 - 2 * MARGIN);
    if (bestN < 0.65 * n) return none('scattered ink', 0, at);
    let cxx = 0, cxy = 0, cyy = 0;
    for (let k = 0; k < N; k++) {
      if (label[k] !== best) continue;
      const i = k % GW, dx = (i - mi) * sx, dy = ((k - i) / GW - mj) * sy;
      cxx += dx * dx;
      cxy += dx * dy;
      cyy += dy * dy;
    }
    // (a cell is not a point: its own extent, 1/12 of its side squared, belongs to the spread)
    cxx = cxx / bestN + (sx * sx) / 12;
    cyy = cyy / bestN + (sy * sy) / 12;
    cxy /= bestN;
    const tr = cxx + cyy, det = Math.max(1e-12, cxx * cyy - cxy * cxy);
    const root = Math.sqrt(Math.max(0, (tr * tr) / 4 - det));
    const s1 = Math.sqrt(tr / 2 + root), s2 = Math.sqrt(Math.max(1e-12, tr / 2 - root));
    const area = bestN * sx * sy;
    const diameter = 2 * Math.sqrt(area / Math.PI);
    if (diameter < MIN_DIAMETER) return none('too small', 0, at);
    if (diameter > MAX_DIAMETER) return none('too big', 0, at);
    // 4. round, solid, filling its box as a disc does
    const round = band(s1 / s2, 0.9, 1, 1.22, 1.6);
    const solid = band(area / (4 * Math.PI * s1 * s2), 0.55, 0.85, 1.1, 1.3);
    const fill = band(bestN / ((i1 - i0 + 1) * (j1 - j0 + 1)), 0.5, 0.68, 0.9, 1);
    const confidence = Math.min(round, solid, fill);
    const note = confidence === round ? 'not round' : confidence === solid ? 'not solid' : 'not a disc';
    if (confidence < CIRCLE_CONFIDENT) return none(note, confidence, at);
    return { found: true, at, confidence, note: 'circle' };
  }
}
