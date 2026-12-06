/**
 * Synthetic test scene with ground truth: a sheet of paper with a hand-drawn (wobbly, one small
 * corner gap) rectangle, moving and tilting in 3D in front of a cluttered background, with a thumb
 * holding it, a finger sweeping over a corner, and occasional full occlusions.
 * Lets you measure accuracy (px error vs. ground truth) and benchmark without a camera.
 */

function mulberry32(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PW = 0.15, PH = 0.105; // paper half-size (m), ~A4 landscape
const RW = 0.102, RH = 0.066; // drawn rectangle half-size
const STROKE = 0.0042; // pen width (m)

export class SyntheticScene {
  readonly W = 640;
  readonly H = 480;
  readonly canvas = document.createElement('canvas');
  private ctx: CanvasRenderingContext2D;
  private f = 640;
  private strokes: number[][] = [];
  private bg = document.createElement('canvas');
  private noise = document.createElement('canvas');
  private rnd = mulberry32(7);
  private sceneT = 0;
  private lastWall = -1;
  /** Ground-truth corners (canvas px), TL,TR,BR,BL of the drawn rectangle's stroke centre. */
  readonly gt = new Float64Array(8);
  speed = 1;
  tilt = 1;
  /**
   * A worse (or different) camera, for testing calibration: sensor noise (0.07 is the default webcam),
   * contrast (1 = as drawn; lower squeezes towards mid grey) and light (1 = as lit; lower is dimmer).
   */
  camera = { noise: 0.07, contrast: 1, light: 1 };
  occlusion = true;
  blips = true;
  /**
   * Something drawn inside the rectangle, its centre `markAt` across it (0 the left edge .. 1 the right):
   * 'dot' a filled circle (it places the cabin across the 3D world's slab), and things that must not be
   * taken for one: 'ring' a hollow circle, 'arrow', 'scribble' a zigzag, 'square' a filled square.
   */
  mark: 'none' | 'dot' | 'ring' | 'arrow' | 'scribble' | 'square' = 'none';
  markAt = 0.5;
  /** How far the paper is held (1: 0.6 m, the rectangle 1/3 of the picture's width). */
  distance = 1;
  /** Quarter turns of the paper in its own plane (tests: a card held sideways or upside down). */
  turn = 0;
  private arrowStrokes: number[][] = [];

  constructor() {
    this.canvas.width = this.W;
    this.canvas.height = this.H;
    this.ctx = this.canvas.getContext('2d', { alpha: false })!;
    this.buildStrokes();
    this.buildArrow();
    this.buildBackground();
    this.buildNoise();
  }

  private buildStrokes(): void {
    const r = mulberry32(42);
    const C = [[-RW, -RH], [RW, -RH], [RW, RH], [-RW, RH]];
    for (let e = 0; e < 4; e++) {
      const [ax, ay] = C[e], [bx, by] = C[(e + 1) % 4];
      const len = Math.hypot(bx - ax, by - ay), dx = (bx - ax) / len, dy = (by - ay) / len, nx = -dy, ny = dx;
      const s0 = -(0.002 + r() * 0.004);
      const s1 = e === 1 ? len - 0.004 : len + 0.002 + r() * 0.005; // small gap at the BR corner
      const p1 = r() * 6.28, p2 = r() * 6.28, bow = (r() - 0.5) * 0.004;
      const pts: number[] = [];
      for (let k = 0; k <= 40; k++) {
        const s = s0 + ((s1 - s0) * k) / 40, q = s / len;
        const off = 0.0012 * Math.sin(2 * Math.PI * 1.3 * q + p1) + 0.0007 * Math.sin(2 * Math.PI * 3.1 * q + p2) + bow * Math.sin(Math.PI * q);
        pts.push(ax + dx * s + nx * off, ay + dy * s + ny * off);
      }
      this.strokes.push(pts);
    }
  }

  /** A hand-drawn arrow pointing to +x (mirrored for one pointing left): a wobbly shaft and two barbs. */
  private buildArrow(): void {
    const r = mulberry32(17);
    const L = 0.05, y0 = -0.012, barb = 0.022;
    const line = (ax: number, ay: number, bx: number, by: number) => {
      const len = Math.hypot(bx - ax, by - ay), nx = -(by - ay) / len, ny = (bx - ax) / len;
      const p1 = r() * 6.28, bow = (r() - 0.5) * 0.004;
      const pts: number[] = [];
      for (let k = 0; k <= 16; k++) {
        const q = k / 16, off = 0.0008 * Math.sin(2 * Math.PI * 1.7 * q + p1) + bow * Math.sin(Math.PI * q);
        pts.push(ax + (bx - ax) * q + nx * off, ay + (by - ay) * q + ny * off);
      }
      this.arrowStrokes.push(pts);
    };
    line(-L, y0 + 0.003, L, y0);
    line(L + 0.001, y0, L - barb * 0.8, y0 - barb * 0.62);
    line(L, y0 + 0.001, L - barb * 0.85, y0 + barb * 0.55);
  }

  private buildBackground(): void {
    const { W, H } = this;
    this.bg.width = W;
    this.bg.height = H;
    const g = this.bg.getContext('2d')!;
    const grad = g.createLinearGradient(0, 0, W, H);
    grad.addColorStop(0, '#8a8f98');
    grad.addColorStop(1, '#5d6068');
    g.fillStyle = grad;
    g.fillRect(0, 0, W, H);
    // monitor (dark quad with bezel) — should NOT be detected (filled)
    g.fillStyle = '#16181c';
    g.fillRect(20, 30, 170, 110);
    g.fillStyle = '#2c3e57';
    g.fillRect(28, 38, 154, 94);
    // shelf lines
    g.strokeStyle = '#3b3d42';
    g.lineWidth = 4;
    g.beginPath();
    g.moveTo(0, 400); g.lineTo(W, 385);
    g.moveTo(470, 0); g.lineTo(480, 480);
    g.stroke();
    // a distractor: small drawn rectangle on a sticky note (different appearance)
    g.fillStyle = '#e8e2a0';
    g.fillRect(520, 40, 90, 70);
    g.strokeStyle = '#222';
    g.lineWidth = 3;
    g.strokeRect(534, 52, 62, 46);
    g.beginPath();
    g.moveTo(540, 60); g.lineTo(590, 90);
    g.stroke();
    // scribbles / text
    const r = mulberry32(3);
    g.strokeStyle = '#2a2a2a';
    g.lineWidth = 1.5;
    for (let i = 0; i < 30; i++) {
      const x = 30 + r() * 140, y = 180 + r() * 180;
      g.beginPath();
      g.moveTo(x, y);
      g.lineTo(x + 10 + r() * 30, y + (r() - 0.5) * 6);
      g.stroke();
    }
  }

  private buildNoise(): void {
    this.noise.width = this.W + 64;
    this.noise.height = this.H + 64;
    const g = this.noise.getContext('2d')!;
    const id = g.createImageData(this.noise.width, this.noise.height);
    for (let i = 0; i < id.data.length; i += 4) {
      const v = (this.rnd() * 255) | 0;
      id.data[i] = id.data[i + 1] = id.data[i + 2] = v;
      id.data[i + 3] = 255;
    }
    g.putImageData(id, 0, 0);
  }

  reset(): void {
    this.sceneT = 0;
    this.lastWall = -1;
  }

  /** Scene time in seconds (after speed scaling). */
  get time(): number {
    return this.sceneT;
  }

  render(wallMs: number): void {
    const dtS = this.lastWall < 0 ? 0 : Math.min(0.2, (wallMs - this.lastWall) / 1000);
    this.lastWall = wallMs;
    this.sceneT += dtS * this.speed;
    const s = this.sceneT, a = this.tilt, ctx = this.ctx, f = this.f, cx = this.W / 2, cy = this.H / 2;

    const yaw = a * 0.6 * Math.sin(0.43 * s);
    const pitch = a * 0.5 * Math.sin(0.31 * s);
    const roll = 0.5 * Math.sin(0.19 * s) + 0.2 * Math.sin(0.57 * s) + (this.turn * Math.PI) / 2;
    const T = [0.07 * Math.sin(0.37 * s), 0.04 * Math.sin(0.29 * s + 2), (0.6 + 0.12 * Math.sin(0.23 * s + 1)) * this.distance];
    // R = Rz(roll) · Ry(yaw) · Rx(pitch); we need columns 0,1 (paper plane) and 2 (normal)
    const cr = Math.cos(roll), sr = Math.sin(roll), cyw = Math.cos(yaw), syw = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch);
    const Rx = [[1, 0, 0], [0, cp, -sp], [0, sp, cp]];
    const Ry = [[cyw, 0, syw], [0, 1, 0], [-syw, 0, cyw]];
    const Rz = [[cr, -sr, 0], [sr, cr, 0], [0, 0, 1]];
    const mul = (A: number[][], B: number[][]) => A.map((row) => [0, 1, 2].map((j) => row[0] * B[0][j] + row[1] * B[1][j] + row[2] * B[2][j]));
    const R = mul(Rz, mul(Ry, Rx));
    const proj = (x: number, y: number): [number, number] => {
      const X = R[0][0] * x + R[0][1] * y + T[0];
      const Y = R[1][0] * x + R[1][1] * y + T[1];
      const Z = R[2][0] * x + R[2][1] * y + T[2];
      return [cx + (f * X) / Z, cy + (f * Y) / Z];
    };
    const depth = (x: number, y: number) => R[2][0] * x + R[2][1] * y + T[2];

    ctx.drawImage(this.bg, 0, 0);

    // paper shadow + paper
    const paper = [proj(-PW, -PH), proj(PW, -PH), proj(PW, PH), proj(-PW, PH)];
    ctx.fillStyle = 'rgba(0,0,0,0.25)';
    ctx.beginPath();
    paper.forEach(([x, y], i) => (i ? ctx.lineTo(x + 6, y + 8) : ctx.moveTo(x + 6, y + 8)));
    ctx.fill();
    const lum = Math.round(185 + 55 * Math.abs(R[2][2]));
    ctx.fillStyle = `rgb(${lum},${lum},${lum - 6})`;
    ctx.beginPath();
    paper.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    ctx.fill();

    // the drawn rectangle
    ctx.strokeStyle = '#1d1f24';
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.lineWidth = (f * STROKE) / depth(0, 0);
    for (const st of this.strokes) {
      ctx.beginPath();
      for (let k = 0; k < st.length; k += 2) {
        const [x, y] = proj(st[k], st[k + 1]);
        if (k) ctx.lineTo(x, y);
        else ctx.moveTo(x, y);
      }
      ctx.stroke();
    }
    // …and what is drawn in it
    if (this.mark !== 'none') {
      const mx = (this.markAt - 0.5) * 2 * RW, my = 0.008, r = 0.012;
      const path = (pts: number[], ox = 0) => {
        ctx.beginPath();
        for (let k = 0; k < pts.length; k += 2) {
          const [x, y] = proj(pts[k] + ox, pts[k + 1]);
          if (k) ctx.lineTo(x, y);
          else ctx.moveTo(x, y);
        }
      };
      // a hand-drawn circle: not quite round, not quite closed up evenly
      const loop: number[] = [];
      for (let k = 0; k <= 40; k++) {
        const a = (k / 40) * Math.PI * 2, rr = r * (1 + 0.07 * Math.sin(2 * a + 0.7) + 0.04 * Math.sin(5 * a));
        loop.push(mx + Math.cos(a) * rr, my + Math.sin(a) * rr);
      }
      ctx.fillStyle = '#1d1f24';
      ctx.lineWidth = (f * STROKE * 0.7) / depth(0, 0);
      if (this.mark === 'dot') (path(loop), ctx.fill(), ctx.stroke());
      else if (this.mark === 'ring') (path(loop), ctx.stroke());
      else if (this.mark === 'square') (path([mx - r, my - r, mx + r, my - r, mx + r, my + r, mx - r, my + r, mx - r, my - r]), ctx.fill());
      else if (this.mark === 'arrow') for (const st of this.arrowStrokes) (path(st, mx), ctx.stroke());
      else {
        const zig: number[] = [];
        for (let k = 0; k <= 9; k++) zig.push(mx - 0.03 + k * 0.0066, my + (k % 2 ? 0.012 : -0.012));
        path(zig);
        ctx.stroke();
      }
    }

    const finger = (tip: [number, number], base: [number, number], widthM: number) => {
      const [tx, ty] = proj(tip[0], tip[1]);
      const [bx, by] = proj(base[0], base[1]);
      ctx.strokeStyle = '#c98f6f';
      ctx.lineWidth = (f * widthM) / depth(tip[0], tip[1]);
      ctx.beginPath();
      ctx.moveTo(bx, by);
      ctx.lineTo(tx, ty);
      ctx.stroke();
      ctx.strokeStyle = '#dba88a';
      ctx.lineWidth *= 0.6;
      ctx.stroke();
    };
    if (this.occlusion) {
      // thumb holding the paper by its bottom margin
      finger([-0.035, 0.088], [-0.07, 0.27], 0.026);
      // finger periodically sweeping over the top-right corner
      const ph = (s % 8) / 8;
      if (ph > 0.45 && ph < 0.9) {
        const k = Math.sin(((ph - 0.45) / 0.45) * Math.PI);
        const tip: [number, number] = [0.22 - 0.14 * k, -0.13 + 0.08 * k];
        finger(tip, [tip[0] + 0.2, tip[1] - 0.12], 0.024);
      }
    }
    if (this.blips && s % 11 > 10.6) {
      // full occlusion: a hand passes in front for ~0.4 s
      const [hx, hy] = proj(0, 0);
      ctx.fillStyle = '#b98366';
      ctx.beginPath();
      ctx.ellipse(hx, hy, 190, 150, 0.3, 0, Math.PI * 2);
      ctx.fill();
    }

    // the camera: flat contrast and dim light, then sensor noise
    const cam = this.camera;
    if (cam.contrast < 1) {
      ctx.fillStyle = `rgba(128,128,128,${1 - cam.contrast})`;
      ctx.fillRect(0, 0, this.W, this.H);
    }
    if (cam.light < 1) {
      ctx.fillStyle = `rgba(0,0,0,${1 - cam.light})`;
      ctx.fillRect(0, 0, this.W, this.H);
    }
    ctx.globalAlpha = cam.noise;
    ctx.drawImage(this.noise, -((this.rnd() * 64) | 0), -((this.rnd() * 64) | 0));
    ctx.globalAlpha = 1;

    const g = [proj(-RW, -RH), proj(RW, -RH), proj(RW, RH), proj(-RW, RH)];
    for (let k = 0; k < 4; k++) {
      this.gt[2 * k] = g[k][0];
      this.gt[2 * k + 1] = g[k][1];
    }
  }
}
