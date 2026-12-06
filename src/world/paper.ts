/**
 * The last step of every world material's shader:
 *  - haze towards the back of the land (see `PaperTint.haze`)
 *  - a colour grade: the final colour is multiplied by `grade` (warm amber at golden hour, rose in the
 *    afterglow, cool at night, neutral at midday; set from the sky), like a film's grade, for the time of
 *    day's overall cast
 *  - the paper tint: blends everything towards the colour of the paper it folds out of. At 1 the world is
 *    exactly paper-coloured on screen (unlit, after tone mapping), so whatever is visible before the fold
 *    starts is indistinguishable from the paper; as it unfolds the tint fades and the real materials show.
 */
import * as THREE from 'three';
import { lively } from './style';

const tmpM = new THREE.Matrix4();

export class PaperTint {
  /** Paper colour as it appears on screen: sRGB, 0..1. */
  readonly color = new THREE.Vector3(0.957, 0.945, 0.918);
  readonly mix = { value: 1 };
  /** Colour grade multiplied into the final colour (sRGB-space factors, ~1). */
  readonly grade = new THREE.Vector3(1, 1, 1);
  /**
   * Haze: the far end of the land (towards the paper) is a little lost in the air's own light, more in rain
   * and under a closed sky, which gives the small world its depth. `haze` is the air's colour as on screen
   * (sRGB) and how much of it the furthest things take (w); `hazePlane` (set by `setHaze`) gives, for a point
   * in view space, how far back on the land it is, 0 at the front .. 1 at the back.
   */
  readonly haze = new THREE.Vector4(0.9, 0.93, 0.96, 0);
  private hazePlane = new THREE.Vector4(0, 0, 0, 0);
  /** How much more colour than the lights give (1 = as lit): a little by day; none at sunrise and sunset, which are deep enough. */
  readonly vivid = { value: 1 };
  /** A lift of the whole picture (1 = none): the eye's own adjusting to the dimmer light of a low sun. */
  readonly lift = { value: 1 };
  private uniforms = { uPaper: { value: this.color }, uPaperMix: this.mix, uLift: this.lift, uLively: lively, uVivid: this.vivid, uGrade: { value: this.grade }, uHaze: { value: this.haze }, uHazePlane: { value: this.hazePlane } };

  /**
   * For the camera about to draw: `toCard` takes the scene's coordinates to card space; the haze comes on
   * from card-space z = `from` (none) back to z = 0 (most).
   */
  setHaze(camera: THREE.Camera, toCard: THREE.Matrix4, from: number): void {
    const e = tmpM.multiplyMatrices(toCard, camera.matrixWorld).elements;
    // row 2: card-space z of a view-space point; the haze is 1 - z / from
    this.hazePlane.set(-e[2] / from, -e[6] / from, -e[10] / from, 1 - e[14] / from);
  }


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
      shader.vertexShader = shader.vertexShader
        .replace('void main() {', 'uniform vec4 uHazePlane;\nvarying float vHaze;\nvoid main() {\n\tvHaze = 0.0;')
        // (at the end, where every material has its view-space position, whatever else was patched in)
        .replace('#include <fog_vertex>', m.userData.noHaze ? '#include <fog_vertex>' : '#include <fog_vertex>\n\tvHaze = clamp( dot( uHazePlane, vec4( mvPosition.xyz, 1.0 ) ), 0.0, 1.0 );');
      shader.fragmentShader =
        'uniform vec3 uPaper;\nuniform float uPaperMix;\nuniform vec3 uGrade;\nuniform vec4 uHaze;\n' +
        // (declared already where the sun-and-shade grading is patched in)
        (shader.fragmentShader.includes('uniform float uLively;') ? '' : 'uniform float uLively;\n') +
        'uniform float uVivid;\nuniform float uLift;\nvarying float vHaze;\n' +
        shader.fragmentShader.replace(
          '#include <dithering_fragment>',
          // (a little more colour than the lights alone give: a small world reads better vivid)
          '#include <dithering_fragment>\n\tgl_FragColor.rgb = gl_FragColor.rgb * uLift / ( 1.0 + ( uLift - 1.0 ) * gl_FragColor.rgb );\n\tgl_FragColor.rgb = mix( vec3( dot( gl_FragColor.rgb, vec3( 0.299, 0.587, 0.114 ) ) ), gl_FragColor.rgb, uVivid );' +
            // the palette drawn together: every colour a little towards one warm tone of its own brightness, and towards the middle
            // (not the night sky beyond the paper, which stays deep: beyond.ts)
            (m.userData.deepSky ? '' : '\n\t{ float uniL = dot( gl_FragColor.rgb, vec3( 0.299, 0.587, 0.114 ) ); gl_FragColor.rgb = mix( gl_FragColor.rgb, uniL * vec3( 1.07, 1.0, 0.84 ), mix( 0.24, 0.1, uLively ) * pow( min( uGrade.r, min( uGrade.g, uGrade.b ) ), 2.0 )' + ' ); gl_FragColor.rgb = mix( vec3( 0.46, 0.44, 0.4 ), gl_FragColor.rgb, 0.86 ); }') +
            '\n\tgl_FragColor.rgb = mix( mix( gl_FragColor.rgb, uHaze.rgb, vHaze * vHaze * uHaze.w ) * uGrade, uPaper, uPaperMix );',
        );
    };
    const key = m.customProgramCacheKey.bind(m);
    m.customProgramCacheKey = () => key() + '|paper';
    m.needsUpdate = true;
  }
}
