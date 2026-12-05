/**
 * Paper tint: blends everything the world draws towards the colour of the paper it folds out of. At 1 the
 * world is exactly paper-coloured on screen (unlit, after tone mapping), so whatever is visible before the
 * fold starts is indistinguishable from the paper; as it unfolds the tint fades and the real materials show.
 */
import * as THREE from 'three';

export class PaperTint {
  /** Paper colour as it appears on screen: sRGB, 0..1. */
  readonly color = new THREE.Vector3(0.957, 0.945, 0.918);
  readonly mix = { value: 1 };
  private uniforms = { uPaper: { value: this.color }, uPaperMix: this.mix };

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
        'uniform vec3 uPaper;\nuniform float uPaperMix;\n' +
        shader.fragmentShader.replace(
          '#include <dithering_fragment>',
          '#include <dithering_fragment>\n\tgl_FragColor.rgb = mix(gl_FragColor.rgb, uPaper, uPaperMix);',
        );
    };
    const key = m.customProgramCacheKey.bind(m);
    m.customProgramCacheKey = () => key() + '|paper';
    m.needsUpdate = true;
  }
}
