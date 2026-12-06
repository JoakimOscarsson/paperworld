/**
 * The land beyond the paper (experiment): the drawn rectangle, inside its frame of iron bars, is a window
 * into a wide plain behind the card. The slab folds out in front of it; through the frame you look past the
 * slab's back edge into open country that goes on behind the paper and to the sides, as far as the air lets
 * you see.
 *
 * - **The window**: a mask over the rectangle (`mask`, card space) marks its pixels in the stencil buffer,
 *   drawn before anything else; everything out here is drawn only where it is marked. A host that draws its
 *   own paper (the sandbox) draws it only where it is not (stencil ≠ 1), so the paper is open inside the
 *   frame. In AR there is nothing to open: the camera's picture is under the canvas.
 * - **The land**: in land units like the slab (the group is scaled by the zoom), with y = 0 the soil's top at
 *   the hinge, x centred on the slab, z negative going away behind the paper. Near the paper the ground is
 *   the landscape's own (terrain.ts `ground`), so it carries on from the slab's back edge; further out it
 *   eases into a gently rolling plain with a few low hills far off.
 * - **The air**: aerial perspective, continuous along every ray (no layers): for each pixel the air between
 *   the paper and what is seen there, thickest at the ground and thinning upwards (an exponential with
 *   height, integrated along the ray), patchy (a drifting noise over the ground), and thickening faster than
 *   the distance (`AIR.curve`), so the near plain is clear and by `FAR` the ground is gone. Seen through
 *   a little air things take the sky's blue; through much, the pale haze of the horizon; towards the sun the
 *   air is brighter and warmer (forward scattering). It starts as thick as the slab's own haze is at its back
 *   edge (paper.ts), so the two meet without a step. Behind it all, the sky: a backdrop from the haze at the
 *   horizon to the sky's colour overhead, with a glow round the sun.
 */
import * as THREE from 'three';
import { rng } from './build';
import { fbm, ground, INSET, PALETTE, smooth, type View } from './terrain';
import { birchTreeLite, pineTreeLite, spruceTreeLite, type TreeGeo } from './trees';
import type { SeasonState } from './season';
import { CloudLayer } from './clouds';

/** Where the soil's top meets the paper (card units): the slab's hinge. */
const HINGE_Y = -0.5 + INSET;

/** Where the sky's backdrop stands (land units behind the paper): nothing on the ground is seen beyond it. */
const FAR = 11;
/**
 * The air (land units): `density` at the ground, `height` over which it thins to a third, `thin` the little
 * there is high up, `curve` how much faster than the distance it thickens (1: as real air).
 */
const AIR = { density: 0.22, height: 4, thin: 0.03, curve: 1.6 };
/** The land reaches this far behind the backdrop (no gap under it). */
const GROUND_END = FAR + 0.6;
/** Half the plain's width (land units): wide enough to look into it at a slant through the frame. */
const HALF = 34;
/** The ground's grid: fine near the paper and in the middle, coarse far off and out at the sides. */
const NX = 170, NZ = 96;
const gridX = (j: number) => {
  const u = (j / NX) * 2 - 1;
  return Math.sign(u) * Math.pow(Math.abs(u), 2.1) * HALF;
};
const gridZ = (i: number) => -GROUND_END * Math.pow(i / NZ, 1.9);
/**
 * For culling, the land is cut into bands across the view (each `ROWS` of the grid's rows deep) and each
 * band into bins side to side (`COLS` of its columns wide). Each frame a band draws only the run of bins the
 * frame lets the eye see at its depth (one draw call a band, its draw range set to that run), and nothing
 * if all of it is below or above what the frame shows. Most of the land is off to the sides at any time.
 */
const ROWS = 8, COLS = 10;
const BANDS = NZ / ROWS, BINS = Math.ceil(NX / COLS);
const BIN_X = Array.from({ length: BINS + 1 }, (_, b) => gridX(Math.min(NX, b * COLS)));
/** The bin x falls in. */
const binOf = (x: number) => {
  let b = 0;
  while (b < BINS - 1 && x > BIN_X[b + 1]) b++;
  return b;
};

/** A band of the land: its depth, how high what is in it reaches, and its two meshes with where each bin starts in them. */
interface Band {
  z0: number;
  z1: number;
  y0: number;
  y1: number;
  ground: THREE.Mesh;
  /** Where each bin's triangles start in the ground's index (BINS + 1 entries). */
  gAt: number[];
  tips: THREE.Mesh;
  /** Where each bin's tree tips start (vertices, BINS + 1 entries). */
  tAt: number[];
}

/**
 * Ridges across the view, one behind another (land units): `z` the crest's distance behind the paper, `h` its
 * height, `w` how wide it is front to back. Each stands a little higher than the one before, so its crest
 * shows over it from where a card is usually seen (a little above the land, looking across it): overlapping ridgelines, each a step further into the air.
 */
const RIDGES = [
  { z: -1.5, h: 0.1, w: 0.45 },
  { z: -2.7, h: 0.16, w: 0.65 },
  { z: -4.2, h: 0.24, w: 0.9 },
  { z: -6.0, h: 0.38, w: 1.15 },
  { z: -8.0, h: 0.6, w: 1.4 },
  { z: -10.2, h: 0.95, w: 1.7 },
];

/** How far up a ridge (0 at the valley floor, 1 at its crest) a point is, for the woods on it. */
function ridgeShare(x: number, z: number): number {
  let best = 0;
  for (const r of RIDGES) best = Math.max(best, ridgeAt(r, x, z) / r.h);
  return best;
}

/** One ridge's height at (x, z): its crest wandering front to back, rising into tops and dipping into saddles. */
function ridgeAt(r: (typeof RIDGES)[number], x: number, z: number): number {
  const k = -r.z;
  const crest = r.z + 0.25 * r.w * fbm(x * (0.9 / k) + k, k);
  const d = (z - crest) / r.w;
  const along = 0.7 + 0.45 * fbm(x * (1.4 / Math.sqrt(k)) - 2 * k, 3.7 * k);
  // (a steeper face towards the viewer, a longer back slope)
  return r.h * along * Math.exp(-(d > 0 ? 3.2 : 1.6) * d * d);
}

