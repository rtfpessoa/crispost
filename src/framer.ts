/**
 * The Adjust sheet's framing editor: shows one photo inside the output shape exactly as the
 * converter will place it (same computeLayout, same rounding), and lets the user drag it, zoom it
 * from "fit whole photo" through "fill" to zoomed in, or move it with the keyboard.
 *
 * Pure DOM, no app state: main.ts (and e2e/framer-demo) give it a preview image, the photo's full
 * size and the layout settings; it reports the chosen Frame.
 */
import { cleanFrame, computeLayout, frameGeometry, scaleFor, zoomFor, ZOOM_MAX, type Frame, type Layout, type LayoutSettings } from './layout';

export interface FramerBackground { mode: 'color' | 'blur'; color: string }

type El = HTMLElement;
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, attrs: Record<string, string> = {}): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag);
  e.className = cls;
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  return e;
};

/** Blur of the "blurred photo" background: σ = 2.5 px at 1/12 scale (pipeline.ts) = 30 output px. */
const BLUR_SIGMA_OUT = 30;

export class Framer {
  readonly root: El;
  private canvas: El;
  private bg: El;
  private bgImg: HTMLImageElement;
  private clip: El;
  private img: HTMLImageElement;
  private status: El;
  private zoom: HTMLInputElement;
  private info: El;
  private srcW = 0;
  private srcH = 0;
  private settings: LayoutSettings | null = null;
  private background: FramerBackground = { mode: 'color', color: '#ffffff' };
  private f: Frame = { zoom: 0, x: 0.5, y: 0.5 };
  private pointers = new Map<number, { x: number; y: number }>();
  private boxW = 0;
  private ro: ResizeObserver;
  onChange: (f: Frame) => void = () => {};

  constructor(root: El) {
    this.root = root;
    root.classList.add('framer');
    this.canvas = el('div', 'fr-canvas', {
      tabindex: '0',
      role: 'group',
      'aria-roledescription': 'framing editor',
      'aria-label': 'Photo position. Drag to move it; pinch, or Ctrl and scroll, to zoom. Keyboard: arrow keys move, plus and minus zoom.',
    });
    this.bg = el('div', 'fr-bg', { 'aria-hidden': 'true' });
    this.bgImg = el('img', 'fr-bg-img', { alt: '', draggable: 'false' });
    this.bg.append(this.bgImg);
    this.clip = el('div', 'fr-clip', { 'aria-hidden': 'true' });
    this.img = el('img', 'fr-img', { alt: '', draggable: 'false' });
    this.clip.append(this.img);
    this.status = el('div', 'fr-status');
    this.canvas.append(this.bg, this.clip, el('div', 'fr-thirds', { 'aria-hidden': 'true' }), this.status);

    const fitBtn = el('button', 'fr-btn', { type: 'button', 'data-act': 'fit' });
    fitBtn.textContent = 'Fit';
    fitBtn.title = 'Whole photo, nothing cut';
    this.zoom = el('input', 'fr-zoom', { type: 'range', min: '0', max: String(ZOOM_MAX), step: '0.01', 'aria-label': 'Zoom: from whole photo, through fill, to zoomed in' });
    const fillBtn = el('button', 'fr-btn', { type: 'button', 'data-act': 'fill' });
    fillBtn.textContent = 'Fill';
    fillBtn.title = 'Fill the shape, cropping the rest';
    const centreBtn = el('button', 'fr-btn', { type: 'button', 'data-act': 'centre' });
    centreBtn.textContent = 'Centre';
    const controls = el('div', 'fr-controls');
    controls.append(fitBtn, this.zoom, fillBtn, centreBtn);
    this.info = el('p', 'fr-info', { 'aria-live': 'polite' });
    root.replaceChildren(this.canvas, controls, this.info);

    fitBtn.addEventListener('click', () => this.set({ ...this.f, zoom: 0 }));
    fillBtn.addEventListener('click', () => this.set({ ...this.f, zoom: 1 }));
    centreBtn.addEventListener('click', () => this.set({ ...this.f, x: 0.5, y: 0.5 }));
    this.zoom.addEventListener('input', () => this.set({ ...this.f, zoom: Number(this.zoom.value) }));
    this.canvas.addEventListener('pointerdown', (e) => this.down(e));
    this.canvas.addEventListener('pointermove', (e) => this.move(e));
    for (const t of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) this.canvas.addEventListener(t, (e) => this.up(e));
    this.canvas.addEventListener('wheel', (e) => this.wheel(e), { passive: false });
    this.canvas.addEventListener('keydown', (e) => this.key(e));
    this.setStatus('');
    this.ro = new ResizeObserver(() => this.render());
    this.ro.observe(root);
  }

