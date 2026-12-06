/**
 * Snow: falling (rain.ts draws the flakes), lying, drifting in the wind, melting, and trodden.
 *
 * On the ground it is a depth field over the slab (a grid of 0.016 cells, slab space), simulated ten times a
 * second:
 *  - snowfall adds to it, less under tree crowns and nothing under roofs or on solid things
 *  - melting takes it away when it is mild (faster in sunshine, and around the fire)
 *  - drifting: in a strong wind (strength over 0.3) snow is lifted off exposed ground (crests, slopes facing
 *    the wind), carried downwind and laid down again where the wind slackens: in the lee of a rise, behind
 *    and in front of buildings, rocks and trunks (it piles against them), in hollows. What blows over the
 *    slab's edge is gone. So drifts build up by the terrain and the wind's direction. Snow that has settled
 *    does not move when the card is tilted, only with the wind.
 * Drawn as a layer over the terrain, raised by the depth (a displacement map), patchy where it is thin.
 *
 * Trodden snow is a finer field (0.0025 cells) of how pressed down it is: footprints, paw prints, a body
 * lying in it, ski tracks (`stamp`). It shades the snow (a bump map, a little greyer) and where the snow is
 * thin the ground shows through the prints. New snow and drifting fill prints in again.
 *
 * Roofs, rocks, logs and crowns get a cover of their own (`props`, 0..1) on whatever faces up in the slab's
 * frame (so it stays put when the card is tilted): it builds faster than on the ground, melts faster and
 * blows off in a strong wind. Every standard material is patched for it (`userData.noSnow` opts out; the
 * villagers and the dog do).
 */
import * as THREE from 'three';
import { mat } from './build';
import { OLD_ORIGIN, type View } from './terrain';

/**
 * The grids' cells, as they are on the card (card units): on the land they are this / zoom, so a zoomed-in
 * slab has as many cells, as fine on screen, as an unzoomed one.
 */
const CELL0 = 0.016;
const PCELL0 = 0.0032;
/** The deepest snow can get (land units; a drift against a wall), ~half his height. */
export const SNOW_MAX = 0.04;
/** Depth added per second in the heaviest snowfall, in the open. */
const ACC = 0.00028;
const SIM_DT = 0.1;
/** The layer's grid spacing. */
const MESH_CELL0 = 0.01;

export interface SnowEnv {
  /** 0..1 how hard it snows */
  fall: number;
  /** 0..1 how mild it is (0: freezing, snow stays) */
  melt: number;
  /** 0..1 sunshine */
  sun: number;
  /** wind in slab space (direction), and its strength 0..1 */
  wind: THREE.Vector3;
  windStrength: number;
  /** what melts snow around it (the campfire) */
  fires: THREE.Vector3[];
}

const HASH = /* glsl */ `
float snowHash( vec2 p ) {
  vec3 q = fract( vec3( p.xyx ) * 0.1031 );
  q += dot( q, q.yzx + 33.33 );
  return fract( ( q.x + q.y ) * q.z );
}
// smooth value noise (no aliasing stripes at a distance)
float snowNoise( vec2 p ) {
  vec2 i = floor( p ), f = fract( p );
  f = f * f * ( 3.0 - 2.0 * f );
  return mix( mix( snowHash( i ), snowHash( i + vec2( 1.0, 0.0 ) ), f.x ), mix( snowHash( i + vec2( 0.0, 1.0 ) ), snowHash( i + vec2( 1.0, 1.0 ) ), f.x ), f.y );
}
`;

export interface SnowState {
  /** The saved grid: its size (land units) and where in the landscape its origin is (the middle of its back edge; saves from before the zoom have none: the unzoomed view's). */
  width: number;
  depth: number;
  x0?: number;
  z0?: number;
  nx: number;
  nz: number;
  d: string;
  props: number;
  /** How deep it lies in the open (the mean where nothing shelters the ground): what ground the save did not cover gets. */
  fresh?: number;
}

