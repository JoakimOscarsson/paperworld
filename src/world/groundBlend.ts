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

export class GroundBlend {
  /** Scene → slab space (the land layer's inverse world matrix), refreshed before each render. */
  readonly toSlab = new THREE.Matrix4();
  /** How much of it shows (0 while the world unfolds). */
  readonly k = { value: 0 };
  /** The ground's colour to take (linear). */
  readonly color = new THREE.Vector3(0.2, 0.22, 0.1);
  private uniforms: Record<string, { value: unknown }>;

  /** `height`: the terrain's heights as a texture; `rect`: the slab's (width, depth) in land units. */
  constructor(height: { value: THREE.Texture | null }, rect: { value: THREE.Vector2 }) {
    this.uniforms = { uGbToSlab: { value: this.toSlab }, uGbHeight: height, uGbRect: rect, uGbColor: { value: this.color }, uGbK: this.k };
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
        .replace('void main() {', 'uniform mat4 uGbToSlab;\nuniform sampler2D uGbHeight;\nuniform vec2 uGbRect;\nvarying vec3 vGb;\nvoid main() {\n\tvGb = vec3( 0.0, 1.0, 0.0 );')
        .replace(
          '#include <worldpos_vertex>',
          `#include <worldpos_vertex>
#ifdef USE_SHADOWMAP
	{
		vec3 gbP = ( uGbToSlab * worldPosition ).xyz;
		vec2 gbUv = clamp( vec2( gbP.x / uGbRect.x + 0.5, gbP.z / uGbRect.y ), 0.0, 1.0 );
		vGb = vec3( gbP.x, gbP.y - texture2D( uGbHeight, gbUv ).r, gbP.z );
	}
#endif`,
        );
      shader.fragmentShader = shader.fragmentShader
        .replace(
          'void main() {',
          `varying vec3 vGb;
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
		float gbT = ( 1.0 - smoothstep( 0.001, 0.007 + 0.016 * gbN2, vGb.y + ( gbN - 0.5 ) * 0.008 ) ) * uGbK;
		vec3 gbC = mix( uGbColor, uGbColor * vec3( 1.25, 0.95, 0.8 ), gbN );
		diffuseColor.rgb = mix( diffuseColor.rgb, gbC, 0.88 * gbT );
	}`,
        );
    };
    const key = m.customProgramCacheKey.bind(m);
    m.customProgramCacheKey = () => key() + '|groundBlend';
    m.needsUpdate = true;
  }
}
