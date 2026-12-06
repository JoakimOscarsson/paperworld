/**
 * The look of the world (chosen from the style mock-ups of December 2026, kept on the branch `style-mockups`):
 * faceted surfaces in nearly flat colour (build.ts, textures.ts), one palette drawn together (paper.ts), a
 * strong sun against little fill (sky.ts), a ground with body that things blend into (terrain.ts,
 * groundBlend.ts), thin-bladed grass that bends as one field (scenery.ts, sway.ts), and colour carried by
 * the light: the ground's own thrown back up, warm sun against cool shade (groundBlend.ts).
 *
 * What of it changes while the world runs is here.
 */

/**
 * How lively the colour is, 0 (muted, drawn together) .. 1 (warm sun, cool shade, full colour). The world sets
 * it from the time of year (liveliest at midsummer, most muted in midwinter) and the weather (a closed sky
 * mutes it).
 */
export const lively = { value: 1 };
