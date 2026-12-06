/**
 * The clouds: one layer fixed to the world (a set height above the slab in the card's own frame, tilting with
 * the card), drifting across the layer with the wind's in-plane part. Two controls:
 *
 *  - cover (the clouds slider): from a clear sky, through a few small cumulus, to more and bigger clouds,
 *    until they merge into an overcast deck (above 0.6 a sheet of big flat puffs fades in under them, so full
 *    cover is one closed grey sky). Clouds arrive one after another, grow as the cover rises, and
 *    flatten from puffy cumulus into a stratus deck near full cover. Each sits anywhere in its own cell of a
 *    coarse grid, so they never line up yet a full cover really closes; one carried off downwind comes back in
 *    from upwind at a new random place across the wind, while it is faded out.
 *  - rain (the rain slider): what those clouds are like. Light, white and thin at 0; darker, denser and more
 *    opaque towards 1. Rain falls from them (rain.ts) in proportion to both: a lone dark cloud gives a shower,
 *    a full dark deck rain everywhere.
 *
 * A cloud is a cluster of soft, overlapping puffs filling its shape, lit as one body by the actual sun or
 * moon (colour and direction) and the sky light: each puff is shaded by where it sits on the whole cloud;
 * dense clouds only catch the sun on their sunward side. The time of day's colour grade applies, and at night
 * clouds are only dimly lit, like the rest of the scene. Their shadows are computed on the surfaces
 * (cloudShadow.ts).
 *
 * Nothing pops: each cloud fades in at its own threshold of cover (and out as it clears), and fades towards
 * the layer's edges, so when the wind carries one off a side and it wraps round to the other, it is invisible
 * while it does. The layer reaches ~30 % past the ground on each side, so clouds come and go out near or past
 * the frame rather than over the world.
 */
import * as THREE from 'three';
import { rng } from './build';
import type { WindAt } from './smoke';
import { MAX_CLOUD_SHADOWS, type CloudShadows } from './cloudShadow';

/** Clouds on a jittered grid (columns × rows over the layer) and puffs per cloud. */
const COLS = 6, ROWS = 3;
const CLOUDS = COLS * ROWS;
const PUFFS = 14;
/**
 * The overcast deck: big flat puffs on a regular grid under the cumulus, fading in at high cover, so that a
 * full cover really closes into one grey sky. DECK_FROM is where it starts to come in.
 */
const DECK_COLS = 8, DECK_ROWS = 5;
const DECK = DECK_COLS * DECK_ROWS;
const DECK_SIZE = 0.3;
const DECK_FROM = 0.6;
/** A cloud's base half-extents (card units) and dome height, before it grows with the cover. */
const RX: [number, number] = [0.12, 0.17];
const RZ: [number, number] = [0.1, 0.14];
const DOME: [number, number] = [0.09, 0.14];
const SIZE: [number, number] = [0.07, 0.14];
/** How big clouds get: a few small ones at low cover, overlapping into a deck at full cover. */
const GROW: [number, number] = [0.55, 1.75];
/** Height of the cloud bases above the slab's middle, along the card's +y. */
const HEIGHT = 0.82;
/** Cover range over which the clouds arrive (each at its own threshold). */
const ARRIVE = 0.7;
/** Seconds for cover and rain to follow their targets. */
const EASE = 3;
/** Drift with the wind (fraction of the wind speed). */
const DRIFT = 0.5;
/** Dry → rainy: colour, density (only the sunward side lit), opacity, shade cast on the ground. */
const ALBEDO: [string, string] = ['#f3f3f1', '#6e737d'];
const DENSITY: [number, number] = [0.25, 0.7];
const OPACITY: [number, number] = [0.9, 0.98];
const SHADE: [number, number] = [0.85, 1.5];
/**
 * How far the layer reaches past the ground on each side: a fraction of the ground's size (so clouds come
 * and go out near or past the frame, and the sky over the world is fully covered at overcast), but never
 * less than REACH (card units) — further than rain drifts on the wind at full strength while it falls, so a
 * cloud arriving from upwind first rains at or just outside the edge of the world, never onto its middle.
 * On every side, behind the paper too (the wind may blow from there).
 */
const OVERHANG = 0.3;
export const REACH = 0.38;
/** Width of the soft fade at the layer's edges (fraction of the layer). */
const EDGE = 0.18;
const LAYER_UP = new THREE.Vector3(0, 1, 0);

