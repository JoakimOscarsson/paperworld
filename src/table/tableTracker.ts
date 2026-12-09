/**
 * One camera frame → the camera's pose over the table.
 *
 *  1. follow: each marker seen in the last frame is looked for near where it was (moved on by its speed),
 *     and each marker on the map that the last pose puts in view is looked for where the pose puts it
 *  2. find: a full search (markerDetect.ts) when nothing could be followed, and every few frames to pick
 *     up markers that came into view
 *  3. pose: the camera's pose is fitted to the corners of every marker on the map in view at once
 *     (poseSolve.ts), starting from the last pose and from the biggest marker's own outline
 *  4. map: markers in view are placed on the map, or their place refined; one that keeps missing where the
 *     map has it is forgotten and learned again (tableMap.ts)
 *  5. smooth: the pose the content is drawn with follows the fitted one closely when the view moves and
 *     settles out the last fraction of a pixel of jitter when it is still
 */
import type { Gray } from '../image';
import type { Profiler } from '../profiler';
import { MarkerDetector, type MarkerObs } from './markerDetect';
import { TableMap, UNIT_CORNERS, intersectTable } from './tableMap';
import { TableFocal } from './focal';
import { fitPose, fitPoseEdges, poseCandidatesFromMarker, angleBetween } from './poseSolve';
import { MAIN_ID } from './drawnMarker';
import { ShapeLearner } from './shapeLearner';
import { Appearance } from './appearance';
import { TextureTracker, type TextureFit } from './texture';
import { SceneEdges, emptySet, sampleSceneEdges, type SavedLine } from './sceneEdges';
import { lineCounts, sampleMapEdges } from './edgeModel';
import { apply, cameraCentre, expR, logR, mul, project, transpose, type Intrinsics, type Pose, type V3 } from './math';

export type TableState = 'searching' | 'tracking' | 'lost';

export interface SeenMarker extends MarkerObs {
  /** followed from the last frame, or found by a full search */
  how: 'followed' | 'found';
  /** on the map and used for the pose */
  placed: boolean;
  /** mean corner reprojection error under the fitted pose, px (NaN if not used) */
  residual: number;
}

interface EdgeFit {
  pose: Pose;
  /** the inlier points, px */
  image: number[];
  rms: number;
  points: number;
  markers: number;
}

export interface TableFrame {
  state: TableState;
  markers: SeenMarker[];
  /** The fitted pose (world → camera), or null. */
  pose: Pose | null;
  /** The smoothed pose to draw content with. */
  smooth: Pose | null;
  K: Intrinsics;
  /** RMS corner error of the fit, px. */
  rms: number;
  /** Markers used for the pose. */
  used: number;
  /** A full search ran this frame. */
  searched: boolean;
  /** Edge points of mapped markers the pose was fitted to (0: corners only). */
  edgePoints: number;
  /** Where those edge points were found, px: [u, v, …]. */
  edgeImage: number[];
  /** The pose was found again this frame from outlines too small to read (placed against the map). */
  /** The pose was found again from a marker the frame's edge cuts (`pickUp`). */
  pickedUp: boolean;
  relocated: boolean;
  /** Why there is no fitted pose this frame ('' when there is one; 'coasting' while coasting). */
  why: string;
  /** Nothing to fit this frame: the pose is carried on from the last frames' motion (at most ~140 ms). */
  coasting: boolean;
  /** Patches of the table's texture the pose was fitted to (0: it came from the markers). */
  texture: number;
  /** Points on the table's other edges the pose was fitted to, with no marker in view (0: it came from the markers). */
  scene: number;
}

/** What the calibration walk saves (calibrationWalk.ts): the map's markers and their looks. */
export interface Calibration {
  v: 1;
  /** The main marker's drawn shape, world units. */
  main: V3[];
  helpers: { id: number; corners: V3[]; stroke: number }[];
  looks: { id: number; n: number; mean: number[] }[];
  /** The focal length it was learned with (share of the long side): helpers far off move with it. */
  f?: number;
  /** The main marker's stroke, share of its side. */
  mainStroke?: number;
  /** The table's other straight edges (sceneEdges.ts). */
  scene?: SavedLine[];
}

export interface TrackerParams {
  /** Full search every this many frames while markers are followed. */
  searchEvery: number;
  /** Smooth the drawn pose. */
  smooth: boolean;
  /** Smoothing: screen motion (px) at which the drawn pose follows almost at once. */
  smoothPx: number;
  /** Smoothing: least share of the way to the fitted pose per 30 fps frame. */
  smoothMin: number;
  /** Learn the focal length from the markers. */
  learnFocal: boolean;
  /** A fit with a worse RMS corner error than this (px) is not used. */
  maxRms: number;
  /** Refine the pose on the outlines of every mapped marker in view (edgeModel.ts). */
  /** When lost, find the pose again from a marker the frame's edge cuts (`pickUp`). */
  pickUp: boolean;
  /** Learn the table's other straight edges (paper sheets, its own edge) and fit to them too (sceneEdges.ts). */
  sceneEdges: boolean;
  edges: boolean;
}

interface Prev {
  corners: Float64Array;
  vel: Float64Array;
  t: number;
}

export class TableTracker {
  readonly detector = new MarkerDetector();
  readonly map = new TableMap();
  readonly focal = new TableFocal();
  /** Learns the main marker's drawn shape, and the focal length, from views of it. */
  readonly shape = new ShapeLearner();
  /** Each marker's learned look (calibration): recognises markers the dots cannot. */
  readonly appearance = new Appearance();
  /** The table's texture around the markers: carries tracking on with no marker in view. */
  readonly texture = new TextureTracker();
  /** Straight edges on the table that are not markers (paper sheets, the table's edge): sceneEdges.ts. */
  readonly scene = new SceneEdges();
  /** Also fit to the table's other edges while markers are in view (off: on these clips it adds suspect frames and gains nothing). */
  sceneInFit = false;

  constructor() {
    this.detector.appearance = this.appearance;
  }
  params: TrackerParams = { searchEvery: 6, smooth: true, smoothPx: 1, smoothMin: 0.5, learnFocal: true, maxRms: 4, edges: true, pickUp: true, sceneEdges: true };
  /** Fix the focal length (fraction of the long side), e.g. for the synthetic scene. */
  fixedFocal: number | null = null;
  private prev = new Map<number, Prev>();
  private pose: Pose | null = null;
  private poseT = -1e9;
  /** When the pose last came from the markers (the table's other edges carry it only so long). */
  private markerT = -1e9;
  private prevPose: { pose: Pose; t: number } | null = null;
  private smoothPose: Pose | null = null;
  private frameNo = 0;
  /** Why the map has not started: the main marker is in view but too small to settle its tilt. */
  startHint: 'closer' | null = null;
  private trackedSince = 0;
  private startVotes = 0;
  private startFrom = -1;
  /** The last frame's pose from a cut marker (`pickUp`), to be agreed with. */
  private pickPrev: { pose: Pose; t: number } | null = null;
  /** The last pick-up's verdict (debug): the marker, how well its look fitted, the best other, corners in view. */
  lastPick: { id: number; score: number; rival: number; corners: number; alike: number } | null = null;
  /** The map refinement's last outcomes: keyframes, RMS px, largest corner move (debug). */
  readonly refineLog: string[] = [];
  private lastT = 0;

