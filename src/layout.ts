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

function place(free: number, anchor: Anchor): number {
  if (free <= 0) return 0;
  if (anchor === 'start') return 0;
  if (anchor === 'end') return free;
  return Math.floor(free / 2);
}

export function computeLayout(srcW: number, srcH: number, s: LayoutSettings): Layout {
  if (!(srcW > 0 && srcH > 0)) throw new Error('Invalid source size');
  const preset = getPreset(s.preset);
  const border = Math.min(0.2, Math.max(0, s.border || 0));

  // 1. Output canvas size.
  let outW: number;
  let outH: number;
  let ratio: number;
  if (preset.fixed) {
    const k = preset.id === 'story' && s.storyWidth === 1440 ? 1440 / preset.fixed.width : 1;
    outW = Math.round(preset.fixed.width * k);
    outH = Math.round(preset.fixed.height * k);
    ratio = outW / outH;
  } else {
    ratio = s.forcedRatio ?? preset.ratio ?? clampFeedRatio(srcW / srcH);
    ratio = clampFeedRatio(ratio);
    outW = Math.round(Math.min(INSTAGRAM.maxWidth, Math.max(INSTAGRAM.minWidth, s.width)));
    outH = heightFor(outW, ratio);
  }

  // 2. Inner area (inside the optional border).
  const margin = Math.round(Math.min(outW, outH) * border);
  const innerW = outW - 2 * margin;
  const innerH = outH - 2 * margin;
  const innerRatio = innerW / innerH;
  const srcRatio = srcW / srcH;
  const sameRatio = Math.abs(srcRatio - innerRatio) / innerRatio < 0.002; // < 0.2 % → treat as equal

  let src: Rect = { x: 0, y: 0, w: srcW, h: srcH };
  let dst: Rect;
  let cropped = false;
  let padded = margin > 0;

  if (sameRatio) {
    dst = { x: margin, y: margin, w: innerW, h: innerH };
  } else if (s.fit === 'crop') {
    cropped = true;
    if (srcRatio > innerRatio) {
      const w = Math.max(1, Math.round(srcH * innerRatio));
      src = { x: place(srcW - w, s.anchor), y: 0, w, h: srcH };
    } else {
      const h = Math.max(1, Math.round(srcW / innerRatio));
      src = { x: 0, y: place(srcH - h, s.anchor), w: srcW, h };
    }
    dst = { x: margin, y: margin, w: innerW, h: innerH };
  } else {
    padded = true;
    const scale = Math.min(innerW / srcW, innerH / srcH);
    const w = Math.max(1, Math.min(innerW, Math.round(srcW * scale)));
    const h = Math.max(1, Math.min(innerH, Math.round(srcH * scale)));
    dst = { x: margin + place(innerW - w, s.anchor), y: margin + place(innerH - h, s.anchor), w, h };
  }

  // 3. Don't invent pixels: shrink the whole canvas if the content would be enlarged (feed only).
  const upscale = dst.w / src.w;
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
