/**
 * Debug map of the villager (character.ts), seen from above: the walkable grid (blocked cells red, cost as
 * shading, the footpath lighter), the places he goes, his route (grey: the A* grid route, yellow: after
 * string pulling, magenta: the point he steers at), his goal, his body and feet, and what he is up to with
 * his needs and the activity scores. Click the map to send him somewhere.
 *
 * The slab is drawn with the hinge (paper) at the top and the front edge (towards the viewer) at the bottom,
 * in slab space (land units): at any zoom it shows the piece of land that is on the slab.
 */
import type { Character } from '../character';
import type { Village } from '../village';

export class CharMap {
  readonly canvas = document.createElement('canvas');
  private grid = document.createElement('canvas');
  private version = -1;
  private ctx = this.canvas.getContext('2d')!;

  /** Whose route, goal and needs are shown (click a name below the map to switch). */
  private ch: Character;
  constructor(private village: Village, private widthPx = 320) {
    this.ch = village.people[0];
    Object.assign(this.canvas.style, {
      position: 'fixed', right: '12px', bottom: '12px', borderRadius: '6px', border: '1px solid #2a2d33',
      background: '#17191d', cursor: 'crosshair', maxWidth: 'calc(100vw - 24px)',
    });
    this.canvas.title = 'Click to send him there';
    this.canvas.addEventListener('click', (e) => {
      const r = this.canvas.getBoundingClientRect();
      const W = this.ch.nav.width;
      const x = ((e.clientX - r.left) / r.width) * W - W / 2;
      // the map keeps the slab's proportions, so the same scale works down the page
      const z = ((e.clientY - r.top) / r.width) * W;
      if (z <= this.ch.nav.depth) this.ch.goTo(x, z);
      else {
        // below the map: the names, to pick whom to show
        const i = Math.floor(((e.clientX - r.left) / r.width) * this.village.people.length);
        this.ch = this.village.people[Math.min(i, this.village.people.length - 1)] ?? this.ch;
      }
    });
  }

  set visible(v: boolean) {
    this.canvas.style.display = v ? 'block' : 'none';
  }

  draw(): void {
    if (this.canvas.style.display === 'none') return;
    const nav = this.ch.nav;
    const W = nav.width, DEPTH = nav.depth;
    const mw = this.widthPx, mh = Math.round((mw * DEPTH) / W), info = 140;
    const dpr = Math.min(2, devicePixelRatio);
    if (this.canvas.width !== mw * dpr || this.canvas.height !== (mh + info) * dpr) {
      this.canvas.width = mw * dpr;
      this.canvas.height = (mh + info) * dpr;
      this.canvas.style.width = mw + 'px';
      this.canvas.style.height = mh + info + 'px';
    }
    const g = this.ctx;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, mw, mh + info);
    if (nav.version !== this.version) this.paintGrid();
    g.imageSmoothingEnabled = false;
    g.drawImage(this.grid, 0, 0, mw, mh);
    const X = (x: number) => ((x + W / 2) / W) * mw;
    const Z = (z: number) => (z / DEPTH) * mh;

    const S = this.ch.sites;
    if (S) {
      const mark = (x: number, z: number, c: string, label: string) => {
        g.fillStyle = c;
        g.fillRect(X(x) - 3, Z(z) - 3, 6, 6);
        g.fillStyle = '#e6e6e6';
        g.font = '10px system-ui';
        g.fillText(label, X(x) + 5, Z(z) + 3);
      };
      for (const s of S.shelters) {
        g.strokeStyle = '#4cc9f0';
        g.strokeRect(X(s.at.x) - 2.5, Z(s.at.z) - 2.5, 5, 5);
      }
      mark(S.door.x, S.door.z, '#c9a26b', 'door');
      mark(S.fire.x, S.fire.z, '#ff7a2a', 'fire');
      S.seats.forEach((p, i) => mark(p.x, p.z, '#c9a26b', i ? '' : 'seats'));
      mark(S.block.x, S.block.z, '#c9a26b', 'block');
    }

