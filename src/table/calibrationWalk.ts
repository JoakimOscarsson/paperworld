/**
 * The calibration walk: once, when new markers are put out, the user walks slowly round the table with
 * the camera on it. It guides them with one short line at a time and a ring drawn on the table, split into
 * sectors that fill in as the table is seen from each side, until:
 *
 * - the table has been seen from all round (or from as much of it as can be reached: past half of it the
 *   walk can be finished early, for a table against a wall);
 * - every marker seen has been placed on the map: a helper is only placed while the pose is known from a
 *   marker already placed, so one only ever seen on its own is asked for together with a placed one;
 * - every placed marker's look has been learned (appearance.ts), which needs it seen up close;
 * - every helper's place has been settled by the map's refinement from views a little apart (one view at a
 *   grazing angle can put it well off, and a calibration saved like that would carry the error on).
 *
 * Then the map and the looks are saved (localStorage), so the next start knows every marker at once, and
 * the walk is only asked for again when a marker turns up that the saved calibration does not know.
 */
import { cameraCentre, type V3 } from './math';
import { MAIN_ID } from './drawnMarker';
import { markerName } from './quality';
import type { TableFrame, TableTracker, Calibration } from './tableTracker';

export type WalkState = 'start' | 'walking' | 'done' | 'off';

/** Sectors of the ring round the table. */
export const SECTORS = 12;
/** Time looked at the table from within a sector before it counts as seen, ms. */
const SECTOR_MS = 450;
/** Sectors seen after which the walk may be finished early, and after which it finishes by itself. */
const ENOUGH = 6;
const ALL = 11;
/** Sectors needed again when a new or moved marker reopens a finished walk: only that marker is new. */
const AGAIN = 3;
const STORE = 'tbl-calibration';

export class CalibrationWalk {
  state: WalkState = 'start';
  /** How much of each sector has been seen, 0–1. */
  readonly sectors = new Float32Array(SECTORS);
  /** Ids read from their dots so far (not looks alone). */
  readonly seenIds = new Set<number>();
  /** Where the ring is drawn: the middle of the placed markers, and its radius (world units). */
  centre: [number, number] = [0, 0];
  radius = 3;
  /** The sector the camera is over now, −1 when not known. */
  current = -1;
  instruction = '';
  private lastT = -1;
  /** Sectors needed to finish: all of them the first time, a few when reopened. */
  private need = ALL;
  /** A calibration was loaded or finished: a marker it does not know opens the walk again. */
  private calibrated = false;

  constructor(private tracker: TableTracker, private storage: Storage | null = safeStorage()) {}

  /** Loads a saved calibration into the tracker; false if there is none (the walk is then needed). */
  load(): boolean {
    const raw = this.storage?.getItem(STORE);
    if (!raw) return false;
    try {
      const c = JSON.parse(raw) as Calibration;
      if (c.v !== 1) return false;
      this.tracker.importCalibration(c);
      for (const h of c.helpers) this.seenIds.add(h.id);
      this.seenIds.add(MAIN_ID);
      this.state = 'off';
      this.calibrated = true;
      return true;
    } catch {
      return false;
    }
  }

  /** Starts the walk over: forgets the saved calibration and resets the tracker. */
  restart(): void {
    this.storage?.removeItem(STORE);
    // the lens is learned again too: a bad one stored from an earlier walk would carry on otherwise
    this.tracker.focal.forget();
    this.tracker.importCalibration(null);
    this.unknownSince.clear();
    this.sectors.fill(0);
    this.seenIds.clear();
    this.state = 'start';
    this.calibrated = false;
    this.need = ALL;
    this.current = -1;
    this.lastT = -1;
  }

  /** Ends the walk now (allowed once `canFinish`), saving what was learned. */
  finish(): void {
    this.state = 'done';
    this.calibrated = true;
    // in use from now on, as if loaded: the lens stops learning (left learning, it drifted on and pulled
    // the map apart a minute later), and the map can restart from any marker
    this.tracker.keepCalibration(this.save());
  }

  save(): Calibration {
    const c = this.tracker.exportCalibration();
    try {
      this.storage?.setItem(STORE, JSON.stringify(c));
    } catch { /* full or blocked: the walk is just asked for again next time */ }
    return c;
  }

  get seenSectors(): number {
    let n = 0;
    for (const s of this.sectors) n += s >= 1 ? 1 : 0;
    return n;
  }

  /** Every seen marker placed and its look learned. */
  get markersDone(): boolean {
    return this.pendingMarker() === null;
  }

  get canFinish(): boolean {
    return this.state === 'walking' && this.seenSectors >= Math.min(ENOUGH, this.need) && this.markersDone;
  }

  /** 0–1, for a progress bar. */
  get progress(): number {
    const ids = [...this.seenIds];
    const m = ids.length ? ids.filter((id) => this.markerOk(id)).length / ids.length : 0;
    let s = 0;
    for (const v of this.sectors) s += Math.min(1, v);
    return 0.5 * Math.min(1, s / this.need) + 0.5 * m;
  }

