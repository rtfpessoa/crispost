import { INSTAGRAM } from './limits';
import { getPreset, type PresetId } from './presets';

export type FitMode = 'crop' | 'pad';
export type Anchor = 'start' | 'center' | 'end';

export interface LayoutSettings {
  preset: PresetId;
  /** Output width for feed presets (1080 = classic, 1440 = Meta's documented max). */
  width: number;
  fit: FitMode;
  /** Where to keep the image when cropping / where to place it when padding. */
  anchor: Anchor;
  /** Extra uniform border as a fraction of the shorter output side (0 … 0.2). */
  border: number;
  /** Never enlarge a photo beyond its native resolution (feed presets only). */
  noUpscale: boolean;
  /** Carousel: force every image to this ratio (width / height). All slides then get the same size. */
  forcedRatio?: number;
  /** Story/Reel output width: 1080 (1080×1920, default) or 1440 (1440×2560). */
  storyWidth?: number;
  /** Per-photo framing (Adjust). Replaces `fit` and `anchor` when set. */
  frame?: Frame;
}

/**
 * Framing of one photo inside the output.
 * zoom: 0 = fit the whole photo, 1 = fill (crop to the shape), up to ZOOM_MAX = zoomed in
 *       ZOOM_IN× past fill. Steps are geometric, so the slider feels even at any ratio.
 * x, y: position along each axis, 0 = left/top … 1 = right/bottom. The same number pans a cropped
 *       axis and places a padded one, so "between fit and fill" (one axis of each) needs nothing else.
 */
export interface Frame { zoom: number; x: number; y: number }
export const ZOOM_MAX = 2;
export const ZOOM_IN = 4;

const ANCHOR_POS: Record<Anchor, number> = { start: 0, center: 0.5, end: 1 };
export const frameFromFit = (fit: FitMode, anchor: Anchor): Frame => ({ zoom: fit === 'crop' ? 1 : 0, x: ANCHOR_POS[anchor], y: ANCHOR_POS[anchor] });

const clamp01 = (v: number) => (v > 0 ? (v < 1 ? v : 1) : 0); // NaN → 0
export function cleanFrame(f: Frame): Frame {
  const z = Number.isFinite(f.zoom) ? Math.min(ZOOM_MAX, Math.max(0, f.zoom)) : 0;
  const r = (v: number) => Math.round(v * 1e4) / 1e4; // tidy numbers in drafts; 1e-4 is far below a pixel
  return { zoom: r(z), x: r(clamp01(f.x)), y: r(clamp01(f.y)) };
}

/** Output pixels per source pixel for a zoom, between `contain` (fit) and `cover` (fill). */
export function scaleFor(zoom: number, contain: number, cover: number): number {
  if (zoom <= 1) return contain * (cover / contain) ** Math.max(0, zoom);
  return cover * ZOOM_IN ** (Math.min(ZOOM_MAX, zoom) - 1);
}

/** Inverse of scaleFor (pinch / wheel zoom work in scale, the setting is stored as zoom). */
export function zoomFor(scale: number, contain: number, cover: number): number {
  let z: number;
  if (scale <= cover) z = cover / contain > 1.0001 ? Math.log(scale / contain) / Math.log(cover / contain) : 1;
  else z = 1 + Math.log(scale / cover) / Math.log(ZOOM_IN);
  return Math.min(ZOOM_MAX, Math.max(cover / contain > 1.0001 ? 0 : 1, z));
}

export interface Rect { x: number; y: number; w: number; h: number }

export interface Layout {
  outW: number;
  outH: number;
  /** Region of the source image to use (source pixels). */
  src: Rect;
  /** Where the resized region goes on the output canvas. */
  dst: Rect;
  cropped: boolean;
  padded: boolean;
}

/**
 * Output height for a width and ratio, rounded so the *pixel* ratio stays within what Instagram
 * accepts (1080 / 1.91 = 565.4 → 566, not 565, which would be 1.9115 : 1).
 */
export function heightFor(w: number, ratio: number): number {
  let h = Math.max(1, Math.round(w / ratio));
  if (w / h > INSTAGRAM.maxFeedRatio) h = Math.ceil(w / INSTAGRAM.maxFeedRatio);
  if (w / h < INSTAGRAM.minFeedRatio) h = Math.floor(w / INSTAGRAM.minFeedRatio);
  return h;
}

export function clampFeedRatio(r: number): number {
  return Math.min(INSTAGRAM.maxFeedRatio, Math.max(INSTAGRAM.minFeedRatio, r));
}

/** The ratio an image would get in "auto" mode (used for carousel unification). */
export function autoRatio(w: number, h: number): number {
  return clampFeedRatio(w / h);
}

/** Offset for a position 0…1 in `free` pixels of slack (0.5 → floor(free / 2), as before). */
function place(free: number, pos: number): number {
  if (free <= 0) return 0;
  return Math.min(free, Math.max(0, Math.floor(pos * free + 1e-9)));
}