  /**
   * Helpers whose place the map's refinement has settled from two views or more, a little apart (or that
   * came from a saved calibration): only these are saved, so a helper placed through one poor view is not.
   */
  readonly verified = new Set<number>();
  /** A saved calibration: put back into the map when the main marker starts it, and into the looks. */
  private saved: Calibration | null = null;

  reset(): void {
    this.prev.clear();
    this.map.reset();
    this.verified.clear();
    this.shape.reset();
    this.appearance.reset();
    if (this.saved) for (const l of this.saved.looks) this.appearance.restore(l.id, l.mean, l.n);
    this.texture.reset();
    this.scene.reset();
    if (this.saved?.scene) this.scene.restore(this.saved.scene);
    this.startVotes = 0;
    this.trackedSince = 0;
    this.pose = null;
    this.smoothPose = null;
  }

  intrinsics(w: number, h: number): Intrinsics {
    return { f: (this.fixedFocal ?? this.focal.frac) * Math.max(w, h), cx: w / 2, cy: h / 2 };
  }

  process(g: Gray, t: number, prof: Profiler): TableFrame {
    const K = this.intrinsics(g.w, g.h);
    const dtFrames = this.frameNo > 0 ? Math.max(0.25, Math.min(4, (t - this.lastT) / 33.3)) : 1;
    this.lastT = t;
    this.frameNo++;
    const seen: SeenMarker[] = [];
    const have = new Set<number>();

    // 1. follow
    prof.start('follow');
    const posePrev = this.pose && t - this.poseT < 400 ? this.pose : null;
    const tryFollow = (id: number, pred: Float64Array, search: number) => {
      const o = this.detector.follow(g, id, pred, search);
      if (o) {
        seen.push({ ...o, how: 'followed', placed: false, residual: NaN });
        have.add(id);
      }
    };
    for (const [id, p] of this.prev) {
      if (t - p.t > 120) continue;
      const pred = new Float64Array(8);
      let speed = 0;
      for (let k = 0; k < 8; k++) {
        pred[k] = p.corners[k] + p.vel[k] * dtFrames;
        speed = Math.max(speed, Math.abs(p.vel[k] * dtFrames));
      }
      const side = sideOf(p.corners);
      // at least 3 px (a faint, blurred side is found a little off), more the faster it moves, at most a fifth
      // of its side (further, and the search could reach another edge)
      tryFollow(id, pred, Math.min(Math.max(3, side / 5), 3 + 0.7 * speed));
    }
    if (posePrev) {
      const uv = [0, 0];
      const predPose = this.predict(t);
      for (const m of this.map.markers.values()) {
        if (!m.placed || have.has(m.id)) continue;
        const wc = this.map.corners(m.id);
        if (!wc) continue;
        const pred = new Float64Array(8);
        let ok = true;
        for (let k = 0; k < 4 && ok; k++) {
          const p = project(K, predPose, wc[k], uv);
          if (!p) ok = false;
          else (pred[2 * k] = p[0]), (pred[2 * k + 1] = p[1]);
        }
        if (ok) tryFollow(m.id, pred, Math.max(3, 0.6 * (sideOf(pred) / 6)));
      }
    }
    prof.end();

    // 2. find
    let searched = false;
    if (seen.length === 0 || this.frameNo % this.params.searchEvery === 0) {
      prof.start('search');
      searched = true;
      for (const o of this.detector.detect(g, seen.map((s) => s.corners))) {
        if (have.has(o.id)) continue;
        // known by its look alone: only where the motion so far expects that marker
        if (o.byLook && !this.whereExpected(o.id, o.corners, K, t, posePrev)) continue;
        // read as one marker right where the map has another (in any turn), and not where it has this one:
        // that other marker, misread (a dot lost to blur or glare)
        if (!o.byLook && this.misread(o, K, t, posePrev)) continue;
        seen.push({ ...o, how: 'found', placed: false, residual: NaN });
        have.add(o.id);
      }
      prof.end();
    }

    // remember for the next frame
    const next = new Map<number, Prev>();
    for (const s of seen) {
      const p = this.prev.get(s.id);
      const vel = new Float64Array(8);
      if (p && t - p.t < 120) {
        const steps = Math.max(0.25, (t - p.t) / 33.3);
        for (let k = 0; k < 8; k++) vel[k] = 0.7 * ((s.corners[k] - p.corners[k]) / steps) + 0.3 * p.vel[k];
      }
      next.set(s.id, { corners: s.corners, vel, t });
    }
    this.prev = next;


    // 3. pose
    prof.start('pose');
    const map = this.map;
    // the map starts from the main marker: it is the origin, and its size the unit
    // — but only once its tilt is clear: seen small, both tilts fit its outline about as well. With a saved
    // calibration it may start from any marker in it: the saved map says where each lies from the origin.
    const main = seen.find((s) => s.id === MAIN_ID);
    this.startHint = null;
    if (map.anchor === null) {
      const savedShape = (id: number) => (!this.saved ? null : id === MAIN_ID ? this.saved.main : this.saved.helpers.find((h) => h.id === id)?.corners ?? null);
      const from = main && !main.outlineOnly ? main : this.saved ? seen.filter((s) => !s.outlineOnly && !s.byLook && savedShape(s.id)).sort((a, b) => b.side - a.side)[0] : undefined;
      if (from) {
        // the same tilt fitting better for a third of a second (a smaller margin than while tracking: a
        // drawn marker is not square, so neither tilt fits it exactly)
        const shape = savedShape(from.id) ?? UNIT_CORNERS;
        // the votes are for one marker at a time
        if (this.startFrom !== from.id) (this.startVotes = 0), (this.startFrom = from.id);
        this.startVotes = this.tiltClear(K, from, shape, 0.75, true) ? this.startVotes + 1 : 0;
        if (this.startVotes >= 10) {
          map.start(MAIN_ID, this.saved?.mainStroke ?? (from.id === MAIN_ID ? from.stroke : 0.12));
          if (this.saved) {
            map.setShape(MAIN_ID, this.saved.main);
            for (const h of this.saved.helpers) map.restore(h.id, h.corners, h.stroke), this.verified.add(h.id);
          }
        } else this.startHint = 'closer';
      } else this.startVotes = 0;
    }
    const world: number[] = [], image: number[] = [];
    const used: SeenMarker[] = [];
    for (const s of seen) {
      const m = map.markers.get(s.id);
      if (!m?.placed) continue;
      const wc = map.corners(s.id)!;
      for (let k = 0; k < 4; k++) world.push(...wc[k]), image.push(s.corners[2 * k], s.corners[2 * k + 1]);
      used.push(s);
      s.placed = true;
    }
    // 3a. from the corners of the markers followed or found
    let fit: ReturnType<typeof fitPose> = null;
    /** the markers the corner fit is on (all placed in view, unless they would not fit together) */
    let fitOn = used;
    const alternatives: Pose[] = [];
    if (used.length) {
      const starts: { pose: Pose; prev: boolean }[] = [];
      if (posePrev) starts.push({ pose: this.predict(t), prev: true });
      const big = used.reduce((a, b) => (b.side > a.side ? b : a));
      let cands = poseCandidatesFromMarker(K, big.corners, map.corners(big.id)!);
      // one marker whose tilt its outline does not settle: the tilt nearer the last known pose, from the
      // last ten seconds (the phone does not get to the other side of the table that fast; a hand-drawn
      // marker's shape errors can make the wrong tilt fit its corners a little better)
      if (used.length === 1 && this.pose && t - this.poseT < 10000 && cands.length === 2 && !this.tiltClear(K, big, map.corners(big.id)!)) {
        const last = this.pose;
        cands = [angleBetween(cands[0], last) <= angleBetween(cands[1], last) ? cands[0] : cands[1]];
      }
      for (const p of cands) starts.push({ pose: p, prev: false });
      let best: { f: NonNullable<ReturnType<typeof fitPose>>; prev: boolean } | null = null;
      for (const s of starts) {
        const f = fitPose(K, world, image, s.pose, 10, 2);
        if (!f || cameraCentre(f.pose)[2] <= 0 || f.rms > this.params.maxRms) continue;
        alternatives.push(f.pose);
        if (!best) best = { f, prev: s.prev };
        // keep to the continued pose unless another is clearly better (two tilts can fit a lone marker)
        else if (best.prev ? f.rms < 0.7 * best.f.rms - 0.2 : f.rms < best.f.rms) best = { f, prev: s.prev };
      }
      if (best) fit = best.f;
      // markers that will not fit together: the map has one of them in the wrong place (placed through a
      // poor pose, at a grazing angle). Fit on the one most to be trusted (the main marker, then the most
      // weighted) alone; the others then miss, are judged and, if they keep missing, placed anew.
      if (!fit && used.length >= 2) {
        const rank = (s: SeenMarker) => (s.id === map.anchor ? 1e9 : (map.markers.get(s.id)?.weight ?? 0) * 100 + s.side);
        for (const s of used.slice().sort((a, b) => rank(b) - rank(a))) {
          const wc = map.corners(s.id)!;
          const w1: number[] = [], i1: number[] = [];
          for (let k = 0; k < 4; k++) w1.push(...wc[k]), i1.push(s.corners[2 * k], s.corners[2 * k + 1]);
          let cs = poseCandidatesFromMarker(K, s.corners, wc);
          // (the main marker by the looser test it started the map with: helpers the map has in the wrong
          // place, from a saved calibration, must not stop the start)
          if (cs.length === 2 && !this.tiltClear(K, s, wc, s.id === map.anchor ? 0.75 : 0.4) && !(posePrev && s.side >= 30)) continue;
          if (this.pose && t - this.poseT < 10000 && cs.length === 2 && !this.tiltClear(K, s, wc)) cs = [angleBetween(cs[0], this.pose) <= angleBetween(cs[1], this.pose) ? cs[0] : cs[1]];
          if (posePrev) cs = [this.predict(t), ...cs];
          for (const p of cs) {
            const f = fitPose(K, w1, i1, p, 10, 2);
            if (f && cameraCentre(f.pose)[2] > 0 && f.rms < 2 && (!fit || f.rms < fit.rms)) fit = f;
          }
          if (fit) {
            fitOn = [s];
            break;
          }
        }
      }
    }

    // 3b. from the edges of every marker on the map in view (edgeModel.ts): starting from the corner fit and
    // the other tilt it allowed, or, with no corners, from the pose the last frames predict. The start that
    // finds the most of the map's edges where it expects them wins: a wrong tilt or a wrong pose puts the
    // other markers' outlines where there are none.
    let edgeFit: EdgeFit | null = null;
    // the corner fit vouches for itself only with two markers or more, or one big enough to show its
    // tilt; otherwise each start has to find most of the map's edges it expects
    const trusted = !!fit && (fitOn.length >= 2 || fitOn.some((s) => s.side >= 30));
    if (map.placedCount && this.params.edges) {
      const starts: { pose: Pose; search: number; alone: boolean | number }[] = [];
      if (fit) starts.push({ pose: fit.pose, search: 3, alone: !trusted });
      if (fitOn.length <= 1) for (const p of alternatives) if ((!fit || angleBetween(p, fit.pose) > 0.05) && (!this.pose || angleBetween(p, this.pose) < 0.6)) starts.push({ pose: p, search: 3, alone: true });
      // the motion so far is a start too: a marker whose outline a hand or the frame cuts can pull the corner fit off
      // (straight on from the last frame, the motion vouches for it: a faint or blurred side may be missing)
      if (posePrev && t - this.poseT < 300) starts.push({ pose: this.predict(t), search: fit ? 3 : 6, alone: t - this.poseT < 70 && seen.length ? 0.3 : true });
      for (const st of starts) {
        const e = this.edgeRefine(g, K, st.pose, st.search, st.alone);
        if (e && (!edgeFit || e.points > edgeFit.points * 1.15 || (e.points >= edgeFit.points * 0.87 && e.rms < edgeFit.rms))) edgeFit = e;
      }
    }
    // 3c. lost, with a map: place the outlines the search found but could not read (too small, smeared)
    // against the map
    let relocated = false;
    if (!fit && !edgeFit && searched && this.params.edges && map.placedCount >= 2 && this.detector.unread.length) {
      prof.start('relocate');
      edgeFit = this.relocate(g, K, seen);
      relocated = !!edgeFit;
      prof.end();
    }
    // 3d. lost, and the next marker is coming into view cut by the frame's edge: put a mapped marker on its
    // corners in view, the phone held at the tilt it last had
    let pickedUp = false;
    if (!fit && !edgeFit && searched && this.params.edges && this.params.pickUp && map.placedCount >= 1 && this.pose && t - this.poseT < 6000 && this.detector.partial.length) {
      prof.start('pickup');
      edgeFit = this.pickUp(g, K, t);
      // used once two frames in a row agree on it: a wrong guess (another marker, the paper's edge taken for
      // the outline) does not hold from one frame to the next
      const prev = this.pickPrev;
      this.pickPrev = edgeFit ? { pose: edgeFit.pose, t } : null;
      if (edgeFit && !(prev && t - prev.t < 100 && angleBetween(edgeFit.pose, prev.pose) < 0.1 && dist3(cameraCentre(edgeFit.pose), cameraCentre(prev.pose)) < 0.1 * cameraCentre(prev.pose)[2])) edgeFit = null;
      pickedUp = !!edgeFit;
      prof.end();
    }
    let finalPose: Pose | null = edgeFit?.pose ?? fit?.pose ?? null;
    let why = finalPose ? '' : !seen.length ? 'no markers' : !used.length ? 'none placed' : 'no fit';
    // markers on the map that will not fit together, nor one of them alone: a follow may have slid onto
    // another marker (after a sudden turn, or with markers that look alike) and kept its id. Let the next
    // frame find them all afresh.
    if (!finalPose && used.length >= 2) for (const s of seen) if (s.how === 'followed') this.prev.delete(s.id);
    // a lone small marker's corners that neither the edges nor the motion so far back up: its tilt is a guess
    // (the tilt nearer a pose of the last few seconds, and not far from it, is taken: the phone has not got
    // round to where the other tilt would put it)
    const nearLast = !!fit && !!this.pose && t - this.poseT < 1500 && angleBetween(fit.pose, this.pose) < 0.4;
    if (!edgeFit && fit && !trusted && !nearLast && !(posePrev && angleBetween(fit.pose, this.predict(t)) < 0.15)) (finalPose = null), (why = 'lone, unconfirmed');
    // a jump of the whole view by more than ~60° in one frame is not the phone moving
    if (finalPose && posePrev && t - this.poseT < 100 && angleBetween(finalPose, posePrev) > 1.0) (finalPose = null), (why = 'jump');
    // straight on from the last frame, nor by more than ~17° from where the motion puts it (a phone does
    // not turn that much in a frame; the other tilt of a lone marker does)
    if (finalPose && this.prevPose && t - this.poseT < 70 && angleBetween(finalPose, this.predict(t)) > 0.3) (finalPose = null), (why = 'jump');
    // 3d. no marker to fit (none in view, or none placed yet): the table's texture, from where the motion
    // so far puts it
    let texFit: TextureFit | null = null;
    if (!finalPose && map.anchor !== null && this.pose && t - this.poseT < 1500 && this.texture.trusted >= 6) {
      prof.start('texture');
      texFit = this.texture.track(g, K, this.predict(t), Math.min(24, 8 + Math.round((t - this.poseT) / 33)));
      prof.end();
      if (texFit && angleBetween(texFit.pose, this.predict(t)) < 0.3) (finalPose = texFit.pose), (why = '');
      else texFit = null;
    }
    // 3e. no marker, and no texture: the table's other edges (sceneEdges.ts) correct the pose the motion
    // predicts, for a while
    let sceneFit: EdgeFit | null = null;
    if (!finalPose && map.anchor !== null && this.pose && this.params.sceneEdges && t - this.markerT < 1500 && t - this.poseT < 300 && this.scene.trusted.length) {
      prof.start('scene');
      sceneFit = this.sceneOnly(g, K, t);
      prof.end();
      if (sceneFit) (finalPose = sceneFit.pose), (why = '');
    }
    // a pose good enough to learn from: on two markers or more, or followed without a break for a second
    let confirmed = false;
    const finalRms = finalPose ? (texFit ? texFit.rms : sceneFit ? sceneFit.rms : edgeFit ? edgeFit.rms : fit!.rms) : NaN;
    // how well the pose fitted, against the size of what it fitted (a drawn marker's shape is not learned
    // yet at first: a big one fits a few px off even when the pose is right)
    const fitSide = used.length ? used.reduce((a, s) => a + s.side, 0) / used.length : 30;
    const fitTol = Math.max(1.2, 0.035 * fitSide);
    if (finalPose) {
      const uv = [0, 0];
      for (const s of used) {
        const wc = map.corners(s.id)!;
        let e = 0;
        for (let k = 0; k < 4; k++) {
          const p = project(K, finalPose, wc[k], uv);
          e += p ? Math.hypot(p[0] - s.corners[2 * k], p[1] - s.corners[2 * k + 1]) / 4 : 99;
        }
        s.residual = e;
      }
      // a view for refining the map (the markers' drawn shapes and places, and the lens), if it is a new one
      // tracked without a break since when (a lone marker's tilt is only settled by following it a while)
      // (a stretch carried by the texture or the table's other edges is a break: they never vouch for a tilt)
      if (t - this.markerT > 100) this.trackedSince = t;
      // the pose rests on markers (not only on the table's texture or its other edges, which must never
      // teach anything: they would drift with their own errors)
      const fromMarkers = !texFit && !sceneFit && (used.length > 0 || (edgeFit?.markers ?? 0) > 0);
      if (fromMarkers) this.markerT = t;
      confirmed = fromMarkers && ((fitOn.length >= 2 && (edgeFit?.markers ?? 2) >= 2) || t - this.trackedSince > 1000);
      // the texture: checked (and picked) only on poses from the markers
      if (finalRms < fitTol || texFit || !fromMarkers) {
        prof.start('texture');
        this.texture.learn(g, K, finalPose, seen.map((s) => s.corners), fromMarkers, Math.max(2.5, 2 * finalRms));
        prof.end();
      }
      // the other edges on the table: learned through poses from two markers or more (one, however long
      // followed, can be a little off in tilt, and every edge learned through it would be off with it)
      if (confirmed && finalRms < fitTol && this.params.sceneEdges && (fitOn.length >= 2 || (edgeFit?.markers ?? 0) >= 2)) {
        prof.start('scene');
        const placed = [...map.markers.values()].filter((m) => m.placed);
        this.scene.learn(g, K, finalPose, placed.map((m) => m.corners), placed.map((m) => m.size));
        prof.end();
      }
      if (finalRms < fitTol && confirmed) this.refineMap(seen, finalPose, K, g.w, g.h);
      // the looks of markers read clearly and where the pose expects them (not a misread)
      if (confirmed)
        for (const s of used)
          if (!s.outlineOnly && s.side >= 36 && s.lineErr < 1 && s.residual < Math.max(2, 0.05 * s.side)) this.appearance.learn(g, s.id, s.corners);
      this.prevPose = this.pose && t - this.poseT < 200 ? { pose: this.pose, t: this.poseT } : null;
      this.pose = finalPose;
      this.poseT = t;
    }
    prof.end();

    // 4. map
    prof.start('map');
    if (finalPose && finalRms < 2 * fitTol) {
      const judge = used.length >= 2 || (edgeFit?.markers ?? 0) >= 2;
      for (const s of seen) {
        if (judge && s.placed) {
          // (an outline alone, small or blurred, has loose corners: it can confirm a marker's place, but not
          // count against it; a marker really moved is read clearly sooner or later)
          const miss = s.residual > Math.max(2.5, 0.12 * s.side);
          if (!(miss && s.outlineOnly)) map.judge(s.id, miss);
          // forgotten: its old views would only pull it back to the wrong place
          if (!map.markers.has(s.id)) this.shape.drop(s.id), this.verified.delete(s.id);
        }
        if (s.outlineOnly) continue; // blurred: good enough to follow, not to learn the map from
        // a new marker is placed only through a confirmed pose (a lone marker's tilt can be wrong for a frame
        // or two, and would place it on the wrong side)
        if (!s.placed && !confirmed && !trusted && !texFit) continue;
        const size = Math.min(1, (s.side / 50) ** 2);
        // a placed helper may be moved only by a pose the other markers settle without it
        const others = fitOn.filter((o) => o.id !== s.id && o.residual < Math.max(2, 0.05 * o.side)).length;
        map.observe(s.id, s.corners, K, finalPose, size * (finalRms < fitTol ? 1 : 0.4) * (texFit ? 0.5 : 1) * (0.5 + 0.5 * s.corner), s.stroke, confirmed && !texFit && others >= 1 && !s.byLook);
      }
    }
    prof.end();

    // 4b. coast: a frame or few with nothing to fit (motion blur smears the sides across the motion away),
    // right after steady tracking: carry the pose on as the last frames were moving. The fitted pose
    // (this.pose) stays the last real one, so this never feeds the map or itself.
    let coasting = false;
    if (!finalPose && map.anchor !== null && posePrev && t - this.poseT <= 140 && this.prevPose) {
      finalPose = this.predict(t);
      coasting = true;
      why = 'coasting';
    }

    // 5. smooth
    let smooth: Pose | null = null;
    if (finalPose) {
      smooth = this.params.smooth && this.smoothPose ? this.smoothTowards(this.smoothPose, finalPose, K, dtFrames) : finalPose;
      this.smoothPose = smooth;
    } else if (!posePrev) this.smoothPose = null;

    const state: TableState = finalPose ? 'tracking' : map.anchor === null ? 'searching' : 'lost';
    return { state, markers: seen, pose: finalPose, smooth, K, rms: finalRms, used: finalPose ? Math.max(used.length, edgeFit?.markers ?? 0) : 0, searched, edgePoints: (edgeFit ?? sceneFit)?.points ?? 0, edgeImage: (edgeFit ?? sceneFit)?.image ?? [], scene: sceneFit?.points ?? 0, relocated, pickedUp, why, coasting, texture: texFit?.points ?? 0 };
  }