  update(f: TableFrame, t: number): void {
    const dt = this.lastT < 0 ? 33 : Math.min(100, t - this.lastT);
    this.lastT = t;
    for (const m of f.markers) if (m.id >= 0 && !m.outlineOnly && !m.byLook) this.seenIds.add(m.id);
    if (this.state === 'off' || this.state === 'done') {
      // a marker the saved calibration does not know: new markers, walk again
      if (this.state === 'off' && this.calibrated && this.newMarker(t)) this.reopen();
      else return;
    }
    const map = this.tracker.map;
    if (map.anchor === null) {
      this.state = 'start';
      this.say(t, 'Calibration: point the camera at the main marker (no dots)');
      return;
    }
    if (this.state === 'start') this.state = 'walking';
    this.placeRing();

    // which side of the table the camera is on, counted only while the pose comes from the markers
    this.current = -1;
    const P = f.pose;
    let big = 0;
    for (const m of f.markers) big = Math.max(big, m.side);
    if (P && !f.coasting && !f.texture && f.rms < Math.max(2.5, 0.04 * big)) {
      const C = cameraCentre(P);
      const dx = C[0] - this.centre[0], dy = C[1] - this.centre[1];
      // looking from straight above tells nothing about the side
      if (C[2] > 0 && Math.hypot(dx, dy) > 0.35 * C[2]) {
        const a = Math.atan2(dy, dx);
        this.current = ((Math.floor(((a + Math.PI) / (2 * Math.PI)) * SECTORS) % SECTORS) + SECTORS) % SECTORS;
        this.sectors[this.current] = Math.min(1, this.sectors[this.current] + dt / SECTOR_MS);
      }
    }

    const pending = this.pendingMarker();
    if (pending === null && this.seenSectors >= this.need) {
      this.finish();
      this.say(t, 'Calibration done: all markers learned', true);
      return;
    }
    if (!P) {
      this.say(t, 'Point back at a marker you have already shown');
      return;
    }
    if (pending) {
      const name = markerName(pending.id);
      this.say(t, pending.why === 'place' ? `Show ${name} together with one already found` : pending.why === 'look' ? `Pass close to ${name}` : `Look at ${name} from another side`);
      return;
    }
    this.say(t, `Walk slowly round the table${this.turnHint(P.R)}`);
  }

  private want = '';
  private wantT = 0;
  /**
   * Shows `text` once it has been what the walk wants for 0.6 s: the pose, the side of the table and the
   * markers in view change from frame to frame near a boundary, and the line must not flicker.
   */
  private say(t: number, text: string, now = false): void {
    if (text !== this.want) (this.want = text), (this.wantT = t);
    if (now || !this.instruction || t - this.wantT >= 600) this.instruction = text;
  }

  /** The first marker that still needs something: placing (seen with a placed one), or its look. */
  private pendingMarker(): { id: number; why: 'place' | 'look' | 'views' } | null {
    const map = this.tracker.map;
    for (const id of this.seenIds) if (!map.markers.get(id)?.placed) return { id, why: 'place' };
    for (const id of this.seenIds) if (!this.tracker.appearance.known(id)) return { id, why: 'look' };
    for (const id of this.seenIds) if (!this.settled(id)) return { id, why: 'views' };
    return null;
  }

  /** Its place settled from views a little apart (the main marker is the origin: always). */
  private settled(id: number): boolean {
    return id === this.tracker.map.anchor || this.tracker.verified.has(id);
  }

  private markerOk(id: number): boolean {
    return !!this.tracker.map.markers.get(id)?.placed && this.tracker.appearance.known(id) && this.settled(id);
  }

  private unknownSince = new Map<number, number>();
  /**
   * A marker seen for over two seconds whose place is not settled: one the saved calibration did not have
   * (new), or one it had that was since forgotten for missing its place (moved).
   */
  private newMarker(t: number): boolean {
    const map = this.tracker.map;
    if (map.anchor === null) {
      this.unknownSince.clear();
      return false;
    }
    for (const id of this.seenIds) {
      if (this.settled(id)) this.unknownSince.delete(id);
      else if (!this.unknownSince.has(id)) this.unknownSince.set(id, t);
      else if (t - this.unknownSince.get(id)! > 2000) return true;
    }
    return false;
  }

  private reopen(): void {
    this.state = 'walking';
    this.unknownSince.clear();
    this.sectors.fill(0);
    this.need = AGAIN;
    // the new line at once, not after the "done" one has been held
    this.instruction = '';
  }

  private placeRing(): void {
    let n = 0, x = 0, y = 0;
    const placed = [...this.tracker.map.markers.values()].filter((m) => m.placed);
    for (const m of placed) (x += m.x), (y += m.y), n++;
    if (!n) return;
    x /= n;
    y /= n;
    let r = 0;
    for (const m of placed) r = Math.max(r, Math.hypot(m.x - x, m.y - y) + 0.7 * m.size);
    this.centre = [x, y];
    this.radius = Math.max(2, r + 1);
  }

  /** Which way round to walk to the nearest side not seen yet: its sign tells left from right on screen. */
  private turnHint(R: number[]): string {
    if (this.current < 0) return ': hold the phone a little lower so it looks across the table';
    let best = 0;
    for (let d = 1; d <= SECTORS / 2 && !best; d++) {
      if (this.sectors[(this.current + d) % SECTORS] < 1) best = d;
      else if (this.sectors[(this.current - d + SECTORS) % SECTORS] < 1) best = -d;
    }
    if (!best) return '';
    // the direction the angle round the table grows, against the camera's right (its x axis in the world)
    const a = ((this.current + 0.5) / SECTORS) * 2 * Math.PI - Math.PI;
    const right: V3 = [R[0], R[1], R[2]];
    const grows = -Math.sin(a) * right[0] + Math.cos(a) * right[1];
    return (best > 0) === grows > 0 ? ', to your right' : ', to your left';
  }
}

function safeStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}