export class Snow {
  readonly object: THREE.Mesh;
  /** Snow on roofs and other things, 0..1. */
  readonly props = { value: 0 };
  /** The slab's up, in world space (set each frame before rendering). */
  readonly slabUp = { value: new THREE.Vector3(0, 1, 0) };
  private width = 1;
  private depth = 1;
  private x0 = OLD_ORIGIN.x0;
  private z0 = OLD_ORIGIN.z0;
  /** Cell sizes on the land, and cells per CELL of land (the zoom). */
  private cell = CELL0;
  private pcell = PCELL0;
  private fine = 1;
  private nx = 1;
  private nz = 1;
  private d = new Float32Array(1);
  private air = new Float32Array(1);
  private air2 = new Float32Array(1);
  private open = new Float32Array(1);
  private blocked = new Uint8Array(1);
  private h = new Float32Array(1);
  private shadow = new Float32Array(1);
  /** The ground's slope along the wind per cell (rising downwind > 0), with the shadow. */
  private slope = new Float32Array(1);
  private pnx = 1;
  private pnz = 1;
  private prints = new Uint8Array(1);
  private depthTex: THREE.DataTexture;
  private printTex: THREE.DataTexture;
  private mat: THREE.MeshStandardMaterial;
  private acc = 0;
  private printAcc = 0;
  private printsDirty = false;
  private shadowDir = new THREE.Vector2(0, 0);
  private refill = 0;
  /** The region of the prints field that has any prints (so refilling does not scan all of it). */
  private pb = { i0: 1e9, i1: -1, j0: 1e9, j1: -1 };
  private refillT = 0;

  constructor() {
    this.depthTex = this.makeTex(new Uint8Array(1), 1, 1);
    this.printTex = this.makeTex(new Uint8Array(1), 1, 1);
    // (a cold white: by day it took the sun's warmth and read as cream)
    this.mat = mat('#c4d6f6', { roughness: 0.85 });
    Object.assign(this.mat.userData, { noWet: true, noSnow: true });
    this.mat.displacementMap = this.depthTex;
    this.mat.displacementScale = SNOW_MAX;
    this.mat.bumpMap = this.printTex;
    this.mat.bumpScale = -6;
    this.mat.polygonOffset = true;
    this.mat.polygonOffsetFactor = -1;
    this.mat.polygonOffsetUnits = -1;
    this.mat.onBeforeCompile = (shader) => {
      shader.vertexShader = shader.vertexShader
        .replace('void main() {', 'varying float vSnowD;\nvoid main() {')
        .replace('#include <displacementmap_vertex>', '#include <displacementmap_vertex>\n\tvSnowD = texture2D( displacementMap, vDisplacementMapUv ).x;');
      shader.fragmentShader = shader.fragmentShader
        .replace('void main() {', `varying float vSnowD;\n${HASH}\nvoid main() {`)
        .replace(
          '#include <color_fragment>',
          `#include <color_fragment>
	{
		float pressed = texture2D( bumpMap, vBumpMapUv ).x;
		// thin snow is patchy, and the ground shows through prints in it
		float lying = vSnowD * ( 1.0 - 0.85 * pressed );
		// (ragged at two sizes: patches, and a crumbly edge to them)
		vec2 patchAt = vBumpMapUv * vec2( 420.0, 300.0 );
		if ( lying < 0.004 + 0.07 * ( 0.65 * snowNoise( patchAt * 0.22 ) + 0.35 * snowNoise( patchAt * 0.9 ) ) ) discard;
		// trodden snow is a little grey-blue
		diffuseColor.rgb = mix( diffuseColor.rgb, vec3( 0.6, 0.66, 0.77 ), 0.62 * pressed );
	}`,
        );
    };
    this.mat.customProgramCacheKey = () => 'snowLayer';
    this.object = new THREE.Mesh(new THREE.BufferGeometry(), this.mat);
    this.object.receiveShadow = true;
    this.object.castShadow = false;
    this.object.frustumCulled = false;
  }

  private makeTex(data: Uint8Array, w: number, h: number): THREE.DataTexture {
    const t = new THREE.DataTexture(data, w, h, THREE.RedFormat, THREE.UnsignedByteType);
    t.magFilter = t.minFilter = THREE.LinearFilter;
    t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
    t.needsUpdate = true;
    return t;
  }

