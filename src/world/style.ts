/**
 * MOCK-UP SCAFFOLDING (branch style-mockups): two candidate looks to compare against the present one, chosen
 * with `?style=faceted` or `?style=soft` in the page's address. Not meant to stay: once a look is chosen, its
 * branches become the code and this goes.
 *
 *  - `now`: as it is
 *  - `faceted`: the trees set the rule. Everything flat-shaded, textures nearly flat colour with no relief,
 *    the ground in broad painted patches
 *  - `soft`: the cabin sets the rule. Foliage shaded as soft rounded masses with a leaf texture and relief
 *  - `luminous`: clean and glowing. No grain anywhere: colour comes from smooth gradients (dark and deep at
 *    the foot of things, light and yellow at their tips); leaves and grass let the sun through; warm light
 *    against blue shade; strong, saturated colour; a dense field of grass; more air towards the back
 *  - `unified`: colour only (models, textures and shading as now). The ground darker and greyer, the trees
 *    lighter, the buildings a little lighter, so their brightnesses overlap; one warm light and one cool shade
 *    on everything; every colour drawn a little towards a common one and towards the middle
 *
 * Both candidates also get more difference between sunlit and shaded sides, and lighter trees.
 */
import type { Material } from 'three';

export type Style = 'now' | 'faceted' | 'soft' | 'luminous';
const params = typeof location !== 'undefined' ? new URLSearchParams(location.search) : null;
const asked = params?.get('style') ?? null;
export const STYLE: Style = asked === 'faceted' || asked === 'soft' || asked === 'luminous' ? asked : 'now';
/** The unified palette (`?style=unified`, or `&unified` with any of the looks): colour only, see above. */
export const UNIFIED = asked === 'unified' || !!params?.has('unified');
/**
 * Lighting options (`&light=1..3`), on top of any look:
 *  1: a stronger sun against much less of the light that reaches everywhere (clear lit and shaded sides)
 *  2: the same, and shadows with soft edges that are deepest by what casts them and fade with distance from it
 *  3: stronger still, with those shadows
 */
export const LIGHT = Math.max(0, Math.min(3, Math.round(Number(params?.get('light') ?? 0)) || 0));
/**
 * `&ground`: the ground shows what stands on it. Tall grass grows up against walls, posts, trunks and stones
 * (and the cleared rings round things are gone); needle litter lies under the conifers; the earth is worn
 * where people stand (well, kennel, woodpile, the storehouse's ladder) and bare in a strip along foundations;
 * chips lie round the chopping block; moss at the foot of rocks; and things shade the ground they touch more.
 */
export const GROUND = !!params?.has('ground');
/**
 * With `&ground`, how the meadow's short grass is made (`&grass=`):
 *  - `spikes`: one flat triangle a blade (the first attempt)
 *  - `blades`: clumps of thin blades that bend over
 *  - `cards`: small upright cards, each a cut-out of many thin blades
 *  - `lawn`: the terrain drawn in a few raised layers with a blade pattern cut out of each
 * The taller tufts get thinner, more bent blades in all but `spikes`.
 */
export type Grass = 'spikes' | 'blades' | 'cards' | 'lawn';
const g = params?.get('grass');
export const GRASS: Grass = g === 'blades' || g === 'cards' || g === 'lawn' ? g : 'spikes';
/**
 * `&bounce`: colour carried by the light.
 *  - the light thrown back up by the ground has the colour of the ground under each thing (green by the
 *    meadow, tan by the path), strongest low down
 *  - what the sun lights directly is a little warmer and more vivid; what it does not is cooler and a little
 *    duller, lit by the sky
 */
export const BOUNCE = !!params?.has('bounce');
/**
 * With `&bounce`, how lively the colour is, 0 (the muted, unified look) .. 1 (warm sun, cool shade, full
 * colour). The world sets it from the time of year (liveliest at midsummer, most muted in midwinter) and the
 * weather (a closed sky mutes it).
 */
export const lively = { value: 1 };
/** Nothing of the mock-ups: as it is. */
export const PLAIN = STYLE === 'now' && !UNIFIED && !LIGHT && !GROUND && !BOUNCE;

/**
 * (`luminous`.) Lets the sun through a material's leaves or blades: lit from behind they glow yellow-green,
 * and the light wraps round them instead of stopping where they turn away from it.
 */
export function translucent(m: Material): void {
  if (STYLE !== 'luminous') return;
  const prev = m.onBeforeCompile;
  m.onBeforeCompile = (shader, renderer) => {
    prev.call(m, shader, renderer);
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <lights_fragment_end>',
      `#include <lights_fragment_end>
#if NUM_DIR_LIGHTS > 0
	{
		vec3 sunL = directionalLights[ 0 ].direction;
		float through = saturate( dot( - geometryNormal, sunL ) );
		float wrap = saturate( dot( geometryNormal, sunL ) * 0.5 + 0.5 );
		reflectedLight.directDiffuse += directionalLights[ 0 ].color * material.diffuseColor * RECIPROCAL_PI * ( 0.6 * through + 0.22 * wrap ) * vec3( 1.08, 1.0, 0.5 );
	}
#endif`,
    );
  };
  const key = m.customProgramCacheKey.bind(m);
  m.customProgramCacheKey = () => key() + '|translucent';
}