/**
 * A puff's colour is worked out once, at its vertex (lit as part of its cloud, tone mapped and graded there):
 * at full cover the puffs lie a dozen deep over the whole picture, and doing that for every pixel of every
 * puff was more than the rest of the world together. What is left per pixel is the soft shape, its edge
 * roughened by a noise texture, and the blend between the puff's colour and its backlit rim's.
 */
/** The share of a puff's radius that is drawn. */
const TRIM = '0.84';

const vert = /* glsl */ `
  attribute float aSize;
  attribute float aSeed;
  attribute float aAlpha;
  attribute vec3 aShape;   // where the puff sits on its cloud, as a direction out of the cloud (card space)
  uniform float uScale;
  uniform float uGrow;
  uniform vec3 uAlbedo;
  uniform vec3 uDirect;     // direct light colour x intensity (linear)
  uniform vec3 uAmbient;    // sky light filling the shade (linear)
  uniform vec3 uLightView;  // towards the light, view space
  uniform float uOpacity;
  uniform float uDensity;
  uniform float uNight;
  uniform vec3 uGrade;
  // a layer drawn bigger than card units (beyond.ts): puffs scaled with it; and far off, the air over them
  uniform float uUnit;
  uniform vec3 uAirCol;
  uniform float uAirK;
  uniform float uAirNear;
  varying float vSeed;
  varying float vAlpha;
  varying vec3 vCol;
  varying vec3 vRim;
  varying vec2 vLit;
  #include <tonemapping_pars_fragment>
  vec3 screenColour(vec3 c) {
    c = ACESFilmicToneMapping(c);
    // linear to sRGB, as the renderer's output does
    c = mix(pow(c, vec3(0.41666)) * 1.055 - vec3(0.055), c * 12.92, vec3(lessThanEqual(c, vec3(0.0031308))));
    return c * uGrade;
  }
  void main() {
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * mv;
    // (the sprite is cut to the part of the puff that shows: its faint outer fifth cost a third of the filling)
    gl_PointSize = aAlpha < 0.003 ? 0.0 : ${TRIM} * aSize * uGrow * uUnit * uScale / max(0.01, -mv.z);
    vSeed = aSeed;
    vAlpha = aAlpha * uOpacity;
    // shade as part of the whole cloud
    vec3 shape = normalize(mat3(modelViewMatrix) * aShape);
    float facing = dot(shape, uLightView);
    float lambert = mix(clamp(facing * 0.6 + 0.4, 0.0, 1.0), smoothstep(0.05, 0.85, facing), uDensity);
    // the cloud's underside is in its own shade
    float base = mix(0.6 - 0.12 * uDensity, 1.0, smoothstep(-0.6, 0.5, shape.y));
    // at night clouds are only dimly lit, like everything else
    float dim = mix(1.0, 0.45, uNight) * base;
    vCol = screenColour(uAlbedo * (uAmbient * 0.5 + uDirect * (lambert * 0.6)) * dim);
    // backlit edges glow a little
    vRim = screenColour(uAlbedo * (uAmbient * 0.5 + uDirect * (lambert * 0.6 + clamp(-uLightView.z, 0.0, 1.0) * 0.6)) * dim) - vCol;
    // a little of the puff's own roundness: brighter towards the light across it
    vLit = uLightView.xy * vec2(1.0, -1.0) * 0.09 * (1.0 - 0.5 * uNight);
    float air = 1.0 - exp(-uAirK * max(0.0, -mv.z - uAirNear));
    vCol = mix(vCol, uAirCol, air);
    vRim *= 1.0 - air;
  }`;

const frag = /* glsl */ `
  uniform sampler2D uNoise;
  varying float vSeed;
  varying float vAlpha;
  varying vec3 vCol;
  varying vec3 vRim;
  varying vec2 vLit;

  void main() {
    vec2 p = (gl_PointCoord * 2.0 - 1.0) * ${TRIM};
    float r2 = dot(p, p);
    if (r2 > ${TRIM} * ${TRIM}) discard;
    float r = sqrt(r2);
    // soft, overlapping puffs blend into one body; the noise only roughens the outer edge
    float n = texture2D(uNoise, p * 0.275 + vSeed * 2.125).r;
    float body = exp(-r2 * 2.4) * (1.0 - smoothstep(0.5 + 0.3 * n, ${TRIM}, r));
    body *= 0.85 + 0.15 * n;
    gl_FragColor = vec4(vCol * (1.0 + dot(p, vLit)) + vRim * (r2 * r), body * vAlpha);
  }`;