  /**
   * A new slab, showing `view` of the landscape: `land` its terrain height, `blocked` where nothing lies on
   * the ground (under buildings, rocks, trunks), `open` how open to the sky a point is (0 under a roof .. 1
   * in the open); all in slab space.
   */
  layout(view: View, land: (x: number, z: number) => number, blocked: (x: number, z: number) => boolean, open: (x: number, z: number) => number): void {
    const { width, depth } = view;
    this.width = width;
    this.depth = depth;
    this.x0 = view.x0;
    this.z0 = view.z0;
    this.fine = view.zoom;
    const CELL = (this.cell = CELL0 / view.zoom), PCELL = (this.pcell = PCELL0 / view.zoom), MESH_CELL = MESH_CELL0 / view.zoom;
    const nx = (this.nx = Math.ceil(width / CELL) + 1), nz = (this.nz = Math.ceil(depth / CELL) + 1);
    const n = nx * nz;
    this.d = new Float32Array(n);
    this.air = new Float32Array(n);
    this.air2 = new Float32Array(n);
    this.open = new Float32Array(n);
    this.blocked = new Uint8Array(n);
    this.h = new Float32Array(n);
    this.shadow = new Float32Array(n);
    this.slope = new Float32Array(n);
    this.shadowDir.set(0, 0);
    for (let j = 0; j < nz; j++)
      for (let i = 0; i < nx; i++) {
        const [x, z] = this.cellAt(i, j);
        const k = j * nx + i;
        this.h[k] = land(x, z);
        this.blocked[k] = blocked(x, z) ? 1 : 0;
        this.open[k] = open(x, z);
      }
    this.pnx = Math.ceil(width / PCELL);
    this.pnz = Math.ceil(depth / PCELL);
    this.prints = new Uint8Array(this.pnx * this.pnz);
    Object.assign(this.pb, { i0: 1e9, i1: -1, j0: 1e9, j1: -1 });
    this.depthTex.dispose();
    this.printTex.dispose();
    this.depthTex = this.makeTex(new Uint8Array(n), nx, nz);
    this.printTex = this.makeTex(this.prints, this.pnx, this.pnz);
    this.mat.displacementMap = this.depthTex;
    this.mat.bumpMap = this.printTex;
    // the layer: a grid over the terrain
    const gx = Math.ceil(width / MESH_CELL) + 1, gz = Math.ceil(depth / MESH_CELL) + 1;
    const pos = new Float32Array(gx * gz * 3), uv = new Float32Array(gx * gz * 2);
    for (let j = 0; j < gz; j++)
      for (let i = 0; i < gx; i++) {
        const x = -width / 2 + (i / (gx - 1)) * width, z = (j / (gz - 1)) * depth;
        const k = j * gx + i;
        pos[k * 3] = x;
        pos[k * 3 + 1] = land(x, z) + 0.0003;
        pos[k * 3 + 2] = z;
        // the textures' texel centres span the slab
        uv[k * 2] = (x + width / 2) / width;
        uv[k * 2 + 1] = z / depth;
      }
    const idx = new Uint32Array((gx - 1) * (gz - 1) * 6);
    let q = 0;
    for (let j = 0; j < gz - 1; j++)
      for (let i = 0; i < gx - 1; i++) {
        const a = j * gx + i, b = a + 1, c = a + gx, e = c + 1;
        idx[q++] = a, idx[q++] = c, idx[q++] = b, idx[q++] = b, idx[q++] = c, idx[q++] = e;
      }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    g.setIndex(new THREE.BufferAttribute(idx, 1));
    g.computeVertexNormals();
    this.object.geometry.dispose();
    this.object.geometry = g;
  }

  private cellAt(i: number, j: number): [number, number] {
    return [-this.width / 2 + (i / (this.nx - 1)) * this.width, (j / (this.nz - 1)) * this.depth];
  }

  /** Average depth over the open ground (card units), as of the last step. */
  mean = 0;
  private measure(): void {
    let s = 0, c = 0;
    for (let k = 0; k < this.d.length; k++) if (!this.blocked[k]) (s += this.d[k]), c++;
    this.mean = c ? s / c : 0;
  }

