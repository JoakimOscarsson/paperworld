/**
 * Smoke: a small particle system whose puffs rise against real gravity.
 *
 * Particles live in the space of whatever group holds them: the land layer's slab space (index.ts), so the
 * numbers below are land units and a zoomed-in world has smoke to match. Each frame every puff is pushed
 * along `up` (the real-world up direction in that space, from the card's orientation) by buoyancy that fades as the smoke cools, slowed by air drag,
 * and stirred by a little turbulence. Because older puffs keep their momentum, tilting the card bends the
 * plume into a curve instead of snapping it round.
 *
 * Drawn as one THREE.Points with soft, lumpy round sprites that grow and fade with age.
 */
import * as THREE from 'three';

export interface SmokeSource {
  /** where puffs start, card space (update it every frame) */
  readonly at: THREE.Vector3;
  /** emitting now */
  active: boolean;
  /** puffs per second */
  rate: number;
  /** seconds a puff lives */
  life: number;
  /** puff diameter at birth and at death, card units */
  size: [number, number];
  /** initial speed along up, card units / s */
  speed: number;
  /** buoyant acceleration at birth, card units / s² */
  buoyancy: number;
  /** random sideways start velocity */
  spread: number;
}

const MAX = 240;
/** Air drag (1/s): velocities relax towards the air's (the wind's) at this rate. */
const DRAG = 1.3;
/** Seconds over which buoyancy halves as a puff cools. */
const COOL = 1.4;
/** Turbulent acceleration, card units / s². */
const TURB = 0.08;
/** Puffs further than this from the card (units) are dropped. */
const FAR = 2.5;

/**
 * Keeps a puff out of solid things. Gets the puff's centre and velocity (card space) and a radius; pushes
 * the position out of anything solid and removes velocity into it, in place. Returns true if it touched.
 */
/** Wind velocity at a point (card space), written into `out`. */
export type WindAt = (p: THREE.Vector3, out: THREE.Vector3) => THREE.Vector3;

export type Collider = (pos: THREE.Vector3, vel: THREE.Vector3, radius: number) => boolean;

/** Fraction of a puff's drawn size that counts as solid: the soft edge may overlap a surface a little. */
const CORE = 0.22;

export class Smoke {
  readonly object: THREE.Points;
  readonly sources: SmokeSource[] = [];
  /** Optional: solid things the smoke must flow around (see index.ts). */
  collide: Collider | null = null;
  /** Scene units per unit of the puffs' own space (the land's zoom): point sprites are sized by hand. */
  unit = 1;
  private P = new THREE.Vector3();
  private windAt: WindAt | null = null;
  /** >1 while the world folds away: puffs age (fade) faster instead of hanging over the folded card. */
  private ageRate = 1;
  private W = new THREE.Vector3();
  private V = new THREE.Vector3();
  private n = 0;
  private time = 0;
  private pos = new Float32Array(MAX * 3);
  private vel = new Float32Array(MAX * 3);
  private age = new Float32Array(MAX);
  private life = new Float32Array(MAX);
  private buoy = new Float32Array(MAX);
  private seed = new Float32Array(MAX);
  private size0 = new Float32Array(MAX);
  private size1 = new Float32Array(MAX);
  private aLife = new Float32Array(MAX);
  private aSize = new Float32Array(MAX);
  private geo = new THREE.BufferGeometry();
  private mat: THREE.ShaderMaterial;
  private carry: number[] = [];
  private day = new THREE.Color('#d8d5cf');
  private dusk = new THREE.Color('#5b5d66');

