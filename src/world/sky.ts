/**
 * Sun, moon and sky light. The sun's path is fixed in the real world (see types.ts), so when the card tilts
 * the light keeps coming from the same place in the room and the shadows move across the land.
 *
 * One directional light does the shadows: it is the sun while the sun is up and the moon at night (the moon
 * sits opposite the sun). Both fade to nothing at the horizon, so the hand-over is invisible.
 */
import * as THREE from 'three';
import { smooth } from './terrain';
import { BOUNCE, LIGHT, STYLE, UNIFIED, PLAIN } from './style';

/** (Mock-ups, style.ts.) More sun against less of the light that reaches everywhere: sides in shade are darker. */
const CONTRAST =
  LIGHT === 3
    ? { sun: 1.8, fill: 0.1, bounce: 0.45, hemi: 0.78 }
    : LIGHT
      ? { sun: 1.45, fill: 0.26, bounce: 0.6, hemi: 0.9 }
      : PLAIN
        ? { sun: 1, fill: 1, bounce: 1, hemi: 1 }
        : STYLE === 'luminous'
          ? { sun: 1.12, fill: 0.45, bounce: 1, hemi: 1 }
          : { sun: 1.18, fill: 0.5, bounce: 0.75, hemi: 1 };
/** (`luminous`.) Warm sun against blue shade, by day. */
const LUM = UNIFIED
  ? { sun: new THREE.Color('#ffdfae'), sky: new THREE.Color('#a4bfe6'), ground: new THREE.Color('#8f8a70') }
  : STYLE === 'luminous'
    ? { sun: new THREE.Color('#ffe7a8'), sky: new THREE.Color('#86b8ff'), ground: new THREE.Color('#7f9c3c') }
    : null;

/** Smoothing time constant for the orientation (s): hides pose jitter, reads as the light settling. */
const SMOOTH_S = 0.08;

/**
 * Colour by the sun's elevation (e = sine of the elevation; negative is below the horizon): a deep, warm
 * sunrise and sunset, a golden hour above them, a pink-violet afterglow just after sunset, then blue night.
 * Keys are [e, colour], sorted by e.
 */
type Ramp = [number, THREE.Color][];
const ramp = (keys: [number, string][]): Ramp => keys.map(([e, c]) => [e, new THREE.Color(c)]);
const SUN = ramp([[-0.02, '#ff4e14'], [0.04, '#ff7430'], [0.13, '#ff9a4c'], [0.25, '#ffc184'], [0.42, '#ffe6c6'], [0.6, '#fff3e2']]);
const SKYLIGHT = ramp([
  [-0.22, '#273150'], [-0.1, '#4e4672'], [-0.03, '#a87594'], [0.03, '#f29470'], [0.15, '#f5b68a'], [0.28, '#efd4ba'], [0.45, '#d9e2ee'], [1, '#d6e2f0'],
]);
const FILL = ramp([[-0.15, '#3a3f58'], [-0.04, '#c68598'], [0.04, '#ffa874'], [0.16, '#ffbf8c'], [0.3, '#f6dcc2'], [0.5, '#e9e6de']]);
/** The overall colour grade by elevation (multiplied into every world material's final colour). */
const GRADE = ramp([
  [-0.25, '#e2e8ff'], [-0.08, '#f2e2f2'], [-0.02, '#ffe0dc'], [0.05, '#ffd4a6'], [0.16, '#ffe2bc'], [0.32, '#fff6ea'], [0.5, '#ffffff'],
]);
const GROUND = ramp([[-0.15, '#15161c'], [0.04, '#704f3a'], [0.3, '#6a5a48']]);

function sample(r: Ramp, e: number, out: THREE.Color): THREE.Color {
  if (e <= r[0][0]) return out.copy(r[0][1]);
  for (let i = 1; i < r.length; i++) {
    if (e <= r[i][0]) {
      const t = (e - r[i - 1][0]) / (r[i][0] - r[i - 1][0]);
      return out.copy(r[i - 1][1]).lerp(r[i][1], t * t * (3 - 2 * t));
    }
  }
  return out.copy(r[r.length - 1][1]);
}