/** The land's own height out here (land units): a valley floor, and the ridges over it (the higher wins, softly). */
function plain(x: number, z: number): number {
  let h = 0.02 + 0.015 * fbm(x * 1.7, z * 1.7);
  for (const r of RIDGES) {
    const v = ridgeAt(r, x, z);
    h = Math.max(h, v) + 0.06 * Math.min(h, v);
  }
  return h;
}

/** The woods' colour seen from afar (as the trees' own greens, two shades). */
const CANOPY = [new THREE.Color('#3a5433'), new THREE.Color('#44603a')];
/** The seasons out here: conifers in hard cold, birch crowns in leaf and bare (linear). */
const WINTER_WOODS = new THREE.Color(0.86, 0.9, 0.94);
const BIRCH_GREEN = new THREE.Color('#8ca552');
const BIRCH_BARE = new THREE.Color('#8a7f74');
/**
 * The celestial pole in the real world (y up, z towards the viewer): the sun is in front at noon, so that is
 * south and the pole is behind the viewer, 60° up (a northern land).
 */
const POLE = new THREE.Vector3(0, Math.sin(Math.PI / 3), Math.cos(Math.PI / 3));
/**
 * The far clouds' layer (its own units, CLOUD_S land units each): CLOUD_W wide and CLOUD_D deep before its
 * overhang, its middle at CLOUD_Y (the clouds' bases CLOUD_S × (CLOUD_Y + 0.82) over the hinge, ~1.5), the
 * layer moved CLOUD_Z behind the paper so it covers from just behind the paper to the backdrop.
 */
const CLOUD_S = 2.6, CLOUD_W = 3, CLOUD_D = 2.4, CLOUD_Y = -0.3, CLOUD_Z = -6.4 - (CLOUD_D / 2) * CLOUD_S;

/**
 * Where the woods are (0 meadow .. 1 woods): big patches of forest and open meadow from low-frequency noise,
 * more of it up on the ridges than down on the valley floors, with ragged edges (a finer noise) and small
 * clearings. One map for everything out here: the near trees, the far tree tips and the ground's colour.
 */
function woodsAt(x: number, z: number): number {
  const f = 0.55 * fbm(x * 0.42 + 11, z * 0.42 - 7) + 0.22 * fbm(x * 1.5 - 4, z * 1.5 + 2) + 0.1 * fbm(x * 5, z * 5) + 0.35 * (ridgeShare(x, z) - 0.5);
  return smooth(0.02, 0.14, f);
}

/** The ground out here where it is the plain's alone: the ridges, and over their woods a lumpy canopy. */
function farHeight(x: number, z: number): number {
  return plain(x, z) + 0.06 * woodsAt(x, z) * (0.5 + 0.5 * fbm(x * 9, z * 9)) * smooth(-0.6, -1.6, z);
}

/** How much of the plain (rather than the landscape) there is at distance z behind the paper. */
const toPlain = (z: number) => smooth(-0.02, -0.5, z);

/** The noise texture's lattice: cells across it at its coarsest octave (it tiles). */
const NOISE_CELLS = 16;

/** Tiling value noise in three octaves, two independent ones in R and G (cheaper than noise in the shader). */
function noiseTexture(size = 256): THREE.DataTexture {
  const data = new Uint8Array(size * size * 4);
  const octave = (cells: number, seed: number) => {
    const R = rng(seed), v = new Float32Array(cells * cells).map(() => R());
    const at = (i: number, j: number) => v[((j + cells) % cells) * cells + ((i + cells) % cells)];
    return (x: number, y: number) => {
      const fx = (x / size) * cells, fy = (y / size) * cells;
      const i = Math.floor(fx), j = Math.floor(fy);
      let u = fx - i, w = fy - j;
      u = u * u * (3 - 2 * u);
      w = w * w * (3 - 2 * w);
      return (at(i, j) * (1 - u) + at(i + 1, j) * u) * (1 - w) + (at(i, j + 1) * (1 - u) + at(i + 1, j + 1) * u) * w;
    };
  };
  const fbm = (seed: number) => {
    const o = [octave(NOISE_CELLS, seed), octave(NOISE_CELLS * 2, seed + 1), octave(NOISE_CELLS * 4, seed + 2)];
    return (x: number, y: number) => 0.5 * o[0](x, y) + 0.3 * o[1](x, y) + 0.2 * o[2](x, y);
  };
  const a = fbm(11), b = fbm(23);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      data[i] = Math.round(a(x, y) * 255);
      data[i + 1] = Math.round(b(x, y) * 255);
      data[i + 3] = 255;
    }
  const t = new THREE.DataTexture(data, size, size);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.magFilter = THREE.LinearFilter;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.generateMipmaps = true;
  t.needsUpdate = true;
  return t;
}

/** What a material out here is, for what the seasons do to it (`patch`). */
type Kind = 'ground' | 'tips' | 'leaves' | 'birch' | 'wood' | 'sky';
/** How a kind says what it is to the shader: woods (0..1) and birch (0..1), or its own attribute. */
const KIND_VERTEX: Record<Kind, string> = {
  ground: 'vKind = aKind;',
  tips: 'vKind = aKind;',
  leaves: 'vKind = vec2( 1.0, 0.0 );',
  birch: 'vKind = vec2( 1.0, 1.0 );',
  wood: 'vKind = vec2( 0.0, 0.0 );',
  sky: 'vKind = vec2( 0.0 );',
};

/**
 * The time of year, snow, wet and the clouds' shade, per vertex (the facets are big enough that nobody sees
 * the difference, and it is a fraction of the work per pixel): meadows take the grass's seasonal tint, woods
 * theirs; birches among them leaf, turn and go bare; snow lies on what faces up (a little on the trees);
 * wet darkens; the clouds' shade drifts over.
 */
