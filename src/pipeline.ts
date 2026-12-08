/**
 * The image pipeline, built on libvips (wasm-vips). It is environment-agnostic:
 * the browser worker and the Node test-suite run exactly this code.
 *
 * Quality decisions:
 *  - Colour-managed with lcms: embedded ICC profiles are honoured. Wide-gamut sources
 *    (Display P3 from iPhones, Adobe RGB, …) can stay in Display P3; others go to sRGB
 *    (relative colorimetric + black-point compensation).
 *  - Resampling in LINEAR light, in 32-bit float (scRGB), so downscaling doesn't darken
 *    fine high-contrast detail or shift colours.
 *  - Integer-pixel crop maths (layout.ts); padding is composed in linear light too.
 *  - MozJPEG encoder (trellis quantisation, deringing, optimised progressive scans,
 *    4:4:4 chroma by default).
 *  - HDR: UltraHDR / ISO 21496-1 gain maps are carried through every geometric step
 *    (rotate, crop, resize, pad) and re-attached, so the output keeps its HDR.
 *    HDR inputs without a gain map (e.g. HDR JPEG XL, decoded as scRGB float) get
 *    a gain map computed by libultrahdr.
 */
import type VipsNS from 'wasm-vips';
import { computeLayout, type Rect } from './layout';
import { INSTAGRAM, LIMITS } from './limits';
import type { ProcessSettings } from './protocol';
import type { Kind } from './sniff';
import { addUltraHdrXmp } from './uhdrxmp';
import { appleGainToRecovery } from './heic-gain';
import { hdrToScRgb, isHdrTransfer } from './hdr-transfer';

export type Vips = typeof VipsNS;
type VImage = VipsNS.Image;

/**
 * Decoder allow-list, per content-sniffed type. For every job, ALL loaders are blocked
 * except the one(s) for the type we detected from the magic bytes, so a file can only
 * ever reach the decoder for the format it really is. (libvips flags libjxl as
 * "untrusted" — not fuzzed — so this also keeps JPEG-XL parsing away from everything
 * that isn't a JPEG XL file.) SVG, PDF, TIFF, RAW, … are never reachable.
 */
const LOADERS_FOR: Partial<Record<Kind, readonly string[]>> = {
  jpeg: ['VipsForeignLoadJpeg', 'VipsForeignLoadUhdr'],
  png: ['VipsForeignLoadPng'],
  webp: ['VipsForeignLoadWebp'],
  gif: ['VipsForeignLoadNsgif'],
  // heic: decoded by libheif-js (HEVC), never by libvips — see heic.ts
  avif: ['VipsForeignLoadHeif'],
  jxl: ['VipsForeignLoadJxl'],
};
const ALL_LOADERS = [...new Set(Object.values(LOADERS_FOR).flat())];

function allowLoadersFor(vips: Vips, kind: Kind): void {
  vips.operationBlock('VipsForeignLoad', true);
  for (const l of ALL_LOADERS) vips.operationBlock(l!, true);
  for (const l of LOADERS_FOR[kind] ?? []) vips.operationBlock(l, false);
}

export function configureVips(vips: Vips): void {
  vips.operationBlock('VipsForeignLoad', true); // nothing decodes until a job allows its one loader
  vips.Cache.max(0); // no operation cache: nothing from one photo lingers into the next
}

/** Pixels decoded outside libvips (HEIC via libheif, BMP via the browser): interleaved RGBA. */
export type ExternalDecoded = {
  data: Uint8Array | Uint8ClampedArray | Uint16Array;
  width: number;
  height: number;
  bits?: 8 | 16;
  appleGain?: { data: Uint8Array; width: number; height: number; headroom: number };
};

export interface PipelineInput {
  bytes: Uint8Array;
  kind: Kind;
  nclx?: { primaries: number; transfer: number };
  /** ICC profile found in a HEIF container (applied to externally decoded HEIC pixels). */
  icc?: Uint8Array;
  settings: ProcessSettings;
  /** Decoders for formats this libvips build can't read: HEIC (HEVC) and BMP. Return RGBA8. */
  decodeExternal?: (bytes: Uint8Array, kind: Kind, opts: { wantGain: boolean }) => Promise<ExternalDecoded>;
}