/** Low sun: a golden sun, and a sky whose light is a cool lavender against it. */
const LOW = { sun: new THREE.Color('#ffc078'), sky: new THREE.Color('#b9b4d6'), red: new THREE.Color('#ff5326') };

const SKY = {
  moon: new THREE.Color('#a9bbe6'),
  /** sunlit grass and earth, as the light they throw back up */
  bounce: new THREE.Color('#b7b079'),
  overcast: new THREE.Color('#a6abb2'),
};

/** Latitude the sun's path is worked out for: far enough north for long summer days and short winter ones. */
const LAT = THREE.MathUtils.degToRad(47);

/**
 * Sun direction (towards the sun) in the real-world frame for a time of day in hours and a time of year
 * (season.ts: 0 at the start of early spring). The sun rises on the viewer's left and sets on the right,
 * highest at 12:00, in front of the card (south). Its declination follows the year: at the summer solstice
 * it is up from ~4:10 to ~19:50 and ~66° high at noon; at midwinter from ~7:50 to ~16:10 and only ~20°
 * high; at the equinoxes from 6 to 18 and 43° high.
 */
export function sunDirection(hours: number, out = new THREE.Vector3(), year = 0.05): THREE.Vector3 {
  const dec = THREE.MathUtils.degToRad(23.44) * Math.sin(2 * Math.PI * (year - 0.052));
  const H = ((hours - 12) / 12) * Math.PI;
  // east, north, up
  const E = -Math.cos(dec) * Math.sin(H);
  const N = Math.cos(LAT) * Math.sin(dec) - Math.sin(LAT) * Math.cos(dec) * Math.cos(H);
  const U = Math.sin(LAT) * Math.sin(dec) + Math.cos(LAT) * Math.cos(dec) * Math.cos(H);
  return out.set(-E, U, -N);
}

const tmpC = new THREE.Color();
const tmpX = new THREE.Vector3(), tmpY = new THREE.Vector3(), tmpZ = new THREE.Vector3(), tmpO = new THREE.Vector3(), tmpP = new THREE.Vector3();
const WHITE = new THREE.Color(1, 1, 1);
const tmpRGB = { r: 1, g: 1, b: 1 };

export class Sky {
  readonly light = new THREE.DirectionalLight('#ffffff', 2);
  readonly hemi = new THREE.HemisphereLight('#ffffff', '#000000', 1);
  /**
   * Cheap stand-ins for daylight's global illumination (no ray tracing): sunlit ground lights everything
   * from below (eaves, the wall under an overhang, the underside of crowns), and light scattered around the
   * scene lifts every surface a little. Both follow the sun, so they vanish at night. No shadows, and never
   * added or removed at runtime (that would recompile every shader).
   */
  readonly bounce = new THREE.DirectionalLight('#ffffff', 0);
  readonly fill = new THREE.AmbientLight('#ffffff', 0);
  /** 1 around sunrise and sunset, 0 by day and at night (the picture is lifted then: paper.ts). */
  lowSky = 0;
  /** How much the picture is lifted for a low sun, 0..1. */
  lift = 0;
  /** How much sun level ground gets, 0..1 (for the light it throws back). */
  sunOnGround = 0;
  /** 0 by day, 1 at night: for window glow, fire brightness and the like. */
  night = 0;
  hours = 14;
  /** Time of year (season.ts), for the sun's path. */
  year = 0.3;
  /** How much snow lies about (0..1): a snowy night is bright under the moon and the sky. */
  snowGlow = 0;
  /** 0..1: rain clouds dim the sun and its bounce and grey the sky (set by the world from the rain). */
  overcast = 0;
  /**
   * 0..1: how closed the sky is, whatever the clouds are like (set by the world from the cloud cover). A closed
   * sky, white or dark, lets hardly any direct sun through: the light comes from the whole sky, evenly, so
   * shadows go, the shade loses its blue, and colours are flatter. How thick the clouds are (`overcast`) then
   * says how bright that sky is: a white one brighter than a clear sky's blue, a dark one much dimmer.
   */
  cover = 0;
  /** For things lit by the sky without lights of their own (clouds): direct light colour × intensity, and the
   * light filling their shadow side. Linear RGB. */
  readonly directLight = new THREE.Color();
  /** Overall colour grade for the time of day, as sRGB factors (multiply the final colour). */
  readonly grade = new THREE.Color(1, 1, 1);
  readonly ambientLight = new THREE.Color();
  /** Direction towards the light (sun or moon), in card space. */
  readonly lightDir = new THREE.Vector3(0, 1, 0);

