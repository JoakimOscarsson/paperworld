/**
 * (Mock-up `&ground`, style.ts.) Things blend into the ground they stand in.
 *
 * Where a wall, a trunk or a rock meets the ground there is otherwise one clean line with the thing's own
 * colour on one side and the ground's on the other. Here the lowest part of everything on the land takes the
 * ground's colour (earth and green creeping up it), with a ragged upper edge, so the line is gone. Each
 * vertex works out how high it is over the terrain under it (from a texture of the terrain's heights) and the
 * pixels fade by that.
 */
import * as THREE from 'three';
import { BOUNCE, lively } from './style';

export class GroundBlend {
  /** Scene → slab space (the land layer's inverse world matrix), refreshed before each render. */
  readonly toSlab = new THREE.Matrix4();
  /** How much of it shows (0 while the world unfolds). */
  readonly k = { value: 0 };
  /** The ground's colour to take (linear). */
  readonly color = new THREE.Vector3(0.2, 0.22, 0.1);
  private uniforms: Record<string, { value: unknown }>;

  /** `height`: the terrain's heights as a texture; `rect`: the slab's (width, depth) in land units. */
  /** (`&bounce`.) The sun's light reaching level ground (colour × strength, linear): what the ground has to throw back. */
  readonly sun = new THREE.Vector3();

  constructor(height: { value: THREE.Texture | null }, rect: { value: THREE.Vector2 }, colour: { value: THREE.Texture | null }) {
    this.uniforms = { uGbToSlab: { value: this.toSlab }, uGbHeight: height, uGbRect: rect, uGbColor: { value: this.color }, uGbK: this.k, uGbGround: colour, uGbSun: { value: this.sun } };
  }

  /** Patches every standard material under `root` that is a thing on the ground (not the ground, grass or the figures). */
  apply(root: THREE.Object3D): void {
    root.traverse((o) => {
      const mats = (o as THREE.Mesh).material;
      if (!mats) return;
      for (const m of Array.isArray(mats) ? mats : [mats]) {
        const u = m.userData;
        if (!(m as THREE.MeshStandardMaterial).isMeshStandardMaterial || u.groundBlend || u.season === 'ground' || u.season === 'tufts' || u.wetSelf || u.noSnow) continue;
        const e = (m as THREE.MeshStandardMaterial).emissive;
        if (e && e.getHex() !== 0) continue;
        this.patch(m);
      }
    });
  }

