/**
 * Bending of flexible things (trees, grass) under gravity and wind.
 *
 * Every plant has its own damped spring, integrated on the CPU (a few hundred tiny springs, ~nothing):
 * its own natural frequency (taller trees swing slower; plus random variation), damping and stiffness.
 * Its rest point is where gravity's sideways pull and the wind *at that plant* (see Wind.sample: gust fronts
 * roll across the scene) put it. So neighbours meet a gust at different moments and answer it at their own
 * pace, instead of the whole wood swaying in unison.
 *
 * The bend reaches the GPU as a per-instance attribute (`aBend`). In the vertex shader a vertex at height t
 * of the unit-height geometry moves by `bend · t²` (tip most, base not at all), scaled by the instance's
 * height, drops a little so the plant keeps its length, and adds a fast per-plant leaf flutter. Shadows use a
 * patched depth material so they bend too. Everything is in the space the instances live in (the bridge
 * surface: y up the plants).
 */
import * as THREE from 'three';
import type { Scatter } from './scenery';

export interface SwayParams {
  /** tip displacement per unit plant height when gravity pulls fully sideways */
  flexGravity: number;
  /** tip displacement per unit plant height per unit of wind speed (card units / s) */
  flexWind: number;
  /** spring: natural frequency (rad/s) of a plant of `refHeight`, and damping ratio */
  omega: number;
  zeta: number;
  /** plant height (landscape units) at which the frequency is `omega`; taller is slower (∝ 1/√h) */
  refHeight: number;
  /** how much each plant's stiffness, frequency and damping vary (0..1) */
  spread: number;
  /** leaf flutter: amplitude (per unit height per unit wind speed) and frequency (rad/s) */
  flutter: number;
  freq: number;
}

export const TREE_SWAY: SwayParams = { flexGravity: 0.1, flexWind: 0.35, omega: 5, zeta: 0.2, refHeight: 0.22, spread: 0.35, flutter: 0.04, freq: 2.6 };
/** Birches: slimmer and leafier than the conifers, so they give more in the wind and flutter faster. */
export const BIRCH_SWAY: SwayParams = { flexGravity: 0.14, flexWind: 0.55, omega: 6, zeta: 0.18, refHeight: 0.2, spread: 0.35, flutter: 0.09, freq: 3.6 };
export const GRASS_SWAY: SwayParams = { flexGravity: 0.55, flexWind: 1.3, omega: 13, zeta: 0.25, refHeight: 0.03, spread: 0.45, flutter: 0.25, freq: 7 };

const header = /* glsl */ `
attribute vec3 aBend;
attribute vec2 aBranch;
uniform vec3 uWind;
uniform float uTime;
uniform float uFlutter;
uniform float uFreq;
`;

const project = /* glsl */ `
vec4 mvPosition = vec4( transformed, 1.0 );
float hScale = 1.0;
vec3 base = vec3( 0.0 );
#ifdef USE_INSTANCING
  mvPosition = instanceMatrix * mvPosition;
  hScale = length( instanceMatrix[ 1 ].xyz );
  base = instanceMatrix[ 3 ].xyz;
#endif
{
  float t = clamp( transformed.y, 0.0, 1.2 );
  float k = t * t;
  float seed = fract( sin( dot( base.xz, vec2( 12.9898, 78.233 ) ) ) * 43758.5453 );
  float speed = length( uWind );
  vec3 dir = speed > 1e-5 ? uWind / speed : vec3( 1.0, 0.0, 0.0 );
  vec3 side = vec3( dir.z, 0.0, -dir.x );
  // leaves and needles flutter fast, each plant at its own rate and phase; the tip more than the base
  float ft = uTime * uFreq * ( 0.75 + 0.5 * seed );
  vec3 flutter = ( dir * sin( ft + seed * 6.28 ) + side * 0.7 * sin( ft * 1.37 + seed * 3.1 ) ) * uFlutter * speed * t;
  vec3 d = ( aBend + flutter ) * k * hScale;
  // limbs (trees.ts: weight 0 at the trunk .. 1 at the tip): each bobs and swings on its own in the
  // wind, and lags behind the trunk's bending (so they swing out more when the card turns or a gust hits)
  float bw = aBranch.y;
  if ( bw > 0.0 ) {
    float bt = uTime * uFreq * 0.55 + aBranch.x + seed * 6.28;
    vec3 swingL = ( dir * ( 0.6 + 0.4 * sin( bt ) ) + side * 0.5 * sin( bt * 1.31 + 1.0 ) + vec3( 0.0, 0.45 * sin( bt * 1.7 + 2.0 ), 0.0 ) ) * speed * 0.09;
    d += ( swingL + aBend * 0.5 ) * bw * bw * hScale;
  }
  mvPosition.xyz += d;
  // keep the plant roughly its length as it bends
  mvPosition.y -= dot( d, d ) / max( 1e-4, 2.0 * hScale ) * t;
}
mvPosition = modelViewMatrix * mvPosition;
gl_Position = projectionMatrix * mvPosition;
`;