  /**
   * Refines `start` on the edges of every mapped marker in view: searches `search` px, then 1.5 px. Null
   * if the result is not trustworthy: too few edges, lines in only one direction (it could slide), or, when
   * nothing else confirms it (`alone`), under 60 % of the edges it expects found (a pose a cell off still
   * finds some of a code's edges, but far from all).
   */
  /**
   * With no marker in view: the trusted edges of the table (sceneEdges.ts) searched for where the motion
   * puts them, and the predicted pose moved only as far as they say, softly held to it otherwise (an edge
   * or two cannot fix a pose alone). Null unless most of the edges expected are found, close to it.
   */
  private sceneOnly(g: Gray, K: Intrinsics, t: number): EdgeFit | null {
    const pred = this.predict(t);
    const dt = (t - this.markerT) / 1000;
    const h = Math.max(0.5, cameraCentre(pred)[2]);
    const prior = { pose: pred, rot: 0.01 + 0.1 * dt, pos: (0.01 + 0.1 * dt) * h };
    let pose = pred, rms = Infinity, points = 0, tried = 0;
    const image: number[] = [];
    for (const s of [6, 2]) {
      const es = emptySet();
      sampleSceneEdges(g, K, pose, this.scene.trusted, { search: s, minGrad: 8 }, es);
      if (es.image.length < 16) return null;
      const r = fitPoseEdges(K, es.world, es.image, es.normal, pose, 8, 1.5, prior);
      if (!r || cameraCentre(r.pose)[2] <= 0) return null;
      pose = r.pose;
      image.length = 0;
      points = 0;
      let ss = 0;
      r.residuals.forEach((e, i) => Math.abs(e) < 1.5 && (points++, (ss += e * e), image.push(es.image[2 * i], es.image[2 * i + 1])));
      rms = Math.sqrt(ss / Math.max(1, points));
      tried = es.tried;
    }
    if (points < 8 || points < 0.6 * tried || rms > 1 || angleBetween(pose, pred) > 0.15) return null;
    return { pose, image, rms, points, markers: 0 };
  }