export interface PipelineOutput {
  jpeg: Uint8Array;
  width: number;
  height: number;
  quality: number;
  srcW: number;
  srcH: number;
  cropped: boolean;
  padded: boolean;
  hdr: boolean;
  colour: 'srgb' | 'p3';
  warnings: string[];
}

function assertPixels(w: number, h: number): void {
  if (!(w > 0 && h > 0)) throw new Error('Image has no pixels.');
  if (w > LIMITS.maxSide || h > LIMITS.maxSide || w * h > LIMITS.maxPixels) {
    throw new Error(`Image is ${w}×${h}; the limit is ${LIMITS.maxPixels / 1e6} megapixels.`);
  }
}

// ---------------------------------------------------------------------------
// Colour helpers

const srgbToLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);

/** Linear sRGB → linear Display P3 (both D65). */
function linearSrgbToP3([r, g, b]: number[]): number[] {
  return [
    0.8224621 * r + 0.177538 * g + 0.0000001 * b,
    0.0331941 * r + 0.9668058 * g + 0.0000001 * b,
    0.0170827 * r + 0.0723974 * g + 0.9105199 * b,
  ];
}

function hexToLinear(hex: string, space: 'srgb' | 'p3'): number[] {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex) ?? [, 'ff', 'ff', 'ff'];
  const lin = [m[1], m[2], m[3]].map((x) => srgbToLinear(parseInt(x!, 16) / 255));
  return space === 'p3' ? linearSrgbToP3(lin) : lin;
}

/** The profile description is enough to tell sRGB apart from wide-gamut profiles. */
function iccDescription(icc: Uint8Array): string {
  // Printable ASCII and UTF-16 text from the profile ('desc' / 'mluc' tags).
  let s = '';
  for (let i = 0; i < icc.length; i++) {
    const c = icc[i];
    if (c >= 0x20 && c < 0x7f) s += String.fromCharCode(c);
  }
  return s;
}

function isSrgbProfile(icc: Uint8Array): boolean {
  return /sRGB|IEC ?61966/i.test(iccDescription(icc));
}

let p3IccCache: Uint8Array | undefined;
function p3Icc(vips: Vips): Uint8Array {
  if (!p3IccCache) {
    const px = vips.Image.black(1, 1, { bands: 3 }).copy({ interpretation: 'srgb' });
    const t = px.iccTransform('p3', { input_profile: 'srgb' });
    p3IccCache = t.getBlob('icc-profile-data').slice();
    t.delete();
    px.delete();
  }
  return p3IccCache;
}

/** Gain-map pixel value meaning "no boost" (HDR == SDR), per channel (Ultra HDR spec §gain map encoding). */
function neutralGain(img: VImage, bands: number): number[] {
  const arr = (name: string, def: number): number[] => {
    try {
      const v = img.getArrayDouble(name);
      return v.length ? v : [def];
    } catch {
      return [def];
    }
  };
  const min = arr('gainmap-min-content-boost', 1);
  const max = arr('gainmap-max-content-boost', 1);
  const gamma = arr('gainmap-gamma', 1);
  const oS = arr('gainmap-offset-sdr', 1 / 64);
  const oH = arr('gainmap-offset-hdr', 1 / 64);
  const out: number[] = [];
  for (let c = 0; c < bands; c++) {
    const k = (a: number[]) => a[Math.min(c, a.length - 1)];
    const lo = Math.log2(Math.max(1e-6, k(min)));
    const hi = Math.log2(Math.max(1e-6, k(max)));
    const gain = Math.log2((0.5 + k(oH)) / (0.5 + k(oS))); // mid-grey: ≈0 when offsets match
    const t = hi === lo ? 0 : Math.min(1, Math.max(0, (gain - lo) / (hi - lo)));
    out.push(Math.round(255 * t ** k(gamma)));
  }
  return out;
}

