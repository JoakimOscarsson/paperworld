/**
 * The tracking-quality dot (quality.ts) on screen: a small coloured dot in a top corner; tapping it opens
 * a short list of what would make the tracking better, and tapping again (or outside) closes it.
 */
import { LEVEL_COLOURS, LEVEL_NAMES, TrackingQuality } from './quality';
import type { TableFrame, TableTracker } from './tableTracker';
import type { Gray } from '../image';

export class QualityDot {
  readonly quality = new TrackingQuality();
  private dot: HTMLButtonElement;
  private panel: HTMLDivElement;
  private shownLevel = -1;
  private panelT = 0;

  constructor(parent: HTMLElement, private tracker: TableTracker, corner: 'left' | 'right' = 'left') {
    this.dot = document.createElement('button');
    this.dot.type = 'button';
    this.dot.className = `qdot qdot-${corner}`;
    this.dot.setAttribute('aria-expanded', 'false');
    this.panel = document.createElement('div');
    this.panel.className = `qpanel qpanel-${corner}`;
    this.panel.hidden = true;
    this.panel.setAttribute('role', 'dialog');
    parent.append(this.dot, this.panel);
    this.dot.onclick = (e) => {
      e.stopPropagation();
      this.panel.hidden ? this.open() : this.close();
    };
    this.panel.onclick = (e) => e.stopPropagation();
    document.addEventListener('click', () => this.close());
    this.render(performance.now());
  }

  get isOpen(): boolean {
    return !this.panel.hidden;
  }

  reset(): void {
    this.quality.reset();
  }

  update(f: TableFrame, g: Gray, t: number): void {
    this.quality.update(f, this.tracker, g, t);
    const now = performance.now();
    if (this.quality.level !== this.shownLevel || (this.isOpen && now - this.panelT > 700)) this.render(now);
  }

  private open(): void {
    this.panel.hidden = false;
    this.dot.setAttribute('aria-expanded', 'true');
    this.render(performance.now());
  }

  private close(): void {
    this.panel.hidden = true;
    this.dot.setAttribute('aria-expanded', 'false');
  }

  private render(now: number): void {
    const level = this.quality.level;
    this.shownLevel = level;
    this.dot.style.setProperty('--qc', LEVEL_COLOURS[level]);
    this.dot.title = `Tracking: ${LEVEL_NAMES[level]}. Tap for tips.`;
    this.dot.setAttribute('aria-label', this.dot.title);
    if (!this.isOpen) return;
    this.panelT = now;
    const tips = this.quality.tips(this.tracker, now);
    this.panel.replaceChildren();
    const h = document.createElement('h3');
    const sw = document.createElement('span');
    sw.className = 'qswatch';
    sw.style.background = LEVEL_COLOURS[level];
    h.append(sw, `Tracking: ${LEVEL_NAMES[level]}`);
    const ul = document.createElement('ul');
    for (const tip of tips.slice(0, 6)) {
      const li = document.createElement('li');
      li.textContent = tip.text;
      if (tip.rank === 0) li.className = 'first';
      ul.append(li);
    }
    const cal = document.createElement('p');
    cal.className = 'qcal';
    const c = this.tracker.calibration;
    cal.textContent = c >= 1 ? 'Markers learned.' : `Learning the markers: ${Math.round(100 * c)} %`;
    this.panel.append(h, cal, ul);
  }
}