  /** `alone`: true when nothing else vouches for the start; a number: the share of expected edges it must find. */
  private edgeRefine(g: Gray, K: Intrinsics, start: Pose, search: number, alone: boolean | number): EdgeFit | null {
    let pose = start, rms = Infinity, points = 0, markers = 0, lines: [number, number] = [0, 0], tried = 1, inner = false;
    const image: number[] = [];
    for (const s of [search, 1.5]) {
      const es = sampleMapEdges(g, K, pose, this.map, { search: s, minGrad: 8 });
      if (this.params.sceneEdges && this.sceneInFit) sampleSceneEdges(g, K, pose, this.scene.trusted, { search: s, minGrad: 8 }, es);
      if (es.image.length < 8) return null;
      const r = fitPoseEdges(K, es.world, es.image, es.normal, pose, 8, 1.5);
      if (!r || cameraCentre(r.pose)[2] <= 0) return null;
      pose = r.pose;
      rms = r.rms;
      points = 0;
      const ms = new Set<number>();
      const inl = (i: number) => Math.abs(r.residuals[i]) < 1.5;
      image.length = 0;
      r.residuals.forEach((_, i) => inl(i) && (points++, es.marker[i] >= 0 && ms.add(es.marker[i]), image.push(es.image[2 * i], es.image[2 * i + 1])));
      markers = ms.size;
      lines = lineCounts(es, inl);
      tried = es.tried;
      inner = es.inner;
    }
    if (Math.min(lines[0], lines[1]) < 2 || lines[0] + lines[1] < 4) return null;
    // outlines only (every marker too small for its cells): short edges, fewer of them register
    const share = alone === true ? (inner ? 0.6 : 0.5) : alone === false ? 0 : alone;
    if (points < share * tried) return null;
    if (!isFinite(rms) || rms > 1.2 || points < 10) return null;
    return { pose, image, rms, points, markers };
  }