/** Copy the gain-map parameters (min/max boost, gamma, offsets, capacity…) from source to output. */
function copyGainmapMetadata(from: VImage, to: VImage): void {
  const fields = from.getFields();
  for (let i = 0; i < fields.size(); i++) {
    const name = fields.get(i) ?? '';
    if (!name.startsWith('gainmap-') || name === 'gainmap-data') continue;
    try {
      const arr = from.getArrayDouble(name);
      if (arr.length > 1) to.setArrayDouble(name, arr);
      else to.setDouble(name, arr[0]);
    } catch {
      try {
        to.setInt(name, from.getInt(name));
      } catch {
        /* unsupported type: libvips will use its default */
      }
    }
  }
}

/**
 * libultrahdr 2.x writes only ISO 21496-1 gain-map metadata. Add the Ultra HDR v1.0 XMP as well
 * (as Android 15+ cameras do), so decoders that predate ISO 21496-1 still see the HDR.
 * The parameters are read back from our own output, which covers gain maps uhdrsave computed itself.
 */
function withUltraHdrXmp(vips: Vips, jpeg: Uint8Array, T: (i: VImage) => VImage): Uint8Array {
  allowLoadersFor(vips, 'jpeg'); // our own output, not user input
  const im = T(vips.Image.newFromBuffer(jpeg, '', { fail_on: 'error' }));
  const arr = (n: string) => Array.from(im.getArrayDouble(n));
  return addUltraHdrXmp(jpeg, {
    minContentBoost: arr('gainmap-min-content-boost'),
    maxContentBoost: arr('gainmap-max-content-boost'),
    gamma: arr('gainmap-gamma'),
    offsetSdr: arr('gainmap-offset-sdr'),
    offsetHdr: arr('gainmap-offset-hdr'),
    hdrCapacityMin: im.getDouble('gainmap-hdr-capacity-min'),
    hdrCapacityMax: im.getDouble('gainmap-hdr-capacity-max'),
  });
}

/**
 * Apple HEIC gain map → an Ultra HDR gain map attached to `img`'s metadata.
 * The recovery mapping is exact (see appleGainToRecovery). libheif applies each item's own
 * rotation; if the gain map ends up transposed relative to the photo, pick the rotation whose
 * content correlates best with the photo's luminance (gain maps boost the bright areas).
 */
function appleGainImage(vips: Vips, img: VImage, g: NonNullable<ExternalDecoded['appleGain']>, T: (i: VImage) => VImage): VImage | undefined {
  const rec = appleGainToRecovery(g.data, g.headroom);
  let gm = T(T(vips.Image.newFromMemory(rec, g.width, g.height, 1, vips.BandFormat.uchar)).copy({ interpretation: 'b-w' }));
  const ar = Math.log(img.width / img.height);
  const close = (w: number, h: number) => Math.abs(Math.log(w / h) - ar) < 0.05;
  if (!close(gm.width, gm.height)) {
    if (!close(gm.height, gm.width)) return undefined;
    const small = (x: VImage) => T(T(x.resize(32 / x.width, { vscale: 32 / x.height, kernel: 'linear' })).cast('float'));
    const lum = small(T(T(img.extractBand(0, { n: 3 })).bandmean()));
    const corr = (x: VImage) => {
      const a = T(lum.linear(1, -lum.avg()));
      const b0 = small(x);
      const b = T(b0.linear(1, -b0.avg()));
      const den = a.deviate() * b.deviate();
      return den > 0 ? T(a.multiply(b)).avg() / den : 0;
    };
    const r90 = T(gm.rot('d90'));
    const r270 = T(gm.rot('d270'));
    gm = corr(r90) >= corr(r270) ? r90 : r270;
  }
  const H = g.headroom;
  img.setArrayDouble('gainmap-max-content-boost', [H, H, H]);
  img.setArrayDouble('gainmap-min-content-boost', [1, 1, 1]);
  img.setArrayDouble('gainmap-gamma', [1, 1, 1]);
  img.setArrayDouble('gainmap-offset-sdr', [0, 0, 0]);
  img.setArrayDouble('gainmap-offset-hdr', [0, 0, 0]);
  img.setDouble('gainmap-hdr-capacity-min', 1);
  img.setDouble('gainmap-hdr-capacity-max', H);
  img.setInt('gainmap-use-base-cg', 1);
  img.setInt('gainmap-scale-factor', Math.max(1, Math.round(img.width / gm.width)));
  return gm;
}