const SEASON_VERTEX = /* glsl */ `
uniform sampler2D uBNoise;
uniform vec3 uBMeadow;
uniform vec3 uBWoods;
uniform vec4 uBBirch;
uniform float uBSnow;
uniform float uBSnowTrees;
uniform float uBWet;
uniform float uBShade;
uniform vec2 uBCloudDrift;
varying vec4 vSeason;
varying vec2 vSnowBirch;
void beyondSeasonV( vec3 at, float up, float apex ) {
	float n = texture2D( uBNoise, at.xz * 0.8 ).r;
	// patches at two sizes: where the snow lies first and where last
	float m = 0.6 * texture2D( uBNoise, at.xz * 0.23 + 3.1 ).g + 0.4 * n;
	// snow as on the slab (snow.ts): on the open ground by how deep it lies there; on trees (and the woods'
	// canopy seen from afar) by the quicker cover things get, on what faces up
	// open ground fills in patch by patch as it deepens (the hollows and lee first), on what is level
	float ground = smoothstep( m * 1.1 - 0.12, m * 1.1 + 0.08, uBSnow ) * smoothstep( 0.45, 0.8, up + ( n - 0.5 ) * 0.4 );
	// trees: a far tree tip (a flat shape facing the paper) takes it on its top, crowns and the woods' canopy
	// on what faces up; patchy, as the cover builds
	float trees = smoothstep( 0.0, 0.3, uBSnowTrees * ( 1.0 + 0.8 * apex ) - ( 1.0 - up ) * 0.7 - m * 0.35 + 0.15 );
	float snow = mix( ground, trees, vKind.x );
	float shade = smoothstep( 0.5, 0.66, texture2D( uBNoise, at.xz * 0.045 + uBCloudDrift * 1.7 ).r );
	vSeason = vec4( mix( uBMeadow, uBWoods, vKind.x ), ( 1.0 - 0.2 * uBWet * ( 1.0 - snow ) ) * ( 1.0 - uBShade * shade ) );
	vSnowBirch = vec2( snow, vKind.x * vKind.y * uBBirch.a );
}
`;

const GLSL_COMMON = /* glsl */ `
uniform vec3 uBEye;
uniform vec4 uBAirK;
uniform vec3 uBHorizon;
uniform vec3 uBZenith;
uniform vec3 uBUp;
uniform vec3 uBSun;
uniform vec3 uBSunCol;
uniform vec2 uBDrift;
uniform float uBAir;
uniform float uBStart;
uniform sampler2D uBNoise;
uniform vec3 uBMeadow;
uniform vec3 uBWoods;
uniform vec4 uBBirch;
uniform float uBSnow;
uniform float uBWet;
uniform float uBShade;
uniform vec4 uBClouds;
uniform vec2 uBCloudDrift;
uniform mat3 uBStarRot;
uniform vec4 uBMoon;
uniform float uBNight;
uniform float uBTime;
varying vec3 vBeyond;
varying vec2 vKind;
// the stars in a direction of the real sky (turned with the night): one in a cell of a grid on a cube round
// the eye, at a random place in it, a few bright and most faint, bluish or yellowish, twinkling; more of them,
// and a faint glow, along the Milky Way
vec3 beyondStars( vec3 d ) {
	vec3 a = abs( d );
	vec2 uv;
	float face;
	if ( a.x >= a.y && a.x >= a.z ) { uv = d.yz / a.x; face = sign( d.x ); }
	else if ( a.y >= a.z ) { uv = d.xz / a.y; face = 2.0 * sign( d.y ); }
	else { uv = d.xy / a.z; face = 3.0 * sign( d.z ); }
	float band = exp( - pow( dot( d, normalize( vec3( 0.35, 0.55, - 0.76 ) ) ) / 0.2, 2.0 ) );
	vec3 glow = vec3( 0.55, 0.6, 0.78 ) * band * ( 0.025 + 0.06 * texture2D( uBNoise, uv * 1.3 + face ).r );
	uv *= 110.0;
	vec2 cell = floor( uv ), f = fract( uv );
	float h = fract( sin( dot( cell + face * 31.7, vec2( 12.9898, 78.233 ) ) ) * 43758.5453 );
	float cut = 0.9 - 0.06 * band;
	if ( h < cut ) return glow;
	float h2 = fract( h * 137.13 ), h3 = fract( h * 311.71 );
	float b = pow( ( h - cut ) / ( 1.0 - cut ), 3.0 );
	float r = length( f - vec2( 0.2 + 0.6 * h2, 0.2 + 0.6 * h3 ) );
	float tw = 0.75 + 0.25 * sin( uBTime * ( 1.5 + 4.0 * h2 ) + h3 * 40.0 );
	float star = smoothstep( 0.09 + 0.12 * b, 0.0, r ) * ( 0.55 + 1.4 * b ) * tw;
	return glow + mix( vec3( 0.78, 0.86, 1.0 ), vec3( 1.0, 0.9, 0.76 ), h3 ) * star;
}
// the sky in a direction (as on screen, sRGB): haze at the horizon, the sky's colour overhead, a glow round the sun
vec3 beyondSky( vec3 dir ) {
	float e = dot( dir, uBUp );
	// (by night the horizon's glow is dimmer, the sky above it near black)
	vec3 c = mix( mix( uBHorizon, uBZenith * 2.2, 0.55 * uBNight ), uBZenith, smoothstep( -0.02, mix( 0.6, 0.3, uBNight ), e ) );
	float s = max( dot( dir, uBSun ), 0.0 );
	c += uBSunCol * ( 0.55 * pow( s, 60.0 ) + 0.18 * pow( s, 7.0 ) ) * ( 1.0 - uBClouds.y );
	// by night: the stars (dimmer low down, where the air is thick), and the moon, a pale disc with a halo
	if ( uBNight > 0.01 ) {
		c += beyondStars( uBStarRot * dir ) * uBNight * smoothstep( - 0.02, 0.25, e );
		float m = dot( dir, uBMoon.xyz );
		c += vec3( 0.93, 0.92, 0.86 ) * ( smoothstep( 0.99935, 0.9996, m ) + 0.12 * pow( max( m, 0.0 ), 300.0 ) + 0.05 * pow( max( m, 0.0 ), 20.0 ) ) * uBMoon.w;
	}
	// (the clouds are the world's own, a layer of them over the land out here: CloudLayer. Overcast, the sky
	// behind them is their grey)
	float lum = dot( uBHorizon, vec3( 0.3333 ) );
	vec3 grey = vec3( lum * 1.02 ) * mix( 1.0, 0.6, uBClouds.z );
	return mix( c, grey, clamp( 1.6 * uBClouds.y + 0.35 * uBClouds.x * uBClouds.z, 0.0, 1.0 ) * smoothstep( - 0.1, 0.25, e ) );
}
// the time of year, snow and wet on its colour (worked out per vertex: SEASON_VERTEX)
varying vec4 vSeason;
varying vec2 vSnowBirch;
void beyondSeason( inout vec3 c ) {
	c *= vSeason.rgb;
	c = mix( c, uBBirch.rgb, vSnowBirch.y );
	c = mix( c, vec3( 0.86, 0.88, 0.92 ), vSnowBirch.x );
	c *= vSeason.a;
}// the air between the paper and this point, over its colour (as on screen)
vec3 beyondAir( vec3 col, float sky ) {
	vec3 ray = vBeyond - uBEye;
	float len = length( ray );
	// the part of the ray behind the paper: from where it passes the paper (z = 0) to the point
	float t0 = ray.z < 0.0 ? clamp( - uBEye.z / ray.z, 0.0, 1.0 ) : 1.0;
	vec3 S = uBEye + ray * t0;
	float L = len * ( 1.0 - t0 );
	// the air thins upwards: its density integrated along the ray, over the ray's length (1 at the ground)
	float H = uBAirK.y;
	float yS = max( S.y, - 0.3 ), yP = max( vBeyond.y, - 0.3 ), dy = yP - yS;
	float low = abs( dy ) > 1e-3 ? H * ( exp( - yS / H ) - exp( - yP / H ) ) / dy : exp( - yS / H );
	// patchy: thicker and thinner over the ground, drifting with the wind
	vec2 mid = 0.5 * ( S.xz + vBeyond.xz );
	float n = 0.6 * texture2D( uBNoise, mid * 0.06 + uBDrift ).r + 0.4 * texture2D( uBNoise, mid * 0.19 - 1.7 * uBDrift ).g;
	float reach = pow( L / ${FAR.toFixed(1)}, uBAirK.w ) * ${FAR.toFixed(1)};
	float depth = reach * ( uBAirK.x * low * mix( 0.45, 1.55, n ) + uBAirK.z ) * uBAir;
	float seen = exp( - depth ) * ( 1.0 - uBStart );
	// the sky: as much air as the land's at the horizon, thinning fast above it (a ray up into the sky leaves
	// the air within a short way; through the backdrop's plane it would not)
	if ( sky > 0.5 ) {
		depth = 3.5 * uBAir * exp( - 9.0 * max( dot( ray / len, uBUp ), 0.0 ) );
		seen = exp( - depth );
	}
	float s = max( dot( ray / len, uBSun ), 0.0 );
	vec3 air = mix( mix( uBZenith, uBHorizon, 0.2 ), uBHorizon, 1.0 - exp( - 0.45 * depth ) );
	air += uBSunCol * ( 0.5 * pow( s, 10.0 ) + 0.18 * pow( s, 3.0 ) );
	return mix( air, col, seen );
}
`;

