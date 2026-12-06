/**
 * Cloud shadows, computed on each surface rather than through the shadow map.
 *
 * For every vertex of the world's (standard-material) surfaces, the shader follows the ray towards the sun
 * (or moon) up to the clouds' layer and reads how much cloud is there, from a small texture baked each
 * frame: every cloud is a soft oval of density (a gaussian over its footprint) times how visible it is and
 * how dense it is. The result dims the *direct*
 * light at that point (sun and ground bounce), not the sky light, so cloud shade is soft-edged and lit by the
 * sky like the real thing. A fading cloud's shade fades where it lies (wherever along the sun's ray that is),
 * instead of a hard shadow shrinking in mid-world.
 */
import * as THREE from 'three';

/** Most clouds whose shadows are computed. */
export const MAX_CLOUD_SHADOWS = 20;
/** The deepest shade a cloud stack can cast (fraction of direct light removed). */
const MAX_SHADE = 0.85;

/** The baked shade's grid (texels across and deep): the shade is soft, a coarse grid holds it. */
const GRID_X = 48, GRID_Z = 32;

export class CloudShadows {
  /** Per cloud: (centre x, centre z, half-extent x, half-extent z) in card space. */
  readonly shape = Array.from({ length: MAX_CLOUD_SHADOWS }, () => new THREE.Vector4());
  /** Per cloud: (strength = visibility × density, layer height y in card space, –, –). */
  readonly info = Array.from({ length: MAX_CLOUD_SHADOWS }, () => new THREE.Vector4());
  /** Towards the light, in card space. */
  readonly light = new THREE.Vector3(0, 1, 0);
  /** World → card space (the world root's inverse world matrix), refreshed right before each render. */
  readonly worldToCard = new THREE.Matrix4();
  /** How many of `shape` / `info` are set (the clouds write them, then `bake()`). */
  count = { value: 0 };
  /**
   * The shade the clouds cast together, on the plane of their layer: how much of the direct light is left
   * (1 = all of it), over `rect`. Baked on the CPU once a frame (a few thousand texels), so a vertex reads
   * it with one lookup instead of going through every cloud (which, under a full sky, was a third of the
   * frame).
   */
  private data = new Uint8Array(GRID_X * GRID_Z).fill(255);
  private density = new Float32Array(GRID_X * GRID_Z);
  private tex = new THREE.DataTexture(this.data, GRID_X, GRID_Z, THREE.RedFormat, THREE.UnsignedByteType);
  /** (x0, z0, 1 / width, 1 / depth) of the baked grid in card space. */
  private rect = new THREE.Vector4(0, 0, 1, 1);
  /** (the layer's height y in card space, 1 if there is any shade at all). */
  private plane = new THREE.Vector2(0, 0);
  private uniforms = {
    uCloudTex: { value: this.tex },
    uCloudRect: { value: this.rect },
    uCloudPlane: { value: this.plane },
    uCloudLight: { value: this.light },
    uWorldToCard: { value: this.worldToCard },
  };

  constructor() {
    this.tex.magFilter = this.tex.minFilter = THREE.LinearFilter;
    this.tex.wrapS = this.tex.wrapT = THREE.ClampToEdgeWrapping;
    this.tex.needsUpdate = true;
  }

