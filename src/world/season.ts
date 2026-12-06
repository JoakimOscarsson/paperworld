/**
 * The year: eight half-seasons (early and late spring, summer, autumn, winter), and what each does to the
 * world. `t` runs 0..1 over the year from the start of early spring; it moves on with the days (a day is a
 * full turn of the clock; a year is `DAYS_PER_YEAR` days) or is set directly.
 *
 * Everything seasonal reads `state`, eased between keyframes at the middle of each half-season:
 *  - the sun's path (sky.ts): long summer days with a high noon sun, short winter days with a low one
 *  - leaves of the trees that drop them (birches, the berry bushes, the cherry tree): budding and growing in
 *    spring, full in summer, turning in autumn and falling, bare in winter. Leaves are shown or not cell by
 *    cell of the crown (a hash of where they are), so a crown thins out and fills in patchily, its shadow
 *    too; colours change cell by cell in the same way
 *  - grass: short and dull after the winter, growing fresh and green in spring, full in summer, drying
 *    yellow at the end of it, withering brown from the tips in autumn, low and grey-brown in winter; the
 *    ground's grass colour and its texture (straw speckles) follow
 *  - flowers in spring and in summer, berries in late summer and autumn, the cherry's blossom and cherries
 *  - how fast leaves and petals fall (leaves.ts)
 */
import * as THREE from 'three';

export const HALF_SEASONS = ['early spring', 'late spring', 'early summer', 'late summer', 'early autumn', 'late autumn', 'early winter', 'late winter'] as const;
/** Days in a year (two per half-season). */
export const DAYS_PER_YEAR = 16;

type K8 = [number, number, number, number, number, number, number, number];
type C8 = [string, string, string, string, string, string, string, string];

/** Keyframes, one per half-season (at its middle). */
const KEYS = {
  // birch leaves: how many there are, and how far they have turned (to `birchTurnColor`)
  birchLeaf: [0.12, 0.85, 1, 1, 0.92, 0.3, 0, 0] as K8,
  birchTurn: [0.35, 0.1, 0, 0.08, 0.75, 1, 1, 1] as K8,
  birchTurnColor: ['#b9cc63', '#a7c25a', '#8fae4e', '#a3a84a', '#e0b334', '#c57a2c', '#8a6236', '#8a6236'] as C8,
  leafFall: [0, 0, 0, 0.05, 0.45, 1, 0.15, 0] as K8,
  // the berry bushes: leaves, turning red in autumn
  bushLeaf: [0.1, 0.8, 1, 1, 0.95, 0.4, 0.05, 0] as K8,
  bushTurn: [0.4, 0.1, 0, 0.1, 0.6, 1, 1, 1] as K8,
  bushTurnColor: ['#b5cc6a', '#9fc25c', '#7fa34c', '#93a04a', '#b8452c', '#9c3424', '#6a4030', '#6a4030'] as C8,
  bushFlower: [0, 0.4, 1, 0, 0, 0, 0, 0] as K8,
  berries: [0, 0, 0, 0.7, 1, 0.45, 0, 0] as K8,
  berryRipe: [0, 0, 0, 0.35, 1, 1, 1, 0] as K8,
  // the cherry tree
  cherryLeaf: [0.05, 0.55, 1, 1, 0.95, 0.35, 0, 0] as K8,
  cherryTurn: [0.3, 0.1, 0, 0.05, 0.7, 1, 1, 1] as K8,
  cherryTurnColor: ['#b8cc6a', '#a6c25c', '#7fa04a', '#8ea048', '#d4602c', '#b8442a', '#7a4a30', '#7a4a30'] as C8,
  blossom: [0.2, 0.88, 0.08, 0, 0, 0, 0, 0] as K8,
  petalFall: [0, 0.7, 0.35, 0, 0, 0, 0, 0] as K8,
  cherries: [0, 0, 0.85, 0.4, 0, 0, 0, 0] as K8,
  cherryRipe: [0, 0, 0.55, 1, 1, 0, 0, 0] as K8,
  // grass: height, colour (a tint over its own), how much has dried to straw
  grassHeight: [0.45, 0.85, 1, 1, 0.92, 0.7, 0.45, 0.4] as K8,
  grassTint: ['#d6d19a', '#f2ffd0', '#ffffff', '#fff2c4', '#f5dca0', '#d9b88a', '#b8ab92', '#b4aa92'] as C8,
  dryness: [0.45, 0.08, 0, 0.25, 0.5, 0.75, 0.85, 0.75] as K8,
  // flowers
  springBloom: [0.25, 1, 0.25, 0, 0, 0, 0, 0] as K8,
  // how cold it is (0 mild .. 1 hard frost): above ~0.5 it snows instead of raining and snow stays
  cold: [0.4, 0.08, 0, 0, 0.12, 0.45, 0.85, 0.95] as K8,
  summerBloom: [0, 0.1, 1, 0.85, 0.25, 0, 0, 0] as K8,
};

