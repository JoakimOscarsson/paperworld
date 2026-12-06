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
 * - **The air**: `LAYERS` are veils of haze standing across the plain at growing distances, each thickest at
 *   the ground and thinning upwards, its top edge billowing with noise that drifts with the wind. Each
 *   material works out, per pixel, which veils its ray passes (where it crosses each veil, and how much of
 *   the veil is there), so a veil is soft where it meets the ground instead of a cut through it. The last
 *   veil is opaque at the ground: nothing beyond it is seen. Behind it, the sky: a backdrop whose colour
 *   goes from the haze at the horizon to the sky's own colour overhead, with a glow towards the sun.
 */
import * as THREE from 'three';
import { rng } from './build';
import { fbm, ground, INSET, PALETTE, smooth, type View } from './terrain';
import { birchTreeLite, pineTreeLite, spruceTreeLite, type TreeGeo } from './trees';

/** Where the soil's top meets the paper (card units): the slab's hinge. */
const HINGE_Y = -0.5 + INSET;

/**
 * The veils of haze (land units): `d` how far behind the paper, `a` how thick at the ground, `h` how quickly
 * it thins upwards (the height where it is down to about a third). The last hides everything behind it.
 */
export const LAYERS = [
  { d: 1.1, a: 0.26, h: 0.3 },
  { d: 2.4, a: 0.36, h: 0.55 },
  { d: 4.2, a: 0.46, h: 0.95 },
  { d: 7, a: 0.6, h: 1.5 },
  { d: 11, a: 1.8, h: 2.4 },
]
const FAR = LAYERS[LAYERS.length - 1].d;
/** The plain reaches this far behind the last veil (it is hidden there; no gap at the backdrop). */
const GROUND_END = FAR + 0.6;
/** Half the plain's width (land units): wide enough to look into it at a slant through the frame. */
const HALF = 34;

/** Low hills far off, for the veils to show against (land units). */
const HILLS = [
  { x: -5.5, z: -5.2, r: 1.8, h: 0.35 },
  { x: 4.8, z: -6.4, r: 2.6, h: 0.5 },
  { x: -4, z: -9.6, r: 3.2, h: 0.8 },
  { x: 9.5, z: -9, r: 3, h: 0.9 },
  { x: -12, z: -8, r: 3.6, h: 1.1 },
  { x: 2.5, z: -3.2, r: 1.1, h: 0.12 },
]

/** The plain's own height (land units), before it is eased into the landscape near the paper. */
function plain(x: number, z: number): number {
  let h = 0.03 + 0.035 * fbm(x * 0.45 + 3, z * 0.45 - 1) + 0.012 * fbm(x * 1.7, z * 1.7);
  for (const k of HILLS) {
    const d2 = ((x - k.x) ** 2 + (z - k.z) ** 2) / (k.r * k.r);
    h += k.h * Math.exp(-2.2 * d2) * (1 + 0.25 * fbm(x * 0.9, z * 0.9));
  }
  return h;
}

/** How much of the plain (rather than the landscape) there is at distance z behind the paper. */
const toPlain = (z: number) => smooth(-0.02, -0.5, z);

/** The noise texture's lattice: cells across it at its coarsest octave (it tiles). */
const NOISE_CELLS = 16;

/**
 * Tiling value noise in three octaves (as the veils' tops billow), two independent ones in R and G: one texture
 * read where the shader would otherwise hash and blend a dozen lattice values.
 */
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

/** How the air out there is drawn (dev, to compare): `soft` veils worked out per pixel, or `sheets`. */
export type HazeStyle = 'soft' | 'sheets';

