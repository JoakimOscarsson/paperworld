/**
 * Things getting wet in the rain and drying afterwards.
 *
 * Two amounts of water, 0 dry .. 1 soaked: the ground (soil, grass) soaks up rain slowly and holds it
 * longest; everything else (wood, stone, shingles, iron) wets quicker and dries quicker. Both grow while it
 * rains (with how hard), and dry with time, faster in sunshine and wind. The villagers' clothes and the
 * dog's coat have their own (character.ts, dog.ts): wet only while they are out in the rain, drying at
 * home, by the fire, or slowly outside.
 *
 * Every standard material is patched once (like the cloud shadows, cloudShadow.ts): where it is wet its
 * colour darkens (water fills the pores: cloth and soil most, stone less, iron hardly) and it turns glossy
 * (a film of water; cloth hardly). Surfaces facing up (along real-world up) are wetter and glossier than
 * walls, and those facing down stay nearly dry. Per material, in `userData`:
 *  - `wetGroup`: 'ground' for the ground's water, else the things'
 *  - `porosity` (0..1, how much it darkens; default from the material: 0.15 for metal, 0.7 otherwise)
 *  - `wetGloss` (0..1, how glossy it gets; default 1)
 *  - `wetSelf`: a `{ value }` of its own (a villager's clothes) instead of the shared amounts
 *  - `noWet`: left as it is (glowing things, dark interiors)
 */
import * as THREE from 'three';

export class Wetness {
  /** 0..1 */
  readonly ground = { value: 0 };
  readonly things = { value: 0 };
  /** Real-world up, in world space (set each frame). */
  readonly up = { value: new THREE.Vector3(0, 1, 0) };

  /**
   * `rain` 0..1 how hard it rains where things are; `sun` 0..1 how much sunshine (not night, not
   * overcast); `wind` 0..1.
   */
  update(dt: number, rain: number, sun: number, wind: number): void {
    const dry = (1 + 2 * sun + wind) * dt;
    // soaking: a downpour wets things through in about 20 s, a drizzle slowly and not all the way
    const soak = (amount: { value: number }, rate: number, hold: number) => {
      const target = Math.min(1, rain * 1.6);
      if (rain > 0.02 && amount.value < target) amount.value = Math.min(target, amount.value + rain * rate * dt);
      else amount.value = Math.max(0, amount.value - dry / hold);
    };
    soak(this.ground, 0.05, 700);
    soak(this.things, 0.08, 320);
  }

  /** Patches every standard material under `root` (once each). Call before the first render. */
  apply(root: THREE.Object3D): void {
    root.traverse((o) => {
      const mats = (o as THREE.Mesh).material;
      if (!mats) return;
      for (const m of Array.isArray(mats) ? mats : [mats]) if ((m as THREE.MeshStandardMaterial).isMeshStandardMaterial) this.patch(m as THREE.MeshStandardMaterial);
    });
  }

  private patch(m: THREE.MeshStandardMaterial): void {
    const u = m.userData;
    if (u.wetPatched || u.noWet) return;
    // glowing things stay as they are
    if (m.emissive && m.emissive.getHex() !== 0 && m.emissiveIntensity > 0.3) return;
    u.wetPatched = true;
    const porosity: number = u.porosity ?? (m.metalness > 0.3 ? 0.15 : 0.7);
    const gloss: number = u.wetGloss ?? 1;
    const amount = u.wetSelf ?? (u.wetGroup === 'ground' ? this.ground : this.things);
    const prev = m.onBeforeCompile;
    m.onBeforeCompile = (shader, renderer) => {
      prev.call(m, shader, renderer);
      shader.uniforms.uWet = amount;
      shader.uniforms.uWetUp = this.up;
      shader.vertexShader = shader.vertexShader
        .replace('void main() {', 'varying vec3 vWetNormal;\nvoid main() {')
        .replace('#include <defaultnormal_vertex>', '#include <defaultnormal_vertex>\n\tvWetNormal = inverseTransformDirection( transformedNormal, viewMatrix );');
      shader.fragmentShader = shader.fragmentShader
        .replace('void main() {', 'varying vec3 vWetNormal;\nuniform float uWet;\nuniform vec3 uWetUp;\nfloat wetK = 0.0;\nfloat wetTop = 0.0;\nvoid main() {')
        .replace(
          '#include <color_fragment>',
          `#include <color_fragment>
	// up-facing surfaces catch the rain; walls get some (it blows); undersides stay dry
	if ( uWet > 0.0 ) {
		float wetUp = dot( normalize( vWetNormal ), uWetUp );
		wetTop = smoothstep( -0.1, 0.8, wetUp );
		wetK = uWet * ( 0.15 + 0.85 * smoothstep( -0.65, 0.5, wetUp ) );
		diffuseColor.rgb *= 1.0 - ${(0.55 * porosity).toFixed(3)} * wetK;
	}`,
        )
        .replace(
          '#include <roughnessmap_fragment>',
          `#include <roughnessmap_fragment>
	roughnessFactor = mix( roughnessFactor, mix( 0.45, 0.16, wetTop ), ${gloss.toFixed(3)} * smoothstep( 0.05, 0.7, wetK ) );`,
        );
    };
    const key = m.customProgramCacheKey.bind(m);
    m.customProgramCacheKey = () => key() + `|wet${porosity.toFixed(2)},${gloss.toFixed(2)}`;
    m.needsUpdate = true;
  }
}