  /**
   * Finds the pose again from outlines that could not be read: each of the larger ones is tried as each
   * mapped marker, in each of its 4 turns and both tilts. A guess must put a second mapped marker on
   * another outline; the best few are refined on the map's edges, and must find most of them.
   */
  private relocate(g: Gray, K: Intrinsics, seen: SeenMarker[]): EdgeFit | null {
    const map = this.map;
    const all = this.detector.unread.slice().sort((a, b) => b.side - a.side);
    const quads = all.slice(0, 4);
    const centres: [number, number][] = [...all.map((q) => q.corners), ...seen.map((s) => s.corners)].map((c) => [(c[0] + c[2] + c[4] + c[6]) / 4, (c[1] + c[3] + c[5] + c[7]) / 4]);
    const tolFor = (side: number) => Math.max(2.5, 0.25 * side);
    // under `pose`, every mapped marker well inside the picture must sit on an outline that was found
    const agrees = (pose: Pose): boolean => {
      let hit = 0, miss = 0;
      for (const o of placed) {
        const wc = map.corners(o.id)!;
        const pc = wc.map((X) => project(K, pose, X, [0, 0]));
        if (pc.some((p) => !p || p[0] < 3 || p[1] < 3 || p[0] > g.w - 4 || p[1] > g.h - 4)) continue;
        const side = Math.hypot(pc[0]![0] - pc[2]![0], pc[0]![1] - pc[2]![1]) / Math.SQRT2;
        if (side < 6) continue;
        const cx = (pc[0]![0] + pc[2]![0]) / 2, cy = (pc[0]![1] + pc[2]![1]) / 2;
        if (centres.some((c) => Math.hypot(c[0] - cx, c[1] - cy) < tolFor(side))) hit++;
        else miss++;
      }
      return hit >= 2 && miss <= Math.floor(hit / 3);
    };
    const placed = [...map.markers.values()].filter((m) => m.placed);
    const guesses: { pose: Pose; score: number }[] = [];
    const rc = new Float64Array(8), uv = [0, 0];
    for (const q of quads) {
      for (const m of placed) {
        for (let r = 0; r < 4; r++) {
          for (let k = 0; k < 4; k++) (rc[2 * k] = q.corners[2 * ((k + r) % 4)]), (rc[2 * k + 1] = q.corners[2 * ((k + r) % 4) + 1]);
          for (const pose of poseCandidatesFromMarker(K, rc, m.corners)) {
            if (cameraCentre(pose)[2] <= 0) continue;
            let score = 0;
            for (const o of placed) {
              if (o === m) continue;
              const p = project(K, pose, [o.x, o.y, 0], uv);
              if (!p) continue;
              if (centres.some((cc) => Math.hypot(cc[0] - p[0], cc[1] - p[1]) < tolFor(q.side))) score++;
            }
            if (score >= 1) guesses.push({ pose, score });
          }
        }
      }
    }
    guesses.sort((a, b) => b.score - a.score);
    let best: EdgeFit | null = null;
    for (const gs of guesses.slice(0, 6)) {
      const e = this.edgeRefine(g, K, gs.pose, 2, true);
      if (e && e.markers >= 2 && agrees(e.pose) && (!best || e.points > best.points)) best = e;
    }
    return best;
  }

