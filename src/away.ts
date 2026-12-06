/**
 * Time away from the world (closed, folded, or a hidden tab): how long the life on the slab goes on unseen,
 * and when it is a new season instead.
 *
 * - under a minute: everything goes on as if watched
 * - longer: only the clock and the year go on; opened again, everyone is at home and the fire is out
 * - over 5 minutes: it opens in the morning of the first day of the next season
 */
/** Seconds the life on the slab goes on unseen (the world's own limit is the same: LIVE_UNSEEN_S). */
export const LIVE_UNSEEN_S = 60;
/** Away longer than this (seconds), it is the next season. */
export const NEW_SEASON_AFTER_S = 300;
/** …in the morning, at this hour. */
export const MORNING = 8;
