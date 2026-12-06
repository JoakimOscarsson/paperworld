/**
 * MOCK-UP SCAFFOLDING (branch style-mockups): two candidate looks to compare against the present one, chosen
 * with `?style=faceted` or `?style=soft` in the page's address. Not meant to stay: once a look is chosen, its
 * branches become the code and this goes.
 *
 *  - `now`: as it is
 *  - `faceted`: the trees set the rule. Everything flat-shaded, textures nearly flat colour with no relief,
 *    the ground in broad painted patches
 *  - `soft`: the cabin sets the rule. Foliage shaded as soft rounded masses with a leaf texture and relief
 *
 * Both candidates also get more difference between sunlit and shaded sides, and lighter trees.
 */
export type Style = 'now' | 'faceted' | 'soft';
const asked = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('style') : null;
export const STYLE: Style = asked === 'faceted' || asked === 'soft' ? asked : 'now';