  /** Snow depth at a point (card units). */
  depthAt(x: number, z: number): number {
    const fx = THREE.MathUtils.clamp(((x + this.width / 2) / this.width) * (this.nx - 1), 0, this.nx - 1.001);
    const fz = THREE.MathUtils.clamp((z / this.depth) * (this.nz - 1), 0, this.nz - 1.001);
    const i = Math.floor(fx), j = Math.floor(fz), u = fx - i, v = fz - j, n = this.nx, d = this.d;
    const k = j * n + i;
    return (d[k] * (1 - u) + d[k + 1] * u) * (1 - v) + (d[k + n] * (1 - u) + d[k + n + 1] * u) * v;
  }

  /**
   * Presses the snow down in an oval at (x, z): `along` its half-length in the direction `yaw` (0 = +z),
   * `across` its half-width; `amount` 0..1 how hard.
   */
  stamp(x: number, z: number, yaw: number, along: number, across: number, amount = 1): void {
    if (this.depthAt(x, z) < 0.0008) return;
    const fx = Math.sin(yaw), fz = Math.cos(yaw), PCELL = this.pcell;
    const r = Math.max(along, across);
    const i0 = Math.max(0, Math.floor((x - r + this.width / 2) / PCELL)), i1 = Math.min(this.pnx - 1, Math.ceil((x + r + this.width / 2) / PCELL));
    const j0 = Math.max(0, Math.floor((z - r) / PCELL)), j1 = Math.min(this.pnz - 1, Math.ceil((z + r) / PCELL));
    const a = 255 * amount;
    const B = this.pb;
    B.i0 = Math.min(B.i0, i0);
    B.i1 = Math.max(B.i1, i1);
    B.j0 = Math.min(B.j0, j0);
    B.j1 = Math.max(B.j1, j1);
    for (let j = j0; j <= j1; j++)
      for (let i = i0; i <= i1; i++) {
        const px = -this.width / 2 + (i + 0.5) * PCELL - x, pz = (j + 0.5) * PCELL - z;
        const u = (px * fx + pz * fz) / along, v = (-px * fz + pz * fx) / across;
        const q = u * u + v * v;
        if (q > 1) continue;
        const k = j * this.pnx + i;
        const val = a * Math.min(1, (1 - q) * 3);
        if (val > this.prints[k]) this.prints[k] = val;
      }
    this.printsDirty = true;
  }

  /** The lying snow, to keep across a reload or a new layout (depth quantized to 16 bits, base64). */
  saveState(): SnowState {
    const q = new Uint16Array(this.d.length), k = 65535 / SNOW_MAX;
    for (let i = 0; i < q.length; i++) q[i] = Math.min(65535, this.d[i] * k + 0.5);
    let bin = '';
    const bytes = new Uint8Array(q.buffer);
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    // in the open (a closer look may be mostly of ground under eaves and crowns, where less fell)
    let sum = 0, cnt = 0;
    for (let i = 0; i < this.d.length; i++) if (!this.blocked[i] && this.open[i] >= 1) (sum += this.d[i]), cnt++;
    return { width: this.width, depth: this.depth, x0: this.x0, z0: this.z0, nx: this.nx, nz: this.nz, d: btoa(bin), props: this.props.value, fresh: cnt ? sum / cnt : undefined };
  }

