/**
 * The look of the world, as chosen from the style mock-ups (December 2026; they are kept on the branch
 * `style-mockups`): faceted surfaces in nearly flat colour, one palette drawn together, a strong sun against
 * little fill, a ground with body that things blend into, thin-bladed grass, colour carried by the light.
 *
 * These constants are what is left of the mock-ups' switches while their branches are folded into the code:
 * each names one decision, and the code still asks them.
 */
export type Style = 'now' | 'faceted' | 'soft' | 'luminous';
export const STYLE = 'faceted' as Style;
/** The unified palette. */
export const UNIFIED = true as boolean;
/** A stronger sun against much less of the light that reaches everywhere. */
export const LIGHT = 1 as number;
/** The ground shows what stands on it, and things blend into it. */
export const GROUND = true as boolean;
export type Grass = 'spikes' | 'blades' | 'cards' | 'lawn';
export const GRASS = 'blades' as Grass;
/** Colour carried by the light: the ground's own thrown back up, warm sun against cool shade. */
export const BOUNCE = true as boolean;
/** Nothing of the new look (false: it is the look). */
export const PLAIN = false as boolean;

/**
 * How lively the colour is, 0 (muted, drawn together) .. 1 (warm sun, cool shade, full colour). The world sets
 * it from the time of year (liveliest at midsummer, most muted in midwinter) and the weather (a closed sky
 * mutes it).
 */
export const lively = { value: 1 };