    const r = this.ch.route, a = this.ch.activity;
    if (r && a?.phase === 'travel') {
      g.fillStyle = 'rgba(200,200,200,0.55)';
      for (let k = 0; k < r.raw.length; k += 2) g.fillRect(X(r.raw[k]) - 1, Z(r.raw[k + 1]) - 1, 2, 2);
      g.strokeStyle = '#ffd23f';
      g.lineWidth = 1.5;
      g.beginPath();
      for (let k = 0; k < r.path.length; k += 2) (k ? g.lineTo : g.moveTo).call(g, X(r.path[k]), Z(r.path[k + 1]));
      g.stroke();
      const c = this.ch.lookahead;
      if (c) {
        g.fillStyle = '#ff4fd8';
        g.beginPath();
        g.arc(X(c.x), Z(c.z), 2.5, 0, 6.3);
        g.fill();
      }
    }
    if (a) {
      g.strokeStyle = '#ff4d4d';
      g.lineWidth = 2;
      const gx = X(a.goal.x), gz = Z(a.goal.z);
      g.beginPath();
      g.moveTo(gx - 4, gz - 4);
      g.lineTo(gx + 4, gz + 4);
      g.moveTo(gx + 4, gz - 4);
      g.lineTo(gx - 4, gz + 4);
      g.stroke();
    }
    const b = this.ch.body;
    // everyone: the shown one in white, the other villager in green, the dog in tan
    for (const c of this.village.people) {
      if (c.indoors) continue;
      const cb = c.body, me = c === this.ch;
      g.fillStyle = me ? '#ffffff' : '#8fd18f';
      for (const f of cb.footPositions) g.fillRect(X(f.x) - 1, Z(f.z) - 1, 2, 2);
      g.strokeStyle = g.fillStyle;
      g.lineWidth = 1.5;
      g.beginPath();
      g.arc(X(c.pos.x), Z(c.pos.z), 4, 0, 6.3);
      g.moveTo(X(c.pos.x), Z(c.pos.z));
      g.lineTo(X(c.pos.x + Math.sin(cb.heading) * 0.03), Z(c.pos.z + Math.cos(cb.heading) * 0.03));
      g.stroke();
    }
    const dog = this.village.dog;
    if (!dog.indoors) {
      const dr = dog.path;
      if (dr) {
        g.strokeStyle = 'rgba(214,170,110,0.7)';
        g.lineWidth = 1;
        g.beginPath();
        for (let k = 0; k < dr.path.length; k += 2) (k ? g.lineTo : g.moveTo).call(g, X(dr.path[k]), Z(dr.path[k + 1]));
        g.stroke();
      }
      g.fillStyle = '#d6aa6e';
      g.beginPath();
      g.arc(X(dog.pos.x), Z(dog.pos.z), 3, 0, 6.3);
      g.fill();
    }
    const st = this.village.stick;
    if (st.state === 'loose') {
      g.fillStyle = '#ffd23f';
      g.fillRect(X(st.middle.x) - 1.5, Z(st.middle.z) - 1.5, 3, 3);
    }

