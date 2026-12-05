/**
 * Camera pose of the card from the tracked homography (planar pose from H = K [r1·A  r2  t]).
 * Assumes a pinhole camera with focal `f` px and the principal point at the image centre — the
 * same model the tracker uses for its aspect check (`tracker.params.focalFrac`).
 */
export interface CardPose {
  /**
   * Column-major 4×4 (Three.js `Matrix4.elements` order) taking card space (origin at rectangle
   * centre, +X right, +Y up the card, +Z out of the paper, height = 1) into Three.js camera space
   * (camera at origin looking down -Z, +Y up).
   */
  matrix: number[];
  /** Width / height of the physical rectangle. */
  aspect: number;
}

/** H: row-major 3×3 mapping the unit square (u right, v down the rectangle) to image px. */
export function poseFromHomography(H: ArrayLike<number>, w: number, h: number, f: number): CardPose | null {
  const cx = w / 2, cy = h / 2;
  // M = K⁻¹ H, column by column
  const col = (j: number): [number, number, number] => [(H[j] - cx * H[6 + j]) / f, (H[3 + j] - cy * H[6 + j]) / f, H[6 + j]];
  const a = col(0), b = col(1), c = col(2);
  const na = Math.hypot(...a), nb = Math.hypot(...b);
  if (!(na > 1e-9 && nb > 1e-9)) return null;
  // scale so the card is 1 unit tall, sign so it lies in front of the camera
  let s = 1 / nb;
  if (c[2] * s < 0) s = -s;
  const aspect = na / nb;

  // OpenCV-style camera frame (x right, y down, z forward): r1 along u, r2 along v
  const r1 = a.map((x) => (x * Math.sign(s)) / na);
  const r2 = b.map((x) => x * s);
  // nearest orthonormal pair (symmetric about the bisector)
  const p = norm(add(r1, r2)), q = norm(sub(r1, r2));
  const x = norm(add(p, q)), y = norm(sub(p, q));
  const z = cross(x, y); // into the paper, away from the camera

  const centre = [0, 1, 2].map((i) => s * (0.5 * a[i] + 0.5 * b[i] + c[i]));
  if (centre[2] <= 0) return null;

  // card axes: X = x, Y = -y (up the card), Z = -z (towards the camera); then flip y,z into Three's camera frame
  const X = [x[0], -x[1], -x[2]];
  const Y = [-y[0], y[1], y[2]];
  const Z = [-z[0], z[1], z[2]];
  const T = [centre[0], -centre[1], -centre[2]];
  return {
    matrix: [...X, 0, ...Y, 0, ...Z, 0, ...T, 1],
    aspect,
  };
}

type V3 = number[];
const add = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const norm = (a: V3): V3 => {
  const n = Math.hypot(a[0], a[1], a[2]) || 1;
  return [a[0] / n, a[1] / n, a[2] / n];
};
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