  /**
   * Finds the pose again from an outline the frame's edge cuts (`detector.partial`: its corners in view).
   * The phone is taken to be held at the tilt it last had (it turns and moves while lost, but its tilt
   * changes less), so two corners fix the rest: how high it is, which way it faces and where it stands.
   * Each mapped marker is tried, in each turn; a guess must leave the marker's other corners out of view
   * and put the camera at a sane height. The part of the marker in view must then look like that marker
   * (its learned look: the dots and the filled corner), clearly more than like any other, and the map's
   * edges must back the pose up.
   */
  private pickUp(g: Gray, K: Intrinsics, t: number): EdgeFit | null {
    const map = this.map;
    const last = this.pose!;
    // nor can the phone have gone far: walking pace is 1–3 marker sides a second
    const Clast = cameraCentre(last), reach = 1 + (4 * (t - this.poseT)) / 1000;
    const Rt = transpose(last.R);
    const hLast = cameraCentre(last)[2];
    const ground = (x: number, y: number): [number, number] | null => {
      const v = apply(Rt, [(x - K.cx) / K.f, (y - K.cy) / K.f, 1]);
      return v[2] < -1e-3 ? [v[0] / -v[2], v[1] / -v[2]] : null;
    };
    const placed = [...map.markers.values()].filter((m) => m.placed && this.appearance.known(m.id));
    const guesses: { pose: Pose; id: number; score: number; n: number }[] = [];
    const uv = [0, 0];
    for (const p of this.detector.partial.slice(0, 4)) {
      const c = p.corners, n = c.length / 2;
      const ua = ground(c[0], c[1]), ub = ground(c[2 * n - 2], c[2 * n - 1]);
      if (!ua || !ub) continue;
      const du = [ub[0] - ua[0], ub[1] - ua[1]], dul = Math.hypot(du[0], du[1]);
      if (dul < 1e-6) continue;
      for (const m of placed) {
        const wc = map.corners(m.id)!;
        for (let r = 0; r < 4; r++) {
          const A = wc[r], B = wc[(r + n - 1) % 4];
          const dw = [B[0] - A[0], B[1] - A[1]];
          const h = Math.hypot(dw[0], dw[1]) / dul;
          if (h < 0.6 * hLast || h > 1.6 * hLast) continue;
          const d = Math.atan2(dw[1], dw[0]) - Math.atan2(du[1], du[0]), cd = Math.cos(d), sd = Math.sin(d);
          const C: V3 = [A[0] - h * (cd * ua[0] - sd * ua[1]), A[1] - h * (sd * ua[0] + cd * ua[1]), h];
          if (dist3(C, Clast) > reach) continue;
          // world → camera: the last rotation, turned about the vertical by d
          const R = mul(last.R, [cd, sd, 0, -sd, cd, 0, 0, 0, 1]);
          const tc = apply(R, C);
          const pose: Pose = { R, t: [-tc[0], -tc[1], -tc[2]] };
          // the marker's corners not in view must be out of the picture (or at its very edge)
          const pc = new Float64Array(8);
          let ok = true;
          for (let k = 0; k < 4 && ok; k++) {
            const q = project(K, pose, wc[(r + k) % 4], uv);
            if (!q) ok = false;
            else {
              pc[2 * ((r + k) % 4)] = q[0];
              pc[2 * ((r + k) % 4) + 1] = q[1];
              if (k >= n && q[0] > 6 && q[1] > 6 && q[0] < g.w - 7 && q[1] < g.h - 7) ok = false;
            }
          }
          if (!ok) continue;
          const score = this.appearance.scorePartial(g, m.id, pc);
          if (score > 0.3) guesses.push({ pose, id: m.id, score, n });
        }
      }
    }
    if (!guesses.length) return null;
    guesses.sort((a, b) => b.score - a.score);
    // refined on the map's edges, then judged again by the look, under the refined pose
    let best: { e: EdgeFit; id: number; score: number; n: number } | null = null, rival = -Infinity;
    const pc = new Float64Array(8);
    for (const gs of guesses.slice(0, 4)) {
      const e = this.edgeRefine(g, K, gs.pose, 5, true);
      if (!e || dist3(cameraCentre(e.pose), Clast) > reach) continue;
      // nor tilted far from how it was held, nor much higher or lower: with one marker in view the other tilt
      // fits its outline too, and the edges alone can slide over to it
      const ce = cameraCentre(e.pose);
      if (ce[2] < 0.6 * hLast || ce[2] > 1.6 * hLast || tiltBetween(e.pose, last) > 0.2 + (0.3 * (t - this.poseT)) / 1000) continue;
      const wc = map.corners(gs.id)!;
      let ok = true;
      for (let k = 0; k < 4 && ok; k++) {
        const q = project(K, e.pose, wc[k], uv);
        if (!q) ok = false;
        else (pc[2 * k] = q[0]), (pc[2 * k + 1] = q[1]);
      }
      const score = ok ? this.appearance.scorePartial(g, gs.id, pc) : NaN;
      if (!(score > 0.55)) continue;
      if (!best || score > best.score) {
        if (best && best.id !== gs.id) rival = Math.max(rival, best.score);
        best = { e, id: gs.id, score, n: gs.n };
      } else if (gs.id !== best.id) rival = Math.max(rival, score);
    }
    if (!best) return null;
    // the part in view could also be another marker, or this one in another turn (half of a marker, without
    // its dots, looks like any marker): every other known look, in every turn, on the same outline
    const wc = map.corners(best.id)!, pb = new Float64Array(8), rot = new Float64Array(8);
    for (let k = 0; k < 4; k++) {
      const q = project(K, best.e.pose, wc[k], uv)!;
      (pb[2 * k] = q[0]), (pb[2 * k + 1] = q[1]);
    }
    let alike = -1;
    for (const id of this.appearance.knownIds)
      for (let r = 0; r < 4; r++) {
        if (id === best.id && r === 0) continue;
        for (let k = 0; k < 4; k++) (rot[2 * k] = pb[2 * ((k + r) % 4)]), (rot[2 * k + 1] = pb[2 * ((k + r) % 4) + 1]);
        const sc = this.appearance.scorePartial(g, id, rot);
        if (sc > rival) rival = sc;
        // the two looks hardly differ in the part in view: it cannot say which marker this is
        const al = this.appearance.alikeInView(g, best.id, pb, id, rot);
        if (al > alike) alike = al;
        if (al > 0.85) rival = Math.max(rival, best.score);
      }
    this.lastPick = { id: best.id, score: best.score, rival, corners: best.n, alike };
    // another marker that fits about as well: which one it is is not clear yet
    // (and it must fit its own look closely: the part in view is often the plainer half)
    if (best.score < 0.88 || best.score - rival < 0.05) return null;
    return best.e;
  }