  /** The photo: a preview URL (any size, upright) and the full upright size the converter sees. */
  setPhoto(url: string | null, srcW: number, srcH: number) {
    this.srcW = srcW;
    this.srcH = srcH;
    if (url) {
      this.img.src = url;
      this.bgImg.src = url;
    } else {
      this.img.removeAttribute('src');
      this.bgImg.removeAttribute('src');
    }
    this.root.classList.toggle('no-photo', !url);
    this.render();
  }

  setStatus(text: string) {
    this.status.textContent = text;
    this.status.hidden = !text;
  }

  setSettings(s: LayoutSettings, bg: FramerBackground) {
    this.settings = s;
    this.background = bg;
    this.render();
  }

  get frame(): Frame {
    return { ...this.f };
  }

  setFrame(f: Frame) {
    this.f = cleanFrame(f);
    this.render();
  }

  /** The layout the converter will use for the current frame, or another (null until a size is known). */
  layout(f: Frame = this.f): Layout | null {
    if (!this.settings || !(this.srcW > 0 && this.srcH > 0)) return null;
    return computeLayout(this.srcW, this.srcH, { ...this.settings, frame: f });
  }

  destroy() {
    this.ro.disconnect();
  }

  private set(f: Frame) {
    const next = cleanFrame(f);
    if (next.zoom === this.f.zoom && next.x === this.f.x && next.y === this.f.y) return;
    this.f = next;
    this.render();
    this.onChange(this.frame);
  }

  private geometry() {
    if (!this.settings || !(this.srcW > 0 && this.srcH > 0)) return null;
    return frameGeometry(this.srcW, this.srcH, this.settings);
  }

  /** Move by (dx, dy) screen pixels. */
  private pan(dx: number, dy: number) {
    const g = this.geometry();
    if (!g || !this.boxW) return;
    const k = this.boxW / g.outW; // screen px per output px (before a "never upscale" shrink: same shape)
    const S = scaleFor(this.f.zoom, g.contain, g.cover);
    // Slack per axis in output px: negative when the photo overflows (cropped), positive when padded.
    const freeX = g.innerW - this.srcW * S;
    const freeY = g.innerH - this.srcH * S;
    const same = g.sameRatio && this.f.zoom <= 1; // no movement possible
    const x = !same && Math.abs(freeX) >= 0.5 ? this.f.x + dx / k / freeX : this.f.x;
    const y = !same && Math.abs(freeY) >= 0.5 ? this.f.y + dy / k / freeY : this.f.y;
    this.set({ ...this.f, x, y });
  }

  /** Multiply the scale by `r` (pinch, wheel). */
  private zoomBy(r: number) {
    const g = this.geometry();
    if (!g) return;
    this.set({ ...this.f, zoom: zoomFor(scaleFor(this.f.zoom, g.contain, g.cover) * r, g.contain, g.cover) });
  }

  private down(e: PointerEvent) {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    this.canvas.setPointerCapture(e.pointerId);
    this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    this.root.classList.add('dragging');
    e.preventDefault();
  }

  private move(e: PointerEvent) {
    const p = this.pointers.get(e.pointerId);
    if (!p) return;
    const pts = [...this.pointers.entries()];
    if (pts.length >= 2) {
      // Pinch: zoom by the change in finger distance, pan by half the movement of this finger
      // (each finger moves the midpoint by half its own delta).
      const other = pts.find(([id]) => id !== e.pointerId)![1];
      const d0 = Math.hypot(p.x - other.x, p.y - other.y);
      const d1 = Math.hypot(e.clientX - other.x, e.clientY - other.y);
      if (d0 > 4 && d1 > 4) this.zoomBy(d1 / d0);
      this.pan((e.clientX - p.x) / 2, (e.clientY - p.y) / 2);
    } else this.pan(e.clientX - p.x, e.clientY - p.y);
    this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  }

  private up(e: PointerEvent) {
    this.pointers.delete(e.pointerId);
    if (!this.pointers.size) this.root.classList.remove('dragging');
  }

  private wheel(e: WheelEvent) {
    // Only Ctrl/⌘ + wheel, which is also what a trackpad pinch sends: a plain wheel keeps
    // scrolling the sheet, so it can't zoom the photo by accident on the way past.
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
    this.zoomBy(Math.exp(-Math.max(-100, Math.min(100, dy)) * 0.002));
  }