interface Plant {
  /** natural frequency, damping, stiffness factors */
  omega: number;
  zeta: number;
  flexG: number;
  flexW: number;
  bx: number;
  bz: number;
  vx: number;
  vz: number;
}

interface Group {
  scatter: Scatter;
  /** One spring per item on the slab (rebuilt when the scatter is laid out anew: `version`). */
  plants: Plant[];
  version: number;
  seed: number;
  bend: Float32Array;
  attrs: THREE.InstancedBufferAttribute[];
}

/** A number in [0, 1) from a plant's place (and a salt): its own stiffness and pace, the same on every slab. */
const vary = (x: number, z: number, salt: number) => {
  const v = Math.sin(x * 157.31 + z * 271.9 + salt * 37.7) * 43758.5453;
  return v - Math.floor(v);
};

export class Sway {
  private groups: Group[] = [];
  private uniforms: Record<string, THREE.IUniform>;
  private maxOmega = 1;
  private frame = 0;
  private p = new THREE.Vector3();
  private w = new THREE.Vector3();
  /** Shadow-pass material for meshes using this sway. */
  readonly depth: THREE.MeshDepthMaterial;

  constructor(readonly params: SwayParams) {
    this.uniforms = {
      uWind: { value: new THREE.Vector3() },
      uTime: { value: 0 },
      uFlutter: { value: params.flutter },
      uFreq: { value: params.freq },
    };
    this.depth = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
    this.patch(this.depth);
  }

  /** A shadow-pass material of its own that bends like these plants (to patch further, e.g. seasonal leaves). */
  makeDepth(): THREE.MeshDepthMaterial {
    const d = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
    this.patch(d);
    return d;
  }

  /** Makes a material bend (call before its first render). */
  private patch(m: THREE.Material): void {
    if (m.userData.sway) return;
    m.userData.sway = true;
    const prev = m.onBeforeCompile;
    m.onBeforeCompile = (shader, renderer) => {
      prev.call(m, shader, renderer);
      Object.assign(shader.uniforms, this.uniforms);
      shader.vertexShader = header + shader.vertexShader.replace('#include <project_vertex>', project);
    };
    const key = m.customProgramCacheKey.bind(m);
    m.customProgramCacheKey = () => key() + '|sway';
    m.needsUpdate = true;
  }

  /** Makes a scatter's plants bend (their materials and shadows), each with its own spring. */
  apply(scatter: Scatter, seed = 1): void {
    // one bend per instance, for as many as the landscape holds (the slab shows some of them)
    const bend = new Float32Array(Math.max(1, scatter.all.length) * 3);
    const attrs = scatter.meshes.map((mesh) => {
      for (const m of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) this.patch(m);
      mesh.customDepthMaterial = this.depth;
      return new THREE.InstancedBufferAttribute(bend, 3).setUsage(THREE.DynamicDrawUsage);
    });
    // the bend is per instance; geometries may be shared between scatters, so each mesh gets its own copy
    scatter.mapGeometries((g, k) => {
      const own = g.clone();
      own.setAttribute('aBend', attrs[k]);
      return own;
    });
    this.groups.push({ scatter, plants: [], version: -1, seed, bend, attrs });
  }

  /** The springs for the plants on the slab now. */
  private plant(g: Group): void {
    const P = this.params;
    g.version = g.scatter.version;
    g.bend.fill(0);
    g.plants = g.scatter.items.map((it): Plant => {
      let k = 0;
      const v = () => 1 + P.spread * (vary(it.lx, it.lz, g.seed + k++) * 2 - 1);
      const omega = P.omega * Math.sqrt(P.refHeight / Math.max(0.005, it.s[1])) * v();
      this.maxOmega = Math.max(this.maxOmega, omega);
      return { omega, zeta: P.zeta * v(), flexG: P.flexGravity * v(), flexW: P.flexWind * v(), bx: 0, bz: 0, vx: 0, vz: 0 };
    });
  }

