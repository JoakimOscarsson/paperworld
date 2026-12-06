/**
 * A breeze in the real world: horizontal (perpendicular to gravity), its direction wandering slowly.
 * `strength` 0..1 is set by the host; the world turns the real-world velocity into card space with the
 * card's orientation, like the sun and gravity, so the wind keeps blowing the same way through the room
 * however the card is held.
 *
 * The wind is a field, not one number: gust fronts travel across the scene along the wind and there is
 * some sideways turbulence, so each plant (and each puff of smoke) feels the gust at its own place and
 * moment. That, with each plant's own springiness, is what keeps them from moving in unison.
 */
import * as THREE from 'three';

/** Mean wind speed at strength 1, card units per second (smoke rises at ~0.1). */
const MAX_SPEED = 0.4;
/** Gust fronts: spatial frequencies (1 / card unit) and how fast they travel (card units / s). */
const FRONT_K = [5.5, 11];
const FRONT_SPEED = 0.45;

export class Wind {
  /** 0 = still air, 1 = a stiff breeze. */
  strength = 0;
  /** Mean direction (radians around real up; 0 = towards the viewer's right). */
  heading = 0.35;
  /** How much the direction wanders around `heading` (1: ±~35°, 0: steady). */
  wander = 1;
  /** Seconds. */
  t = 0;
  /** Current mean wind velocity in the real-world frame (y up, z towards the viewer). */
  readonly velocity = new THREE.Vector3();

  private dir = new THREE.Vector3();
  private side = new THREE.Vector3();

  update(dt: number): void {
    this.t += dt;
    const t = this.t;
    // direction wanders ±~25° over tens of seconds; the overall level breathes slowly
    const h = this.heading + this.wander * (0.45 * Math.sin(t * 0.07) + 0.2 * Math.sin(t * 0.23 + 1.3));
    const level = 0.85 + 0.15 * Math.sin(t * 0.31) * Math.sin(t * 0.13 + 2);
    const speed = MAX_SPEED * this.strength * level;
    this.velocity.set(Math.cos(h) * speed, 0, Math.sin(h) * speed);
  }

  /**
   * The wind velocity at a point. `mean` is the mean wind and `up` real-world up, both in the same space as
   * `p` (card space or the bridge surface); the result goes into `out`.
   */
  sample(p: THREE.Vector3, mean: THREE.Vector3, up: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
    const speed = mean.length();
    if (speed < 1e-6) return out.set(0, 0, 0);
    const dir = this.dir.copy(mean).divideScalar(speed);
    const side = this.side.crossVectors(up, dir);
    const along = p.dot(dir), across = p.dot(side), t = this.t;
    // gust fronts moving downwind, slightly wavy across, plus a finer, faster ripple
    const front =
      0.6 * Math.sin(FRONT_K[0] * (along - FRONT_SPEED * t) + 0.8 * Math.sin(across * 3.1 + t * 0.4)) +
      0.4 * Math.sin(FRONT_K[1] * (along - FRONT_SPEED * 1.4 * t) + across * 4.3 + 1.7);
    const gust = Math.max(0.15, 1 + 0.55 * front);
    // eddies push sideways a little
    const eddy = 0.28 * Math.sin(across * 7.3 + along * 2.9 - t * 1.9) * Math.sin(along * 4.1 + t * 0.7);
    return out.copy(dir).multiplyScalar(speed * gust).addScaledVector(side, speed * eddy);
  }
}