  /** Lays saved snow back (after `layout`), resampled onto this grid if the slab's size changed. */
  loadState(s: SnowState): void {
    let q: Uint16Array;
    try {
      const bin = atob(s.d);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      q = new Uint16Array(bytes.buffer);
    } catch {
      return;
    }
    if (q.length !== s.nx * s.nz) return;
    const k = SNOW_MAX / 65535;
    // what fell on open ground (the cells that had any: built-on ground had none), for ground the saved world
    // did not cover: a bigger card shows more of the world, and the snow fell there too
    let sum = 0, cnt = 0;
    for (let i = 0; i < q.length; i++) if (q[i] > 0) (sum += q[i]), cnt++;
    const fresh = s.fresh ?? (cnt ? (sum / cnt) * k : 0);
    // from this slab's coordinates to the saved one's
    const ox = this.x0 - (s.x0 ?? OLD_ORIGIN.x0), oz = this.z0 - (s.z0 ?? OLD_ORIGIN.z0);
    for (let j = 0; j < this.nz; j++)
      for (let i = 0; i < this.nx; i++) {
        const c = j * this.nx + i;
        if (this.blocked[c]) continue;
        // the same place in the landscape, in the saved grid (a smaller card, or a closer look, shows less of it)
        const [cx, cz] = this.cellAt(i, j);
        const x = cx + ox, z = cz + oz;
        const fx = THREE.MathUtils.clamp(((x + s.width / 2) / s.width) * (s.nx - 1), 0, s.nx - 1.001);
        const fz = THREE.MathUtils.clamp((z / s.depth) * (s.nz - 1), 0, s.nz - 1.001);
        const a = Math.floor(fx), b = Math.floor(fz), u = fx - a, v = fz - b, o = b * s.nx + a;
        const kept = ((q[o] * (1 - u) + q[o + 1] * u) * (1 - v) + (q[o + s.nx] * (1 - u) + q[o + s.nx + 1] * u) * v) * k;
        // beyond the saved edges: the snowfall's depth (less under eaves and crowns), blended in from the edge
        const out = Math.max(0, Math.abs(x) - s.width / 2, z - s.depth, -z);
        this.d[c] = out > 0 ? THREE.MathUtils.lerp(kept, fresh * this.open[c], THREE.MathUtils.smoothstep(out, 0, 0.05)) : kept;
      }
    this.props.value = s.props ?? 0;
    this.writeDepth();
    this.measure();
  }

  clear(): void {
    this.d.fill(0);
    this.air.fill(0);
    this.prints.fill(0);
    Object.assign(this.pb, { i0: 1e9, i1: -1, j0: 1e9, j1: -1 });
    this.props.value = 0;
    this.mean = 0;
    this.writeDepth();
    this.printsDirty = true;
  }

  update(dt: number, e: SnowEnv): void {
    const ws = e.windStrength;
    // nothing lying and nothing falling: no work, and the layer is not drawn at all
    const empty = this.mean <= 0 && e.fall <= 0;
    this.object.visible = !empty;
    if (empty) {
      this.props.value = Math.max(0, this.props.value - dt * 0.05);
      return;
    }
    // on roofs and things: quicker to settle, quicker to go, blown off in a gale
    const p = this.props;
    p.value = THREE.MathUtils.clamp(p.value + e.fall * 0.03 * dt - e.melt * (0.008 + 0.02 * e.sun) * dt - Math.max(0, ws - 0.6) * 0.03 * dt, 0, 1);
    this.acc += dt;
    while (this.acc >= SIM_DT) {
      this.acc -= SIM_DT;
      this.step(e);
    }
    // new snow and drifting fill the prints in again
    this.refill += (e.fall * 40 + Math.max(0, ws - 0.3) * 30) * dt;
    this.refillT += dt;
    if (this.refill >= 1 && this.refillT > 0.5) {
      this.refillT = 0;
      const k = Math.floor(this.refill);
      this.refill -= k;
      const P = this.prints, B = this.pb, w = this.pnx;
      let any = false;
      for (let j = B.j0; j <= B.j1; j++)
        for (let i = B.i0, r = j * w; i <= B.i1; i++)
          if (P[r + i]) {
            P[r + i] = Math.max(0, P[r + i] - k);
            any = true;
          }
      // all filled in: nothing to scan any more
      if (!any) Object.assign(B, { i0: 1e9, i1: -1, j0: 1e9, j1: -1 });
      this.printsDirty = true;
    }
    this.printAcc += dt;
    if (this.printsDirty && this.printAcc > 0.15) {
      this.printAcc = 0;
      this.printsDirty = false;
      this.printTex.needsUpdate = true;
    }
  }