  private patch(m: THREE.Material): void {
    m.userData.groundBlend = true;
    const prev = m.onBeforeCompile;
    m.onBeforeCompile = (shader, renderer) => {
      prev.call(m, shader, renderer);
      Object.assign(shader.uniforms, this.uniforms);
      shader.vertexShader = shader.vertexShader
        .replace('void main() {', 'uniform mat4 uGbToSlab;\nuniform sampler2D uGbHeight;\nuniform vec2 uGbRect;\nuniform sampler2D uGbGround;\nvarying vec3 vGb;\nvarying vec3 vGbGround;\nvoid main() {\n\tvGb = vec3( 0.0, 1.0, 0.0 );\n\tvGbGround = vec3( 0.2, 0.22, 0.1 );')
        .replace(
          '#include <worldpos_vertex>',
          `#include <worldpos_vertex>
#ifdef USE_SHADOWMAP
	{
		vec3 gbP = ( uGbToSlab * worldPosition ).xyz;
		vec2 gbUv = clamp( vec2( gbP.x / uGbRect.x + 0.5, gbP.z / uGbRect.y ), 0.0, 1.0 );
		vGb = vec3( gbP.x, gbP.y - texture2D( uGbHeight, gbUv ).r, gbP.z );
		${BOUNCE ? 'vGbGround = texture2D( uGbGround, gbUv ).rgb;' : ''}
	}
#endif`,
        );
      shader.fragmentShader = shader.fragmentShader
        .replace(
          'void main() {',
          `varying vec3 vGb;
varying vec3 vGbGround;
uniform vec3 uGbSun;
uniform vec3 uGbColor;
uniform float uGbK;
float gbHash( vec2 p ) { vec3 q = fract( vec3( p.xyx ) * 0.1031 ); q += dot( q, q.yzx + 33.33 ); return fract( ( q.x + q.y ) * q.z ); }
float gbNoise( vec2 p ) { vec2 i = floor( p ), f = fract( p ); f = f * f * ( 3.0 - 2.0 * f ); return mix( mix( gbHash( i ), gbHash( i + vec2( 1.0, 0.0 ) ), f.x ), mix( gbHash( i + vec2( 0.0, 1.0 ) ), gbHash( i + vec2( 1.0, 1.0 ) ), f.x ), f.y ); }
void main() {`,
        )
        .replace(
          '#include <color_fragment>',
          `#include <color_fragment>
	if ( uGbK > 0.0 ) {
		float gbN = gbNoise( ( vGb.xz + vGb.y * 0.7 ) * 85.0 ), gbN2 = gbNoise( vGb.xz * 23.0 + 7.0 );
		// up to a finger's height, higher here and lower there
		float gbT = ( 1.0 - smoothstep( 0.001, 0.007 + 0.016 * gbN2, vGb.y + ( gbN - 0.5 ) * 0.008 ) ) * uGbK * step( - 0.012, vGb.y );
		vec3 gbBase = ${BOUNCE ? 'vGbGround' : 'uGbColor'};
		vec3 gbC = mix( gbBase, gbBase * vec3( 1.25, 0.95, 0.8 ), gbN );
		diffuseColor.rgb = mix( diffuseColor.rgb, gbC, 0.88 * gbT );
	}`,
        );
      if (BOUNCE)
        shader.fragmentShader = shader.fragmentShader.replace(
          '#include <lights_fragment_end>',
          `#include <lights_fragment_end>
#if NUM_HEMI_LIGHTS > 0
	{
		// the ground's own colour, thrown back up by the sun on it: most onto what faces down or sideways, low down
		float gbFacing = 0.5 - 0.5 * dot( geometryNormal, hemisphereLights[ 0 ].direction );
		// (not what is under the ground: the slab's own sides)
		float gbNear = exp( - max( vGb.y, 0.0 ) / 0.075 ) * step( - 0.012, vGb.y );
		reflectedLight.indirectDiffuse += vGbGround * uGbSun * material.diffuseColor * ( RECIPROCAL_PI * 1.5 * ( 0.2 + 0.8 * gbFacing ) * gbNear );
	}
#endif`,
        );
    };
    const key = m.customProgramCacheKey.bind(m);
    m.customProgramCacheKey = () => key() + '|groundBlend';
    m.needsUpdate = true;
  }
}

/**
 * (`&bounce`.) What the sun lights directly is a little warmer and more vivid, what it does not a little
 * cooler and duller: every standard material under `root` works out how much of its light is the sun's and
 * grades its colour by that.
 */
export function sunAndShade(root: THREE.Object3D): void {
  root.traverse((o) => {
    const mats = (o as THREE.Mesh).material;
    if (!mats) return;
    for (const m of Array.isArray(mats) ? mats : [mats]) {
      if (!(m as THREE.MeshStandardMaterial).isMeshStandardMaterial || m.userData.sunAndShade) continue;
      m.userData.sunAndShade = true;
      const prev = m.onBeforeCompile;
      m.onBeforeCompile = (shader, renderer) => {
        prev.call(m, shader, renderer);
        shader.uniforms.uLively = lively;
        shader.fragmentShader = shader.fragmentShader
          .replace('void main() {', 'uniform float uLively;\nfloat sunShare = 0.5;\nvoid main() {')
          .replace(
            '#include <lights_fragment_end>',
            `#include <lights_fragment_end>
	{
		float sunL = dot( reflectedLight.directDiffuse, vec3( 0.3, 0.59, 0.11 ) ), skyL = dot( reflectedLight.indirectDiffuse, vec3( 0.3, 0.59, 0.11 ) );
		sunShare = sunL / ( sunL + skyL + 1e-4 );
	}`,
          )
          .replace(
            '#include <opaque_fragment>',
            `{
		float lit = smoothstep( 0.15, 0.6, sunShare );
		float grey = dot( outgoingLight, vec3( 0.3, 0.59, 0.11 ) );
		outgoingLight = mix( vec3( grey ), outgoingLight, mix( 1.0, mix( 0.86, 1.22, lit ), uLively ) );
		outgoingLight *= mix( vec3( 1.0 ), mix( vec3( 0.9, 0.98, 1.14 ), vec3( 1.07, 1.0, 0.9 ), lit ), uLively );
	}
	#include <opaque_fragment>`,
          );
      };
      const key = m.customProgramCacheKey.bind(m);
      m.customProgramCacheKey = () => key() + '|sunAndShade';
      m.needsUpdate = true;
    }
  });
}
