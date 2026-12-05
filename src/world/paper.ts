/**
 * The last step of every world material's shader:
 *  - a colour grade: the final colour is multiplied by `grade` (warm amber at golden hour, rose in the
 *    afterglow, cool at night, neutral at midday; set from the sky), like a film's grade, for the time of
 *    day's overall cast
 *  - the paper tint: blends everything towards the colour of the paper it folds out of. At 1 the world is
 *    exactly paper-coloured on screen (unlit, after tone mapping), so whatever is visible before the fold
 *    starts is indistinguishable from the paper; as it unfolds the tint fades and the real materials show.
 */
import * as THREE from 'three';

export class PaperTint {
  /** Paper colour as it appears on screen: sRGB, 0..1. */
  readonly color = new THREE.Vector3(0.957, 0.945, 0.918);
  readonly mix = { value: 1 };
  /** Colour grade multiplied into the final colour (sRGB-space factors, ~1). */
  readonly grade = new THREE.Vector3(1, 1, 1);
  private uniforms = { uPaper: { value: this.color }, uPaperMix: this.mix, uGrade: { value: this.grade } };

  /** Patches every material under `root` (once each). Call before the first render. */
  apply(root: THREE.Object3D): void {
    root.traverse((o) => {
      const mats = (o as THREE.Mesh).material;
      if (!mats) return;
      for (const m of Array.isArray(mats) ? mats : [mats]) this.patch(m);
    });
  }

  private patch(m: THREE.Material): void {
    // additive glows (flames) and invisible casters stay as they are
    if (m.userData.paperTint || m.blending === THREE.AdditiveBlending || m.colorWrite === false) return;
    m.userData.paperTint = true;
    const prev = m.onBeforeCompile;
    m.onBeforeCompile = (shader, renderer) => {
      prev.call(m, shader, renderer);
      Object.assign(shader.uniforms, this.uniforms);
      shader.fragmentShader =
        'uniform vec3 uPaper;\nuniform float uPaperMix;\nuniform vec3 uGrade;\n' +
        shader.fragmentShader.replace(
          '#include <dithering_fragment>',
          '#include <dithering_fragment>\n\tgl_FragColor.rgb = mix(gl_FragColor.rgb * uGrade, uPaper, uPaperMix);',
        );
    };
    const key = m.customProgramCacheKey.bind(m);
    m.customProgramCacheKey = () => key() + '|paper';
    m.needsUpdate = true;
  }
}
