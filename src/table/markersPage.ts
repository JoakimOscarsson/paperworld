/**
 * The drawing guide (markers.html): how to draw the hand-drawn markers (drawnMarker.ts), with each of the
 * five drawn as a hand would draw it, an annotated one, and good and bad examples.
 */
import { DESIGN, dotLayout, MAX_ID } from './drawnMarker';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

interface Style {
  /** how far off square and how wavy, 0 = ruler-straight */
  wobble?: number;
  stroke?: number;
  ink?: string;
  /** fill: which inner corners (0 TL, 1 TR, 2 BR, 3 BL) */
  fill?: number[];
  dots?: [number, number][];
  thinPen?: boolean;
  seed?: number;
}

/** A marker drawn as by hand, in a 100 × 100 box with a margin: SVG markup. */
function drawn(id: number, st: Style = {}): string {
  let seed = st.seed ?? 11 + id * 37;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296) * 2 - 1;
  const w = st.wobble ?? 1;
  const m = 14, S = 72; // margin, side
  // corners a little off square
  const c = [
    [m, m],
    [m + S, m],
    [m + S, m + S],
    [m, m + S],
  ].map(([x, y]) => [x + 1.6 * w * rnd(), y + 1.6 * w * rnd()]);
  const sw = (st.stroke ?? DESIGN.stroke) * S;
  const ink = st.ink ?? '#161616';
  // the outline as a band: outer and inner path, each side slightly bowed
  const lerp = (a: number[], b: number[], t: number) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  const inner = c.map((p, k) => {
    const o = c[(k + 2) % 4];
    const t = sw / Math.hypot(o[0] - p[0], o[1] - p[1]) * Math.SQRT2;
    return lerp(p, o, t);
  });
  const side = (pts: number[][]) =>
    pts
      .map((p, k) => {
        const q = pts[(k + 1) % 4];
        const mid = lerp(p, q, 0.5);
        const nx = -(q[1] - p[1]), ny = q[0] - p[0], L = Math.hypot(nx, ny);
        const b = 0.8 * w * rnd();
        return `${k ? '' : `M${p[0].toFixed(1)} ${p[1].toFixed(1)}`} Q${(mid[0] + (nx / L) * b).toFixed(1)} ${(mid[1] + (ny / L) * b).toFixed(1)} ${q[0].toFixed(1)} ${q[1].toFixed(1)}`;
      })
      .join(' ') + ' Z';
  let out = `<path d="${side(c)} ${side(inner.slice().reverse())}" fill="${ink}" fill-rule="evenodd"/>`;
  // the filled corner: a rounded patch in the inner corner
  const uv = (u: number, v: number) => {
    // bilinear in the outer quad (good enough for a drawing)
    const a = lerp(c[0], c[1], u), b = lerp(c[3], c[2], u);
    return lerp(a, b, v);
  };
  for (const k of st.fill ?? [0]) {
    const [cu, cv] = [k === 1 || k === 2 ? 1 : 0, k >= 2 ? 1 : 0];
    const s = DESIGN.stroke, r = DESIGN.blob * 1.05;
    const pts: number[][] = [];
    const u0 = cu ? 1 - s : s, v0 = cv ? 1 - s : s, du = cu ? -1 : 1, dv = cv ? -1 : 1;
    pts.push(uv(u0, v0));
    for (let i = 0; i <= 8; i++) {
      const a = (i / 8) * (Math.PI / 2);
      pts.push(uv(u0 + du * r * Math.cos(a) * (1 + 0.04 * w * rnd()), v0 + dv * r * Math.sin(a) * (1 + 0.04 * w * rnd())));
    }
    out += `<path d="M${pts.map((p) => p.map((x) => x.toFixed(1)).join(' ')).join(' L')} Z" fill="${ink}"/>`;
  }
  for (const [u, v] of st.dots ?? dotLayout(id)) {
    const p = uv(u + 0.02 * w * rnd(), v + 0.02 * w * rnd());
    out += `<circle cx="${p[0].toFixed(1)}" cy="${p[1].toFixed(1)}" r="${((DESIGN.dot / 2) * S * (1 + 0.1 * w * rnd())).toFixed(1)}" fill="${ink}"/>`;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" fill="#fff"/>${out}</svg>`;
}

// the five markers
const list = $('markers');
for (let id = 0; id <= MAX_ID; id++) {
  const f = document.createElement('figure');
  if (id === 0) f.className = 'main';
  f.innerHTML = `${drawn(id)}<figcaption>${id === 0 ? '<b>Main</b> · no dots' : `Helper · ${id} dot${id > 1 ? 's' : ''}`}</figcaption>`;
  list.append(f);
}

// one marker with its parts named
$('anatomy').innerHTML = drawn(2, { wobble: 0.5 }).replace(
  '</svg>',
  `<g font-size="5.5" font-family="system-ui, sans-serif" fill="#1864ab">
     <text x="50" y="9" text-anchor="middle">thick outline (⅛ of the side)</text>
     <text x="50" y="97" text-anchor="middle">white margin round it</text>
   </g>
   <g stroke="#1864ab" stroke-width="0.7" fill="none"><path d="M33 31 L42 40"/></g>
   <text x="43" y="44" font-size="5.5" font-family="system-ui, sans-serif" fill="#1864ab">filled corner</text>
   </svg>`,
);

// good and bad
const ex = $('examples');
const examples: [string, string, boolean][] = [
  [drawn(1, { wobble: 0.6 }), 'Good: thick, dark, straight', true],
  [drawn(1, { wobble: 4 }), 'Wobbly sides: use a ruler', false],
  [drawn(1, { stroke: 0.035 }), 'Outline too thin', false],
  [drawn(1, { ink: '#a9a9a9' }), 'Too faint: use a black pen', false],
  [drawn(1, { fill: [0, 2] }), 'Two filled corners', false],
  [drawn(1, { dots: [[0.37, 0.31]] }), 'Dot touching the corner', false],
];
for (const [svg, text, good] of examples) {
  const f = document.createElement('figure');
  f.className = good ? 'ok' : 'no';
  f.innerHTML = `${svg}<figcaption>${good ? '✓' : '✗'} ${text}</figcaption>`;
  ex.append(f);
}

$('print').onclick = () => print();