export class Beyond {
  /** Everything here; the host adds it to the world's root (card space). */
  readonly object = new THREE.Group();
  /** The window: marks the rectangle in the stencil buffer (card space). */
  readonly mask: THREE.Mesh;
  /** The land and the air, land units: at the hinge, scaled by the zoom. */
  readonly far = new THREE.Group();
  /** What rises out of the plain as the world unfolds (y scaled by the rise). */
  private land = new THREE.Group();
  /** The clouds over the land out here (the world drives them like its own: index.ts). */
  readonly clouds = new CloudLayer(77);
  private cloudGroup = new THREE.Group();
  /** The ground and the far woods' tree tips, band by band (see `BANDS` and `cull`). */
  private bands: Band[] = [];
  /** The frame's rectangle (aspect) and the zoom, for the culling. */
  private aspect = 1.4;
  private zoom = 1;
  private backdrop: THREE.Mesh;
  private trees: { wood: THREE.InstancedMesh; leaves: THREE.InstancedMesh; items: { x: number; z: number; s: number; w: number; rot: number }[] }[] = [];
  private view: View | null = null;
  private uniforms = {
    uViewToBeyond: { value: new THREE.Matrix4() },
    uBEye: { value: new THREE.Vector3() },
    uBAirK: { value: new THREE.Vector4(AIR.density, AIR.height, AIR.thin, AIR.curve) },
    /** How thick the slab's own haze is at its back edge, where this air starts. */
    uBStart: { value: 0 },
    uBHorizon: { value: new THREE.Vector3(0.85, 0.88, 0.92) },
    uBZenith: { value: new THREE.Vector3(0.55, 0.68, 0.85) },
    uBUp: { value: new THREE.Vector3(0, 1, 0) },
    uBSun: { value: new THREE.Vector3(0, 1, 0) },
    uBSunCol: { value: new THREE.Vector3() },
    uBDrift: { value: new THREE.Vector2() },
    /** How thick the air is over all (dev: 0 clear .. 1 as designed .. more). */
    uBAir: { value: 1 },
    uBNoise: { value: noiseTexture() },
    /** The time of year's tint on meadows and on woods (linear, multiplied in). */
    uBMeadow: { value: new THREE.Color(1, 1, 1) },
    uBWoods: { value: new THREE.Color(1, 1, 1) },
    /** The birches' crowns now (linear) and how much of them shows. */
    uBBirch: { value: new THREE.Vector4(0.5, 0.6, 0.3, 0.85) },
    /** How much snow lies (0..1), how wet the ground is. */
    uBSnow: { value: 0 },
    /** The quicker cover of snow on things (snow.ts `props`): the trees and the woods out here. */
    uBSnowTrees: { value: 0 },
    uBWet: { value: 0 },
    /** How dark the clouds' shade is where it falls. */
    uBShade: { value: 0 },
    /** The sky: cloud cover, overcast, how rainy (dark) the clouds are, how much of the night's stars show. */
    uBClouds: { value: new THREE.Vector4() },
    uBCloudDrift: { value: new THREE.Vector2() },
    /** From card space to the night sky's own frame (the real sky, turned with the hours). */
    uBStarRot: { value: new THREE.Matrix3() },
    /** Towards the moon (card space) and how much of it shows. */
    uBMoon: { value: new THREE.Vector4(0, 1, 0, 0) },
    uBNight: { value: 0 },
    uBTime: { value: 0 },
  };
  /** How thick the haze is (1 = as designed). */
  get air(): number {
    return this.airDev;
  }
  set air(v: number) {
    this.airDev = v;
  }