  private step(e: SnowEnv): void {
    const { nx, nz, d, air, blocked, open } = this;
    const n = nx * nz, dt = SIM_DT;
    // falling and melting
    const fall = e.fall * ACC * dt;
    const melt = e.melt * (0.0002 + 0.0007 * e.sun) * dt;
    for (let k = 0; k < n; k++) {
      if (blocked[k]) {
        d[k] = 0;
        continue;
      }
      d[k] = Math.max(0, d[k] + fall * open[k] - melt);
    }
    for (const f of e.fires) {
      const R = 0.08;
      const i0 = Math.max(0, Math.floor(((f.x - R + this.width / 2) / this.width) * (nx - 1))), i1 = Math.min(nx - 1, Math.ceil(((f.x + R + this.width / 2) / this.width) * (nx - 1)));
      const j0 = Math.max(0, Math.floor(((f.z - R) / this.depth) * (nz - 1))), j1 = Math.min(nz - 1, Math.ceil(((f.z + R) / this.depth) * (nz - 1)));
      for (let j = j0; j <= j1; j++)
        for (let i = i0; i <= i1; i++) {
          const [x, z] = this.cellAt(i, j);
          const r = Math.hypot(x - f.x, z - f.z);
          if (r < R) d[j * nx + i] = Math.max(0, d[j * nx + i] - 0.003 * (1 - r / R) * dt);
        }
    }
    // drifting
    const ws = e.windStrength;
    const wl = Math.hypot(e.wind.x, e.wind.z);
    if (ws > 0.3 && wl > 1e-5) {
      const dx = e.wind.x / wl, dz = e.wind.z / wl;
      if (this.shadowDir.x * dx + this.shadowDir.y * dz < 0.97) this.windShadow(dx, dz);
      const strong = ws - 0.3;
      // lifted off exposed ground
      for (let j = 1; j < nz - 1; j++)
        for (let i = 1; i < nx - 1; i++) {
          const k = j * nx + i;
          if (blocked[k] || d[k] <= 0) continue;
          const slope = this.slope[k];
          const exposed = Math.min(2.5, Math.max(0.2, 1 + 6 * slope)) * (1 - this.shadow[k]);
          const lift = Math.min(d[k], 0.09 * strong * d[k] * exposed * dt + 0.00002 * strong * exposed * dt);
          d[k] -= lift;
          air[k] += lift;
        }
      // carried downwind (semi-Lagrangian), lost over the edge
      const cells = strong * 7 * dt * this.fine;
      const a2 = this.air2;
      for (let j = 0; j < nz; j++)
        for (let i = 0; i < nx; i++) {
          const sx = i - dx * cells, sz = j - dz * cells;
          a2[j * nx + i] = sx < 0 || sz < 0 || sx > nx - 1 || sz > nz - 1 ? 0 : this.sample(air, sx, sz);
        }
      this.air = a2;
      this.air2 = air;
      const A = this.air;
      // laid down where the wind slackens: in the lee, against obstacles, in hollows
      for (let j = 0; j < nz; j++)
        for (let i = 0; i < nx; i++) {
          const k = j * nx + i;
          if (!A[k]) continue;
          if (blocked[k]) {
            A[k] = 0;
            continue;
          }
          const ii = Math.round(i + dx), jj = Math.round(j + dz);
          const against = ii >= 0 && jj >= 0 && ii < nx && jj < nz && blocked[jj * nx + ii];
          const slope = this.slope[k];
          const rate = against ? 25 : 1.4 + 8 * this.shadow[k] + 12 * Math.max(0, -slope);
          const dep = A[k] * Math.min(1, rate * dt);
          A[k] -= dep;
          d[k] += dep;
        }
    } else {
      // calm: whatever is in the air settles
      for (let k = 0; k < n; k++) {
        if (air[k] && !blocked[k]) d[k] += air[k];
        air[k] = 0;
      }
    }
    for (let k = 0; k < n; k++) if (d[k] > SNOW_MAX) d[k] = SNOW_MAX;
    this.writeDepth();
    this.measure();
  }

  /** How sheltered each cell is from the wind: by an obstacle or higher ground a few cells upwind. */
  private windShadow(dx: number, dz: number): void {
    this.shadowDir.set(dx, dz);
    const { nx, nz, blocked, h, shadow } = this;
    // as far upwind on the land at any zoom
    const reach = Math.round(6 * this.fine), rise = 0.004 / this.fine;
    for (let j = 0; j < nz; j++)
      for (let i = 0; i < nx; i++) {
        const k = j * nx + i;
        let s = 0;
        for (let step = 1; step <= reach; step++) {
          const ii = Math.round(i - dx * step), jj = Math.round(j - dz * step);
          if (ii < 0 || jj < 0 || ii >= nx || jj >= nz) break;
          const u = jj * nx + ii;
          if (blocked[u] || h[u] - h[k] > rise * step) {
            s = Math.max(s, 1 - (step - 1) / reach);
            break;
          }
        }
        shadow[k] = s;
        this.slope[k] = (this.hAt(i + dx, j + dz) - this.hAt(i - dx, j - dz)) / (2 * this.cell);
      }
  }