/** The puffs' edge noise: two octaves of value noise, tiling, 8 cells across. */
function noiseTexture(): THREE.DataTexture {
  const N = 64, data = new Uint8Array(N * N);
  const hash = (x: number, y: number, s: number) => {
    let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(s, 1442695041);
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
  };
  const noise = (u: number, v: number, c: number, s: number) => {
    const x = u * c, y = v * c, xi = Math.floor(x), yi = Math.floor(y), fx = x - xi, fy = y - yi;
    const sx = fx * fx * (3 - 2 * fx), sy = fy * fy * (3 - 2 * fy);
    const w = (i: number, j: number) => hash(i % c, j % c, s);
    return (w(xi, yi) * (1 - sx) + w(xi + 1, yi) * sx) * (1 - sy) + (w(xi, yi + 1) * (1 - sx) + w(xi + 1, yi + 1) * sx) * sy;
  };
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) data[y * N + x] = 255 * (noise(x / N, y / N, 8, 1) * 0.65 + noise(x / N, y / N, 16, 2) * 0.35);
  const t = new THREE.DataTexture(data, N, N, THREE.RedFormat, THREE.UnsignedByteType);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.magFilter = t.minFilter = THREE.LinearFilter;
  t.needsUpdate = true;
  return t;
}

interface Cloud {
  /** centre across the layer, as fractions of its extent (wraps at ±0.5) */
  o: [number, number];
  threshold: number;
  alpha: number;
  /** base half-extents and dome height (card units), and how much more than average it grows */
  rx: number;
  rz: number;
  dome: number;
  vigour: number;
  /** its band across the layer (grid cell), so the clouds stay spread out and a full cover closes */
  col: number;
  row: number;
}

export class CloudLayer {
  readonly object = new THREE.Group();
  /** Targets 0..1, set by the world: how much of the sky is covered, and how rainy the clouds are. */
  cover = 0;
  rain = 0;
  /** The same, eased over a few seconds (what is actually shown). */
  shown = 0;
  wet = 0;
  /** Per puff: position (card space), how visible it is now, diameter. For rain to fall from. */
  readonly pos: Float32Array;
  readonly alpha: Float32Array;
  readonly size: Float32Array;
  private clouds: Cloud[] = [];
  /** per puff: its cloud, and its offset from the cloud's centre (card units) */
  private puffCloud: number[] = [];
  private puffOff: THREE.Vector3[] = [];
  /** overcast deck puffs: place across the layer (fractions, wrapping) and a little height scatter */
  private deckO: [number, number][] = [];
  private deckLift: number[] = [];
  /** 0..1 how far the overcast deck has come in */
  private deck = 0;
  private geo = new THREE.BufferGeometry();
  private mat: THREE.ShaderMaterial;
  private extent: [number, number] = [1.5, 1.2];
  private centre = new THREE.Vector3(0, -0.45, 0.5);
  private W = new THREE.Vector3();
  private P = new THREE.Vector3();
  private lightCard = new THREE.Vector3(0, 1, 0);
  private grow = 1;
  private flat = 1;
  private base = new THREE.Vector3();
  private dry = new THREE.Color(ALBEDO[0]);
  private rainy = new THREE.Color(ALBEDO[1]);