const KEY_NAMES = Object.keys(KEYS) as (keyof typeof KEYS)[];
/** The colour keyframes, parsed once. */
const COLORS = Object.fromEntries(
  KEY_NAMES.filter((k) => typeof KEYS[k][0] === 'string').map((k) => [k, (KEYS[k] as C8).map((c) => new THREE.Color(c))]),
) as Record<string, THREE.Color[]>;

export interface SeasonState {
  birchLeaf: number;
  birchTurn: number;
  birchTurnColor: THREE.Color;
  leafFall: number;
  bushLeaf: number;
  bushTurn: number;
  bushTurnColor: THREE.Color;
  bushFlower: number;
  berries: number;
  berryRipe: number;
  cherryLeaf: number;
  cherryTurn: number;
  cherryTurnColor: THREE.Color;
  blossom: number;
  petalFall: number;
  cherries: number;
  cherryRipe: number;
  grassHeight: number;
  grassTint: THREE.Color;
  dryness: number;
  springBloom: number;
  summerBloom: number;
  cold: number;
}

const ease = (t: number) => t * t * (3 - 2 * t);

/** Shader helpers shared by the patches. */
const HASH = /* glsl */ `
float seasonHash( vec3 p ) {
  p = fract( p * 0.3183099 + 0.1 );
  p *= 17.0;
  return fract( p.x * p.y * p.z * ( p.x + p.y + p.z ) );
}
`;

export type LeafKind = 'birch' | 'bush' | 'cherry' | 'blossom';

export class Seasons {
  /**
   * Years since the world began: its fraction is the time of year. It goes on with the clock (and back, when
   * the clock is wound back); the weather (weather.ts) and how long someone has been away are read off it.
   */
  years = 0.3;
  /** 0..1 over the year, from the start of early spring. */
  get t(): number {
    return this.years - Math.floor(this.years);
  }
  /** The same in hours since the world began (a year is DAYS_PER_YEAR days). */
  get hours(): number {
    return this.years * 24 * DAYS_PER_YEAR;
  }
  readonly state = {} as SeasonState;
  private lastHours: number | null = null;
  /** Uniforms shared by every patched material. */
  readonly u = {
    uGrassH: { value: 1 },
    uGrassTint: { value: new THREE.Color(1, 1, 1) },
    uDry: { value: 0 },
    uBloomSpring: { value: 0 },
    uBloomSummer: { value: 0 },
  };
  private leafU: Record<LeafKind, { uLeaf: { value: number }; uLeafTurn: { value: number }; uLeafColor: { value: THREE.Color } }> = {
    birch: { uLeaf: { value: 1 }, uLeafTurn: { value: 0 }, uLeafColor: { value: new THREE.Color() } },
    bush: { uLeaf: { value: 1 }, uLeafTurn: { value: 0 }, uLeafColor: { value: new THREE.Color() } },
    cherry: { uLeaf: { value: 1 }, uLeafTurn: { value: 0 }, uLeafColor: { value: new THREE.Color() } },
    blossom: { uLeaf: { value: 0 }, uLeafTurn: { value: 0 }, uLeafColor: { value: new THREE.Color() } },
  };

  constructor() {
    this.compute();
  }

  /** Which half-season (0..7), and its name. */
  get index(): number {
    return Math.floor((((this.t % 1) + 1) % 1) * 8) % 8;
  }
  get name(): string {
    return HALF_SEASONS[this.index];
  }

  /** The year moves on with the clock: a full turn of it is a day. */
  update(hours: number): void {
    if (this.lastHours !== null) {
      let dh = hours - this.lastHours;
      if (dh > 12) dh -= 24;
      if (dh < -12) dh += 24;
      this.years += dh / 24 / DAYS_PER_YEAR;
    }
    this.lastHours = hours;
    this.compute();
  }

  /** `hours` go by at once (any number, unlike `update`'s small steps); `now` is the clock after. */
  pass(hours: number, now: number): void {
    this.years += hours / 24 / DAYS_PER_YEAR;
    this.lastHours = now;
    this.compute();
  }

  /** On to the next time `t` (0..1) of year comes round: the year never goes back by this. */
  set(t: number): void {
    this.years += ((((t - this.t) % 1) + 1) % 1);
    this.resync();
  }

  /** Years since the world began, as saved. */
  setYears(years: number): void {
    if (Number.isFinite(years)) this.years = years;
    this.resync();
  }

  private resync(): void {
    // the clock's next step does not count as time passing (a jump back would turn the year back)
    this.lastHours = null;
    this.compute();
  }