  /**
   * Whether one marker's outline settles which way it is tilted: one of the two tilts fitting clearly
   * better. (Size alone does not: a hand-drawn marker is not quite square, and its own errors can favour
   * the wrong tilt.)
   */
  /** `same`: also clear when both tilts refine to the same pose (seen near face-on: nothing to choose between; for the start only, where the map has nothing else to go by yet). */
  private tiltClear(K: Intrinsics, s: SeenMarker, model: readonly V3[] = UNIT_CORNERS, margin = 0.4, same = false): boolean {
    if (s.side < 30 || s.lineErr > 1.2) return false;
    const world = model.flatMap((c) => [...c]);
    const cand = poseCandidatesFromMarker(K, s.corners, model).map((p) => fitPose(K, world, s.corners, p, 10, 2));
    const fits = cand.map((r) => r?.rms ?? Infinity);
    if (same && cand.length === 2 && cand[0] && cand[1] && angleBetween(cand[0].pose, cand[1].pose) < 0.05) return true;
    return fits.length === 2 && Math.min(...fits) < margin * Math.max(...fits) - (margin < 0.5 ? 0.2 : 0.05);
  }

  /** Offers the view to the map's refinement (shapeLearner.ts); when it is kept, refines and applies. */
  private refineMap(seen: SeenMarker[], pose: Pose, K: Intrinsics, w: number, h: number): void {
    const map = this.map;
    const obs = new Map<number, Float64Array>();
    // only markers on the map the pose roughly explains: a misread would pull the whole map (a helper placed
    // a little off is kept: the refinement is what moves it to its place; the fit's robust loss and its
    // dropping of views that do not fit deal with the rest)
    for (const s of seen) if (!s.outlineOnly && map.markers.get(s.id)?.placed && s.side >= 22 && s.lineErr < 1.2 && s.residual < Math.max(2, 0.25 * s.side)) obs.set(s.id, s.corners);
    if (!obs.size) return;
    if (!this.shape.add(obs, pose)) return;
    // (not while a saved calibration is used: the lens was learned with it, and its map was fitted with that lens)
    const learnF = this.params.learnFocal && this.fixedFocal === null && !this.saved;
    const start = new Map([...map.markers.values()].map((m) => [m.id, m.corners] as const));
    const r = this.shape.solve(K, start, MAIN_ID, learnF, 3, this.focal.typical * Math.max(w, h));
    // and nothing may jump: a refinement corrects the map by a little at a time
    const moved = r ? Math.max(...[...r.corners].map(([id, c]) => Math.max(...c.map((p, k) => Math.hypot(p[0] - start.get(id)![k][0], p[1] - start.get(id)![k][1]))) / (id === MAIN_ID ? 1 : 2))) : Infinity;
    this.refineLog.push(`${this.shape.keyframes.length} ${r ? r.rms.toFixed(2) : 'null'} ${moved.toFixed(3)}`);
    if (this.refineLog.length > 50) this.refineLog.shift();
    if (r && r.rms < 1.2) {
      // part of the way when it is a big correction (a helper placed through a poor pose at first): the map
      // converges over a few refinements without the content jumping
      const k = Math.min(1, 0.15 / Math.max(moved, 1e-9));
      for (const [id, c] of r.corners) {
        const o = start.get(id)!;
        map.setShape(id, c.map((p, j) => [o[j][0] + (p[0] - o[j][0]) * k, o[j][1] + (p[1] - o[j][1]) * k, 0] as V3));
        // settled: the whole correction was small, and the views of it are far enough apart to fix its place
        const m = map.markers.get(id);
        if (k >= 1 && m && id !== map.anchor && moved < 0.05) {
          const v = this.shape.viewsOf(id, [m.x, m.y, 0]);
          if (v.n >= 2 && v.spread > (15 * Math.PI) / 180) this.verified.add(id);
        }
      }
      // the lens moves by a little at a time too
      if (learnF && r.f !== K.f) this.focal.set((K.f * Math.min(1.03, Math.max(1 / 1.03, r.f / K.f))) / Math.max(w, h));
    }
    if (learnF) this.focal.progress = Math.max(this.focal.progress, Math.min(1, this.shape.keyframes.length / 5) * Math.min(1, this.shape.spread / ((25 * Math.PI) / 180)));
  }

