/**
 * Hand-drawn markers: simple enough to draw with a marker pen in half a minute.
 *
 *   ┏━━━━━━━━━━━┓   a square outline, drawn thick (about an eighth of the side)
 *   ┃██         ┃   one inner corner filled in: which way the marker is turned
 *   ┃█          ┃   0–4 dots in the middle: which marker it is
 *   ┃      • •  ┃      0 dots = the MAIN marker: the world's origin, and its size sets the world's scale
 *   ┗━━━━━━━━━━━┛      1–4 dots = helpers: they keep the tracking going when the main one is out of view
 *
 * Nothing about it has to be exact. The sides need to be fairly straight (a ruler helps), the paper round
 * it white. Each marker's real shape and size are learned while looking at it (tableMap.ts, shapeLearner.ts).
 *
 * Reading a marker (`readDrawn`): the outline's corners give a homography from the unit square; the inside
 * is sampled on a 24 × 24 grid and split into dark and light halfway between the paper and the ink. Then:
 * the outline must be dark all round, its stroke width is measured, exactly one inner corner must be
 * filled, and the dots are counted as separate dark blobs.
 *
 * Marker coordinates (u, v) run over the outline's outer edge from (0, 0) at the filled corner ("top-left")
 * to (1, 1), clockwise on screen: corners TL (0,0), TR (1,0), BR (1,1), BL (0,1).
 */
import type { Gray } from '../image';
import { bilinear } from '../image';
import { homographyFromCorners } from '../geometry';

export const MAIN_ID = 0;
/** Helpers are 1..MAX_ID dots. */
export const MAX_ID = 4;
/** The nominal design, as shares of the side (the drawing guide and the synthetic table use it). */
export const DESIGN = { stroke: 0.12, blob: 0.22, dot: 0.11 };
/** How far from the filled corner along the inner edges the fill may reach (inner edges are not sampled there). */
export const BLOB_REACH = 0.42;

/** Where the dots go in the design (u, v centres): away from the filled corner. */
export function dotLayout(n: number): [number, number][] {
  switch (n) {
    case 1:
      return [[0.6, 0.6]];
    case 2:
      return [[0.42, 0.66], [0.7, 0.66]];
    case 3:
      return [[0.66, 0.38], [0.4, 0.68], [0.7, 0.68]];
    case 4:
      return [[0.45, 0.45], [0.7, 0.45], [0.45, 0.7], [0.7, 0.7]];
    default:
      return [];
  }
}

export interface DrawnRead {
  id: number;
  /** Screen corner (of the 4 given) that is the marker's filled corner. */
  turn: number;
  /** Paper minus ink, grey levels. */
  contrast: number;
  /** Stroke width as a share of the side. */
  stroke: number;
  /** How clearly the one corner is filled and the others are not (0..1). */
  corner: number;
}

export type ReadFail = 'outside' | 'contrast' | 'outline' | 'stroke' | 'corner' | 'dots';

const N = 24;

/**
 * Reads the marker inside `corners` (4 points, clockwise on screen). Returns the reading, or why it
 * failed. `minContrast`: least paper − ink, grey levels.
 */