  /** Bakes the clouds written to `shape` / `info` (the first `count` of them) into the shade texture. */
  bake(): void {
    const n = this.count.value;
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity, y = 0, weight = 0;
    // a cloud's shade is gone by a little over twice its half-extents
    const REACH = 2.3;
    for (let i = 0; i < n; i++) {
      const s = this.shape[i], k = this.info[i].x;
      x0 = Math.min(x0, s.x - s.z * REACH);
      x1 = Math.max(x1, s.x + s.z * REACH);
      z0 = Math.min(z0, s.y - s.w * REACH);
      z1 = Math.max(z1, s.y + s.w * REACH);
      y += this.info[i].y * k;
      weight += k;
    }
    if (!n || weight < 1e-4) {
      this.plane.set(0, 0);
      return;
    }
    this.plane.set(y / weight, 1);
    const w = x1 - x0, d = z1 - z0;
    this.rect.set(x0, z0, 1 / w, 1 / d);
    const den = this.density.fill(0);
    // texel centres at (i + 0.5) / GRID of the rect
    const dx = w / GRID_X, dz = d / GRID_Z;
    for (let c = 0; c < n; c++) {
      const s = this.shape[c], k = this.info[c].x;
      const i0 = Math.max(0, Math.floor((s.x - s.z * REACH - x0) / dx)), i1 = Math.min(GRID_X - 1, Math.ceil((s.x + s.z * REACH - x0) / dx));
      const j0 = Math.max(0, Math.floor((s.y - s.w * REACH - z0) / dz)), j1 = Math.min(GRID_Z - 1, Math.ceil((s.y + s.w * REACH - z0) / dz));
      for (let j = j0; j <= j1; j++) {
        const qz = (z0 + (j + 0.5) * dz - s.y) / s.w;
        for (let i = i0; i <= i1; i++) {
          const qx = (x0 + (i + 0.5) * dx - s.x) / s.z;
          den[j * GRID_X + i] += k * Math.exp(-(qx * qx + qz * qz) * 1.2);
        }
      }
    }
    const out = this.data;
    for (let t = 0; t < out.length; t++) out[t] = 255 * (1 - MAX_SHADE * (1 - Math.exp(-den[t] * 1.6)));
    this.tex.needsUpdate = true;
  }

  /** Patches every standard material under `root` (once each). Call before the first render. */
  apply(root: THREE.Object3D): void {
    root.traverse((o) => {
      const mats = (o as THREE.Mesh).material;
      if (!mats) return;
      for (const m of Array.isArray(mats) ? mats : [mats]) if ((m as THREE.MeshStandardMaterial).isMeshStandardMaterial) this.patch(m);
    });
  }

  private patch(m: THREE.Material): void {
    if (m.userData.cloudShadow) return;
    m.userData.cloudShadow = true;
    const prev = m.onBeforeCompile;
    m.onBeforeCompile = (shader, renderer) => {
      prev.call(m, shader, renderer);
      Object.assign(shader.uniforms, this.uniforms);
      // worked out per vertex: the shade is far softer than any triangle is big, and a loop over the clouds
      // for every pixel of the world was a good part of the frame
      shader.vertexShader = shader.vertexShader
        .replace('void main() {', VERT_HEAD + 'void main() {')
        .replace('#include <worldpos_vertex>', '#include <worldpos_vertex>\n#ifdef USE_SHADOWMAP\n\tvCloudShade = cloudShadeAt( worldPosition.xyz );\n#endif');
      shader.fragmentShader = shader.fragmentShader
        .replace('void main() {', 'varying float vCloudShade;\nvoid main() {')
        .replace(
          '#include <lights_fragment_end>',
          '#include <lights_fragment_end>\n#ifdef USE_SHADOWMAP\n\treflectedLight.directDiffuse *= vCloudShade;\n\treflectedLight.directSpecular *= vCloudShade;\n#endif',
        );
    };
    const key = m.customProgramCacheKey.bind(m);
    m.customProgramCacheKey = () => key() + '|cloudShadow';
    m.needsUpdate = true;
  }
}

const VERT_HEAD = /* glsl */ `
varying float vCloudShade;
uniform sampler2D uCloudTex;
uniform vec4 uCloudRect;
uniform vec2 uCloudPlane;
uniform vec3 uCloudLight;
uniform mat4 uWorldToCard;
float cloudShadeAt( vec3 world ) {
  if ( uCloudPlane.y < 0.5 || uCloudLight.y < 0.03 ) return 1.0;
  vec3 p = ( uWorldToCard * vec4( world, 1.0 ) ).xyz;
  // where the ray towards the light crosses the clouds' layer
  float t = ( uCloudPlane.x - p.y ) / uCloudLight.y;
  if ( t <= 0.0 ) return 1.0;
  vec2 q = ( p.xz + uCloudLight.xz * t - uCloudRect.xy ) * uCloudRect.zw;
  if ( q.x < 0.0 || q.x > 1.0 || q.y < 0.0 || q.y > 1.0 ) return 1.0;
  return texture2D( uCloudTex, q ).r;
}
`;