/** The geometry a frame works in, before rounding (the Adjust editor drags in these units). */
export interface FrameGeometry {
  outW: number;
  outH: number;
  margin: number;
  innerW: number;
  innerH: number;
  contain: number;
  cover: number;
  /** Ratios match (< 0.2 %): fit and fill are the same picture. */
  sameRatio: boolean;
}

export function frameGeometry(srcW: number, srcH: number, s: LayoutSettings): FrameGeometry {
  if (!(srcW > 0 && srcH > 0)) throw new Error('Invalid source size');
  const preset = getPreset(s.preset);
  const border = Math.min(0.2, Math.max(0, s.border || 0));
  let outW: number;
  let outH: number;
  if (preset.fixed) {
    const k = preset.id === 'story' && s.storyWidth === 1440 ? 1440 / preset.fixed.width : 1;
    outW = Math.round(preset.fixed.width * k);
    outH = Math.round(preset.fixed.height * k);
  } else {
    const ratio = clampFeedRatio(s.forcedRatio ?? preset.ratio ?? clampFeedRatio(srcW / srcH));
    outW = Math.round(Math.min(INSTAGRAM.maxWidth, Math.max(INSTAGRAM.minWidth, s.width)));
    outH = heightFor(outW, ratio);
  }
  const margin = Math.round(Math.min(outW, outH) * border);
  const innerW = outW - 2 * margin;
  const innerH = outH - 2 * margin;
  const innerRatio = innerW / innerH;
  const sameRatio = Math.abs(srcW / srcH - innerRatio) / innerRatio < 0.002;
  const contain = Math.min(innerW / srcW, innerH / srcH);
  const cover = sameRatio ? contain : Math.max(innerW / srcW, innerH / srcH);
  return { outW, outH, margin, innerW, innerH, contain, cover, sameRatio };
}

export function computeLayout(srcW: number, srcH: number, s: LayoutSettings): Layout {
  const preset = getPreset(s.preset);
  const g = frameGeometry(srcW, srcH, s);
  let { outW, outH } = g;
  const { margin, innerW, innerH } = g;
  const f = cleanFrame(s.frame ?? frameFromFit(s.fit, s.anchor));

  let src: Rect = { x: 0, y: 0, w: srcW, h: srcH };
  let dst: Rect = { x: margin, y: margin, w: innerW, h: innerH };
  let cropped = false;
  let padded = margin > 0;

  if (!(g.sameRatio && f.zoom <= 1)) {
    // Same ratio and not zoomed in: the whole photo fills the frame (a < 0.2 % stretch at most).
    const S = scaleFor(f.zoom, g.contain, g.cover);
    // Each axis on its own: wider than the frame → crop it (pan = which part shows),
    // narrower → pad it (pan = where it sits). Fit pads both, fill crops one, zoomed in crops both.
    const axis = (size: number, inner: number, pos: number) => {
      const scaled = Math.round(size * S);
      if (scaled >= inner) {
        const vis = Math.min(size, Math.max(1, Math.round(inner / S)));
        return { s: place(size - vis, pos), sw: vis, d: 0, dw: inner, crop: vis < size };
      }
      const dw = Math.max(1, scaled);
      return { s: 0, sw: size, d: place(inner - dw, pos), dw, crop: false };
    };
    const ax = axis(srcW, innerW, f.x);
    const ay = axis(srcH, innerH, f.y);
    src = { x: ax.s, y: ay.s, w: ax.sw, h: ay.sw };
    dst = { x: margin + ax.d, y: margin + ay.d, w: ax.dw, h: ay.dw };
    cropped = ax.crop || ay.crop;
    padded = padded || ax.dw < innerW || ay.dw < innerH;
  }

  // 3. Don't invent pixels: shrink the whole canvas if the content would be enlarged (feed only).
  // Zooming in past fill is a deliberate choice: it may enlarge, but never shrinks the canvas
  // (else a 4× zoom on a phone photo would come out a few hundred pixels wide).
  const upscale = dst.w / src.w / (f.zoom > 1 ? ZOOM_IN ** (f.zoom - 1) : 1);
  // Not in carousel mode: every slide must have the same pixel size there (Instagram rescales the
  // odd ones out, and only same-size slides keep HDR).
  if (!preset.fixed && s.noUpscale && upscale > 1 && s.forcedRatio === undefined) {
    const f = Math.max(1 / upscale, INSTAGRAM.minWidth / outW);
    const nW = Math.round(outW * f);
    const nH = heightFor(nW, outW / outH);
    const fx = nW / outW;
    const fy = nH / outH;
    dst = {
      x: Math.round(dst.x * fx),
      y: Math.round(dst.y * fy),
      w: Math.max(1, Math.min(nW, Math.round(dst.w * fx))),
      h: Math.max(1, Math.min(nH, Math.round(dst.h * fy))),
    };
    dst.x = Math.min(dst.x, nW - dst.w);
    dst.y = Math.min(dst.y, nH - dst.h);
    outW = nW;
    outH = nH;
  }

  return { outW, outH, src, dst, cropped, padded };
}