  /**
   * How far the calibration walk has got, 0–1: every placed marker's look learned, the map refined from
   * views spread round the table, and the texture around the markers picked up.
   */
  get calibration(): number {
    const placed = [...this.map.markers.values()].filter((m) => m.placed);
    if (!placed.length) return 0;
    const looks = placed.reduce((a, m) => a + Math.min(1, (this.appearance.looks.get(m.id)?.n ?? 0) / this.appearance.minViews), 0) / placed.length;
    const views = Math.min(1, this.shape.keyframes.length / 8) * Math.min(1, this.shape.spread / ((60 * Math.PI) / 180));
    return 0.6 * looks + 0.4 * views;
  }

  /** A saved calibration is in use: the map can start from any marker in it. */
  get calibrated(): boolean {
    return this.saved !== null;
  }

  /** The map and the looks learned, to save (calibrationWalk.ts). */
  exportCalibration(): Calibration {
    const helpers: Calibration['helpers'] = [];
    for (const m of this.map.markers.values()) if (m.placed && m.id !== this.map.anchor && this.verified.has(m.id)) helpers.push({ id: m.id, corners: m.corners.map((c) => [...c] as V3), stroke: m.stroke });
    const looks: Calibration['looks'] = [];
    for (const [id, L] of this.appearance.looks) if (this.appearance.known(id)) looks.push({ id, n: L.n, mean: Array.from(L.mean, (x) => Math.round(x * 1e5) / 1e5) });
    return { v: 1, main: (this.map.corners(MAIN_ID) ?? UNIT_CORNERS).map((c) => [...c] as V3), helpers, looks, f: this.fixedFocal ?? this.focal.frac, mainStroke: this.map.markers.get(MAIN_ID)?.stroke, scene: this.scene.export() };
  }

  /**
   * The walk has just finished: what was learned is the calibration in use from now on (the lens stops
   * learning, as with a loaded one), without starting the map over.
   */
  keepCalibration(c: Calibration): void {
    this.saved = c;
  }

  /** Uses a saved calibration from now on (and resets): null forgets it. */
  importCalibration(c: Calibration | null): void {
    this.saved = c;
    if (c?.f && this.fixedFocal === null) this.focal.set(c.f);
    this.reset();
  }

  private misread(o: MarkerObs, K: Intrinsics, t: number, posePrev: Pose | null): boolean {
    const map = this.map;
    if (!posePrev || map.placedCount < 2) return false;
    // where on the table the outline is, under the pose the motion predicts
    const r = intersectTable(o.corners, K, this.predict(t));
    if (!r) return false;
    const p = r.pts, x = (p[0] + p[2] + p[4] + p[6]) / 4, y = (p[1] + p[3] + p[5] + p[7]) / 4;
    const own = map.markers.get(o.id);
    if (own?.placed && Math.hypot(own.x - x, own.y - y) < 1.5 * own.size) return false;
    for (const m of map.markers.values()) if (m.placed && m.id !== o.id && Math.hypot(m.x - x, m.y - y) < 0.6 * m.size) return true;
    return false;
  }

  /** Is the outline `corners` near where the map puts marker `id` under the pose the motion predicts? */
  private whereExpected(id: number, corners: ArrayLike<number>, K: Intrinsics, t: number, posePrev: Pose | null): boolean {
    const wc = this.map.markers.get(id)?.placed ? this.map.corners(id) : null;
    if (!posePrev || !wc) return false;
    const P = this.predict(t), uv = [0, 0];
    let d = 0;
    for (let k = 0; k < 4; k++) {
      const p = project(K, P, wc[k], uv);
      if (!p) return false;
      d += Math.hypot(p[0] - corners[2 * k], p[1] - corners[2 * k + 1]) / 4;
    }
    return d < 0.4 * sideOf(corners) + 3;
  }

  /** The pose at time `t`, carried on from the last two at their speed (the last one if there is only one). */
  private predict(t: number): Pose {
    const P = this.pose!;
    const Q = this.prevPose;
    if (!Q || this.poseT - Q.t <= 0) return P;
    const k = Math.min(2, (t - this.poseT) / (this.poseT - Q.t));
    const w = logR(mul(P.R, transpose(Q.pose.R)));
    const Rd = expR([w[0] * k, w[1] * k, w[2] * k]);
    // the camera centre moves on at its speed; the rotation turns on at its rate
    const C = cameraCentre(P), Cq = cameraCentre(Q.pose);
    const Cn: V3 = [C[0] + (C[0] - Cq[0]) * k, C[1] + (C[1] - Cq[1]) * k, C[2] + (C[2] - Cq[2]) * k];
    const R = mul(Rd, P.R);
    const tn = apply(R, Cn);
    return { R, t: [-tn[0], -tn[1], -tn[2]] };
  }

  /** Moves the drawn pose towards the fitted one: all the way for clear motion, a little for sub-pixel jitter. */
  private smoothTowards(from: Pose, to: Pose, K: Intrinsics, dtFrames: number): Pose {
    // how far apart they are on screen, over points spread across the mapped area and above it
    const refs: V3[] = [];
    for (const m of this.map.markers.values()) if (m.placed) refs.push([m.x, m.y, 0], [m.x, m.y, 1.5]);
    if (!refs.length) refs.push([0, 0, 0], [0, 0, 1.5]);
    let d = 0;
    const a = [0, 0], b = [0, 0];
    for (const r of refs) {
      const pa = project(K, from, r, a), pb = project(K, to, r, b);
      if (!pa || !pb) return to;
      d = Math.max(d, Math.hypot(pa[0] - pb[0], pa[1] - pb[1]));
    }
    const { smoothPx: d0, smoothMin: amin } = this.params;
    let alpha = 1 - (1 - amin) * Math.exp(-((d / d0) ** 2));
    alpha = 1 - Math.pow(1 - alpha, dtFrames);
    if (alpha > 0.999) return to;
    const w = logR(mul(to.R, transpose(from.R)));
    const R = mul(expR([w[0] * alpha, w[1] * alpha, w[2] * alpha]), from.R);
    const tt: V3 = [from.t[0] + (to.t[0] - from.t[0]) * alpha, from.t[1] + (to.t[1] - from.t[1]) * alpha, from.t[2] + (to.t[2] - from.t[2]) * alpha];
    return { R, t: tt };
  }
}

function sideOf(c: ArrayLike<number>): number {
  let s = 0;
  for (let k = 0; k < 4; k++) s += Math.hypot(c[2 * ((k + 1) % 4)] - c[2 * k], c[2 * ((k + 1) % 4) + 1] - c[2 * k + 1]);
  return s / 4;
}

const dist3 = (a: V3, b: V3) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
/** The angle between two poses' tilts (the table's up direction as each camera sees it), rad. */
const tiltBetween = (a: Pose, b: Pose) => Math.acos(Math.min(1, a.R[2] * b.R[2] + a.R[5] * b.R[5] + a.R[8] * b.R[8]));