const GLSL_COMMON = /* glsl */ `
uniform vec3 uBEye;
uniform vec4 uBLayer[${LAYERS.length}];
uniform vec3 uBHorizon;
uniform vec3 uBZenith;
uniform vec3 uBUp;
uniform vec3 uBSun;
uniform vec3 uBSunCol;
uniform vec2 uBDrift;
uniform float uBAir;
varying vec3 vBeyond;
uniform sampler2D uBNoise;
uniform float uBSoft;
// one veil's thickness at a point X on it (land units, the land beyond's frame): thickest at the ground,
// thinning upwards, its top edge billowing (noise from a small tiling texture, drifting with the wind)
float beyondVeil( vec4 L, float fk, vec3 X ) {
	vec2 q = X.xy / ( 0.35 + 0.12 * L.x ) + uBDrift * ( 1.0 + 0.35 * fk ) + fk * 17.0;
	float n = texture2D( uBNoise, q * ${1 / NOISE_CELLS} ).r;
	float m = texture2D( uBNoise, q * ${0.37 / NOISE_CELLS} + 0.31 ).g;
	float top = max( X.y - ( n - 0.45 ) * L.z * 0.9, 0.0 );
	return L.y * exp( - top / L.z ) * mix( 0.8, 1.2, m );
}
// the sky in a direction (as on screen, sRGB): haze at the horizon, the sky's colour overhead, a glow round the sun
vec3 beyondSky( vec3 dir ) {
	float e = dot( dir, uBUp );
	vec3 c = mix( uBHorizon, uBZenith, smoothstep( -0.02, 0.6, e ) );
	float s = max( dot( dir, uBSun ), 0.0 );
	return c + uBSunCol * ( 0.55 * pow( s, 60.0 ) + 0.18 * pow( s, 7.0 ) );
}
// the veils between the eye and this point: how much of the point is still seen through them
float beyondClear() {
	vec3 ray = vBeyond - uBEye;
	float clear = 1.0;
	// (the soft veils; with the sheets, those are drawn as sheets of their own instead)
	if ( uBSoft < 0.5 ) return 1.0;
	for ( int k = 0; k < ${LAYERS.length}; k ++ ) {
		vec4 L = uBLayer[ k ];
		float past = - L.x - vBeyond.z;
		if ( past <= 0.0 || ray.z >= 0.0 ) continue;
		// where the ray crosses this veil
		vec3 X = uBEye + ray * ( ( - L.x - uBEye.z ) / ray.z );
		float dens = beyondVeil( L, float( k ), X );
		// soft where it meets what stands just behind it (no line where it cuts the ground)
		dens *= smoothstep( 0.0, 0.1 * L.x, past );
		clear *= 1.0 - clamp( dens * uBAir, 0.0, 1.0 );
	}
	return clear;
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
  private groundMesh: THREE.Mesh;
  private backdrop: THREE.Mesh;
  private trees: { wood: THREE.InstancedMesh; leaves: THREE.InstancedMesh; items: { x: number; z: number; s: number; w: number; rot: number }[] }[] = [];
  private view: View | null = null;
  private uniforms = {
    uViewToBeyond: { value: new THREE.Matrix4() },
    uBEye: { value: new THREE.Vector3() },
    uBLayer: { value: LAYERS.map((l) => new THREE.Vector4(l.d, l.a, l.h, 0)) },
    uBHorizon: { value: new THREE.Vector3(0.85, 0.88, 0.92) },
    uBZenith: { value: new THREE.Vector3(0.55, 0.68, 0.85) },
    uBUp: { value: new THREE.Vector3(0, 1, 0) },
    uBSun: { value: new THREE.Vector3(0, 1, 0) },
    uBSunCol: { value: new THREE.Vector3() },
    uBDrift: { value: new THREE.Vector2() },
    /** How thick the air is over all (dev: 0 clear .. 1 as designed .. more). */
    uBAir: { value: 1 },
    uBNoise: { value: noiseTexture() },
    /** 1: the soft veils, per pixel; 0: the sheets. */
    uBSoft: { value: 1 },
  };
  /** The sheets of haze (`sheets` style): one a veil. */
  private sheets: THREE.Mesh[] = [];
  private styleNow: HazeStyle = 'soft';
  /** How the air is drawn (dev): soft veils per pixel, or sheets standing across the plain. */
  get style(): HazeStyle {
    return this.styleNow;
  }
  set style(s: HazeStyle) {
    this.styleNow = s;
    this.uniforms.uBSoft.value = s === 'soft' ? 1 : 0;
    for (const m of this.sheets) m.visible = s === 'sheets';
  }
  /** How thick the haze is (1 = as designed). */
  get air(): number {
    return this.uniforms.uBAir.value;
  }
  set air(v: number) {
    this.uniforms.uBAir.value = v;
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
    };
    this.object.add(sync);

    // ── the plain (built for each view: near the paper it follows the landscape)
    const groundMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.95, flatShading: true, side: THREE.DoubleSide });
    this.groundMesh = new THREE.Mesh(new THREE.BufferGeometry(), groundMat);
    this.groundMesh.frustumCulled = false;
    this.land.add(this.groundMesh);

    // ── trees, in groves and on their own at all distances, so each veil has something to stand in front of
    this.plantTrees();

    // ── the sky behind the last veil
    const sky = new THREE.MeshBasicMaterial({ color: '#ffffff' });
    this.backdrop = new THREE.Mesh(new THREE.PlaneGeometry(2 * HALF * 1.3, 60), sky);
    this.backdrop.position.set(0, 28, -FAR - 0.25);
    this.backdrop.frustumCulled = false;
    this.far.add(this.backdrop);

    for (const m of [groundMat, sky, ...this.trees.flatMap((t) => [t.wood.material as THREE.Material, t.leaves.material as THREE.Material])]) {
      this.patch(m, m === sky ? 'sky' : 'solid');
    }
    // (drawn after the slab and everything else in front of the paper: what they hide is never shaded)
    this.far.traverse((o) => {
      if ((o as THREE.Mesh).isMesh) o.renderOrder = 500;
    });

    // ── the sheets: each veil as a sheet of its own standing across the plain, the haze's colour, as thick
    // as the veil is where it stands (thickest at the ground, a billowing top), the furthest drawn first
    LAYERS.forEach((l, k) => {
      const w = 2 * (2 + 2.4 * l.d), top = 6 * l.h + 1;
      const geo = new THREE.PlaneGeometry(w, top + 1);
      geo.translate(0, (top + 1) / 2 - 1, 0);
      const m = new THREE.MeshBasicMaterial({ color: '#ffffff', transparent: true, depthWrite: false });
      m.userData.veil = k;
      this.patch(m, 'sheet');
      const sheet = new THREE.Mesh(geo, m);
      sheet.position.z = -l.d;
      sheet.frustumCulled = false;
      sheet.renderOrder = 600 + LAYERS.length - k;
      sheet.visible = false;
      this.sheets.push(sheet);
      this.far.add(sheet);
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
    // groves: one or two between each pair of veils (and in front of the first)
    const groves = [
      { z: -0.7, n: 7, r: 0.22 },
      { z: -1.6, n: 14, r: 0.35 },
      { z: -1.9, n: 9, r: 0.3 },
      { z: -3.2, n: 22, r: 0.6 },
      { z: -3.6, n: 14, r: 0.5 },
      { z: -5.4, n: 34, r: 1.0 },
      { z: -6.1, n: 26, r: 0.9 },
      { z: -8.6, n: 60, r: 1.8 },
      { z: -9.6, n: 50, r: 1.8 },
      { z: -10.6, n: 70, r: 2.6 },
    ];
    for (const g of groves) {
      const spread = 0.8 + 1.5 * -g.z;
      const cx = (R() - 0.5) * 2 * spread;
      for (let i = 0; i < g.n; i++) {
        const a = R() * Math.PI * 2, d = g.r * Math.sqrt(R());
        // (a grove is wider than it is deep: seen from the side)
        plant(cx + Math.cos(a) * d * 1.6, g.z + Math.sin(a) * d * 0.6, 0.9 + 0.35 * (1 - d / g.r));
      }
    }
    // a broken line of trees just in front of each veil (but the last), wandering a little: where a veil
    // meets the ground (a step in the haze, drawn as sheets) it is mostly behind trees
    LAYERS.slice(0, -1).forEach((l, k) => {
      const reach = 0.9 + 1.6 * l.d, n = Math.round(reach * (14 - 2 * k));
      for (let i = 0; i < n; i++) {
        const x = (R() - 0.5) * 2 * reach;
        // (in clumps, with gaps between)
        if (fbm(x * (1.6 / (1 + 0.4 * l.d)) + 9 * k, k * 3.1) < -0.12) continue;
        plant(x, -l.d + 0.05 + 0.04 * R() + 0.03 * l.d * (0.5 + 0.5 * Math.sin(x * 1.3 + k)), 0.95 + 0.3 * R());
      }
    });
    // lone trees scattered over the plain, thinning out with distance
    for (let i = 0; i < 160; i++) {
      const z = -0.4 - (FAR - 0.3) * Math.pow(R(), 1.4);
      plant((R() - 0.5) * 2 * (0.9 + 1.6 * -z), z, 0.85 + 0.3 * R());
    }
    // a band of woods far off, along the foot of the far hills
    for (let i = 0; i < 260; i++) {
      const z = -7.6 - R() * 1.2;
      plant((R() - 0.5) * 2 * (0.9 + 1.6 * -z), z, 1 + 0.3 * R());
    }

    for (const sp of Object.keys(items) as Sp[]) {
      const list = items[sp];
      const wood = new THREE.InstancedMesh(geos[sp].wood, new THREE.MeshStandardMaterial({ color: bark[sp], roughness: 0.9, flatShading: true }), list.length);
      const leaves = new THREE.InstancedMesh(geos[sp].leaves, new THREE.MeshStandardMaterial({ color: '#ffffff', roughness: 0.95, flatShading: true }), list.length);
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
    const p = plain(x, z);
    return k >= 1 ? p : ground(v.x0 + x, v.z0 + z).h * (1 - k) + p * k;
  }

  /** For a rectangle of this aspect and the slab's window of the landscape. */
  layout(aspect: number, view: View): void {
    this.mask.scale.set(aspect, 1, 1);
    this.far.scale.setScalar(view.zoom);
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
    // a grid fine near the paper and in the middle, coarse far off and out at the sides
    const NX = 170, NZ = 96;
    const pos = new Float32Array((NX + 1) * (NZ + 1) * 3);
    const col = new Float32Array((NX + 1) * (NZ + 1) * 3);
    const c = new THREE.Color();
    let n = 0;
    for (let i = 0; i <= NZ; i++) {
      const z = -GROUND_END * Math.pow(i / NZ, 1.9);
      for (let j = 0; j <= NX; j++) {
        const u = (j / NX) * 2 - 1;
        const x = Math.sign(u) * Math.pow(Math.abs(u), 2.1) * HALF;
        const h = this.heightAt(x, z, view);
        pos.set([x, h, z], n * 3);
        // grass, drier out on the open plain, darker in hollows, a touch of rock high on the hills
        const g = fbm(x * 1.3 + 5, z * 1.3) * 0.5 + 0.5;
        c.copy(PALETTE.grassLight).lerp(PALETTE.grassMid, g);
        c.lerp(PALETTE.grassDry, 0.45 * smooth(0.1, 0.7, fbm(x * 0.5 - 2, z * 0.5 + 4)));
        c.lerp(PALETTE.grassDark, 0.35 * smooth(0.45, 0.85, g));
        c.lerp(PALETTE.rockDark, 0.3 * smooth(0.55, 1.0, h));
        col.set([c.r, c.g, c.b], n * 3);
        n++;
      }
    }
    const idx: number[] = [];
    for (let i = 0; i < NZ; i++)
      for (let j = 0; j < NX; j++) {
        const a = i * (NX + 1) + j, b = a + 1, d = a + NX + 1, e = d + 1;
        idx.push(a, b, d, b, e, d);
      }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
    geo.setIndex(idx);
    geo.computeVertexNormals();
    this.groundMesh.geometry.dispose();
    this.groundMesh.geometry = geo;
  }

  private drift = new THREE.Vector2();
  private tmpC = new THREE.Color();

  /**
   * Each frame. `rise` is how far the land has risen (0..1); `horizon` the haze's colour as on screen (sRGB,
   * the same as the slab's own haze); `up`, `sun` (towards the sun or moon) in card space; `sunColor` the
   * direct light (linear); `wind` the wind in card space; `night` 0..1.
   */
  update(dt: number, o: { rise: number; horizon: THREE.Color; zenith: THREE.Color; up: THREE.Vector3; sun: THREE.Vector3; sunColor: THREE.Color; wind: THREE.Vector3; night: number }): void {
    this.land.scale.y = Math.max(1e-3, o.rise);
    const u = this.uniforms;
    u.uBHorizon.value.set(o.horizon.r, o.horizon.g, o.horizon.b);
    u.uBZenith.value.set(o.zenith.r, o.zenith.g, o.zenith.b);
    u.uBUp.value.copy(o.up);
    u.uBSun.value.copy(o.sun);
    // (the sun's glow, as on screen: its light's colour, dimmed at night and when it is below the horizon)
    this.tmpC.copy(o.sunColor).convertLinearToSRGB();
    const k = (1 - o.night) * smooth(-0.05, 0.1, o.sun.dot(o.up));
    u.uBSunCol.value.set(this.tmpC.r, this.tmpC.g, this.tmpC.b).multiplyScalar(k * 0.6);
    // the veils drift with the wind (slowly, and a little even in still air)
    this.drift.x -= (o.wind.x * 0.25 + 0.012) * dt;
    this.drift.y -= o.wind.y * 0.08 * dt;
    u.uBDrift.value.copy(this.drift);
  }

  /**
   * Haze into a material, before the world's own last step (paper.ts): `solid` things out here are hazed by
   * the veils in front of them (soft style); the `sky` is the backdrop's colour, hazed the same way; a
   * `sheet` is one veil drawn as a sheet (its colour the haze, its opacity the veil's thickness there).
   */
  private patch(m: THREE.Material, kind: 'solid' | 'sky' | 'sheet'): void {
    // only through the window
    m.stencilWrite = true;
    m.stencilRef = 1;
    m.stencilFunc = THREE.EqualStencilFunc;
    m.stencilFail = m.stencilZFail = m.stencilZPass = THREE.KeepStencilOp;
    // (the slab's haze towards the paper is for the slab; out here the veils are the haze)
    m.userData.noHaze = true;
    const k = m.userData.veil as number | undefined;
    const own = kind === 'sheet' ? { uBK: { value: k ?? 0 } } : {};
    m.onBeforeCompile = (shader) => {
      Object.assign(shader.uniforms, this.uniforms, own);
      shader.vertexShader = shader.vertexShader
        .replace('void main() {', 'uniform mat4 uViewToBeyond;\nvarying vec3 vBeyond;\nvoid main() {')
        .replace('#include <fog_vertex>', '#include <fog_vertex>\n\tvBeyond = ( uViewToBeyond * vec4( mvPosition.xyz, 1.0 ) ).xyz;');
      const body =
        kind === 'sheet'
          ? '\tgl_FragColor = vec4( uBHorizon, clamp( beyondVeil( uBLayer[ int( uBK ) ], uBK, vBeyond ) * uBAir, 0.0, 1.0 ) );\n'
          : (kind === 'sky' ? '\tgl_FragColor.rgb = beyondSky( normalize( vBeyond - uBEye ) );\n' : '') +
            '\tgl_FragColor.rgb = mix( uBHorizon, gl_FragColor.rgb, beyondClear() );\n';
      shader.fragmentShader = shader.fragmentShader
        .replace('void main() {', GLSL_COMMON + (kind === 'sheet' ? 'uniform float uBK;\n' : '') + '\nvoid main() {')
        .replace('#include <dithering_fragment>', body + '#include <dithering_fragment>');
    };
    m.customProgramCacheKey = () => 'beyond-' + kind;
  }
}