  private target = new THREE.Quaternion();
  private current = new THREE.Quaternion();
  private haveOrientation = false;
  private dir = new THREE.Vector3();
  /**
   * Real-world up (against gravity) in card space, smoothed like the light. Smoke rises along it; anything
   * else that responds to gravity should use it too.
   */
  readonly up = new THREE.Vector3(0, 1, 0);
  private centre = new THREE.Vector3(0, -0.1, 0.5);
  private radius = 1.3;

  constructor() {
    const l = this.light;
    l.castShadow = true;
    l.shadow.mapSize.set(2048, 2048);
    l.shadow.bias = -0.0006;
    l.shadow.normalBias = 0.008;
    if (LIGHT >= 2) {
      // (mock-up) soft shadows: blurred wide
      l.shadow.radius = 3.5;
      l.shadow.blurSamples = 12;
      l.shadow.bias = -0.004;
      l.shadow.normalBias = 0.012;
    }
    l.target.position.copy(this.centre);
  }

  /** Objects to add to the world root. */
  get objects(): THREE.Object3D[] {
    return [this.light, this.light.target, this.hemi, this.bounce, this.bounce.target, this.fill];
  }

  /** Real world → card space rotation, smoothed (what the light, gravity and wind follow). */
  get orientation(): THREE.Quaternion {
    return this.current;
  }

  setOrientation(q: THREE.Quaternion): void {
    this.target.copy(q);
    if (!this.haveOrientation) {
      this.current.copy(q);
      this.haveOrientation = true;
    }
  }

  /**
   * What the shadows are for: `centre` and `radius` (card space) hold everything that casts one (the slab, the
   * frame, the chains); `box` (min, max; card space) holds what they fall on, the land and what stands on it.
   * The shadow map is fitted to the box as the light sees it, every frame (`fitShadow`): a shadow's caster is
   * always straight up the light from where it falls, so nothing is lost and no texels are spent on the air
   * round the world.
   */
  setBounds(centre: THREE.Vector3, radius: number, box?: THREE.Box3): void {
    this.centre.copy(centre);
    this.radius = radius;
    const c = this.light.shadow.camera;
    c.left = c.bottom = -radius;
    c.right = c.top = radius;
    c.near = 0.05;
    c.far = 2 * radius + 1;
    c.updateProjectionMatrix();
    if (box) this.box.copy(box);
    else this.box.makeEmpty();
  }

  private box = new THREE.Box3();
  /** Whether the land is where the box has it (false while the slab is still swinging down: then the shadows cover everything). */
  tight = false;