  private key(e: KeyboardEvent) {
    const step = e.shiftKey ? 0.1 : 0.02;
    const k: Record<string, () => void> = {
      ArrowLeft: () => this.nudge(-step, 0),
      ArrowRight: () => this.nudge(step, 0),
      ArrowUp: () => this.nudge(0, -step),
      ArrowDown: () => this.nudge(0, step),
      '+': () => this.set({ ...this.f, zoom: this.f.zoom + 0.05 }),
      '=': () => this.set({ ...this.f, zoom: this.f.zoom + 0.05 }),
      '-': () => this.set({ ...this.f, zoom: this.f.zoom - 0.05 }),
    };
    const fn = k[e.key];
    if (!fn) return;
    e.preventDefault();
    fn();
  }

  /** Keyboard: move the photo the way the arrow points, by a fraction of the available travel. */
  private nudge(dx: number, dy: number) {
    const g = this.geometry();
    if (!g) return;
    const S = scaleFor(this.f.zoom, g.contain, g.cover);
    // Arrow right moves the photo right: on a cropped axis that shows more of its left side.
    const sx = g.innerW - this.srcW * S < 0 ? -1 : 1;
    const sy = g.innerH - this.srcH * S < 0 ? -1 : 1;
    this.set({ ...this.f, x: this.f.x + sx * dx, y: this.f.y + sy * dy });
  }

  private render() {
    const L = this.layout();
    const g = this.geometry();
    this.zoom.min = g?.sameRatio ? '1' : '0';
    this.zoom.value = String(Math.max(Number(this.zoom.min), this.f.zoom));
    if (!L || !g) {
      this.info.textContent = '';
      return;
    }
    // Box: as wide as the sheet allows, no taller than --fr-max-h.
    const avail = this.root.clientWidth || 320;
    const maxH = Math.min(0.46 * innerHeight, 460);
    const w = Math.max(60, Math.floor(Math.min(avail, (maxH * L.outW) / L.outH)));
    this.boxW = w;
    this.canvas.style.width = `${w}px`;
    this.canvas.style.height = `${Math.round((w * L.outH) / L.outW)}px`;

    const pc = (v: number, of: number) => `${(v / of) * 100}%`;
    Object.assign(this.clip.style, { left: pc(L.dst.x, L.outW), top: pc(L.dst.y, L.outH), width: pc(L.dst.w, L.outW), height: pc(L.dst.h, L.outH) });
    // The whole photo, scaled so that its src rectangle fills the clip (= dst).
    Object.assign(this.img.style, { left: pc(-L.src.x, L.src.w), top: pc(-L.src.y, L.src.h), width: pc(this.srcW, L.src.w), height: pc(this.srcH, L.src.h) });

    const blur = this.background.mode === 'blur';
    this.bg.classList.toggle('blur', blur);
    this.canvas.style.backgroundColor = blur ? '#222' : this.background.color;
    this.bgImg.hidden = !blur;
    if (blur) {
      // Same as the converter: the whole photo, cover-fitted and centred, blurred, a bit darker.
      // Grown by 2σ on the edges it fits exactly, so the CSS blur doesn't fade there.
      const cx = L.outW / this.srcW;
      const cy = L.outH / this.srcH;
      const grow = 1 + (4 * BLUR_SIGMA_OUT) / (cx >= cy ? L.outW : L.outH);
      const bw = this.srcW * Math.max(cx, cy) * grow;
      const bh = this.srcH * Math.max(cx, cy) * grow;
      Object.assign(this.bgImg.style, {
        left: pc((L.outW - bw) / 2, L.outW),
        top: pc((L.outH - bh) / 2, L.outH),
        width: pc(bw, L.outW),
        height: pc(bh, L.outH),
        filter: `blur(${((BLUR_SIGMA_OUT * w) / L.outW).toFixed(1)}px) brightness(0.9)`,
      });
    }

    const shown = (L.src.w * L.src.h) / (this.srcW * this.srcH);
    const up = L.dst.w / L.src.w;
    const parts = [shown > 0.995 ? 'Whole photo' : `Shows ${Math.round(shown * 100)}% of the photo`];
    if (up > 1.01) parts.push(`enlarged ×${up.toFixed(1)}`);
    parts.push(`${L.outW}×${L.outH}`);
    this.info.textContent = parts.join(' · ');
    this.info.classList.toggle('warn', up > 1.5);
  }
}