    // ── what he is up to
    g.fillStyle = '#e6e6e6';
    g.font = '11px ui-monospace, monospace';
    const T = this.ch.tumble;
    const what = T ? `down · ${T.phase}${T.grip ? ' · holding on' : ''}` : a ? `${a.kind} · ${a.phase}` : this.ch.indoors ? 'indoors' : 'idle';
    g.fillText(`${this.ch.indoors ? '(inside) ' : ''}${what}`, 6, mh + 14);
    const bar = (y: number, label: string, v: number, c: string) => {
      g.fillStyle = '#9aa0a6';
      g.fillText(label, 6, y + 8);
      g.fillStyle = '#2a2d33';
      g.fillRect(62, y, 80, 7);
      g.fillStyle = c;
      g.fillRect(62, y, 80 * Math.max(0, Math.min(1, v)), 7);
    };
    const n = this.ch.needs;
    bar(mh + 20, 'chores', n.chores, '#c9a26b');
    bar(mh + 30, 'roam', n.roam, '#86964f');
    bar(mh + 40, 'warmth', n.warmth, '#ff7a2a');
    bar(mh + 50, 'rest', n.rest, '#7a8cff');
    bar(mh + 60, 'social', n.social, '#e07ad0');
    g.fillStyle = '#9aa0a6';
    g.font = '10px ui-monospace, monospace';
    const sc = Object.entries(this.ch.scores)
      .sort((p, q) => (q[1] ?? 0) - (p[1] ?? 0))
      .map(([k, v]) => `${k} ${(v ?? 0).toFixed(2)}`);
    sc.forEach((t, i) => g.fillText(t, 152 + (i % 2) * 84, mh + 32 + Math.floor(i / 2) * 12));
    g.fillText('click the map to send ' + this.ch.name + ' there', 6, mh + 93);
    // everyone, one line each; click a name to show them
    this.village.people.forEach((c, i) => {
      const a = c.activity;
      const what = c.tumble ? 'down' : a ? `${a.kind}·${a.phase}` : c.indoors ? 'inside' : 'idle';
      g.fillStyle = c === this.ch ? '#ffffff' : '#9aa0a6';
      g.fillText(`${c.name}: ${c.indoors ? '(in) ' : ''}${what}`, 6 + (i * mw) / 2, mh + 107);
    });
    const dt = dog.task;
    g.fillStyle = '#d6aa6e';
    g.fillText(`dog: ${dog.indoors ? '(kennel) ' : ''}${dog.sliding ? 'sliding' : dt ? dt.kind + (dt.going ? ' · going' : '') : 'idle'}  tired ${dog.needs.tired.toFixed(2)} play ${dog.needs.play.toFixed(2)}`, 6, mh + 120);
    const claims = (['door', 'chop', 'dog', 'stick', 'fetch'] as const).map((k) => {
      const h = this.village.holder(k) as { name?: string } | undefined;
      return h ? `${k}:${h.name}` : '';
    }).filter(Boolean).join(' ');
    g.fillStyle = '#9aa0a6';
    const ev = this.village.activeEvents.join(' ');
    g.fillText((claims ? 'claims ' + claims : 'no claims') + (ev ? '  events: ' + ev : ''), 6, mh + 133);
    // the ground's tilt: an arrow downhill from his position, and his balance
    const ch = this.ch;
    const deg = (ch.tilt * 180) / Math.PI;
    g.fillStyle = '#e6e6e6';
    g.fillText(`tilt ${deg.toFixed(0)}°  brace ${ch.brace.toFixed(2)}  off-balance ${(Math.hypot(b.imbalance.x, b.imbalance.z) * 1000).toFixed(1)}`, 6, mh + 80);
    if (deg > 1 && !ch.indoors) {
      g.strokeStyle = '#ffb000';
      g.lineWidth = 2;
      g.beginPath();
      g.moveTo(X(b.pos.x), Z(b.pos.z));
      g.lineTo(X(b.pos.x + ch.downhill.x * 0.004 * deg), Z(b.pos.z + ch.downhill.z * 0.004 * deg));
      g.stroke();
    }
  }

  private paintGrid(): void {
    const nav = this.ch.nav;
    this.version = nav.version;
    this.grid.width = nav.nx;
    this.grid.height = nav.nz;
    const g = this.grid.getContext('2d')!;
    const img = g.createImageData(nav.nx, nav.nz);
    for (let k = 0; k < nav.cost.length; k++) {
      const c = nav.cost[k];
      let rgb: [number, number, number];
      if (!Number.isFinite(c)) rgb = [96, 36, 36];
      else if (c < 0.95) rgb = [150, 130, 100]; // the path
      else {
        const t = Math.min(1, (c - 1) / 2);
        rgb = [60 + 70 * t, 90 - 20 * t, 50];
      }
      img.data.set([...rgb, 255], k * 4);
    }
    g.putImageData(img, 0, 0);
  }
}