  /**
   * `down` is gravity in the plants' space (y up the plants); `windAt(p, out)` gives the wind velocity at a
   * point of that space; `meanWind` drives the flutter; `time` in seconds. Advances every plant's spring.
   */
  update(dt: number, down: THREE.Vector3, windAt: (p: THREE.Vector3, out: THREE.Vector3) => THREE.Vector3, meanWind: THREE.Vector3, time: number): void {
    if (dt <= 0) return;
    // semi-implicit Euler stays stable while ω·h stays well below 1
    this.frame++;
    for (const g of this.groups) {
      if (g.version !== g.scatter.version) this.plant(g);
      const { scatter, plants, bend } = g;
      // in a wide view (plants a few pixels of sway at most, and several times as many of them) every other
      // plant is stepped each frame, over twice the time
      const skip = scatter.isLite ? 2 : 1;
      // semi-implicit Euler stays stable while ω·h stays well below 1
      const steps = Math.min(12, Math.max(1, Math.ceil((dt * skip * this.maxOmega) / 0.4)));
      const hh = (dt * skip) / steps;
      for (let i = skip > 1 ? this.frame % 2 : 0; i < plants.length; i += skip) {
        const pl = plants[i], at = scatter.slab[i];
        const w = windAt(this.p.set(at.x, at.y, at.z), this.w);
        // only the sideways parts bend a plant standing along y
        const tx = down.x * pl.flexG + w.x * pl.flexW;
        const tz = down.z * pl.flexG + w.z * pl.flexW;
        const o2 = pl.omega * pl.omega, c = 2 * pl.zeta * pl.omega;
        for (let s = 0; s < steps; s++) {
          pl.vx += (o2 * (tx - pl.bx) - c * pl.vx) * hh;
          pl.vz += (o2 * (tz - pl.bz) - c * pl.vz) * hh;
          pl.bx += pl.vx * hh;
          pl.bz += pl.vz * hh;
        }
        bend[i * 3] = pl.bx;
        bend[i * 3 + 2] = pl.bz;
      }
      for (const a of g.attrs) a.needsUpdate = true;
    }
    (this.uniforms.uWind.value as THREE.Vector3).set(meanWind.x, 0, meanWind.z);
    this.uniforms.uTime.value = time;
  }
}

/** The grass field's grid of springs (across, deep). */
const FX = 14, FZ = 10;

const grassHeader = /* glsl */ `
uniform sampler2D uGrassField;
uniform vec2 uGrassRect;
uniform vec3 uWind;
uniform float uTime;
uniform float uFlutter;
uniform float uFreq;
`;

const grassProject = /* glsl */ `
vec4 mvPosition = vec4( transformed, 1.0 );
float hScale = 1.0;
vec3 base = vec3( 0.0 );
#ifdef USE_INSTANCING
  mvPosition = instanceMatrix * mvPosition;
  hScale = length( instanceMatrix[ 1 ].xyz );
  base = instanceMatrix[ 3 ].xyz;
#endif
{
  float t = clamp( transformed.y, 0.0, 1.2 );
  float k = t * t;
  float seed = fract( sin( dot( base.xz, vec2( 12.9898, 78.233 ) ) ) * 43758.5453 );
  // how the grass is bent where this blade stands (the field's springs), each blade a little more or less
  vec2 lean = texture2D( uGrassField, vec2( base.x / uGrassRect.x + 0.5, base.z / uGrassRect.y ) ).rg * ( 0.75 + 0.5 * seed );
  float speed = length( uWind );
  vec3 dir = speed > 1e-5 ? uWind / speed : vec3( 1.0, 0.0, 0.0 );
  vec3 side = vec3( dir.z, 0.0, -dir.x );
  // and its own quick flutter in the wind
  float ft = uTime * uFreq * ( 0.75 + 0.5 * seed );
  vec3 flutter = ( dir * sin( ft + seed * 6.28 ) + side * 0.7 * sin( ft * 1.37 + seed * 3.1 ) ) * uFlutter * speed * t;
  vec3 d = ( vec3( lean.x, 0.0, lean.y ) + flutter ) * k * hScale;
  mvPosition.xyz += d;
  // keep the blade roughly its length as it bends
  mvPosition.y -= dot( d, d ) / max( 1e-4, 2.0 * hScale ) * t;
}
mvPosition = modelViewMatrix * mvPosition;
gl_Position = projectionMatrix * mvPosition;
`;