  constructor(seed = 31) {
    const R = rng(seed);
    const total = CLOUDS * PUFFS + DECK;
    this.pos = new Float32Array(total * 3);
    this.alpha = new Float32Array(total);
    this.size = new Float32Array(total);
    const seeds = new Float32Array(total), shape = new Float32Array(total * 3);
    const span = (a: [number, number]) => a[0] + R() * (a[1] - a[0]);
    // the order clouds arrive in: shuffled, so the first few are spread over the sky
    const order = Array.from({ length: CLOUDS }, (_, i) => i).sort(() => R() - 0.5);
    for (let c = 0; c < CLOUDS; c++) {
      const col = c % COLS, row = Math.floor(c / COLS);
      const rx = span(RX), rz = span(RZ), dome = span(DOME);
      this.clouds.push({
        // anywhere in its grid cell: spread out (so grown clouds close into a deck) but not in lines
        o: [(col + R()) / COLS - 0.5, (row + R()) / ROWS - 0.5],
        threshold: (order.indexOf(c) / CLOUDS) * ARRIVE,
        alpha: 0, rx, rz, dome, vigour: 0.85 + R() * 0.3, col, row,
      });
      for (let k = 0; k < PUFFS; k++) {
        const i = c * PUFFS + k;
        // a point inside the cloud: across its footprint, up to the dome over it; bigger puffs low and central
        const a = R() * Math.PI * 2, d = Math.sqrt(R()) * 0.85;
        const u = Math.cos(a) * d, w = Math.sin(a) * d;
        const top = dome * Math.pow(Math.max(0, 1 - (u * u + w * w)), 0.7);
        const y = top * Math.pow(R(), 0.7);
        this.puffCloud.push(c);
        this.puffOff.push(new THREE.Vector3(u * rx, y, w * rz));
        this.size[i] = span(SIZE) * (1.15 - 0.4 * d) * 1.45;
        seeds[i] = R();
        // where it sits on the cloud: out from the cloud's middle, scaled to its shape (base flat, top round)
        const n = new THREE.Vector3(u / 0.85, (y / Math.max(1e-3, dome)) * 1.4 - 0.5, w / 0.85).normalize();
        shape.set([n.x, n.y, n.z], i * 3);
      }
    }
    // the overcast deck: a regular grid of big flat puffs (slightly jittered), as a sheet under the cumulus
    for (let k = 0; k < DECK; k++) {
      const i = CLOUDS * PUFFS + k;
      const col = k % DECK_COLS, row = Math.floor(k / DECK_COLS);
      this.deckO.push([(col + 0.5 + (row % 2) * 0.5 + (R() - 0.5) * 0.3) / DECK_COLS - 0.5, (row + 0.5 + (R() - 0.5) * 0.3) / DECK_ROWS - 0.5]);
      this.deckLift.push((R() - 0.5) * 0.03);
      this.size[i] = DECK_SIZE * (0.85 + R() * 0.3);
      seeds[i] = R();
      // a flat sheet: shaded as the cloud's underside and middle
      const n = new THREE.Vector3((R() - 0.5) * 0.5, -0.15 + R() * 0.3, (R() - 0.5) * 0.5).normalize();
      shape.set([n.x, n.y, n.z], i * 3);
    }
    this.geo.setAttribute('position', new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage));
    this.geo.setAttribute('aSize', new THREE.BufferAttribute(this.size, 1));
    this.geo.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 1));
    this.geo.setAttribute('aShape', new THREE.BufferAttribute(shape, 3));
    this.geo.setAttribute('aAlpha', new THREE.BufferAttribute(this.alpha, 1).setUsage(THREE.DynamicDrawUsage));
    this.mat = new THREE.ShaderMaterial({
      uniforms: {
        uScale: { value: 500 },
        uGrow: { value: 1 },
        uAlbedo: { value: this.dry.clone() },
        uDirect: { value: new THREE.Color() },
        uAmbient: { value: new THREE.Color() },
        uLightView: { value: new THREE.Vector3(0, 1, 0) },
        uOpacity: { value: OPACITY[0] },
        uDensity: { value: DENSITY[0] },
        uNight: { value: 0 },
        uGrade: { value: new THREE.Vector3(1, 1, 1) },
        uNoise: { value: noiseTexture() },
        toneMappingExposure: { value: 1 },
        uUnit: { value: 1 },
        uAirCol: { value: new THREE.Vector3(1, 1, 1) },
        uAirK: { value: 0 },
        uAirNear: { value: 0 },
      },
      vertexShader: vert,
      fragmentShader: frag,
      transparent: true,
      depthWrite: false,
    });
    this.mat.userData.paperTint = true;
    const points = new THREE.Points(this.geo, this.mat);
    points.frustumCulled = false;
    points.renderOrder = 3;
    points.onBeforeRender = (renderer, _s, camera) => {
      const h = renderer.getDrawingBufferSize(tmpV2).y;
      this.mat.uniforms.toneMappingExposure.value = renderer.toneMappingExposure;
      this.mat.uniforms.uScale.value = h / (2 * Math.tan(THREE.MathUtils.degToRad((camera as THREE.PerspectiveCamera).fov ?? 50) / 2));
      // the light's direction in view space: card → world (this layer's world matrix) → view
      const l = this.mat.uniforms.uLightView.value as THREE.Vector3;
      l.copy(this.lightCard).transformDirection(points.matrixWorld).transformDirection(camera.matrixWorldInverse);
    };
    this.object.add(points);
  }

  /** The puffs' material (for a host that draws this layer only through a window: beyond.ts). */
  get material(): THREE.ShaderMaterial {
    return this.mat;
  }

  /**
   * For a layer drawn `unit` times bigger than card units (its object scaled so): the puffs grow with it. And
   * the air over it: towards `colour` (as on screen) by `k` per card unit of distance past `near`.
   */
  setScale(unit: number): void {
    this.mat.uniforms.uUnit.value = unit;
  }
  setAir(colour: THREE.Vector3, k: number, near: number): void {
    (this.mat.uniforms.uAirCol.value as THREE.Vector3).copy(colour);
    this.mat.uniforms.uAirK.value = k;
    this.mat.uniforms.uAirNear.value = near;
  }

  /** Sizes the layer to the ground (width across, depth out from the card); it overhangs it on every side. */
  layout(width: number, depth: number, slabMiddleY: number): void {
    this.extent = [width + 2 * Math.max(OVERHANG * width, REACH), depth + 2 * Math.max(OVERHANG * depth, REACH)];
    // centred over the ground (reaching behind the paper too: clouds must be able to arrive from there)
    this.centre.set(0, slabMiddleY, depth / 2);
  }

  /** 0..1 how much of the layer is covered by visible cloud now. */
  get coverage(): number {
    let s = 0;
    for (const c of this.clouds) s += c.alpha * Math.min(1, this.grow / GROW[1]);
    return s / CLOUDS;
  }

  /** How many clouds are visible now (fractional while fading): each rains its own share. */
  get visibleClouds(): number {
    let s = 0;
    for (const c of this.clouds) s += c.alpha;
    // the deck rains like a few more clouds
    return s + this.deck * 4;
  }

  /** 0..1 how overcast the sky is: a closed, dark deck dims the sun most. */
  get overcast(): number {
    return smooth(0.35, 1, this.shown) * (0.35 + 0.65 * this.wet);
  }

  /**
   * `windAt` gives the wind (card space); the light: direction towards it in card space, its colour ×
   * intensity, the sky light for the shade (linear); `night` 0..1; `grade` the time of day's colour grade.
   */
  update(dt: number, windAt: WindAt, lightDir: THREE.Vector3, direct: THREE.Color, ambient: THREE.Color, night: number, grade: THREE.Color, time: number): void {
    const k = 1 - Math.exp(-dt / EASE);
    this.shown += (this.cover - this.shown) * k;
    this.wet += (this.rain - this.wet) * k;
    // the cover sets how big the clouds are (and flattens them into a deck near full cover)...
    this.grow = GROW[0] + (GROW[1] - GROW[0]) * smooth(0, 1, this.shown);
    this.flat = 1 - 0.55 * smooth(0.55, 1, this.shown);
    // ...the rain what they are like
    const r = smooth(0, 1, this.wet);
    const u = this.mat.uniforms;
    u.uGrow.value = this.grow;
    (u.uAlbedo.value as THREE.Color).copy(this.dry).lerp(this.rainy, Math.pow(r, 0.8));
    u.uDensity.value = DENSITY[0] + (DENSITY[1] - DENSITY[0]) * r;
    u.uOpacity.value = OPACITY[0] + (OPACITY[1] - OPACITY[0]) * r;

    const base = this.P.copy(this.centre).addScaledVector(LAYER_UP, HEIGHT);
    const w = windAt(base, this.W);
    const d1 = (w.x * dt * DRIFT) / this.extent[0], d2 = (w.z * dt * DRIFT) / this.extent[1];
    for (const c of this.clouds) {
      // carried off the downwind edge, a cloud comes back in from upwind (faded out meanwhile) at a new
      // random place across the wind, within its band
      const nx = c.o[0] + d1, nz = c.o[1] + d2;
      c.o[0] = wrap(nx);
      c.o[1] = wrap(nz);
      if (Math.abs(nx) > 0.5) c.o[1] = (c.row + Math.random()) / ROWS - 0.5;
      if (Math.abs(nz) > 0.5) c.o[0] = (c.col + Math.random()) / COLS - 0.5;
      // fade in by cover (each cloud at its own threshold) and out towards the layer's edges
      const byCover = smooth(c.threshold, c.threshold + 0.3, this.shown);
      const byEdge = smooth(0.5, 0.5 - EDGE, Math.abs(c.o[0])) * smooth(0.5, 0.5 - EDGE, Math.abs(c.o[1]));
      c.alpha = byCover * byEdge;
    }
    const total = CLOUDS * PUFFS;
    // the overcast deck comes in at high cover; as it closes the sky, every other puff of the cumulus in it
    // goes (they are lost in the deck, and drawing them all, a dozen deep over the whole picture, is the one
    // dear thing about a grey day)
    this.deck = smooth(DECK_FROM, 1, this.shown);
    const thin = 1 - smooth(0.25, 0.9, this.deck);
    for (let i = 0; i < total; i++) {
      const c = this.clouds[this.puffCloud[i]], off = this.puffOff[i];
      const g = this.grow * c.vigour;
      const breathe = 0.006 * Math.sin(time * 0.4 + i * 1.7);
      this.pos[i * 3] = base.x + c.o[0] * this.extent[0] + off.x * g;
      this.pos[i * 3 + 1] = base.y + off.y * g * this.flat + breathe;
      this.pos[i * 3 + 2] = base.z + c.o[1] * this.extent[1] + off.z * g;
      this.alpha[i] = i % 2 ? c.alpha * thin : c.alpha;
    }
    // the deck drifts with the rest
    for (let k = 0; k < DECK; k++) {
      const i = CLOUDS * PUFFS + k, o = this.deckO[k];
      o[0] = wrap(o[0] + d1);
      o[1] = wrap(o[1] + d2);
      const byEdge = smooth(0.5, 0.5 - EDGE, Math.abs(o[0])) * smooth(0.5, 0.5 - EDGE, Math.abs(o[1]));
      this.pos[i * 3] = base.x + o[0] * this.extent[0];
      this.pos[i * 3 + 1] = base.y + 0.02 + this.deckLift[k];
      this.pos[i * 3 + 2] = base.z + o[1] * this.extent[1];
      this.alpha[i] = this.deck * byEdge;
    }
    this.base.copy(base);
    (this.geo.attributes.position as THREE.BufferAttribute).needsUpdate = true;
    (this.geo.attributes.aAlpha as THREE.BufferAttribute).needsUpdate = true;
    this.lightCard.copy(lightDir);
    (u.uDirect.value as THREE.Color).copy(direct);
    (u.uAmbient.value as THREE.Color).copy(ambient);
    u.uNight.value = night;
    (u.uGrade.value as THREE.Vector3).set(grade.r, grade.g, grade.b);
  }

  /**
   * Writes each cloud's shadow (a soft oval: centre, half-extents, strength = visibility × shade, layer
   * height) into the shared cloud-shadow uniforms from slot `start`; returns the next free slot.
   */
  writeShadows(target: CloudShadows, start: number): number {
    const shade = SHADE[0] + (SHADE[1] - SHADE[0]) * smooth(0, 1, this.wet);
    let i = start;
    for (const c of this.clouds) {
      if (i >= MAX_CLOUD_SHADOWS) break;
      if (c.alpha < 0.01) continue;
      const g = this.grow * c.vigour;
      target.shape[i].set(
        this.base.x + c.o[0] * this.extent[0],
        this.base.z + c.o[1] * this.extent[1],
        // the cloud's visible size: its footprint plus the reach of its edge puffs
        c.rx * g + 0.07 * this.grow,
        c.rz * g + 0.07 * this.grow,
      );
      target.info[i].set(c.alpha * shade, this.base.y + c.dome * 0.4 * g * this.flat, 0, 0);
      i++;
    }
    return i;
  }

  /** Picks a puff to rain from, by how visible it is; null if none is. */
  pick(): number | null {
    const n = this.alpha.length;
    let total = 0;
    for (let i = 0; i < n; i++) total += this.alpha[i];
    if (total < 1e-3) return null;
    let r = Math.random() * total;
    for (let i = 0; i < n; i++) if ((r -= this.alpha[i]) <= 0) return i;
    return n - 1;
  }

  dispose(): void {
    this.geo.dispose();
    this.mat.dispose();
  }
}

const tmpV2 = new THREE.Vector2();
const wrap = (x: number) => ((((x + 0.5) % 1) + 1) % 1) - 0.5;
const smooth = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};
