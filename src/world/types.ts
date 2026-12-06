import type * as THREE from 'three';
import type { VillageState } from './village';
import type { SnowState } from './snow';
import type { WeatherState } from './weather';

/**
 * The contract between the 3D world and whatever hosts it (the AR view, or the standalone sandbox).
 *
 * Card space (the world's own coordinates):
 *   origin at the centre of the drawn rectangle,
 *   +X to the right along the rectangle, +Y up the rectangle, +Z out of the paper towards the viewer,
 *   1 unit = the rectangle's height, so the rectangle spans x ∈ [-aspect/2, aspect/2], y ∈ [-0.5, 0.5].
 *
 * The land that folds out of the card has its own units inside (land units; see `zoom`): at zoom 1 they are
 * card units.
 *
 * Real-world frame: +Y up (against gravity), +Z towards the viewer, +X to the viewer's right. In the AR view
 * this is the camera's frame, assuming the camera is held level.
 *
 * The world brings its own lights. It must not depend on anything outside `src/world/` except `three`.
 */
export interface World {
  /** Add this to the scene; the host positions it so card space lines up with the rectangle. */
  readonly root: THREE.Group;
  /** 0 = folded flat into the card (invisible), 1 = fully unfolded. */
  readonly progress: number;
  /** Time of day in hours, 0..24. */
  readonly timeOfDay: number;
  /**
   * Width / height of the rectangle. The world lays itself out to fit; hosts should settle it while the
   * world is still folded and then hold it, as relayouts hide or show things at the edges.
   */
  setAspect(aspect: number): void;
  /** Unfold (true) or fold back into the card (false). The world animates this itself in `update`. */
  setOpen(open: boolean): void;
  /** Pin the fold progress for inspection (sandbox scrubber); null hands control back to `setOpen`. */
  scrub(progress: number | null): void;
  /**
   * Rotation taking real-world directions into card space (the inverse of the card's orientation). The sun,
   * and anything else that depends on which way is up, follows it. The world smooths it, so hosts can pass
   * the raw per-frame pose.
   */
  setOrientation(q: THREE.Quaternion): void;
  /**
   * The paper's colour as it appears on screen (sRGB, 0..1). While folded the world is drawn in exactly this
   * colour, so it seems to fold out of the paper rather than appear on top of it.
   */
  setPaperColor(rgb: [number, number, number]): void;
  /** Hours, 0..24: sets the sun or moon position and the light. */
  setTimeOfDay(hours: number): void;
  /**
   * The land beyond the paper, seen through the frame (beyond.ts): on by default. Off, the rectangle inside the
   * frame is the plain paper again and the far land costs nothing (not drawn, not updated).
   */
  readonly farLand: boolean;
  setFarLand(on: boolean): void;
  readonly windStrength: number;
  /**
   * Wind, 0 (still) .. 1 (a stiff breeze). A real-world breeze with gusts and a slowly wandering direction;
   * it bends the trees and grass, carries the smoke and leans the flames.
   */
  setWind(strength: number): void;
  /** Where the wind blows towards, degrees around real up (0: to the viewer's right, 90: towards the viewer). */
  readonly windDirection: number;
  setWindDirection(degrees: number): void;
  /** The things that happen now and then (birds, owl, deer, fox, peek, climb, storm, ski), for a dev menu. */
  readonly eventNames: readonly string[];
  /** Which of them are on now. */
  readonly activeEvents: string[];
  /**
   * Starts an event now, whatever the odds and the weather (dev). Returns '' or a note on what still keeps
   * it from showing (e.g. skiing needs snow on the ground; the people only go out by day).
   */
  triggerEvent(name: string): string;
  stopEvent(name: string): void;
  readonly rainAmount: number;
  /**
   * How rainy the clouds are, 0 (dry, white) .. 1 (dark, raining hard). Rain falls from the clouds along real
   * gravity, slanted by the wind, in proportion to this and to the cloud cover (no clouds, no rain), and
   * stops on the ground, roofs and frame.
   */
  setRain(amount: number): void;
  readonly cloudCover: number;
  /** Cloud cover, 0 (clear) .. 1 (overcast): from a few small clouds, growing, until they close into a deck. */
  setClouds(cover: number): void;
  /** Whether the world makes its own weather (see `setAutoWeather`). */
  readonly autoWeather: boolean;
  /**
   * On, the world makes its own weather (weather.ts): cloud cover, rain, the wind and its direction drift
   * over the days as the time of year has them, each world its own pattern, and the setters above are
   * overruled (the getters tell what it is). Off (the default), the host sets them.
   */
  setAutoWeather(on: boolean): void;
  /**
   * A brand-new world's first morning: its own weather (a new pattern), clear for its first hours, and the
   * clock at a little after sunrise (not before `earliest`). Returns the hour set.
   */
  beginFresh(earliest?: number): number;
  /** The morning hour for today: a little after sunrise, not before `earliest` (hours). */
  morning(earliest?: number): number;
  /** Time of year, 0..1 from the start of early spring (eight half-seasons); it moves on with the days. */
  readonly season: number;
  /** Which half-season it is ('early spring' … 'late winter'). */
  readonly seasonName: string;
  /** On to the next time `t` (0..1) of year comes round (the year never goes back by this). */
  setSeason(t: number): void;
  /**
   * Lays the world out for a new aspect, a new zoom, a new pan, or any of them together, in a few steps, to
   * run one a frame (`next()` until done), so no single frame takes the whole cost. What is going on in it is
   * kept, as with `setAspect`. Without `zoom` or `pan` the world keeps the one it has (as far as the new
   * aspect allows).
   */
  layoutSteps(aspect: number, zoom?: number, pan?: number): Iterator<void>;
  /** The card's aspect the world is laid out for (0 before the first layout). */
  readonly aspect: number;
  /**
   * How much the land is magnified, from `minZoom()` (the widest look: three fifths of the landscape's width,
   * the cabin a small thing in the wilderness) to `maxZoom()` (the closest: the cabin still whole on the
   * slab). At 1 a land unit is a card unit. A zoom is for a card as it is found, like its aspect: hosts settle
   * it while the world is still folded and then hold it; the world does not zoom while it is open. Zoomed in,
   * a smaller piece of the same landscape fills the slab, everything on it as much bigger (the people too,
   * walking as many of their own lengths a second); the card's own things (the deck, frame and chains, the
   * clouds and rain) stay as they are.
   */
  readonly zoom: number;
  /** The closest zoom a card of this aspect (default: the present one) allows. */
  maxZoom(aspect?: number): number;
  /** The widest (least) zoom a card of this aspect allows. */
  minZoom(aspect?: number): number;
  /** Lays the world out for a new zoom at once (the sandbox's slider); what is going on is kept. */
  setZoom(zoom: number): void;
  /**
   * How far the view is slid off the cabin, -1 .. 1, any value: 0 centred on it; -1 all the way to the left,
   * so the cabin sits by the slab's right edge and the land to its left shows (at the widest zoom, as far as
   * the bluff); 1 to the right likewise; never past the landscape's ends. Like the zoom it is for a card as it
   * is found (the AR layer reads it off a filled circle drawn in the rectangle: where the circle is across
   * the rectangle, the cabin is across the slab) and held while the world is open.
   */
  readonly pan: number;
  /** Lays the world out for a new pan at once (the sandbox's control); what is going on is kept. */
  setPan(pan: number): void;
  /**
   * What is going on (the people, the snow, the fire, the field, the events, the time of year), as plain data
   * a host can keep (JSON) and give back after a reload with `loadState`, so the world carries on rather than
   * starting over. Changing the aspect keeps it too.
   */
  saveState(): WorldState;
  loadState(state: WorldState): void;
  /**
   * A long time has gone by unseen (more than a minute away): everyone is at home, the campfire is out. The
   * world does this itself when it has been folded that long, and on `loadState` of an old save; a host calls
   * it after a long gap it knows of (a hidden tab).
   */
  settle(): void;
  /** Hours go by at once: the clock and the time of year move on (for time away; the rest stands still). */
  passTime(hours: number): void;
  /**
   * After a long time away (a host's call: closed, folded or hidden over 5 minutes): the first day of the
   * season after the one the year was at, `from` (0..1); or after the present one, if the year has gone past
   * that already. The clock is the host's to set (morning).
   */
  startNextSeason(from: number): void;
  /** Advance animations. `dt` in seconds (hosts clamp it). */
  update(dt: number): void;
  dispose(): void;
}

/** A saved world (World.saveState): plain data, JSON-safe. */
export interface WorldState {
  v: 1;
  /** When it was saved (ms since 1970): time away burns the fire down and dries things. */
  saved: number;
  aspect: number;
  /** The zoom it was laid out at (saves from before there was one: 1). Places in it are landscape coordinates. */
  zoom?: number;
  /** The pan it was laid out at, -1 .. 1 (saves from before there was one: 0, centred). */
  pan?: number;
  season: number;
  wet: { ground: number; things: number };
  field: { rows: string[]; progress: number[]; fromEnd: boolean[] };
  village: VillageState;
  snow: SnowState;
  /** The clock when saved (a host running the day cycle carries on from it). */
  hours?: number;
  /** Years since the world began (`season` is its fraction); older saves: `season`. */
  years?: number;
  /** The world's own weather (its pattern), when it makes it. */
  weather?: WeatherState;
}