  constructor() {
    // ── the window
    this.mask = new THREE.Mesh(
      new THREE.PlaneGeometry(1, 1),
      new THREE.MeshBasicMaterial({
        colorWrite: false,
        depthWrite: false,
        stencilWrite: true,
        stencilRef: 1,
        stencilFunc: THREE.AlwaysStencilFunc,
        stencilZPass: THREE.ReplaceStencilOp,
      }),
    );
    // (drawn first of all, so whatever is in front of the paper draws over the land beyond)
    this.mask.renderOrder = -1000;
    this.mask.userData.paperTint = true;
    this.object.add(this.mask);

    this.far.position.y = HINGE_Y;
    this.far.add(this.land);
    this.object.add(this.far);

    // per camera, before anything out here is drawn: the view → land-beyond transform and the eye in it
    const sync = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial({ colorWrite: false, depthWrite: false }));
    sync.frustumCulled = false;
    sync.renderOrder = -2000;
    sync.userData.paperTint = true;
    const inv = new THREE.Matrix4();
    sync.onBeforeRender = (_r, _s, camera) => {
      inv.copy(this.far.matrixWorld).invert();
      this.uniforms.uViewToBeyond.value.multiplyMatrices(inv, camera.matrixWorld);
      this.uniforms.uBEye.value.setFromMatrixPosition(camera.matrixWorld).applyMatrix4(inv);
      this.cull(this.uniforms.uBEye.value);
    };
    this.object.add(sync);