  /** Fits the shadow camera's sides to the receivers' box as seen along the light (see `setBounds`). */
  private fitShadow(): void {
    const root = this.light.parent;
    const c = this.light.shadow.camera;
    if (!this.tight) {
      if (c.right - c.left < 2 * this.radius) {
        c.left = c.bottom = -this.radius;
        c.right = c.top = this.radius;
        c.updateProjectionMatrix();
      }
      return;
    }
    if (this.box.isEmpty() || !root) return;
    // the shadow camera looks from the light at its target with world +y up: its axes, in world space
    const z = tmpZ.copy(this.dir).transformDirection(root.matrixWorld);
    const x = tmpX.set(0, 1, 0).cross(z);
    if (x.lengthSq() < 1e-6) return;
    x.normalize();
    const y = tmpY.copy(z).cross(x);
    const o = tmpO.copy(this.centre).applyMatrix4(root.matrixWorld);
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    const b = this.box;
    for (let i = 0; i < 8; i++) {
      tmpP.set(i & 1 ? b.max.x : b.min.x, i & 2 ? b.max.y : b.min.y, i & 4 ? b.max.z : b.min.z).applyMatrix4(root.matrixWorld).sub(o);
      const px = tmpP.dot(x), py = tmpP.dot(y);
      x0 = Math.min(x0, px);
      x1 = Math.max(x1, px);
      y0 = Math.min(y0, py);
      y1 = Math.max(y1, py);
    }
    // (the world may be drawn at any size: the camera's own units are the light's parent's)
    const k = 1 / root.matrixWorld.getMaxScaleOnAxis(), pad = 0.02;
    c.left = Math.max(-this.radius, x0 * k - pad);
    c.right = Math.min(this.radius, x1 * k + pad);
    c.bottom = Math.max(-this.radius, y0 * k - pad);
    c.top = Math.min(this.radius, y1 * k + pad);
    c.updateProjectionMatrix();
  }