  private compute(): void {
    // between the middles of two half-seasons
    const x = this.t * 8 - 0.5;
    const i0 = ((Math.floor(x) % 8) + 8) % 8, i1 = (i0 + 1) % 8;
    const f = ease(x - Math.floor(x));
    const S = this.state as unknown as Record<string, number | THREE.Color>;
    for (const k of KEY_NAMES) {
      const v = KEYS[k];
      if (typeof v[0] === 'number') {
        const n = v as K8;
        S[k] = n[i0] + (n[i1] - n[i0]) * f;
      } else {
        const c = COLORS[k];
        const out = (S[k] as THREE.Color) ?? new THREE.Color();
        S[k] = out.copy(c[i0]).lerp(c[i1], f);
      }
    }
    const s = this.state, u = this.u;
    u.uGrassH.value = s.grassHeight;
    u.uGrassTint.value.copy(s.grassTint);
    u.uDry.value = s.dryness;
    u.uBloomSpring.value = s.springBloom;
    u.uBloomSummer.value = s.summerBloom;
    const L = this.leafU;
    L.birch.uLeaf.value = s.birchLeaf;
    L.birch.uLeafTurn.value = s.birchTurn;
    L.birch.uLeafColor.value.copy(s.birchTurnColor);
    L.bush.uLeaf.value = s.bushLeaf;
    L.bush.uLeafTurn.value = s.bushTurn;
    L.bush.uLeafColor.value.copy(s.bushTurnColor);
    L.cherry.uLeaf.value = s.cherryLeaf;
    L.cherry.uLeafTurn.value = s.cherryTurn;
    L.cherry.uLeafColor.value.copy(s.cherryTurnColor);
    L.blossom.uLeaf.value = s.blossom;
  }

  /** Patches every material under `root` tagged with `userData.season` ('ground', 'tufts', a leaf kind). */
  apply(root: THREE.Object3D): void {
    root.traverse((o) => {
      const mesh = o as THREE.Mesh;
      const mats = mesh.material;
      if (!mats) return;
      const all = [...(Array.isArray(mats) ? mats : [mats])];
      if (mesh.customDepthMaterial) all.push(mesh.customDepthMaterial);
      for (const m of all) {
        const s = m.userData.season;
        if (s === 'ground') this.patchGround(m);
        else if (s === 'tufts') this.patchTufts(m);
        else if (s === 'birch' || s === 'bush' || s === 'cherry' || s === 'blossom') this.patchLeaves(m, s, m.userData.leafCell);
        else if (s === 'spring' || s === 'summer') this.patchFlowers(m, s);
      }
    });
  }

  /**
   * Leaves that come and go: shown cell by cell of the crown (in its own coordinates, `cell` cells per unit)
   * as the season has them, turning colour cell by cell. Works on depth materials too (for their shadows).
   */
  patchLeaves(m: THREE.Material, kind: LeafKind, cell = 55): void {
    const key = 'leaves' + kind;
    if (m.userData[key]) return;
    m.userData[key] = true;
    const prev = m.onBeforeCompile;
    m.onBeforeCompile = (shader, renderer) => {
      prev.call(m, shader, renderer);
      Object.assign(shader.uniforms, this.leafU[kind]);
      shader.vertexShader = shader.vertexShader
        .replace('void main() {', 'varying vec3 vLeafP;\nvoid main() {')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\n\tvLeafP = position;');
      shader.fragmentShader = shader.fragmentShader
        .replace(
          'void main() {',
          `varying vec3 vLeafP;\nuniform float uLeaf;\nuniform float uLeafTurn;\nuniform vec3 uLeafColor;\n${HASH}\nvoid main() {
	// (the cells' walls waver, so what comes and goes are ragged tufts, not little cubes)
	vec3 leafAt = vLeafP * ${cell.toFixed(1)};
	leafAt += 0.42 * sin( leafAt.yzx * 2.3 + leafAt.zxy * 1.1 );
	float leafCell = seasonHash( floor( leafAt ) );
	// the last few leaves cling on in random places; the first come out in random places
	if ( leafCell > uLeaf * 1.02 ) discard;`,
        )
        .replace(
          '#include <color_fragment>',
          `#include <color_fragment>
	float leafTurn = smoothstep( leafCell * 0.6, leafCell * 0.6 + 0.4, uLeafTurn );
	diffuseColor.rgb = mix( diffuseColor.rgb, uLeafColor * ( 0.85 + 0.3 * fract( leafCell * 7.13 ) ), leafTurn );`,
        );
    };
    const k = m.customProgramCacheKey.bind(m);
    m.customProgramCacheKey = () => k() + '|' + key;
    m.needsUpdate = true;
  }

