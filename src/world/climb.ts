/**
 * The climbing outing (an event that only comes after someone has gone to look over the edge a few
 * times; character.ts `climb` and `peek`). One of them ties a rope to a tree near the front edge and
 * belays; the other goes carefully to the edge, lowers over it, climbs down the slab's front face and out
 * along its underside, upside down, placing anchors (a bolt and a sling) as they go and clipping the rope
 * in; then climbs back, taking the anchors out, and up over the lip again.
 *
 * This holds the shared state (which stage they are at, how far along the route the climber is, the
 * anchors), the route's geometry (in slab space: the top, the front face down to the deck's underside, and
 * the underside; where the front edge and the underside are comes with each layout, `layout`, since the deck
 * is the card's and its thickness in land units depends on the zoom), the climber's body pose along it (limp-mode posing, body.ts), and draws the rope and the
 * anchors.
 */
import * as THREE from 'three';
import { mat } from './build';
import { HEIGHT, type LimpPose } from './body';

const H = HEIGHT;
/** How far out under the world the climber goes, and the spacing of the anchors. */
const REACH = 0.26;
const ANCHOR_EVERY = 0.055;
const ROPE_SEGS = 14;

export type ClimbStage = 'off' | 'gather' | 'rigged' | 'over' | 'out' | 'back' | 'top' | 'done';

export class ClimbScene {
  readonly object = new THREE.Group();
  stage: ClimbStage = 'off';
  /** The tree the rope is tied to (trunk, slab space), the edge point below the lip, and how high the lip is. */
  readonly tree = new THREE.Vector3();
  readonly edge = new THREE.Vector3();
  /** How far along the route the climber is (0 at the lip; down the face, then out along the underside). */
  s = 0;
  /** The belayer's hands (where the rope comes from), set by the belayer each frame. */
  readonly belay = new THREE.Vector3();
  roped = false;
  private top = 0;
  /** The slab's front edge (z) and the deck's underside (y), slab space. */
  private depth = 1;
  private under = -0.07;
  private anchors: THREE.Mesh[] = [];
  private placed = 0;
  private pause = 0;
  private phase = 0;
  private rope: THREE.Mesh[] = [];
  private bolt: THREE.BufferGeometry;
  private boltMat = mat('#b8bcc4', { metalness: 0.6, roughness: 0.4 });
  private limp: LimpPose = {
    pelvis: new THREE.Vector3(),
    neck: new THREE.Vector3(),
    front: new THREE.Vector3(),
    feet: [new THREE.Vector3(), new THREE.Vector3()],
    hands: [new THREE.Vector3(), new THREE.Vector3()],
  };

  constructor() {
    const ropeMat = mat('#d4682a', { roughness: 0.8 });
    const unit = new THREE.CylinderGeometry(0.006 * H, 0.006 * H, 1, 5);
    for (let i = 0; i < ROPE_SEGS; i++) {
      const m = new THREE.Mesh(unit, ropeMat);
      m.castShadow = false;
      m.visible = false;
      this.rope.push(m);
      this.object.add(m);
    }
    // a bolt with a sling hanging from it
    this.bolt = new THREE.CylinderGeometry(0.0012, 0.0012, 0.004, 6).translate(0, 0.002, 0);
  }

  /** A new slab: its depth and the deck's underside (slab space, land units). */
  layout(depth: number, under: number): void {
    this.depth = depth;
    this.under = under - 0.002;
  }

  /** Sets up for the tree at `tree` (trunk base) and the edge straight in front of it. */
  setup(tree: THREE.Vector3, top: (x: number, z: number) => number): void {
    this.tree.copy(tree);
    const x = tree.x;
    this.top = top(x, this.depth - 0.003);
    this.edge.set(x, this.top, this.depth - 0.012);
    this.s = 0;
    this.placed = 0;
    for (const a of this.anchors) this.object.remove(a);
    this.anchors = [];
    this.stage = 'gather';
    this.roped = false;
  }

  /** Total length of the route to the turning point. */
  get length(): number {
    return this.top - this.under + REACH;
  }

  /** A point on the route at distance d (slab space), its outward normal and the direction onwards. */
  at(d: number, p: THREE.Vector3, n: THREE.Vector3, t: THREE.Vector3): void {
    const face = this.top - this.under;
    const x = this.edge.x;
    if (d <= face) {
      p.set(x, this.top - d, this.depth);
      n.set(0, 0, 1);
      t.set(0, -1, 0);
    } else {
      p.set(x, this.under, this.depth - (d - face));
      n.set(0, -1, 0);
      t.set(0, 0, -1);
    }
  }

