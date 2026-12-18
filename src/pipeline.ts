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
import { hdrToLinear, isHdrTransfer, isWidePrimaries, linear709To, sdrAndGain, setGainMetadata } from './hdr-transfer';
import { adobeRgbIcc, isWideProfile } from './icc';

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
  icc?: Uint8Array;
  cicp?: { primaries: number; transfer: number };
  appleGain?: { data: Uint8Array; width: number; height: number; headroom: number };
};

export interface PipelineInput {
  bytes: Uint8Array;
  kind: Kind;
  settings: ProcessSettings;
  /** Decoders for formats this libvips build can't read: HEIC (HEVC) and BMP. Return RGBA (8/16-bit). */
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

/**
 * 10/12-bit AVIF/HEIF through libvips comes back MSB-aligned in 16 bit (10-bit white = 65472,
 * not 65535): rescale to full range so white is white and PQ/HLG code values are exact.
 */
export function fullRange16(img: VImage, T: (i: VImage) => VImage): VImage {
  if (img.format !== 'ushort') return img;
  const loader = img.getTypeof('vips-loader') ? img.getString('vips-loader') : '';
  if (!loader.startsWith('heifload')) return img; // other loaders already return full-range 16 bit
  const field = img.getTypeof('bits-per-sample') ? 'bits-per-sample' : img.getTypeof('heif-bitdepth') ? 'heif-bitdepth' : '';
  const bits = field ? img.getInt(field) : 16;
  if (bits <= 8 || bits >= 16) return img;
  const k = 65535 / (((1 << bits) - 1) << (16 - bits));
  return T(T(T(img.linear(k, 0.5)).cast('ushort')).copy({ interpretation: img.interpretation }));
}

function hexToLinear(hex: string, space: 'srgb' | 'p3'): number[] {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex) ?? [, 'ff', 'ff', 'ff'];
  const lin = [m[1], m[2], m[3]].map((x) => srgbToLinear(parseInt(x!, 16) / 255));
  return space === 'p3' ? linearSrgbToP3(lin) : lin;
}