  /** Grass tufts: their height over the year (each a little different), tint, and tips drying to straw. */
  patchTufts(m: THREE.Material): void {
    if (m.userData.seasonTufts) return;
    m.userData.seasonTufts = true;
    const prev = m.onBeforeCompile;
    m.onBeforeCompile = (shader, renderer) => {
      prev.call(m, shader, renderer);
      Object.assign(shader.uniforms, this.u);
      shader.vertexShader = shader.vertexShader
        .replace('void main() {', `varying float vGrassY;\nuniform float uGrassH;\n${HASH}\nvoid main() {`)
        .replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>
	vGrassY = position.y;
	#ifdef USE_INSTANCING
	float grassK = seasonHash( instanceMatrix[ 3 ].xyz * 37.0 );
	#else
	float grassK = 0.5;
	#endif
	transformed.y *= clamp( uGrassH * ( 0.8 + 0.4 * grassK ), 0.15, 1.2 );`,
        );
      shader.fragmentShader = shader.fragmentShader
        .replace('void main() {', 'varying float vGrassY;\nuniform vec3 uGrassTint;\nuniform float uDry;\nvoid main() {')
        .replace(
          '#include <color_fragment>',
          `#include <color_fragment>
	diffuseColor.rgb *= uGrassTint * 0.8;
	// dark at the foot, among the other blades, and lighter towards the tips
	diffuseColor.rgb *= 0.74 + 0.42 * smoothstep( 0.0, 0.8, vGrassY );
	// withering from the tips down
	diffuseColor.rgb = mix( diffuseColor.rgb, vec3( 0.62, 0.52, 0.33 ) * ( 0.7 + 0.5 * vGrassY ), uDry * smoothstep( 1.1 - uDry, 1.0, vGrassY + 0.35 ) );`,
        );
    };
    const k = m.customProgramCacheKey.bind(m);
    m.customProgramCacheKey = () => k() + '|seasonTufts';
    m.needsUpdate = true;
  }

  /** The ground's grass: the seasonal tint where it is green, and dry straw speckles in its texture. */
  patchGround(m: THREE.Material): void {
    if (m.userData.seasonGround) return;
    m.userData.seasonGround = true;
    const prev = m.onBeforeCompile;
    m.onBeforeCompile = (shader, renderer) => {
      prev.call(m, shader, renderer);
      Object.assign(shader.uniforms, this.u);
      shader.fragmentShader = shader.fragmentShader
        .replace('void main() {', `uniform vec3 uGrassTint;\nuniform float uDry;\n${HASH}\nvoid main() {`)
        .replace(
          '#include <color_fragment>',
          `#include <color_fragment>
	{
		vec3 c = diffuseColor.rgb;
		float green = clamp( ( c.g - max( c.r, c.b ) ) * 9.0, 0.0, 1.0 );
		c = mix( c, c * uGrassTint, green );
		#ifdef USE_MAP
		// (patches of it, ragged, at two sizes: from the ground's own noise, not a grid of squares)
		float speck = clamp( texture2D( map, vMapUv * 1.9 ).b * 0.65 + texture2D( map, vMapUv * 9.1 + 0.31 ).b * 0.5 - 0.08, 0.0, 1.0 );
		#else
		float speck = 0.5;
		#endif
		vec3 straw = vec3( 0.55, 0.47, 0.3 ) * ( 0.75 + 0.4 * speck ) * ( 0.6 + 0.5 * dot( diffuseColor.rgb, vec3( 0.6 ) ) );
		diffuseColor.rgb = mix( c, straw, green * uDry * smoothstep( 0.25, 0.85, speck + 0.4 * uDry ) * 0.85 );
	}`,
        );
    };
    const k = m.customProgramCacheKey.bind(m);
    m.customProgramCacheKey = () => k() + '|seasonGround';
    m.needsUpdate = true;
  }

  /**
   * Flowers grow and bloom with their season (`spring` or `summer`), each one a little earlier or later
   * than the next; out of season they shrink to nothing.
   */
  patchFlowers(m: THREE.Material, which: 'spring' | 'summer'): void {
    const key = 'seasonFlowers' + which;
    if (m.userData[key]) return;
    m.userData[key] = true;
    const prev = m.onBeforeCompile;
    const uni = which === 'spring' ? 'uBloomSpring' : 'uBloomSummer';
    m.onBeforeCompile = (shader, renderer) => {
      prev.call(m, shader, renderer);
      Object.assign(shader.uniforms, this.u);
      shader.vertexShader = shader.vertexShader.replace('void main() {', `uniform float ${uni};\n${HASH}\nvoid main() {`).replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
	#ifdef USE_INSTANCING
	float bloomK = seasonHash( instanceMatrix[ 3 ].xyz * 53.0 );
	#else
	float bloomK = 0.5;
	#endif
	transformed *= smoothstep( bloomK * 0.5, bloomK * 0.5 + 0.45, ${uni} );`,
      );
    };
    const k = m.customProgramCacheKey.bind(m);
    m.customProgramCacheKey = () => k() + '|' + key;
    m.needsUpdate = true;
  }
}