  /**
   * The climber's pose at the current distance: on the face upright, facing the rock, feet below and hands
   * above; turning round the bottom corner onto the underside, where the body hangs below it, chest up,
   * head leading, hands reaching ahead and feet behind, all four planted on the surface in turn.
   */
  pose(): LimpPose {
    const L = this.limp, s = Math.max(0, this.s);
    const p = new THREE.Vector3(), n = new THREE.Vector3(), t = new THREE.Vector3();
    this.at(s, p, n, t);
    const face = this.top - this.under;
    // 0 on the face, 1 on the underside (blended round the corner)
    const k = THREE.MathUtils.smoothstep(s, face - 0.03, face + 0.05);
    const side = new THREE.Vector3(1, 0, 0);
    // on the face: hanging off the wall a little, body vertical
    const pelFace = new THREE.Vector3(p.x, p.y - 0.12 * H, this.depth + 0.1 * H);
    const neckFace = pelFace.clone().add(new THREE.Vector3(0, 0.32 * H, -0.03 * H));
    // underneath: body below the surface, head towards the inside of the world
    const pu = new THREE.Vector3(p.x, this.under, Math.min(this.depth - 0.02, p.z + 0.15 * H));
    const pelUnder = pu.clone().add(new THREE.Vector3(0, -0.16 * H, 0));
    const neckUnder = pelUnder.clone().add(new THREE.Vector3(0, -0.02 * H, -0.32 * H));
    L.pelvis.lerpVectors(pelFace, pelUnder, k);
    L.neck.lerpVectors(neckFace, neckUnder, k);
    L.front.set(0, 0, -1).lerp(new THREE.Vector3(0, 1, 0), k).normalize();
    // limbs, planted in turn as the body moves on (a crawl): on the face the hands are above (behind along
    // the route) and the feet below; underneath, the hands reach ahead and the feet trail
    this.phase = (s / (0.12 * H)) * Math.PI;
    const q = new THREE.Vector3(), qn = new THREE.Vector3(), qt = new THREE.Vector3();
    for (let i = 0; i < 2; i++) {
      const sg = i ? 1 : -1;
      const swing = 0.06 * H * Math.sin(this.phase + i * Math.PI);
      const hd = k < 0.5 ? s - 0.3 * H + swing : s + 0.35 * H + swing;
      const fd = k < 0.5 ? s + 0.42 * H - swing : s - 0.25 * H - swing;
      this.at(Math.max(0, hd), q, qn, qt);
      L.hands[i].copy(q).addScaledVector(side, sg * 0.1 * H).addScaledVector(qn, 0.035 * H);
      this.at(Math.max(0, fd), q, qn, qt);
      L.feet[i].copy(q).addScaledVector(side, sg * 0.08 * H).addScaledVector(qn, 0.04 * H);
    }
    // placing an anchor: one hand up to the surface just ahead, held there
    if (this.pause > 0) {
      const ap = new THREE.Vector3(), an = new THREE.Vector3(), at = new THREE.Vector3();
      this.at(s + 0.18 * H, ap, an, at);
      L.hands[1].copy(ap).addScaledVector(an, 0.03 * H);
    }
    return L;
  }

  /**
   * Moves the climber on: out along the route, stopping to place an anchor every so often; at the far end,
   * back again, taking them out. Returns false once back at the lip.
   */
  climb(dt: number): boolean {
    if (this.pause > 0) {
      this.pause -= dt;
      if (this.pause <= 0 && this.stage === 'out') this.addAnchor();
      return true;
    }
    const face = this.top - this.under;
    if (this.stage === 'over') {
      this.s = Math.min(this.s + dt * 0.02, 0.01);
      if (this.s >= 0.01) this.stage = 'out';
      return true;
    }
    if (this.stage === 'out') {
      this.s += dt * 0.022;
      // an anchor every so often once under the world
      const next = face + 0.03 + this.placed * ANCHOR_EVERY;
      if (this.s >= next && this.s < this.length) this.pause = 2.4;
      if (this.s >= this.length) (this.stage = 'back'), (this.pause = 3);
      return true;
    }
    if (this.stage === 'back') {
      this.s -= dt * 0.028;
      // cleaning: anchors come out as they are passed
      while (this.anchors.length && this.s < face + 0.03 + (this.anchors.length - 1) * ANCHOR_EVERY - 0.01) this.object.remove(this.anchors.pop()!);
      if (this.s <= 0) {
        this.s = 0;
        this.stage = 'top';
        return false;
      }
    }
    return true;
  }

  private addAnchor(): void {
    const p = new THREE.Vector3(), n = new THREE.Vector3(), t = new THREE.Vector3();
    this.at(this.s + 0.18 * H, p, n, t);
    const g = new THREE.Group();
    const bolt = new THREE.Mesh(this.bolt, this.boltMat);
    const sling = new THREE.Mesh(new THREE.TorusGeometry(0.0025, 0.0007, 4, 8), mat('#3a6ad0'));
    sling.position.y = 0.006;
    g.add(bolt, sling);
    g.position.copy(p);
    g.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), n);
    this.object.add(g);
    this.anchors.push(g as unknown as THREE.Mesh);
    this.placed++;
  }

  /** Draws the rope: from the belayer's hands to the lip, down the face, through the anchors, to the climber. */
  drawRope(climber: THREE.Vector3 | null): void {
    const pts: THREE.Vector3[] = [];
    if (this.roped && climber) {
      pts.push(this.belay.clone(), new THREE.Vector3(this.edge.x, this.top + 0.003, this.depth + 0.002));
      const face = this.top - this.under;
      if (this.s > face - 0.01) pts.push(new THREE.Vector3(this.edge.x, this.under - 0.002, this.depth + 0.002));
      for (const a of this.anchors) pts.push(a.position.clone().add(new THREE.Vector3(0, -0.006, 0)));
      pts.push(climber.clone());
    }
    for (let i = 0; i < ROPE_SEGS; i++) {
      const m = this.rope[i];
      m.visible = i < pts.length - 1;
      if (!m.visible) continue;
      const a = pts[i], b = pts[i + 1], d = b.clone().sub(a), len = d.length();
      m.position.addVectors(a, b).multiplyScalar(0.5);
      m.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), d.divideScalar(len || 1));
      m.scale.set(1, len, 1);
    }
  }

  clear(): void {
    this.stage = 'off';
    this.roped = false;
    for (const a of this.anchors) this.object.remove(a);
    this.anchors = [];
    this.drawRope(null);
  }
}