  constructor() {
    this.geo.setAttribute('position', new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage));
    this.geo.setAttribute('aLife', new THREE.BufferAttribute(this.aLife, 1).setUsage(THREE.DynamicDrawUsage));
    this.geo.setAttribute('aSize', new THREE.BufferAttribute(this.aSize, 1).setUsage(THREE.DynamicDrawUsage));
    this.geo.setAttribute('aSeed', new THREE.BufferAttribute(this.seed, 1).setUsage(THREE.DynamicDrawUsage));
    this.geo.setDrawRange(0, 0);
    this.mat = new THREE.ShaderMaterial({
      uniforms: {
        uScale: { value: 500 },
        uColor: { value: this.day.clone() },
        uOpacity: { value: 0.42 },
      },
      vertexShader: /* glsl */ `
        attribute float aLife;
        attribute float aSize;
        attribute float aSeed;
        uniform float uScale;
        varying float vLife;
        varying float vSeed;
        void main() {
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          gl_Position = projectionMatrix * mv;
          gl_PointSize = aSize * uScale / max(0.01, -mv.z);
          vLife = aLife;
          vSeed = aSeed;
        }`,
      fragmentShader: /* glsl */ `
        uniform vec3 uColor;
        uniform float uOpacity;
        varying float vLife;
        varying float vSeed;
        void main() {
          vec2 p = gl_PointCoord * 2.0 - 1.0;
          float r2 = dot(p, p);
          if (r2 > 1.0) discard;
          // a lumpy, soft-edged puff that turns slowly as it ages
          float a = atan(p.y, p.x) + vSeed * 6.2832 + vLife * 2.0;
          // the lumps only shape the rim; towards the centre the angle is meaningless and would pinwheel
          float lump = 1.0 - sqrt(r2) * 0.3 * (0.5 + 0.5 * sin(a * 3.0) * sin(a * 2.0 + vSeed * 9.0));
          float body = (1.0 - r2) * (1.0 - r2) * lump;
          float fade = smoothstep(0.0, 0.1, vLife) * (1.0 - smoothstep(0.45, 1.0, vLife));
          vec3 col = uColor * (0.88 + 0.12 * (1.0 - r2));
          gl_FragColor = vec4(col, body * fade * uOpacity);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }`,
      transparent: true,
      depthWrite: false,
    });
    this.mat.userData.paperTint = true; // never paper-tinted: it only exists once the world is open
    this.object = new THREE.Points(this.geo, this.mat);
    this.object.frustumCulled = false;
    this.object.renderOrder = 2;
    // point sprites are sized in pixels: scale them with the drawing buffer and the camera's field of view
    this.object.onBeforeRender = (renderer, _scene, camera) => {
      const h = renderer.getDrawingBufferSize(tmpSize).y;
      const fov = (camera as THREE.PerspectiveCamera).fov ?? 50;
      this.mat.uniforms.uScale.value = (this.unit * h) / (2 * Math.tan(THREE.MathUtils.degToRad(fov) / 2));
    };
  }

  add(source: SmokeSource): SmokeSource {
    this.sources.push(source);
    this.carry.push(0);
    return source;
  }

  /** Drops every puff (the world folded away). */
  clear(): void {
    this.n = 0;
    this.carry.fill(0);
    this.geo.setDrawRange(0, 0);
  }

  /**
   * Advances the puffs. `up` is real-world up in card space (unit vector); `windAt(p, out)` gives the air's
   * velocity at a point in card space (card units / s), which each puff is carried along by, so gusts push
   * puffs in pulses; `night` 0..1 darkens the smoke to match the light.
   */
  update(dt: number, up: THREE.Vector3, night: number, windAt: WindAt | null = null, fadeFaster = 1): void {
    this.ageRate = fadeFaster;
    this.windAt = windAt;
    // at night smoke is barely lit: darker, and fainter rather than a heavy grey
    this.mat.uniforms.uColor.value.copy(this.day).lerp(this.dusk, night);
    this.mat.uniforms.uOpacity.value = 0.42 * (1 - 0.45 * night);
    // substeps keep the integration stable through frame drops
    const steps = Math.max(1, Math.ceil(dt / 0.034));
    const h = dt / steps;
    for (let s = 0; s < steps; s++) this.step(h, up);
    this.write();
  }

  private step(dt: number, up: THREE.Vector3): void {
    this.time += dt;
    this.emit(dt, up);
    const decay = Math.exp(-dt * DRAG);
    const cool = Math.exp((-dt * Math.LN2) / COOL);
    const t = this.time;
    const { pos, vel } = this;
    let i = 0;
    while (i < this.n) {
      this.age[i] += dt * this.ageRate;
      const k = i * 3;
      const far = Math.hypot(pos[k], pos[k + 1], pos[k + 2]) > FAR;
      if (this.age[i] >= this.life[i] || far) {
        this.remove(i);
        continue;
      }
      const sd = this.seed[i] * 50;
      const b = (this.buoy[i] *= cool);
      // buoyancy along up, a wobble of turbulence, then drag towards still air
      vel[k] += (b * up.x + TURB * Math.sin(t * 1.7 + sd)) * dt;
      vel[k + 1] += (b * up.y + TURB * Math.sin(t * 1.3 + sd * 1.3)) * dt;
      vel[k + 2] += (b * up.z + TURB * Math.sin(t * 2.1 + sd * 0.7)) * dt;
      // drag relaxes the puff towards the moving air there
      const w = this.windAt ? this.windAt(this.P.set(pos[k], pos[k + 1], pos[k + 2]), this.W) : ZERO;
      vel[k] = w.x + (vel[k] - w.x) * decay;
      vel[k + 1] = w.y + (vel[k + 1] - w.y) * decay;
      vel[k + 2] = w.z + (vel[k + 2] - w.z) * decay;
      pos[k] += vel[k] * dt;
      pos[k + 1] += vel[k + 1] * dt;
      pos[k + 2] += vel[k + 2] * dt;
      if (this.collide) {
        const l = this.age[i] / this.life[i];
        const r = CORE * (this.size0[i] + (this.size1[i] - this.size0[i]) * Math.sqrt(l));
        const P = this.P.set(pos[k], pos[k + 1], pos[k + 2]), V = this.V.set(vel[k], vel[k + 1], vel[k + 2]);
        if (this.collide(P, V, r)) {
          pos[k] = P.x; pos[k + 1] = P.y; pos[k + 2] = P.z;
          vel[k] = V.x; vel[k + 1] = V.y; vel[k + 2] = V.z;
        }
      }
      i++;
    }
  }

  private emit(dt: number, up: THREE.Vector3): void {
    this.sources.forEach((src, j) => {
      if (!src.active) {
        this.carry[j] = 0;
        return;
      }
      this.carry[j] += src.rate * dt;
      while (this.carry[j] >= 1 && this.n < MAX) {
        this.carry[j] -= 1;
        const i = this.n++;
        const k = i * 3;
        const r = () => Math.random() * 2 - 1;
        this.pos[k] = src.at.x + r() * 0.004;
        this.pos[k + 1] = src.at.y + r() * 0.004;
        this.pos[k + 2] = src.at.z + r() * 0.004;
        this.vel[k] = up.x * src.speed + r() * src.spread;
        this.vel[k + 1] = up.y * src.speed + r() * src.spread;
        this.vel[k + 2] = up.z * src.speed + r() * src.spread;
        this.age[i] = 0;
        this.life[i] = src.life * (0.8 + 0.4 * Math.random());
        this.buoy[i] = src.buoyancy * (0.85 + 0.3 * Math.random());
        this.seed[i] = Math.random();
        this.size0[i] = src.size[0];
        this.size1[i] = src.size[1] * (0.85 + 0.3 * Math.random());
      }
      if (this.carry[j] > 1) this.carry[j] = 1;
    });
  }

  /** Swap-remove: the last live puff takes slot i. */
  private remove(i: number): void {
    const last = --this.n;
    if (i === last) return;
    for (let c = 0; c < 3; c++) {
      this.pos[i * 3 + c] = this.pos[last * 3 + c];
      this.vel[i * 3 + c] = this.vel[last * 3 + c];
    }
    this.age[i] = this.age[last];
    this.life[i] = this.life[last];
    this.buoy[i] = this.buoy[last];
    this.seed[i] = this.seed[last];
    this.size0[i] = this.size0[last];
    this.size1[i] = this.size1[last];
  }

  private write(): void {
    for (let i = 0; i < this.n; i++) {
      const l = this.age[i] / this.life[i];
      this.aLife[i] = l;
      // grows fast at first, then slowly: the plume widens as it rises
      this.aSize[i] = this.size0[i] + (this.size1[i] - this.size0[i]) * Math.sqrt(l);
    }
    for (const name of ['position', 'aLife', 'aSize', 'aSeed']) (this.geo.attributes[name] as THREE.BufferAttribute).needsUpdate = true;
    this.geo.setDrawRange(0, this.n);
  }

  dispose(): void {
    this.geo.dispose();
    this.mat.dispose();
  }
}

const tmpSize = new THREE.Vector2();
const ZERO = new THREE.Vector3();
