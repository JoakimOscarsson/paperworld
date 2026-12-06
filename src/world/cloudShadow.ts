/**
 * Cloud shadows, computed on each surface rather than through the shadow map.
 *
 * For every point of the world's (standard-material) surfaces, the shader follows the ray towards the sun
 * (or moon) up to each cloud's layer and reads how much cloud is there: every cloud is a soft oval of density
 * (a gaussian over its footprint) times how visible it is and how dense it is. The result dims the *direct*
 * light at that point (sun and ground bounce), not the sky light, so cloud shade is soft-edged and lit by the
 * sky like the real thing. A fading cloud's shade fades where it lies (wherever along the sun's ray that is),
 * instead of a hard shadow shrinking in mid-world.
 */
import * as THREE from 'three';

/** Most clouds whose shadows are computed. */
export const MAX_CLOUD_SHADOWS = 20;
/** The deepest shade a cloud stack can cast (fraction of direct light removed). */
const MAX_SHADE = 0.85;

export class CloudShadows {
  /** Per cloud: (centre x, centre z, half-extent x, half-extent z) in card space. */
  readonly shape = Array.from({ length: MAX_CLOUD_SHADOWS }, () => new THREE.Vector4());
  /** Per cloud: (strength = visibility × density, layer height y in card space, –, –). */
  readonly info = Array.from({ length: MAX_CLOUD_SHADOWS }, () => new THREE.Vector4());
  /** Towards the light, in card space. */
  readonly light = new THREE.Vector3(0, 1, 0);
  /** World → card space (the world root's inverse world matrix), refreshed right before each render. */
  readonly worldToCard = new THREE.Matrix4();
  count = { value: 0 };
  private uniforms = {
    uCloudShape: { value: this.shape },
    uCloudInfo: { value: this.info },
    uCloudCount: this.count,
    uCloudLight: { value: this.light },
    uWorldToCard: { value: this.worldToCard },
  };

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
uniform vec4 uCloudShape[${MAX_CLOUD_SHADOWS}];
uniform vec4 uCloudInfo[${MAX_CLOUD_SHADOWS}];
uniform int uCloudCount;
uniform vec3 uCloudLight;
uniform mat4 uWorldToCard;
float cloudShadeAt( vec3 world ) {
  if ( uCloudCount == 0 || uCloudLight.y < 0.03 ) return 1.0;
  vec3 p = ( uWorldToCard * vec4( world, 1.0 ) ).xyz;
  float density = 0.0;
  for ( int i = 0; i < ${MAX_CLOUD_SHADOWS}; i++ ) {
    if ( i >= uCloudCount ) break;
    vec4 s = uCloudShape[ i ];
    vec4 info = uCloudInfo[ i ];
    // where the ray towards the light crosses this cloud's layer
    float t = ( info.y - p.y ) / uCloudLight.y;
    if ( t <= 0.0 ) continue;
    vec2 q = p.xz + uCloudLight.xz * t;
    vec2 d = ( q - s.xy ) / s.zw;
    density += info.x * exp( -dot( d, d ) * 1.2 );
  }
  return 1.0 - ${MAX_SHADE.toFixed(2)} * ( 1.0 - exp( -density * 1.6 ) );
}
`;