export function readDrawn(g: Gray, corners: ArrayLike<number>, minContrast: number, grid = new Float32Array(N * N), minDotPx = 2.4): DrawnRead | ReadFail {
  // the dots must be big enough on screen to be told apart (seen edge-on, two merge into one, or vanish)
  let minSide = Infinity;
  for (let k = 0; k < 4; k++) minSide = Math.min(minSide, Math.hypot(corners[2 * ((k + 1) % 4)] - corners[2 * k], corners[2 * ((k + 1) % 4) + 1] - corners[2 * k + 1]));
  if (minSide * DESIGN.dot < minDotPx) return 'dots';
  const H = homographyFromCorners(corners);
  const at = (u: number, v: number) => {
    const w = H[6] * u + H[7] * v + H[8];
    return bilinear(g, (H[0] * u + H[1] * v + H[2]) / w, (H[3] * u + H[4] * v + H[5]) / w);
  };
  for (let r = 0; r < N; r++)
    for (let c = 0; c < N; c++) {
      const v = at((c + 0.5) / N, (r + 0.5) / N);
      if (v < 0) return 'outside';
      grid[r * N + c] = v;
    }
  // paper: just outside the outline (the brighter half, in case the paper ends close by)
  const paper: number[] = [];
  for (let i = 0; i < 12; i++) {
    const t = (i + 0.5) / 12, e = -0.07, f = 1.07;
    for (const v of [at(t, e), at(t, f), at(e, t), at(f, t)]) if (v >= 0) paper.push(v);
  }
  if (paper.length < 16) return 'outside';
  paper.sort((a, b) => b - a);
  const wv = paper.slice(0, paper.length >> 1).reduce((a, b) => a + b, 0) / (paper.length >> 1);
  // ink: the outermost ring of cells (the stroke is always at least that thick)
  const ink: number[] = [];
  for (let i = 1; i < N - 1; i++) ink.push(grid[i], grid[(N - 1) * N + i], grid[i * N], grid[i * N + N - 1]);
  ink.sort((a, b) => a - b);
  const bv = ink[ink.length >> 1];
  const contrast = wv - bv;
  if (contrast < minContrast) return 'contrast';
  const thr = (wv + bv) / 2;
  const dark = new Uint8Array(N * N);
  for (let i = 0; i < N * N; i++) dark[i] = grid[i] < thr ? 1 : 0;

  // the outline: dark all round, and how thick (median run of dark cells inwards, per side)
  const runs: number[][] = [[], [], [], []];
  let outer = 0;
  for (let i = 2; i < N - 2; i++) {
    const lines = [
      (k: number) => k * N + i, // top: down from row 0
      (k: number) => i * N + (N - 1 - k), // right: leftwards
      (k: number) => (N - 1 - k) * N + i, // bottom: upwards
      (k: number) => i * N + k, // left: rightwards
    ];
    for (let s = 0; s < 4; s++) {
      const cell = lines[s];
      outer += dark[cell(0)];
      let k = 0;
      while (k < N / 2 && dark[cell(k)]) k++;
      runs[s].push(k);
    }
  }
  if (outer < 0.85 * 4 * (N - 4)) return 'outline';
  const med = (a: number[]) => a.sort((x, y) => x - y)[a.length >> 1];
  const sideRuns = runs.map(med);
  const strokeCells = (sideRuns[0] + sideRuns[1] + sideRuns[2] + sideRuns[3]) / 4;
  const stroke = strokeCells / N;
  if (strokeCells < 1 || stroke > 0.3) return 'stroke';
  // inside the outline
  const ins = Math.round(strokeCells) + 1;
  if (N - 2 * ins < 8) return 'stroke';
  // the filled corner: the patch just inside each inner corner
  const bs = Math.max(2, Math.round(0.16 * N));
  const fill = [0, 0, 0, 0];
  for (let k = 0; k < 4; k++) {
    const r0 = k === 0 || k === 1 ? ins : N - ins - bs, c0 = k === 0 || k === 3 ? ins : N - ins - bs;
    let d = 0;
    for (let r = r0; r < r0 + bs; r++) for (let c = c0; c < c0 + bs; c++) d += dark[r * N + c];
    fill[k] = d / (bs * bs);
  }
  const order = [0, 1, 2, 3].sort((a, b) => fill[b] - fill[a]);
  const turn = order[0];
  if (fill[turn] < 0.55 || fill[order[1]] > 0.3) return 'corner';
  const corner = Math.min(1, (fill[turn] - fill[order[1]]) / 0.7);
  // the dots: dark blobs inside that touch neither the outline nor the filled corner's blob
  const pr0 = turn === 0 || turn === 1 ? ins : N - ins - bs, pc0 = turn === 0 || turn === 3 ? ins : N - ins - bs;
  const inPatch = (r: number, c: number) => r >= pr0 - 1 && r < pr0 + bs + 1 && c >= pc0 - 1 && c < pc0 + bs + 1;
  const lab = new Int16Array(N * N);
  let id = 0, darkInside = 0;
  const stack: number[] = [];
  for (let r = ins; r < N - ins; r++)
    for (let c = ins; c < N - ins; c++) {
      const i0 = r * N + c;
      if (!dark[i0] || lab[i0]) continue;
      // flood the blob (4-connected), within the inside
      let area = 0, touches = false;
      stack.push(i0);
      lab[i0] = 1;
      while (stack.length) {
        const i = stack.pop()!;
        area++;
        const rr = (i / N) | 0, cc = i % N;
        if (rr <= ins || cc <= ins || rr >= N - ins - 1 || cc >= N - ins - 1 || inPatch(rr, cc)) touches = true;
        for (const j of [i - N, i + N, i - 1, i + 1]) {
          const jr = (j / N) | 0, jc = j % N;
          if (jr < ins || jc < ins || jr >= N - ins || jc >= N - ins || Math.abs(jc - cc) > 1) continue;
          if (dark[j] && !lab[j]) (lab[j] = 1), stack.push(j);
        }
      }
      if (touches) continue; // the filled corner (it joins the outline), or a smudge on it
      darkInside += area;
      if (area < 2) continue; // a speck
      if (area > 0.08 * N * N) return 'dots'; // something big inside: not one of ours
      id++;
    }
  if (id > MAX_ID) return 'dots';
  if (darkInside > 0.25 * (N - 2 * ins) ** 2) return 'dots';
  // dot counts are written from the filled corner's side: nothing to turn
  return { id, turn, contrast, stroke, corner };
}