    // ── the plain (built for each view: near the paper it follows the landscape)
    const groundMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.95, flatShading: true, side: THREE.DoubleSide });

    // ── real trees only near the paper; further off, tree tips scattered through the woods
    this.plantTrees();
    const lineMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.95, side: THREE.DoubleSide });
    for (let k = 0; k < BANDS; k++) {
      const band: Band = {
        z0: gridZ((k + 1) * ROWS),
        z1: gridZ(k * ROWS),
        y0: 0,
        y1: 0,
        ground: new THREE.Mesh(new THREE.BufferGeometry(), groundMat),
        gAt: new Array(BINS + 1).fill(0),
        tips: new THREE.Mesh(new THREE.BufferGeometry(), lineMat),
        tAt: new Array(BINS + 1).fill(0),
      };
      for (const m of [band.ground, band.tips]) {
        m.frustumCulled = false;
        this.land.add(m);
      }
      this.bands.push(band);
    }
    this.buildFarWoods();

    // ── the sky, where the ground is lost in the air
    const sky = new THREE.MeshBasicMaterial({ color: '#ffffff' });
    // (the night sky stays deep: not drawn together towards the palette's middle as the land is, paper.ts)
    sky.userData.deepSky = true;
    this.backdrop = new THREE.Mesh(new THREE.PlaneGeometry(2 * HALF * 1.3, 60), sky);
    this.backdrop.position.set(0, 28, -FAR - 0.25);
    this.backdrop.frustumCulled = false;
    this.far.add(this.backdrop);

    // ── the clouds: the world's own kind (clouds.ts), a second layer of them over the land out here, CLOUD_S
    // times as big as the one over the slab (and as far off, so they look alike), drawn only through the
    // window, in the air like everything out here
    this.cloudGroup.scale.setScalar(CLOUD_S);
    this.cloudGroup.position.z = CLOUD_Z;
    this.cloudGroup.add(this.clouds.object);
    this.clouds.layout(CLOUD_W, CLOUD_D, CLOUD_Y);
    const cm = this.clouds.material;
    cm.stencilWrite = true;
    cm.stencilRef = 1;
    cm.stencilFunc = THREE.EqualStencilFunc;
    cm.stencilFail = cm.stencilZFail = cm.stencilZPass = THREE.KeepStencilOp;
    // (drawn before the slab's clouds, renderOrder 3: further off. Only on the puffs, never on a group: a
    // group's renderOrder outranks its children's and would put this whole layer after the near clouds)
    this.clouds.object.traverse((o) => {
      if ((o as THREE.Points).isPoints) o.renderOrder = 2;
    });
    this.far.add(this.cloudGroup);

    this.patch(groundMat, 'ground');
    this.patch(lineMat, 'tips');
    this.patch(sky, 'sky');
    for (const t of this.trees) for (const m of [t.wood.material, t.leaves.material] as THREE.Material[]) this.patch(m, m.userData.beyond as Kind);
    // (drawn after the slab and everything else in front of the paper: what they hide is never shaded)
    this.far.traverse((o) => {
      if ((o as THREE.Mesh).isMesh) o.renderOrder = 500;
    });

  }

  private plantTrees(): void {
    const R = rng(431);
    type Sp = 'spruce' | 'pine' | 'birch';
    const geos: Record<Sp, TreeGeo> = { spruce: spruceTreeLite(901), pine: pineTreeLite(907), birch: birchTreeLite(913) };
    const shades: Record<Sp, string[]> = {
      spruce: ['#3d5a35', '#355030', '#44633b', '#2f4a2c'],
      pine: ['#3e5638', '#46603d', '#384f33'],
      birch: ['#7f9a4a', '#8ca552', '#93a95a', '#76924a'],
    };
    const bark: Record<Sp, string> = { spruce: '#5a4636', pine: '#7d4f36', birch: '#d8d3c6' };
    const items: Record<Sp, { x: number; z: number; s: number; w: number; rot: number; c: THREE.Color }[]> = { spruce: [], pine: [], birch: [] };
    const plant = (x: number, z: number, size = 1) => {
      if (z > -0.35) return;
      const roll = R();
      const sp: Sp = roll < 0.22 ? 'birch' : roll > 0.85 ? 'pine' : 'spruce';
      const h = (sp === 'pine' ? 0.24 + R() * 0.1 : sp === 'birch' ? 0.17 + R() * 0.09 : 0.16 + R() * 0.15) * size;
      const w = h * (sp === 'spruce' ? 0.48 + R() * 0.14 : sp === 'pine' ? 0.7 : 0.75);
      const c = new THREE.Color(shades[sp][Math.floor(R() * shades[sp].length)]);
      c.offsetHSL((R() - 0.5) * 0.03, (R() - 0.5) * 0.12, (R() - 0.5) * 0.07);
      items[sp].push({ x, z, s: h, w, rot: R() * 6.28, c });
    };
    // real trees only near the paper, where the woods map has them (and now and then one alone out on the
    // meadow); further off the woods are tree tips and canopy (buildFarWoods, buildGround)
    const W = rng(77);
    for (let i = 0; i < 2600; i++) {
      const z = -0.4 - 1.1 * Math.pow(W(), 1.2);
      const x = (W() - 0.5) * 2 * (0.9 + 1.5 * -z);
      const p = 0.015 + 0.5 * woodsAt(x, z);
      if (W() > p) continue;
      plant(x, z, 0.9 + 0.3 * W());
    }

    for (const sp of Object.keys(items) as Sp[]) {
      const list = items[sp];
      const wood = new THREE.InstancedMesh(geos[sp].wood, new THREE.MeshStandardMaterial({ color: bark[sp], roughness: 0.9, flatShading: true }), list.length);
      const leaves = new THREE.InstancedMesh(geos[sp].leaves, new THREE.MeshStandardMaterial({ color: '#ffffff', roughness: 0.95, flatShading: true }), list.length);
      (wood.material as THREE.Material).userData.beyond = 'wood';
      (leaves.material as THREE.Material).userData.beyond = sp === 'birch' ? 'birch' : 'leaves';
      list.forEach((it, i) => leaves.setColorAt(i, it.c));
      for (const m of [wood, leaves]) {
        m.frustumCulled = false;
        this.land.add(m);
      }
      this.trees.push({ wood, leaves, items: list });
    }
  }

  /** The height of the ground out here (land units) at (x, z), for this view. */
  private heightAt(x: number, z: number, v: View): number {
    const k = toPlain(z);
    const p = farHeight(x, z);
    return k >= 1 ? p : ground(v.x0 + x, v.z0 + z).h * (1 - k) + p * k;
  }

  /**
   * Woods too far off to draw tree by tree: a flat tree shape (one triangle, facing the paper) wherever the
   * woods map has woods, scattered at random, of many heights. Candidates are spread evenly over the width
   * the window can see at each distance, so they thin out on the ground with distance as each covers more
   * of it (the canopy's colour fills in between, buildGround); extra ones along each ridge's crest keep its
   * edge against the sky a ragged treeline. A triangle a tree where a mesh would be some ninety. They stand
   * where the ground is the plain's alone (behind `toPlain`), the same for every view: built once.
   */
  private buildFarWoods(): void {
    const R = rng(907);
    const pos: number[] = [], col: number[] = [], birch: number[] = [];
    const c = new THREE.Color();
    const reach = (z: number) => 0.9 + 1.6 * -z;
    const tip = (x: number, z: number) => {
      if (R() > woodsAt(x, z)) return;
      const th = (0.12 + 0.1 * R() + (R() < 0.12 ? 0.08 : 0)) * (1 + 0.025 * -z);
      const tw = th * (0.38 + 0.16 * R());
      const y = farHeight(x, z) - 0.035;
      const lean = (R() - 0.5) * 0.15 * tw;
      pos.push(x - tw / 2, y, z, x + tw / 2, y, z, x + lean, y + th, z);
      c.copy(CANOPY[R() < 0.5 ? 0 : 1]).offsetHSL((R() - 0.5) * 0.02, (R() - 0.5) * 0.12, (R() - 0.5) * 0.08);
      for (let v = 0; v < 3; v++) col.push(c.r, c.g, c.b);
      // (one in five a birch: rounder, the season's colours)
      birch.push(R() < 0.2 ? 1 : 0);
    };
    for (let i = 0; i < 42000; i++) {
      const z = -1.2 - (FAR - 1.2) * R();
      tip((R() - 0.5) * 2 * reach(z), z);
    }
    for (const r of RIDGES) {
      const k = -r.z;
      for (let i = 0; i < 1200; i++) {
        const x = (R() - 0.5) * 2 * reach(r.z);
        const crest = r.z + 0.25 * r.w * fbm(x * (0.9 / k) + k, k);
        tip(x, crest + (R() - 0.35) * 0.3 * r.w);
      }
    }
    // into the bands, each band's tips in order of their bin (for its draw range)
    const per = this.bands.map(() => Array.from({ length: BINS }, () => [] as number[]));
    for (let t = 0; t < pos.length / 9; t++) {
      const z = pos[t * 9 + 2], x = pos[t * 9 + 6];
      let k = 0;
      while (k < BANDS - 1 && z < this.bands[k].z0) k++;
      per[k][binOf(x)].push(t);
    }
    this.bands.forEach((band, k) => {
      const p: number[] = [], c: number[] = [], kd: number[] = [];
      band.tAt = [0];
      for (const bin of per[k]) {
        for (const t of bin) {
          for (let v = 0; v < 9; v++) {
            p.push(pos[t * 9 + v]);
            c.push(col[t * 9 + v]);
          }
          for (let v = 0; v < 3; v++) kd.push(1, birch[t]);
          band.y1 = Math.max(band.y1, pos[t * 9 + 7]);
        }
        band.tAt.push(p.length / 3);
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(p, 3));
      geo.setAttribute('color', new THREE.Float32BufferAttribute(c, 3));
      geo.setAttribute('aKind', new THREE.Float32BufferAttribute(kd, 2));
      // (facing the viewer, lit as the slopes they stand on are, roughly: up and towards the paper)
      const n = new Float32Array(p.length);
      for (let i = 0; i < n.length; i += 3) n.set([0, 0.75, 0.66], i);
      geo.setAttribute('normal', new THREE.BufferAttribute(n, 3));
      band.tips.geometry.dispose();
      band.tips.geometry = geo;
    });
  }

  /**
   * Each frame, for the eye (in the land's frame): what each band may draw. The frame's left and right
   * edges, seen from the eye, sweep out planes; at a depth z behind the paper they let through x from
   * `e.x + (left - e.x)·s` to `e.x + (right - e.x)·s`, s = (e.z - z) / e.z (and likewise for y with the top
   * and bottom edges). A band draws the run of bins that range covers at either end of it, and nothing if
   * what stands in it is all below or all above what the frame shows there.
   */
  private cull(e: THREE.Vector3): void {
    const ax = this.aspect / 2 / this.zoom;
    const yb = (-0.5 - HINGE_Y) / this.zoom, yt = (0.5 - HINGE_Y) / this.zoom;
    for (const band of this.bands) {
      let from = 0, to = 0;
      if (e.z > 1e-3) {
        const s0 = (e.z - band.z1) / e.z, s1 = (e.z - band.z0) / e.z;
        const lo = Math.min(e.x + (-ax - e.x) * s0, e.x + (-ax - e.x) * s1) - 0.15;
        const hi = Math.max(e.x + (ax - e.x) * s0, e.x + (ax - e.x) * s1) + 0.15;
        const bot = Math.min(e.y + (yb - e.y) * s0, e.y + (yb - e.y) * s1);
        const top = Math.max(e.y + (yt - e.y) * s0, e.y + (yt - e.y) * s1);
        if (band.y1 >= bot && band.y0 <= top) {
          from = binOf(lo);
          to = binOf(hi) + 1;
        }
      }
      band.ground.geometry.setDrawRange(band.gAt[from], band.gAt[to] - band.gAt[from]);
      band.tips.geometry.setDrawRange(band.tAt[from], band.tAt[to] - band.tAt[from]);
    }
  }

  /** For a rectangle of this aspect and the slab's window of the landscape. */
  layout(aspect: number, view: View): void {
    this.mask.scale.set(aspect, 1, 1);
    this.far.scale.setScalar(view.zoom);
    this.aspect = aspect;
    this.zoom = view.zoom;
    const v = this.view;
    if (v && v.x0 === view.x0 && v.z0 === view.z0) return;
    this.view = view;
    this.buildGround(view);
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), p = new THREE.Vector3(), s = new THREE.Vector3(), Y = new THREE.Vector3(0, 1, 0);
    for (const t of this.trees) {
      t.items.forEach((it, i) => {
        p.set(it.x, this.heightAt(it.x, it.z, view) - 0.01, it.z);
        q.setFromAxisAngle(Y, it.rot);
        m.compose(p, q, s.set(it.w, it.s, it.w));
        t.wood.setMatrixAt(i, m);
        t.leaves.setMatrixAt(i, m);
      });
      t.wood.instanceMatrix.needsUpdate = t.leaves.instanceMatrix.needsUpdate = true;
    }
  }

  private buildGround(view: View): void {
    const pos = new Float32Array((NX + 1) * (NZ + 1) * 3);
    const col = new Float32Array((NX + 1) * (NZ + 1) * 3);
    const kind = new Float32Array((NX + 1) * (NZ + 1) * 2);
    const c = new THREE.Color();
    let n = 0;
    for (let i = 0; i <= NZ; i++) {
      const z = gridZ(i);
      for (let j = 0; j <= NX; j++) {
        const x = gridX(j);
        const h = this.heightAt(x, z, view);
        pos.set([x, h, z], n * 3);
        // meadow on the valley floors, woods over the ridges (the canopy's dark green, in patches)
        const g = fbm(x * 1.3 + 5, z * 1.3) * 0.5 + 0.5;
        c.copy(PALETTE.grassLight).lerp(PALETTE.grassMid, g);
        c.lerp(PALETTE.grassDry, 0.35 * smooth(0.1, 0.7, fbm(x * 0.5 - 2, z * 0.5 + 4)));
        const wood = woodsAt(x, z);
        c.lerp(g > 0.5 ? CANOPY[0] : CANOPY[1], wood * 0.9);
        col.set([c.r, c.g, c.b], n * 3);
        // (woods, and whether there are birches among them here: patches of them)
        kind.set([wood, smooth(0.25, 0.4, fbm(x * 2.1 + 3, z * 2.1 - 5))], n * 2);
        n++;
      }
    }
    // the whole grid's normals (no seams between bands), then each band its own index over the shared
    // vertices, its triangles in order of their bin (for its draw range)
    const all: number[] = [];
    for (let i = 0; i < NZ; i++)
      for (let j = 0; j < NX; j++) {
        const a = i * (NX + 1) + j, b = a + 1, d = a + NX + 1, e = d + 1;
        all.push(a, b, d, b, e, d);
      }
    const whole = new THREE.BufferGeometry();
    whole.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    whole.setIndex(all);
    whole.computeVertexNormals();
    const P = whole.attributes.position, C = new THREE.BufferAttribute(col, 3), N = whole.attributes.normal, K = new THREE.BufferAttribute(kind, 2);
    this.bands.forEach((band, k) => {
      const idx: number[] = [];
      band.gAt = [0];
      band.y0 = Infinity;
      for (let b = 0; b < BINS; b++) {
        for (let i = k * ROWS; i < (k + 1) * ROWS; i++)
          for (let j = b * COLS; j < Math.min(NX, (b + 1) * COLS); j++) {
            const a = i * (NX + 1) + j, bb = a + 1, d = a + NX + 1, e = d + 1;
            idx.push(a, bb, d, bb, e, d);
            for (const v of [a, e]) {
              band.y0 = Math.min(band.y0, pos[v * 3 + 1]);
              band.y1 = Math.max(band.y1, pos[v * 3 + 1]);
            }
          }
        band.gAt.push(idx.length);
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', P);
      geo.setAttribute('color', C);
      geo.setAttribute('normal', N);
      geo.setAttribute('aKind', K);
      geo.setIndex(idx);
      band.ground.geometry.dispose();
      band.ground.geometry = geo;
    });
  }

  private drift = new THREE.Vector2();
  private cloudDrift = new THREE.Vector2();
  private m4 = new THREE.Matrix4();
  /** The dev slider's thickness of the air (the weather's comes on top). */
  private airDev = 1;
  private tmpC = new THREE.Color();

  /**
   * Each frame. `rise` is how far the land has risen (0..1); `horizon` the haze's colour as on screen (sRGB,
   * the same as the slab's own haze); `up`, `sun` (towards the sun or moon) in card space; `sunColor` the
   * direct light (linear); `wind` the wind in card space; `night` 0..1; `start` how thick the slab's haze is
   * at its back edge (paper.ts), where the air out here takes over.
   */
  update(dt: number, o: { rise: number; horizon: THREE.Color; zenith: THREE.Color; up: THREE.Vector3; sun: THREE.Vector3; sunColor: THREE.Color; wind: THREE.Vector3; night: number; start: number; hours: number; season: SeasonState; snow: number; snowTrees: number; wet: number; cover: number; overcast: number; rain: number; snowing: number }): void {
    this.land.scale.y = Math.max(1e-3, o.rise);
    const u = this.uniforms;
    u.uBHorizon.value.set(o.horizon.r, o.horizon.g, o.horizon.b);
    u.uBZenith.value.set(o.zenith.r, o.zenith.g, o.zenith.b);
    // (the sky out here is the card's, like the land and the clouds: its up is the card's up)
    u.uBUp.value.set(0, 1, 0);
    u.uBSun.value.copy(o.sun);
    // (the sun's glow, as on screen: its light's colour, dimmed at night and when it is below the horizon)
    this.tmpC.copy(o.sunColor).convertLinearToSRGB();
    const k = (1 - o.night) * smooth(-0.05, 0.1, o.sun.dot(o.up));
    u.uBSunCol.value.set(this.tmpC.r, this.tmpC.g, this.tmpC.b).multiplyScalar(k * 0.6);
    // the air's patches drift with the wind (slowly, and a little even in still air)
    this.drift.x -= (o.wind.x * 0.02 + 0.001) * dt;
    this.drift.y -= o.wind.z * 0.02 * dt;
    u.uBDrift.value.copy(this.drift);
    u.uBStart.value = o.start;
    // the clouds out here: their puffs as big as their layer, and the air over them as over the land
    this.clouds.setScale(CLOUD_S * this.zoom);
    this.clouds.setAir(u.uBHorizon.value, 0.035 * this.airDev * (1 + 1.6 * o.rain) / this.zoom, 2.6);
    // the time of year: the grass's own tint on the meadows; the conifers a little duller in the cold; the
    // birches' crowns from green through their autumn colour to bare twigs
    const st = o.season;
    u.uBMeadow.value.copy(st.grassTint);
    u.uBWoods.value.setRGB(1, 1, 1).lerp(WINTER_WOODS, st.cold);
    this.tmpC.copy(BIRCH_GREEN).lerp(st.birchTurnColor, st.birchTurn);
    const b = this.tmpC.lerp(BIRCH_BARE, 1 - st.birchLeaf);
    u.uBBirch.value.set(b.r, b.g, b.b, 0.85);
    u.uBSnow.value = o.snow;
    u.uBSnowTrees.value = o.snowTrees;
    u.uBWet.value = o.wet;
    // the sky's clouds as the world's own (cover, overcast, how rainy); clear nights show their stars
    u.uBClouds.value.set(o.cover, o.overcast, o.rain, 0);
    // the night sky: stars where it is clear (the clouds and an overcast hide them), turning about the pole
    // through the night; the moon opposite the sun
    u.uBNight.value = smooth(0.45, 0.9, o.night) * (1 - o.overcast);
    u.uBTime.value += dt;
    this.m4.makeRotationAxis(POLE, -(o.hours / 24) * Math.PI * 2);
    u.uBStarRot.value.setFromMatrix4(this.m4);
    const moonUp = o.sun.dot(o.up);
    u.uBMoon.value.set(o.sun.x, o.sun.y, o.sun.z, smooth(0.5, 0.9, o.night) * smooth(-0.02, 0.06, moonUp) * (1 - o.overcast));
    this.cloudDrift.x -= (o.wind.x * 0.012 + 0.0015) * dt;
    this.cloudDrift.y -= o.wind.z * 0.012 * dt;
    u.uBCloudDrift.value.copy(this.cloudDrift);
    // the clouds' shade drifting over the land, by day under broken cloud (not overcast: all is shade then)
    u.uBShade.value = 0.32 * smooth(0.1, 0.5, o.cover) * (1 - o.overcast) * (1 - o.night);
    // the air thickens in rain and snow and under a closed sky: the far ridges go first
    u.uBAir.value = this.airDev * (1 + 1.6 * o.rain * (1 + 0.6 * o.snowing) + 0.5 * o.overcast);
  }

  /**
   * The air into a material, before the world's own last step (paper.ts): what stands out here is seen
   * through it, the `sky` is the backdrop's colour (with its clouds and stars) seen through it the same way;
   * all but the sky take the time of year, snow and wet first (`beyondSeason`, on the colour before lighting).
   */
  private patch(m: THREE.Material, kind: Kind): void {
    // only through the window
    m.stencilWrite = true;
    m.stencilRef = 1;
    m.stencilFunc = THREE.EqualStencilFunc;
    m.stencilFail = m.stencilZFail = m.stencilZPass = THREE.KeepStencilOp;
    // (the slab's haze towards the paper is for the slab; out here this air takes over)
    m.userData.noHaze = true;
    const attr = kind === 'ground' || kind === 'tips';
    m.onBeforeCompile = (shader) => {
      Object.assign(shader.uniforms, this.uniforms);
      shader.vertexShader = shader.vertexShader
        .replace(
          'void main() {',
          'uniform mat4 uViewToBeyond;\nvarying vec3 vBeyond;\nvarying vec2 vKind;\n' + (attr ? 'attribute vec2 aKind;\n' : '') + (kind === 'sky' ? 'varying vec4 vSeason;\nvarying vec2 vSnowBirch;\n' : SEASON_VERTEX) + 'void main() {\n\t' + KIND_VERTEX[kind],
        )
        .replace(
          '#include <fog_vertex>',
          '#include <fog_vertex>\n\tvBeyond = ( uViewToBeyond * vec4( mvPosition.xyz, 1.0 ) ).xyz;' +
            // (which way the surface faces, in the land's frame: up is y; a tree tip faces the paper)
            (kind === 'sky'
              ? ''
              : '\n\tbeyondSeasonV( vBeyond, ' +
                (kind === 'tips' ? '0.8, float( gl_VertexID % 3 == 2 )' : 'abs( normalize( mat3( uViewToBeyond ) * transformedNormal ).y ), 0.0') +
                ' );'),
        );
      const body = (kind === 'sky' ? '\tgl_FragColor.rgb = beyondSky( normalize( vBeyond - uBEye ) );\n' : '') + '\tgl_FragColor.rgb = beyondAir( gl_FragColor.rgb, ' + (kind === 'sky' ? '1.0' : '0.0') + ' );\n';
      shader.fragmentShader = shader.fragmentShader
        .replace('void main() {', GLSL_COMMON + '\nvoid main() {')
        .replace('#include <dithering_fragment>', body + '#include <dithering_fragment>');
      if (kind !== 'sky') shader.fragmentShader = shader.fragmentShader.replace('#include <color_fragment>', '#include <color_fragment>\n\tbeyondSeason( diffuseColor.rgb );');
    };
    m.customProgramCacheKey = () => 'beyond-' + kind;
  }
}