/** EXIF says "Adobe RGB" (InteroperabilityIndex R03 and ColorSpace = Uncalibrated). */
function isAdobeRgbExif(img: VImage): boolean {
  const get = (n: string) => (img.getTypeof(n) ? img.getString(n) : '');
  return get('exif-ifd4-InteroperabilityIndex').startsWith('R03') && /^(65535|2)\b/.test(get('exif-ifd2-ColorSpace') || '65535');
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

/**
 * Metadata field types, by GType. wasm-vips' getArrayDouble() on a field that is missing or not a
 * double array doesn't throw: it returns whatever is in uninitialised memory (usually plausible,
 * sometimes not). So every gain-map field is read by its actual type.
 */
let metaTypes: { arrayDouble: number; double: number; int: number } | undefined;
function metaType(img: VImage, name: string): 'arrayDouble' | 'double' | 'int' | undefined {
  if (!metaTypes) {
    const t = img.copy();
    try {
      t.setArrayDouble('crispost-probe-a', [1, 2]);
      t.setDouble('crispost-probe-d', 1);
      t.setInt('crispost-probe-i', 1);
      metaTypes = { arrayDouble: t.getTypeof('crispost-probe-a'), double: t.getTypeof('crispost-probe-d'), int: t.getTypeof('crispost-probe-i') };
    } finally {
      t.delete();
    }
  }
  const g = img.getTypeof(name);
  if (!g) return undefined;
  return g === metaTypes.arrayDouble ? 'arrayDouble' : g === metaTypes.double ? 'double' : g === metaTypes.int ? 'int' : undefined;
}

/** A numeric metadata field as numbers (an array field, or one double / int), or undefined. */
export function metaNumbers(img: VImage, name: string): number[] | undefined {
  switch (metaType(img, name)) {
    case 'arrayDouble':
      return Array.from(img.getArrayDouble(name));
    case 'double':
      return [img.getDouble(name)];
    case 'int':
      return [img.getInt(name)];
    default:
      return undefined;
  }
}

/** Gain-map value that leaves pixels of linear luminance `y` unchanged (HDR = SDR) — used for padding. */
function neutralGain(img: VImage, bands: number, y = 0.5): number[] {
  const arr = (name: string, def: number): number[] => {
    const v = metaNumbers(img, name);
    return v && v.length && v.every(Number.isFinite) ? v : [def];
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
    const gain = Math.log2((y + k(oH)) / (y + k(oS))); // exactly 0 when the offsets match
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
    const t = metaType(from, name);
    // Same type as the source: libvips' saver reads arrays, doubles and ints differently.
    if (t === 'arrayDouble') to.setArrayDouble(name, Array.from(from.getArrayDouble(name)));
    else if (t === 'double') to.setDouble(name, from.getDouble(name));
    else if (t === 'int') to.setInt(name, from.getInt(name));
    // anything else: libvips uses its default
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
  const arr = (n: string) => metaNumbers(im, n) ?? [NaN]; // NaN → addUltraHdrXmp refuses (never a bogus XMP)
  const num = (n: string) => metaNumbers(im, n)?.[0] ?? NaN;
  return addUltraHdrXmp(jpeg, {
    minContentBoost: arr('gainmap-min-content-boost'),
    maxContentBoost: arr('gainmap-max-content-boost'),
    gamma: arr('gainmap-gamma'),
    offsetSdr: arr('gainmap-offset-sdr'),
    offsetHdr: arr('gainmap-offset-hdr'),
    hdrCapacityMin: num('gainmap-hdr-capacity-min'),
    hdrCapacityMax: num('gainmap-hdr-capacity-max'),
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

/**
 * Anti-ringing: clamp the resampled image to the local min/max of the source around each output
 * pixel (±1 output pixel). Lanczos' negative lobes are what make it sharp, but in linear light the
 * undershoot next to a bright edge clips to black, per channel — dark outlines and colour fringes.
 * The clamp removes only overshoot beyond the neighbourhood's own range; detail inside it stays.
 * The min/max envelopes are built with exact 2×2 min/max pooling, so a 48 MP photo costs ~2 s.
 */
function clampRinging(src: VImage, out: VImage, T: (i: VImage) => VImage): VImage {
  const env = (which: 'min' | 'max') => {
    let x = src;
    let sx = out.width / src.width;
    let sy = out.height / src.height;
    while (1 / sx >= 4 && 1 / sy >= 4 && x.width >= 4 && x.height >= 4) {
      const i = which === 'max' ? 1 : 0;
      x = T(T(T(x.rank(2, 1, i)).rank(1, 2, i)).subsample(2, 2));
      sx = out.width / x.width;
      sy = out.height / x.height;
    }
    const nx = 2 * Math.ceil(1 / Math.min(1, sx)) + 3;
    const ny = 2 * Math.ceil(1 / Math.min(1, sy)) + 3;
    let e = T(T(x.rank(nx, 1, which === 'max' ? nx - 1 : 0)).rank(1, ny, which === 'max' ? ny - 1 : 0));
    e = T(e.resize(sx, { vscale: sy, kernel: 'nearest' }));
    if (e.width !== out.width || e.height !== out.height) {
      const c = T(e.crop(0, 0, Math.min(e.width, out.width), Math.min(e.height, out.height)));
      e = c.width === out.width && c.height === out.height ? c : T(c.embed(0, 0, out.width, out.height, { extend: 'copy' }));
    }
    return e;
  };
  if (out.width === src.width && out.height === src.height) return out;
  return T(T(out.maxpair(env('min'))).minpair(env('max')));
}

/** Output sharpening for screens: small radius, gentle amount, halo capped at ~6 % of full scale. */
const SHARPEN = { sigma: 0.6, amount: 0.7, limit: 0.06, gamma: 2.2 } as const;
const LUMA = [0.2126, 0.7152, 0.0722];
const NO_CEILING = 1e6; // HDR linear values go well above 1.0; only negatives are clamped

/**
 * Unsharp mask on luminance only (no colour fringes), applied in a gamma-encoded space so the halo is
 * perceptually even on dark and bright sides. The detail term is capped, so hard edges get a thin,
 * bounded halo while fine texture gets the full boost. Works on HDR (values above 1.0) unchanged.
 */
function sharpenForScreen(lin: VImage, T: (i: VImage) => VImage): VImage {
  const enc = T(T(lin.clamp({ min: 0, max: NO_CEILING })).pow(1 / SHARPEN.gamma));
  const y = T(T(enc.linear(LUMA.map((k) => k * LUMA.length), 0)).bandmean()); // weighted sum of R, G, B
  const detail = T(y.subtract(T(y.gaussblur(SHARPEN.sigma, { precision: 'float' }))));
  const boost = T(T(detail.linear(SHARPEN.amount, 0)).clamp({ min: -SHARPEN.limit, max: SHARPEN.limit }));
  const out = T(T(T(enc.add(boost)).clamp({ min: 0, max: NO_CEILING })).pow(SHARPEN.gamma));
  return T(out.copy({ interpretation: 'scrgb' }));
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
    let cicp: { primaries: number; transfer: number } | undefined;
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
      if (d.icc) img.setBlob('icc-profile-data', d.icc); // the primary item's own profile (e.g. iPhone Display P3)
      cicp = d.cicp;
      if (d.appleGain) {
        extGain = appleGainImage(vips, img, d.appleGain, T);
        if (!extGain) warnings.push('The HDR gain map did not match the photo; saved as SDR.');
      }
    } else {
      allowLoadersFor(vips, input.kind);
      img = T(vips.Image.newFromBuffer(input.bytes, '', { fail_on: 'error' }));
      img = fullRange16(img, T);
      // CICP as the decoder reports it for the image itself (AVIF nclx, JPEG XL colour encoding, PNG cICP).
      if (img.getTypeof('cicp-transfer-characteristics') && img.getTypeof('cicp-colour-primaries')) {
        cicp = { primaries: img.getInt('cicp-colour-primaries'), transfer: img.getInt('cicp-transfer-characteristics') };
      }
      // We do the colour conversion ourselves; stale CICP tags would make libvips' savers treat the
      // (already converted) output as PQ/HLG again.
      if (img.getTypeof('cicp-transfer-characteristics')) {
        img = T(img.copy());
        for (const f of ['cicp-colour-primaries', 'cicp-transfer-characteristics', 'cicp-matrix-coefficients', 'cicp-full-range-flag']) img.remove(f);
      }
    }
    assertPixels(img.width, img.height); // second, authoritative pixel-bomb check before any decoding
    const loaded = img; // keeps the gain-map metadata fields, which later ops don't propagate
    if (img.getTypeof('n-pages') && img.getInt('n-pages') > 1) {
      warnings.push('Animated image: only the first frame is used.');
    }

    const loader = img.getTypeof('vips-loader') ? img.getString('vips-loader') : '';
    let gain: VImage | undefined = s.hdr && !s.preview ? extGain : undefined;
    if (loader.startsWith('uhdrload') && s.hdr && !s.preview) {
      try {
        gain = T(img.gainmap!);
      } catch {
        warnings.push('The HDR gain map could not be read; saved as SDR.');
      }
    }

    // 2. Orientation (EXIF) — the gain map must turn with the photo.
    const orient = img.getTypeof('orientation') ? img.getInt('orientation') : 1;
    img = T(img.autorot());
    if (gain && orient > 1) {
      const g = T(gain.copy());
      g.setInt('orientation', orient);
      gain = T(g.autorot());
    }

    const fullW = img.width;
    const fullH = img.height;
    if (s.preview) {
      // Editor preview: shrink first, so a 48 MP photo costs no more than a small one from here on.
      const f = s.preview / Math.max(fullW, fullH);
      if (f < 1) img = T(img.resize(f, { kernel: 'linear' }));
    }

    // 3. Colour management → linear-light float in the output primaries (P3 or sRGB).
    //    HDR sources (PQ/HLG code values, or linear float) keep values above 1.0 = SDR white.
    const isHdrSrc = (cicp !== undefined && isHdrTransfer(cicp.transfer)) || img.interpretation === 'scrgb';
    let icc = !isHdrSrc && img.getTypeof('icc-profile-data') ? img.getBlob('icc-profile-data') : undefined;
    if (!icc && !isHdrSrc && !cicp && isAdobeRgbExif(img)) {
      // Camera JPEG in "Adobe RGB" mode: says so in EXIF (R03) but embeds no profile.
      icc = adobeRgbIcc();
      img = T(img.copy());
      img.setBlob('icc-profile-data', icc);
    }
    const srcWide = isHdrSrc ? isWidePrimaries(cicp?.primaries) : icc ? isWideProfile(icc) : isWidePrimaries(cicp?.primaries);
    const colour: 'srgb' | 'p3' = s.wideColour && srcWide ? 'p3' : 'srgb';
    const flattenHex = s.background.mode === 'color' ? s.background.color : '#ffffff';
    const bgLin = hexToLinear(flattenHex, colour);

    let lin: VImage;
    if (isHdrSrc) {
      const transfer = cicp && isHdrTransfer(cicp.transfer) ? cicp.transfer : 8;
      const r = hdrToLinear(vips, img, transfer, cicp?.primaries ?? 1, colour, T);
      lin = r.rgb;
      if (r.alpha) {
        // composite in linear light: rgb·a + bg·(1−a)
        lin = T(T(T(lin.multiply(r.alpha)).add(T(r.alpha.linear(bgLin.map((v) => -v), bgLin)))).copy({ interpretation: 'scrgb' }));
      }
    } else {
      let enc = img;
      if (icc) {
        enc = T(enc.iccTransform(colour, { embedded: true, intent: 'relative', black_point_compensation: true, depth: 16 }));
      }
      const sixteen = enc.format === 'ushort';
      enc = T(enc.colourspace(sixteen ? 'rgb16' : 'srgb')); // grey → RGB etc.
      if (enc.hasAlpha()) {
        // The blend happens in the source's own primaries: express the background colour there.
        const bgSrc = icc || !cicp ? bgLin : linear709To(hexToLinear(flattenHex, 'srgb'), cicp.primaries);
        const bg = bgSrc.map((v) => Math.min(1, Math.max(0, v))).map((v) => (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055));
        enc = T(enc.flatten({ background: bg.map((v) => v * (sixteen ? 65535 : 255)) }));
      }
      // P3 shares sRGB's transfer curve, so this linearisation is exact in either space.
      lin = T(T(enc.copy({ interpretation: sixteen ? 'rgb16' : 'srgb' })).colourspace('scrgb'));
      if (!icc && cicp && isWidePrimaries(cicp.primaries)) {
        // SDR with CICP primaries only (e.g. AVIF tagged P3 / BT.2020 via nclx): matrix to the output primaries.
        lin = hdrToLinear(vips, lin, 8, cicp.primaries, colour, T).rgb;
      } else if (!icc && colour === 'p3') {
        lin = hdrToLinear(vips, lin, 8, 1, 'p3', T).rgb;
      }
    }

    // 4. Geometry.
    const whole = { x: 0, y: 0, w: lin.width, h: lin.height };
    const L = s.preview
      ? { outW: lin.width, outH: lin.height, src: whole, dst: whole, cropped: false, padded: false }
      : computeLayout(lin.width, lin.height, s);
    const exact = (im: VImage, w: number, h: number): VImage => {
      if (im.width === w && im.height === h) return im;
      // libvips rounds output sizes; fix a possible ±1 px drift without resampling again.
      const c = T(im.crop(0, 0, Math.min(w, im.width), Math.min(h, im.height)));
      return c.width === w && c.height === h ? c : T(c.embed(0, 0, w, h, { extend: 'copy' }));
    };
    const crop = (im: VImage, r: Rect) => (r.x === 0 && r.y === 0 && r.w === im.width && r.h === im.height ? im : T(im.crop(r.x, r.y, r.w, r.h)));
    const scale = (im: VImage, w: number, h: number, kernel: string) =>
      im.width === w && im.height === h ? im : exact(T(im.resize(w / im.width, { vscale: h / im.height, kernel, gap: 0 })), w, h); // gap 0: no box pre-shrink, the kernel sees every pixel

    const srcRegion = crop(lin, L.src);
    const resized = clampRinging(srcRegion, scale(srcRegion, L.dst.w, L.dst.h, s.resampler), T);
    const content = s.sharpen && !s.preview ? sharpenForScreen(resized, T) : resized;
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
    const padRgb = s.background.mode === 'color' ? hexToLinear(s.background.color, colour) : undefined;
    const padY = padRgb ? 0.2126 * padRgb[0] + 0.7152 * padRgb[1] + 0.0722 * padRgb[2] : undefined;
    let gainOut: VImage | undefined;
    if (gain) {
      const fx = gain.width / lin.width;
      const fy = gain.height / lin.height;
      // Gain-map density in the output (gain px per output px): keep all the detail the source
      // map has for the cropped region, up to half resolution (the usual Ultra HDR maximum).
      const dx = Math.min(0.5, Math.max(fx, (fx * L.src.w) / L.dst.w));
      const dy = Math.min(0.5, Math.max(fy, (fy * L.src.h) / L.dst.h));
      const gw = Math.max(1, Math.round(L.outW * dx));
      const gh = Math.max(1, Math.round(L.outH * dy));
      const gx0 = Math.min(gain.width - 1, Math.round(L.src.x * fx));
      const gy0 = Math.min(gain.height - 1, Math.round(L.src.y * fy));
      const gsrc: Rect = {
        x: gx0,
        y: gy0,
        w: Math.max(1, Math.min(gain.width - gx0, Math.round(L.src.w * fx))),
        h: Math.max(1, Math.min(gain.height - gy0, Math.round(L.src.h * fy))),
      };
      const gdw = Math.max(1, Math.min(gw, Math.round(L.dst.w * dx)));
      const gdh = Math.max(1, Math.min(gh, Math.round(L.dst.h * dy)));
      let g = scale(crop(gain, gsrc), gdw, gdh, 'linear'); // triangle filter: no ringing in the gain
      if (gdw !== gw || gdh !== gh) {
        const gx = Math.min(gw - gdw, Math.round(L.dst.x * dx));
        const gy = Math.min(gh - gdh, Math.round(L.dst.y * dy));
        g = T(g.embed(gx, gy, gw, gh, { extend: 'background', background: neutralGain(loaded, g.bands, padY) }));
      }
      gainOut = T(g.cast('uchar'));
    }

    // 6. HDR sources: our own SDR base + gain map. Others: the canvas is the SDR image.
    let base = canvas;
    let ownGain: { maxBoost: number } | undefined;
    if (isHdrSrc) {
      const r = sdrAndGain(canvas, T);
      base = r.sdr;
      if (r.gain && s.hdr) {
        gainOut = r.gain;
        ownGain = { maxBoost: r.maxBoost };
      } else if (r.gain) {
        warnings.push('HDR source tone-mapped to SDR.');
      }
    }

    // Back to 8-bit, tag colour, attach the gain map.
    const hdrOut = s.hdr && !!gainOut;
    // Via 16 bit and round-to-nearest: libvips' direct float → 8-bit path is off by one code value
    // for ~16 % of pixels (its cast truncates).
    const final = T(T(T(T(base.colourspace('rgb16')).linear(1 / 257, 0.5)).cast('uchar')).copy({ interpretation: 'srgb' }));
    if (colour === 'p3') final.setBlob('icc-profile-data', p3Icc(vips));
    if (gainOut) {
      if (ownGain) setGainMetadata(final, ownGain.maxBoost, Math.max(1, Math.round(final.width / gainOut.width)));
      else copyGainmapMetadata(loaded, final);
      final.setImage('gainmap', gainOut);
    }

    // 7. Encode (MozJPEG). Only the ICC profile (P3) and the gain map survive — no EXIF/GPS.
    let quality = Math.round(Math.min(100, Math.max(50, s.quality)));
    // ForeignKeep flags: only the ICC profile (when P3) and, for Ultra HDR, the gain map.
    const keepParts = [...(colour === 'p3' ? ['icc'] : []), ...(hdrOut ? ['gainmap'] : [])];
    const keep = keepParts.length ? keepParts.join('|') : 'none';
    const encode = (q: number): Uint8Array => {
      const opts = {
        Q: q,
        interlace: true,
        optimize_coding: true,
        optimize_scans: true,
        trellis_quant: true,
        overshoot_deringing: true,
        quant_table: 3,
        subsample_mode: s.chroma444 ? 'off' : 'on',
        keep,
      } as const;
      return hdrOut ? withUltraHdrXmp(vips, final.uhdrsaveBuffer(opts), T) : final.jpegsaveBuffer(opts);
    };
    const fits = (j: Uint8Array) => j.byteLength <= INSTAGRAM.maxOutputBytes;
    let jpeg = encode(quality);
    if (!fits(jpeg)) {
      // Over 8 MB: binary-search the highest quality that fits (every step down costs detail,
      // even after Instagram's own re-encode), instead of stepping down blindly.
      let lo = 60, hi = quality - 1;
      let best: { q: number; j: Uint8Array } | undefined;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const j = encode(mid);
        if (fits(j)) {
          best = { q: mid, j };
          lo = mid + 1;
        } else hi = mid - 1;
      }
      if (best) {
        quality = best.q;
        jpeg = best.j;
      } else {
        quality = 60;
        jpeg = encode(60);
      }
    }
    if (quality !== Math.round(s.quality)) warnings.push(`Quality lowered to ${quality} to stay under Instagram's 8 MB limit.`);
    if (L.dst.w > L.src.w * 1.01) {
      const x = (L.dst.w / L.src.w).toFixed(2);
      warnings.push(s.frame && s.frame.zoom > 1 ? `Enlarged ×${x}: zoomed in past the photo's own resolution.` : `Upscaled ×${x} — the original is smaller than the target.`);
    }
    if (s.hdr && !hdrOut && (loader.startsWith('uhdrload') || extGain)) warnings.push('HDR gain map dropped.');

    return {
      jpeg: jpeg.slice(),
      width: L.outW,
      height: L.outH,
      quality,
      srcW: fullW,
      srcH: fullH,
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