// ---------------------------------------------------------------------------

export async function runPipeline(vips: Vips, input: PipelineInput): Promise<PipelineOutput> {
  const s = input.settings;
  const warnings: string[] = [];
  const trash: VImage[] = [];
  const T = (x: VImage): VImage => {
    trash.push(x);
    return x;
  };

  try {
    // 1. Load (lazy: only the header is parsed here).
    let img: VImage;
    let extGain: VImage | undefined; // gain map from an external decoder (Apple HEIC)
    if (input.kind === 'bmp' || input.kind === 'heic') {
      if (!input.decodeExternal) throw new Error(`${input.kind.toUpperCase()} is not supported here.`);
      const d = await input.decodeExternal(input.bytes, input.kind, { wantGain: s.hdr });
      assertPixels(d.width, d.height);
      const deep = d.bits === 16;
      const mem = vips.Image.newFromMemory(
        deep ? new Uint16Array(d.data.buffer, d.data.byteOffset, d.data.byteLength / 2) : new Uint8Array(d.data.buffer, d.data.byteOffset, d.data.byteLength),
        d.width,
        d.height,
        4,
        deep ? vips.BandFormat.ushort : vips.BandFormat.uchar,
      );
      const interp = deep ? 'rgb16' : 'srgb';
      img = T(T(mem).copy({ interpretation: interp }));
      // Opaque photos: drop the all-opaque alpha the decoders add.
      if (T(img.extractBand(3)).min() === (deep ? 65535 : 255)) img = T(T(img.extractBand(0, { n: 3 })).copy({ interpretation: interp }));
      if (input.icc) img.setBlob('icc-profile-data', input.icc); // HEIC's own profile (e.g. iPhone Display P3)
      if (d.appleGain) {
        extGain = appleGainImage(vips, img, d.appleGain, T);
        if (!extGain) warnings.push('The HDR gain map did not match the photo; saved as SDR.');
      }
    } else {
      allowLoadersFor(vips, input.kind);
      img = T(vips.Image.newFromBuffer(input.bytes, '', { fail_on: 'error' }));
    }
    assertPixels(img.width, img.height); // second, authoritative pixel-bomb check before any decoding
    const loaded = img; // keeps the gain-map metadata fields, which later ops don't propagate
    if (input.kind === 'gif' || img.getTypeof('n-pages') && img.getInt('n-pages') > 1) {
      warnings.push('Animated image: only the first frame is used.');
    }

    const loader = img.getTypeof('vips-loader') ? img.getString('vips-loader') : '';
    let gain: VImage | undefined = s.hdr ? extGain : undefined;
    if (loader.startsWith('uhdrload') && s.hdr) {
      try {
        gain = T(img.gainmap!);
      } catch {
        warnings.push('The HDR gain map could not be read; saved as SDR.');
      }
    }
    if (input.nclx && isHdrTransfer(input.nclx.transfer)) {
      // PQ / HLG (HDR AVIF, 10-bit camera HEIF): decode the transfer curve to linear light; the
      // float-HDR path below then lets libultrahdr build the SDR base + gain map.
      img = hdrToScRgb(vips, img, input.nclx.transfer, input.nclx.primaries, T);
    }

    // 2. Orientation (EXIF) — the gain map must turn with the photo.
    const orient = img.getTypeof('orientation') ? img.getInt('orientation') : 1;
    img = T(img.autorot());
    if (gain && orient > 1) {
      const g = T(gain.copy());
      g.setInt('orientation', orient);
      gain = T(g.autorot());
    }

    // 3. Colour management → linear-light float in the output primaries.
    const isFloatHdr = img.interpretation === 'scrgb';
    const icc = img.getTypeof('icc-profile-data') ? img.getBlob('icc-profile-data') : undefined;
    const nclxWide = input.nclx ? [9, 11, 12].includes(input.nclx.primaries) : false;
    const srcWide = icc ? !isSrgbProfile(icc) : nclxWide;
    const colour: 'srgb' | 'p3' = !isFloatHdr && s.wideColour && srcWide ? 'p3' : 'srgb';
    const flattenHex = s.background.mode === 'color' ? s.background.color : '#ffffff';

    let lin: VImage;
    if (isFloatHdr) {
      lin = img.hasAlpha() ? T(img.extractBand(0, { n: 3 })) : img;
    } else {
      let enc = img;
      if (icc) {
        enc = T(enc.iccTransform(colour, { embedded: true, intent: 'relative', black_point_compensation: true, depth: 16 }));
      } else if (input.nclx && input.nclx.primaries === 12) {
        enc = T(enc.iccTransform(colour, { input_profile: 'p3', intent: 'relative', black_point_compensation: true, depth: 16 }));
      } else if (colour === 'p3') {
        enc = T(enc.iccTransform('p3', { input_profile: 'srgb', depth: 16 }));
      }
      const sixteen = enc.format === 'ushort';
      enc = T(enc.colourspace(sixteen ? 'rgb16' : 'srgb')); // grey → RGB etc.
      if (enc.hasAlpha()) {
        const bg = hexToLinear(flattenHex, colour).map((v) => (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055));
        enc = T(enc.flatten({ background: bg.map((v) => v * (sixteen ? 65535 : 255)) }));
      }
      // P3 shares sRGB's transfer curve, so this linearisation is exact in either space.
      lin = T(T(enc.copy({ interpretation: sixteen ? 'rgb16' : 'srgb' })).colourspace('scrgb'));
    }

    // 4. Geometry.
    const L = computeLayout(lin.width, lin.height, s);
    const exact = (im: VImage, w: number, h: number): VImage => {
      if (im.width === w && im.height === h) return im;
      // libvips rounds output sizes; fix a possible ±1 px drift without resampling again.
      const c = T(im.crop(0, 0, Math.min(w, im.width), Math.min(h, im.height)));
      return c.width === w && c.height === h ? c : T(c.embed(0, 0, w, h, { extend: 'copy' }));
    };
    const crop = (im: VImage, r: Rect) => (r.x === 0 && r.y === 0 && r.w === im.width && r.h === im.height ? im : T(im.crop(r.x, r.y, r.w, r.h)));
    const scale = (im: VImage, w: number, h: number, kernel: string) =>
      im.width === w && im.height === h ? im : exact(T(im.resize(w / im.width, { vscale: h / im.height, kernel })), w, h);

    const content = scale(crop(lin, L.src), L.dst.w, L.dst.h, s.resampler);
    let canvas: VImage;
    if (L.dst.w === L.outW && L.dst.h === L.outH) canvas = content;
    else if (s.background.mode === 'blur') {
      const k = 12; // blur at 1/12 scale: cheap and smooth
      const bw = Math.max(2, Math.round(L.outW / k));
      const bh = Math.max(2, Math.round(L.outH / k));
      const cover = Math.max(bw / lin.width, bh / lin.height);
      const small = T(lin.resize(cover, { kernel: 'linear' }));
      const sx = Math.max(0, Math.floor((small.width - bw) / 2));
      const sy = Math.max(0, Math.floor((small.height - bh) / 2));
      const piece = exact(T(small.crop(sx, sy, Math.min(bw, small.width - sx), Math.min(bh, small.height - sy))), bw, bh);
      const blurred = T(T(piece.gaussblur(2.5)).linear([0.8, 0.8, 0.8], [0, 0, 0]));
      const bg = exact(T(blurred.resize(L.outW / bw, { vscale: L.outH / bh, kernel: 'cubic' })), L.outW, L.outH);
      canvas = T(bg.insert(content, L.dst.x, L.dst.y));
    } else {
      canvas = T(content.embed(L.dst.x, L.dst.y, L.outW, L.outH, { extend: 'background', background: hexToLinear(s.background.color, colour) }));
    }

    // 5. Gain map follows the same geometry (in its own, smaller, grid).
    let gainOut: VImage | undefined;
    if (gain) {
      const fx = gain.width / lin.width;
      const fy = gain.height / lin.height;
      const gw = Math.max(1, Math.round(L.outW * fx));
      const gh = Math.max(1, Math.round(L.outH * fy));
      const gx0 = Math.min(gain.width - 1, Math.round(L.src.x * fx));
      const gy0 = Math.min(gain.height - 1, Math.round(L.src.y * fy));
      const gsrc: Rect = {
        x: gx0,
        y: gy0,
        w: Math.max(1, Math.min(gain.width - gx0, Math.round(L.src.w * fx))),
        h: Math.max(1, Math.min(gain.height - gy0, Math.round(L.src.h * fy))),
      };
      const gdw = Math.max(1, Math.min(gw, Math.round(L.dst.w * fx)));
      const gdh = Math.max(1, Math.min(gh, Math.round(L.dst.h * fy)));
      let g = scale(crop(gain, gsrc), gdw, gdh, 'lanczos3');
      if (gdw !== gw || gdh !== gh) {
        const gx = Math.min(gw - gdw, Math.round(L.dst.x * fx));
        const gy = Math.min(gh - gdh, Math.round(L.dst.y * fy));
        g = T(g.embed(gx, gy, gw, gh, { extend: 'background', background: neutralGain(loaded, g.bands) }));
      }
      gainOut = T(g.cast('uchar'));
    }

    // 6. Back to 8-bit, tag colour, attach the gain map.
    const hdrOut = s.hdr && (!!gainOut || isFloatHdr);
    let final: VImage;
    if (isFloatHdr && hdrOut) final = canvas; // uhdrsave computes base + gain map from scRGB
    else if (isFloatHdr) {
      // HDR source, SDR wanted: let libultrahdr tone-map, then keep only its SDR base rendition.
      const tmp = canvas.uhdrsaveBuffer({ Q: 100, subsample_mode: 'off' });
      allowLoadersFor(vips, 'jpeg'); // our own output, not user input
      final = T(T(vips.Image.newFromBuffer(tmp, '', { fail_on: 'error' })).copy());
      warnings.push('HDR source tone-mapped to SDR.');
    } else {
      final = T(T(canvas.colourspace('srgb')).copy());
      if (colour === 'p3') final.setBlob('icc-profile-data', p3Icc(vips));
      if (gainOut) {
        copyGainmapMetadata(loaded, final);
        final.setImage('gainmap', gainOut);
      }
    }

    // 7. Encode (MozJPEG). Only the ICC profile (P3) and the gain map survive — no EXIF/GPS.
    let quality = Math.round(Math.min(100, Math.max(50, s.quality)));
    // ForeignKeep flags: only the ICC profile (when P3) and, for Ultra HDR, the gain map.
    const keepParts = [...(colour === 'p3' ? ['icc'] : []), ...(hdrOut ? ['gainmap'] : [])];
    const keep = keepParts.length ? keepParts.join('|') : 'none';
    let jpeg: Uint8Array;
    for (;;) {
      const opts = {
        Q: quality,
        interlace: true,
        optimize_coding: true,
        optimize_scans: true,
        trellis_quant: true,
        overshoot_deringing: true,
        quant_table: 3,
        subsample_mode: s.chroma444 ? 'off' : 'on',
        keep,
      } as const;
      jpeg = hdrOut ? withUltraHdrXmp(vips, final.uhdrsaveBuffer(opts), T) : final.jpegsaveBuffer(opts);
      if (jpeg.byteLength <= INSTAGRAM.maxOutputBytes || quality <= 60) break;
      quality -= 3;
    }
    if (quality !== Math.round(s.quality)) warnings.push(`Quality lowered to ${quality} to stay under Instagram's 8 MB limit.`);
    if (L.dst.w > L.src.w * 1.01) warnings.push(`Upscaled ×${(L.dst.w / L.src.w).toFixed(2)} — the original is smaller than the target.`);
    if (s.hdr && !hdrOut && (loader.startsWith('uhdrload') || extGain)) warnings.push('HDR gain map dropped.');

    return {
      jpeg: jpeg.slice(),
      width: L.outW,
      height: L.outH,
      quality,
      srcW: lin.width,
      srcH: lin.height,
      cropped: L.cropped,
      padded: L.padded,
      hdr: hdrOut,
      colour,
      warnings,
    };
  } finally {
    for (const t of trash.reverse()) if (!t.isDeleted()) t.delete();
    vips.operationBlock('VipsForeignLoad', true);
  }
}