/**
 * All the grass bends as one field. A spring a blade (as the trees have) does not scale to a meadow of tens of
 * thousands, and grass of which only some answers the wind and the card's tilt looks wrong; so the springs are
 * a small grid over the slab (14 × 10), each with its own pace and stiffness, each driven by gravity's
 * sideways pull and the wind where it is. Their state is a little texture; every blade, short or tall, reads
 * how the field leans where it stands (smoothly between the springs), takes a little more or less of it than
 * its neighbours, and adds its own flutter. Gusts still cross the meadow, a tilt still makes all of it lean,
 * overshoot and settle, and the cost is the same for any amount of grass.
 */
export class GrassField {
  private springs: Plant[] = [];
  private data = new Float32Array(FX * FZ * 4);
  private tex = new THREE.DataTexture(this.data, FX, FZ, THREE.RGBAFormat, THREE.FloatType);
  private uniforms: Record<string, THREE.IUniform>;
  private p = new THREE.Vector3();
  private w = new THREE.Vector3();
  private maxOmega = 1;

  /** `rect`: the slab's (width, depth) in land units, kept current by the terrain. */
  constructor(readonly params: SwayParams, rect: { value: THREE.Vector2 }) {
    const P = params;
    this.tex.magFilter = this.tex.minFilter = THREE.LinearFilter;
    this.tex.needsUpdate = true;
    for (let i = 0; i < FX * FZ; i++) {
      let k = 0;
      const v = () => 1 + P.spread * (vary(i * 0.37, i * 0.11, 3 + k++) * 2 - 1);
      const omega = P.omega * v();
      this.maxOmega = Math.max(this.maxOmega, omega);
      this.springs.push({ omega, zeta: P.zeta * v(), flexG: P.flexGravity * v(), flexW: P.flexWind * v(), bx: 0, bz: 0, vx: 0, vz: 0 });
    }
    this.uniforms = {
      uGrassField: { value: this.tex },
      uGrassRect: rect,
      uWind: { value: new THREE.Vector3() },
      uTime: { value: 0 },
      uFlutter: { value: P.flutter },
      uFreq: { value: P.freq },
    };
  }

  /** Makes a scatter of grass bend with the field (its materials; grass casts no shadows). */
  apply(scatter: Scatter): void {
    for (const mesh of scatter.meshes)
      for (const m of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
        if (m.userData.sway) continue;
        m.userData.sway = true;
        const prev = m.onBeforeCompile;
        m.onBeforeCompile = (shader, renderer) => {
          prev.call(m, shader, renderer);
          Object.assign(shader.uniforms, this.uniforms);
          shader.vertexShader = grassHeader + shader.vertexShader.replace('#include <project_vertex>', grassProject);
          // a blade is drawn from both sides with the one normal it was given (mostly up: lit like the ground),
          // not turned round for its back
          shader.fragmentShader = shader.fragmentShader.replace('#include <normal_fragment_begin>', '#include <normal_fragment_begin>\n\tnormal = normalize( vNormal );');
        };
        const key = m.customProgramCacheKey.bind(m);
        m.customProgramCacheKey = () => key() + '|grassField';
        m.needsUpdate = true;
      }
  }

  /** As `Sway.update`; `width`, `depth`: the slab's size (where the springs stand). */
  update(dt: number, down: THREE.Vector3, windAt: (p: THREE.Vector3, out: THREE.Vector3) => THREE.Vector3, meanWind: THREE.Vector3, time: number, width: number, depth: number): void {
    if (dt <= 0) return;
    const steps = Math.min(12, Math.max(1, Math.ceil((dt * this.maxOmega) / 0.4)));
    const hh = dt / steps;
    for (let j = 0; j < FZ; j++) {
      for (let i = 0; i < FX; i++) {
        const n = j * FX + i, pl = this.springs[n];
        const w = windAt(this.p.set(((i + 0.5) / FX - 0.5) * width, 0, ((j + 0.5) / FZ) * depth), this.w);
        const tx = down.x * pl.flexG + w.x * pl.flexW, tz = down.z * pl.flexG + w.z * pl.flexW;
        const o2 = pl.omega * pl.omega, c = 2 * pl.zeta * pl.omega;
        for (let s = 0; s < steps; s++) {
          pl.vx += (o2 * (tx - pl.bx) - c * pl.vx) * hh;
          pl.vz += (o2 * (tz - pl.bz) - c * pl.vz) * hh;
          pl.bx += pl.vx * hh;
          pl.bz += pl.vz * hh;
        }
        this.data[n * 4] = pl.bx;
        this.data[n * 4 + 1] = pl.bz;
      }
    }
    this.tex.needsUpdate = true;
    (this.uniforms.uWind.value as THREE.Vector3).set(meanWind.x, 0, meanWind.z);
    this.uniforms.uTime.value = time;
  }
}
