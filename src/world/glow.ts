/**
 * Small warm lights (the campfire, the lanterns) without the cost of real point lights.
 *
 * three.js works out every light for every pixel of every material, lit or not: the three of them were a
 * fifth of the frame at midday, when they give no light at all. Here the `PointLight`s stay in the scene as
 * what the rest of the world sets (place, colour, intensity, reach, decay), but on a layer no camera sees,
 * so the renderer leaves them out; every standard material adds their light itself, the diffuse part only
 * (their glints are not missed), and skips one that is off or out of reach.
 */
import * as THREE from 'three';

/** Most lights there can be (a shader constant). */
const MAX_GLOWS = 4;
/** A layer no camera looks at. */
const HIDDEN_LAYER = 31;

export class GlowLights {
  private lights: THREE.PointLight[] = [];
  private pos = Array.from({ length: MAX_GLOWS }, () => new THREE.Vector3());
  private col = Array.from({ length: MAX_GLOWS }, () => new THREE.Vector3());
  /** Per light: (reach as drawn, decay, the world's units per drawn unit). */
  private fall = Array.from({ length: MAX_GLOWS }, () => new THREE.Vector3(1, 1, 1));
  private root: THREE.Object3D | null = null;
  private uniforms = { uGlowPos: { value: this.pos }, uGlowCol: { value: this.col }, uGlowFall: { value: this.fall } };

  /** Takes over every point light under `root` and patches every standard material there (once each). */
  apply(root: THREE.Object3D): void {
    this.root = root;
    root.traverse((o) => {
      const l = o as THREE.PointLight;
      if (l.isPointLight && !this.lights.includes(l) && this.lights.length < MAX_GLOWS) {
        l.layers.set(HIDDEN_LAYER);
        this.lights.push(l);
      }
      const mats = (o as THREE.Mesh).material;
      if (!mats) return;
      for (const m of Array.isArray(mats) ? mats : [mats]) if ((m as THREE.MeshStandardMaterial).isMeshStandardMaterial) this.patch(m);
    });
  }

  /** Takes over the point lights among `group`'s children that came since (cheap: call it every update, before the render). */
  take(group: THREE.Object3D): void {
    for (const o of group.children) {
      const l = o as THREE.PointLight;
      if (!l.isPointLight || l.layers.mask === 1 << HIDDEN_LAYER) continue;
      l.layers.set(HIDDEN_LAYER);
      if (this.lights.length < MAX_GLOWS) this.lights.push(l);
    }
  }

  /** Once a frame, before the render: where the lights are (in the scene: the shader takes them to the view) and how bright. */
  sync(): void {
    if (!this.root) return;
    this.lights.forEach((l, i) => {
      // (a light whose prop is hidden is off, as it would be in the scene)
      let on = l.intensity > 0;
      for (let p: THREE.Object3D | null = l; on && p; p = p.parent) if (!p.visible) on = false;
      if (!on) {
        this.col[i].set(0, 0, 0);
        return;
      }
      this.pos[i].setFromMatrixPosition(l.matrixWorld);
      this.col[i].set(l.color.r, l.color.g, l.color.b).multiplyScalar(l.intensity);
      // reach and falloff go by distances in the world's own units, whatever size it is drawn at
      const k = tmpS.setFromMatrixScale(this.root!.matrixWorld).x;
      this.fall[i].set(l.distance * k, l.decay, 1 / k);
    });
  }

  private patch(m: THREE.Material): void {
    if (m.userData.glow) return;
    m.userData.glow = true;
    const prev = m.onBeforeCompile;
    m.onBeforeCompile = (shader, renderer) => {
      prev.call(m, shader, renderer);
      Object.assign(shader.uniforms, this.uniforms);
      shader.fragmentShader = shader.fragmentShader
        .replace('void main() {', FRAG_HEAD + 'void main() {')
        .replace('#include <lights_fragment_end>', '#include <lights_fragment_end>\n' + FRAG);
    };
    const key = m.customProgramCacheKey.bind(m);
    m.customProgramCacheKey = () => key() + '|glow';
    m.needsUpdate = true;
  }
}

const tmpS = new THREE.Vector3();

const FRAG_HEAD = /* glsl */ `
uniform vec3 uGlowPos[${MAX_GLOWS}];
uniform vec3 uGlowCol[${MAX_GLOWS}];
uniform vec3 uGlowFall[${MAX_GLOWS}];
`;
const FRAG = /* glsl */ `
	for ( int i = 0; i < ${MAX_GLOWS}; i++ ) {
		vec3 glowC = uGlowCol[ i ];
		if ( glowC.r + glowC.g + glowC.b <= 0.0 ) continue;
		vec3 glowL = ( viewMatrix * vec4( uGlowPos[ i ], 1.0 ) ).xyz - geometryPosition;
		float glowD = length( glowL );
		float reach = uGlowFall[ i ].x;
		if ( glowD >= reach ) continue;
		// as three.js's point lights fall off: with the distance, and to nothing at their reach
		float glowR = glowD / reach;
		glowR *= glowR;
		float fall = 1.0 - glowR * glowR;
		fall = fall * fall / max( pow( glowD * uGlowFall[ i ].z, uGlowFall[ i ].y ), 0.01 );
		// (a fifth more, for the glints left out)
		reflectedLight.directDiffuse += saturate( dot( geometryNormal, glowL / glowD ) ) * fall * glowC * material.diffuseColor * ( 1.2 * RECIPROCAL_PI );
	}
`;
