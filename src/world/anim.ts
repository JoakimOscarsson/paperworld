export const clamp01 = (x: number): number => (x < 0 ? 0 : x > 1 ? 1 : x);

/** Progress of a sub-step that runs from `start` to `start + dur` within the overall progress p. */
export const segment = (p: number, start: number, dur: number): number => clamp01((p - start) / dur);

export const easeOutCubic = (t: number): number => 1 - (1 - t) ** 3;
export const easeInOutCubic = (t: number): number => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);

/** Overshoots slightly past 1 before settling — a springy hinge. */
export const easeOutBack = (t: number, s = 1.6): number => {
  const u = t - 1;
  return 1 + (s + 1) * u * u * u + s * u * u;
};

/** Bouncy pop for props appearing. */
export const easeOutElastic = (t: number): number => {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  return 2 ** (-10 * t) * Math.sin(((t * 10 - 0.75) * 2 * Math.PI) / 3) + 1;
};