  update(dt: number): void {
    this.current.slerp(this.target, 1 - Math.exp(-dt / SMOOTH_S));

    sunDirection(this.hours, this.dir, this.year);
    const e = this.dir.y; // sine of the sun's elevation
    const sunUp = e > 0;
    // by night the light comes from the moon, opposite the sun
    if (!sunUp) this.dir.negate();
    // full strength almost down to the horizon: the low sun is warm, not weak
    const strength = smooth(0, 0.07, Math.abs(e));
    const l = this.light;
    if (sunUp) {
      sample(SUN, e, l.color);
      // low sun: gold rather than red, and no weaker for being low (the land went dim and brown)
      const low = 1 - smooth(0.12, 0.34, e);
      // gold only once the sun is a little way up; on the horizon it is red (redder still in the evening,
      // when the day's dust is in the air)
      const gold = smooth(0.06, 0.16, e) * low;
      l.color.lerp(LOW.sun, 0.55 * gold);
      if (this.hours > 12) l.color.lerp(LOW.red, 0.45 * (1 - smooth(0.03, 0.16, e)));
      if (LUM) l.color.lerp(LUM.sun, 0.55 * smooth(0.1, 0.4, e));
      l.intensity = 2.6 * CONTRAST.sun * (1 + 0.75 * gold + 0.25 * (low - gold)) * strength * (1 - 0.6 * this.overcast * (1 - this.cover)) * (1 - 0.9 * this.cover);
    } else {
      l.color.copy(SKY.moon);
      l.intensity = 0.8 * strength;
    }
    // never toggle castShadow here: that recompiles every shader (a ~1.5 s stall at dusk); at the horizon
    // the light is simply at zero

    this.night = 1 - smooth(-0.12, 0.12, e);
    const h = this.hemi;
    sample(SKYLIGHT, e, h.color).lerp(SKY.overcast, Math.max(this.overcast * 0.5, this.cover * 0.85));
    sample(GROUND, e, h.groundColor);
    {
      // at sunrise and sunset the sky's own light stays cool and strong enough to fill the shade
      const lowSky = smooth(-0.08, 0.02, e) * (1 - smooth(0.12, 0.34, e));
      h.color.lerp(LOW.sky, 0.6 * lowSky);
      h.intensity += 1.5 * lowSky;
      this.lowSky = lowSky;
      // the picture's lift: most when the sun is a hand above the horizon, little when it is on it
      this.lift = smooth(-0.02, 0.15, e) * (1 - smooth(0.15, 0.34, e));
    }
    if (LUM) {
      const day = smooth(0.05, 0.35, e) * (1 - Math.max(this.overcast, this.cover));
      h.color.lerp(LUM.sky, 0.6 * day);
      h.groundColor.lerp(LUM.ground, 0.6 * day);
    }
    h.intensity = (0.45 + 0.95 * smooth(-0.15, 0.25, e)) * CONTRAST.hemi;

    // daylight bounced off the sunlit ground (∝ how much sun the ground gets) and scattered all round
    const sunOnGround = sunUp ? strength * smooth(0, 0.7, e) : 0;
    this.bounce.color.copy(SKY.bounce).lerp(l.color, 0.4);
    this.bounce.intensity = 1.15 * CONTRAST.bounce * (BOUNCE ? 0.35 : 1) * sunOnGround * (1 - 0.6 * this.overcast) * (1 - 0.88 * this.cover);
    this.sunOnGround = sunOnGround * (1 - 0.6 * this.overcast) * (1 - 0.88 * this.cover);
    // the fill carries the afterglow a little past sunset
    sample(FILL, e, this.fill.color).lerp(SKY.overcast, Math.max(this.overcast * 0.4, this.cover * 0.8));
    this.fill.intensity = 0.65 * CONTRAST.fill * smooth(-0.12, 0.14, e);
    this.fill.intensity += 0.3 * this.lowSky;
    {
      // a closed sky is the light: bright if the clouds are thin and white, dim if they are thick and dark
      const thick = this.cover > 0 ? Math.min(1, Math.max(0, (this.overcast / this.cover - 0.35) / 0.65)) : 0;
      const sunUpK = smooth(-0.05, 0.15, e);
      h.intensity *= 1 + this.cover * (1.5 - 1.9 * thick) * sunUpK;
      this.fill.intensity += 0.7 * this.cover * (1 - 0.8 * thick) * sunUpK;
    }

    // the grade is applied to final (sRGB) colours: keep its factors in sRGB terms, softened by overcast
    // snow on the ground throws the moonlight and the night sky's light back up: everything shadowed is lit
    // from below, the night grade is less deep and a little cooler-blue
    const glow = this.snowGlow * this.night;
    if (glow > 0) {
      h.intensity += 0.36 * glow;
      h.groundColor.lerp(tmpC.set('#9fb0d8'), 0.6 * glow);
      if (!sunUp) l.intensity *= 1 + 0.3 * this.snowGlow;
      this.bounce.color.set('#a9b8e0');
      this.bounce.intensity = Math.max(this.bounce.intensity, (sunUp ? 0 : strength) * 0.5 * glow + 0.18 * glow);
      this.fill.intensity += 0.07 * glow;
    }
    // (the grade's cast at low sun is halved: with the sun's own colour it made everything brown)
    sample(GRADE, e, tmpC).lerp(WHITE, Math.min(1, Math.max(this.overcast, this.cover) * 0.6 + 0.35 * glow + 0.5 * smooth(0.03, 0.12, e) * (1 - smooth(0.12, 0.34, e))));
    tmpC.getRGB(tmpRGB, THREE.SRGBColorSpace);
    this.grade.setRGB(tmpRGB.r, tmpRGB.g, tmpRGB.b, THREE.LinearSRGBColorSpace);
    this.directLight.copy(l.color).multiplyScalar(l.intensity);
    this.ambientLight.copy(h.color).multiplyScalar(h.intensity * 0.55).add(tmpC.copy(this.fill.color).multiplyScalar(this.fill.intensity));

    // into card space
    this.dir.applyQuaternion(this.current);
    this.lightDir.copy(this.dir);
    this.up.set(0, 1, 0).applyQuaternion(this.current);
    h.position.copy(this.up);
    l.target.position.copy(this.centre);
    l.position.copy(this.centre).addScaledVector(this.dir, this.radius + 0.5);
    this.fitShadow();
    // the bounce comes up from the ground: from below, along real-world up
    this.bounce.target.position.copy(this.centre);
    this.bounce.position.copy(this.centre).addScaledVector(this.up, -(this.radius + 0.5));
  }
}
