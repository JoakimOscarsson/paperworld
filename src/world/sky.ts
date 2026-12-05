/**
 * Sun, moon and sky light. The sun's path is fixed in the real world (see types.ts), so when the card tilts
 * the light keeps coming from the same place in the room and the shadows move across the land.
 *
 * One directional light does the shadows: it is the sun while the sun is up and the moon at night (the moon
 * sits opposite the sun). Both fade to nothing at the horizon, so the hand-over is invisible.
 */
import * as THREE from 'three';
import { smooth } from './terrain';

/** How far the sun's arc leans towards the viewer: at noon it stands 90° − TILT high, in front of the card. */
const TILT = THREE.MathUtils.degToRad(35);
/** Smoothing time constant for the orientation (s): hides pose jitter, reads as the light settling. */
const SMOOTH_S = 0.08;

const SKY = {
  day: new THREE.Color('#d6e2f0'),
  dusk: new THREE.Color('#e3b08c'),
  night: new THREE.Color('#2b3550'),
  groundDay: new THREE.Color('#6a5a48'),
  groundNight: new THREE.Color('#15161c'),
  sunHigh: new THREE.Color('#fff2dc'),
  sunLow: new THREE.Color('#ffa260'),
  moon: new THREE.Color('#a9bbe6'),
  /** sunlit grass and earth, as the light they throw back up */
  bounce: new THREE.Color('#b7b079'),
  /** light scattered around the scene by day */
  fill: new THREE.Color('#e9e6de'),
};

/** Sun direction (towards the sun) in the real-world frame for a time of day in hours. */
export function sunDirection(hours: number, out = new THREE.Vector3()): THREE.Vector3 {
  // rises on the viewer's left at 6:00, highest at 12:00, sets on the right at 18:00
  const a = ((hours - 6) / 12) * Math.PI;
  const x = -Math.cos(a), y = Math.sin(a);
  return out.set(x, y * Math.cos(TILT), y * Math.sin(TILT));
}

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
  /** 0 by day, 1 at night: for window glow, fire brightness and the like. */
  night = 0;
  hours = 14;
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

  /** The part of card space the shadows must cover. */
  setBounds(centre: THREE.Vector3, radius: number): void {
    this.centre.copy(centre);
    this.radius = radius;
    const c = this.light.shadow.camera;
    c.left = c.bottom = -radius;
    c.right = c.top = radius;
    c.near = 0.05;
    c.far = 2 * radius + 1;
    c.updateProjectionMatrix();
  }

  update(dt: number): void {
    this.current.slerp(this.target, 1 - Math.exp(-dt / SMOOTH_S));

    sunDirection(this.hours, this.dir);
    const e = this.dir.y; // sine of the sun's elevation
    const sunUp = e > 0;
    // by night the light comes from the moon, opposite the sun
    if (!sunUp) this.dir.negate();
    const strength = smooth(0, 0.12, Math.abs(e));
    const l = this.light;
    if (sunUp) {
      l.color.copy(SKY.sunLow).lerp(SKY.sunHigh, smooth(0.05, 0.5, e));
      l.intensity = 2.6 * strength;
    } else {
      l.color.copy(SKY.moon);
      l.intensity = 0.8 * strength;
    }
    // never toggle castShadow here: that recompiles every shader (a ~1.5 s stall at dusk); at the horizon
    // the light is simply at zero

    this.night = 1 - smooth(-0.12, 0.12, e);
    const dusk = 1 - smooth(0, 0.3, Math.abs(e + 0.03));
    const h = this.hemi;
    h.color.copy(SKY.night).lerp(SKY.day, smooth(-0.15, 0.2, e)).lerp(SKY.dusk, dusk * 0.6);
    h.groundColor.copy(SKY.groundNight).lerp(SKY.groundDay, smooth(-0.15, 0.2, e));
    h.intensity = 0.45 + 0.95 * smooth(-0.15, 0.25, e);

    // daylight bounced off the sunlit ground (∝ how much sun the ground gets) and scattered all round
    const sunOnGround = sunUp ? strength * smooth(0, 0.7, e) : 0;
    this.bounce.color.copy(SKY.bounce).lerp(l.color, 0.3);
    this.bounce.intensity = 1.15 * sunOnGround;
    this.fill.color.copy(SKY.fill).lerp(SKY.dusk, dusk * 0.5);
    this.fill.intensity = 0.65 * smooth(-0.04, 0.3, e);

    // into card space
    this.dir.applyQuaternion(this.current);
    this.lightDir.copy(this.dir);
    this.up.set(0, 1, 0).applyQuaternion(this.current);
    h.position.copy(this.up);
    l.target.position.copy(this.centre);
    l.position.copy(this.centre).addScaledVector(this.dir, this.radius + 0.5);
    // the bounce comes up from the ground: from below, along real-world up
    this.bounce.target.position.copy(this.centre);
    this.bounce.position.copy(this.centre).addScaledVector(this.up, -(this.radius + 0.5));
  }
}