  private hAt(fi: number, fj: number): number {
    const i = THREE.MathUtils.clamp(Math.round(fi), 0, this.nx - 1), j = THREE.MathUtils.clamp(Math.round(fj), 0, this.nz - 1);
    return this.h[j * this.nx + i];
  }

  private sample(f: Float32Array, x: number, z: number): number {
    const i = Math.min(this.nx - 2, Math.floor(x)), j = Math.min(this.nz - 2, Math.floor(z));
    const u = x - i, v = z - j, n = this.nx, k = j * n + i;
    return (f[k] * (1 - u) + f[k + 1] * u) * (1 - v) + (f[k + n] * (1 - u) + f[k + n + 1] * u) * v;
  }

  private writeDepth(): void {
    const t = this.depthTex.image.data as Uint8Array, d = this.d, k255 = 255 / SNOW_MAX;
    for (let k = 0; k < d.length; k++) t[k] = d[k] * k255 + 0.5;
    this.depthTex.needsUpdate = true;
  }

  /** Patches every standard material under `root` for snow on whatever faces up (once each). */
  apply(root: THREE.Object3D): void {
    root.traverse((o) => {
      const mats = (o as THREE.Mesh).material;
      if (!mats) return;
      for (const m of Array.isArray(mats) ? mats : [mats]) if ((m as THREE.MeshStandardMaterial).isMeshStandardMaterial) this.patch(m as THREE.MeshStandardMaterial);
    });
  }

  private patch(m: THREE.MeshStandardMaterial): void {
    const u = m.userData;
    if (u.snowPatched || u.noSnow || u.wetSelf || u.season === 'ground') return;
    if (m.emissive && m.emissive.getHex() !== 0 && m.emissiveIntensity > 0.3) return;
    u.snowPatched = true;
    const prev = m.onBeforeCompile;
    m.onBeforeCompile = (shader, renderer) => {
      prev.call(m, shader, renderer);
      shader.uniforms.uSnowProps = this.props;
      shader.uniforms.uSlabUp = this.slabUp;
      shader.vertexShader = shader.vertexShader
        .replace('void main() {', 'varying vec3 vSnowN;\nvarying vec3 vSnowP;\nvoid main() {')
        .replace('#include <defaultnormal_vertex>', '#include <defaultnormal_vertex>\n\tvSnowN = inverseTransformDirection( transformedNormal, viewMatrix );')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\n\tvSnowP = transformed; // its own coordinates: the pattern stays put as the card moves');
      shader.fragmentShader = shader.fragmentShader
        .replace('void main() {', `varying vec3 vSnowN;\nvarying vec3 vSnowP;\nuniform float uSnowProps;\nuniform vec3 uSlabUp;\nfloat snowK = 0.0;\n${HASH}\nvoid main() {`)
        .replace(
          '#include <color_fragment>',
          `#include <color_fragment>
	if ( uSnowProps > 0.0 ) {
		float facing = dot( normalize( vSnowN ), uSlabUp );
		float n = snowNoise( vSnowP.xz * 70.0 + vSnowP.y * 53.0 );
		snowK = smoothstep( 0.0, 0.35, uSnowProps - ( 1.0 - facing ) * 0.9 - n * 0.25 + 0.15 );
		diffuseColor.rgb = mix( diffuseColor.rgb, vec3( 0.7, 0.8, 0.97 ), snowK );
	}`,
        )
        .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\n\troughnessFactor = mix( roughnessFactor, 0.85, snowK );')
        // snow lies smooth over whatever relief the surface has
        .replace('#include <normal_fragment_maps>', '#include <normal_fragment_maps>\n\tnormal = normalize( mix( normal, nonPerturbedNormal, snowK ) );');
    };
    const key = m.customProgramCacheKey.bind(m);
    m.customProgramCacheKey = () => key() + '|snow';
    m.needsUpdate = true;
  }
}
