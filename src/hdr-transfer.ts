/**
 * HDR sources → linear light, and our own SDR base + gain map for them.
 *
 * Decoding: PQ (SMPTE ST 2084) and HLG (ARIB STD-B67 / BT.2100) code values, or linear float
 * (HDR JPEG XL), become linear RGB in the *output* primaries (Display P3 or sRGB), scaled so that
 * HDR reference white (203 cd/m², ITU-R BT.2408) = 1.0.
 *
 * CICP codes (ITU-T H.273): transfer 16 = PQ, 18 = HLG, 8 = linear; primaries 1 = BT.709/sRGB,
 * 9 = BT.2020, 12 = Display P3 (D65), 11 = DCI-P3 (treated as P3 D65).
 */
import type VipsNS from 'wasm-vips';

type Vips = typeof VipsNS;
type VImage = VipsNS.Image;
type Track = (i: VImage) => VImage;

export const REF_WHITE_NITS = 203;
export const isHdrTransfer = (t: number | undefined) => t === 16 || t === 18;
export const isWidePrimaries = (p: number | undefined) => p === 9 || p === 11 || p === 12;

/** PQ EOTF: signal 0…1 → absolute luminance in cd/m². */
export function pqToNits(e: number): number {
  const m1 = 2610 / 16384, m2 = (2523 / 4096) * 128;
  const c1 = 3424 / 4096, c2 = (2413 / 4096) * 32, c3 = (2392 / 4096) * 32;
  const p = Math.max(e, 0) ** (1 / m2);
  return 10000 * (Math.max(p - c1, 0) / (c2 - c3 * p)) ** (1 / m1);
}

/** HLG inverse OETF: signal 0…1 → scene-linear 0…1. */
export function hlgToScene(e: number): number {
  const a = 0.17883277, b = 1 - 4 * a, c = 0.5 - a * Math.log(4 * a);
  return e <= 0.5 ? (e * e) / 3 : (Math.exp((e - c) / a) + b) / 12;
}

type M3 = number[][];
const I3: M3 = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
// Linear RGB (D65) → linear BT.709.
const TO_709: Record<number, M3> = {
  1: I3,
  9: [
    [1.660491, -0.587641, -0.07285],
    [-0.124551, 1.1329, -0.008349],
    [-0.018151, -0.100579, 1.11873],
  ],
  12: [
    [1.22494, -0.22494, 0],
    [-0.042057, 1.042057, 0],
    [-0.019638, -0.078636, 1.098274],
  ],
};
TO_709[11] = TO_709[12];
const P3_FROM_709: M3 = [
  [0.822462, 0.177538, 0],
  [0.033194, 0.966806, 0],
  [0.017083, 0.072397, 0.91052],
];
const mul = (a: M3, b: M3): M3 => a.map((r) => [0, 1, 2].map((j) => r[0] * b[0][j] + r[1] * b[1][j] + r[2] * b[2][j]));
function inv3(m: M3): M3 {
  const [[a, b, c], [d, e, f], [g, h, i]] = m;
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  return [
    [A / det, -(b * i - c * h) / det, (b * f - c * e) / det],
    [B / det, (a * i - c * g) / det, -(a * f - c * d) / det],
    [C / det, -(a * h - b * g) / det, (a * e - b * d) / det],
  ];
}
/** Linear BT.709 RGB → linear RGB in the given CICP primaries (for colours we composite in source space). */
export function linear709To(rgb: number[], primaries: number): number[] {
  const m = inv3(TO_709[primaries] ?? I3);
  return m.map((r) => r[0] * rgb[0] + r[1] * rgb[1] + r[2] * rgb[2]);
}
// Luminance weights per primaries (for the HLG OOTF).
const LUMA: Record<number, number[]> = { 1: [0.2126, 0.7152, 0.0722], 9: [0.2627, 0.678, 0.0593], 11: [0.229, 0.6917, 0.0793], 12: [0.229, 0.6917, 0.0793] };

/**
 * PQ/HLG code values (8/16-bit) or linear float → linear RGB in `target` primaries, 1.0 = SDR white.
 * Alpha, if any, is returned separately as 0…1 float. HLG uses the BT.2100 OOTF for a 1000 cd/m²
 * display (system gamma 1.2).
 */
export function hdrToLinear(
  vips: Vips,
  img: VImage,
  transfer: number,
  primaries: number,
  target: 'srgb' | 'p3',
  T: Track,
): { rgb: VImage; alpha?: VImage } {
  const hasAlpha = img.bands === 2 || img.bands > 3;
  const colourBands = img.bands >= 3 ? 3 : 1;
  let rgb = T(img.extractBand(0, { n: colourBands }));
  if (colourBands === 1) rgb = T(rgb.bandjoin([rgb, rgb]));
  const alphaMax = img.format === 'ushort' ? 65535 : img.format === 'uchar' ? 255 : 1;
  const alpha = hasAlpha ? T(T(img.extractBand(img.bands - 1)).linear(1 / alphaMax, 0)) : undefined;

  let lin: VImage;
  if (isHdrTransfer(transfer)) {
    const deep = rgb.format === 'ushort';
    if (!deep && rgb.format !== 'uchar') throw new Error('Unsupported PQ/HLG sample format.');
    const n = deep ? 65536 : 256;
    const lut = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const e = i / (n - 1);
      lut[i] = transfer === 16 ? pqToNits(e) / REF_WHITE_NITS : hlgToScene(e);
    }
    const lutImg = T(vips.Image.newFromMemory(lut, n, 1, 1, vips.BandFormat.float));
    lin = T(T(rgb.copy({ interpretation: 'multiband' })).maplut(lutImg));
    if (transfer === 18) {
      const ys = T(T(lin.recomb(T(vips.Image.newMatrix(3, 1, LUMA[primaries] ?? LUMA[9])))).linear(1, 1e-12));
      lin = T(T(lin.multiply(T(ys.pow([0.2])))).linear(1000 / REF_WHITE_NITS, 0)); // Ys^(γ−1), γ = 1.2
    }
  } else {
    lin = T(rgb.cast('float')); // linear float (scRGB-style) already
  }
  let m = TO_709[primaries] ?? I3;
  if (target === 'p3') m = mul(P3_FROM_709, m);
  const isIdentity = m.every((r, i) => r.every((v, j) => Math.abs(v - (i === j ? 1 : 0)) < 1e-6));
  if (!isIdentity) lin = T(lin.recomb(T(vips.Image.newMatrix(3, 3, m.flat()))));
  return { rgb: T(T(lin.cast('float')).copy({ interpretation: 'scrgb' })), alpha };
}

// ---------------------------------------------------------------------------
// SDR base + gain map (we do this ourselves rather than letting libultrahdr tone-map: its
// one-pass mode assumes 10 000-nit content, which gives a dark SDR base and a weak HDR boost).

export const GAIN_OFFSET = 1 / 64;
const KNEE = 0.8; // below this (80 % of SDR white) the SDR base is the HDR image, untouched

/**
 * Highlight roll-off applied to max(R,G,B), hue preserving:
 *   x ≤ k: y = x;  x > k: y = k + (1−k)·s·t / (1 + (s−1)·t),  t = (x−k)/(P−k) ∈ [0,1], s = (P−k)/(1−k)
 * Continuous with slope 1 at the knee, y(P) = 1. P = the image's peak (99.9th percentile).
 */
export function rolloff(x: number, peak: number): number {
  if (x <= KNEE) return x;
  const s = (peak - KNEE) / (1 - KNEE);
  const t = Math.min(1, (x - KNEE) / (peak - KNEE));
  return KNEE + ((1 - KNEE) * s * t) / (1 + (s - 1) * t);
}

export type SdrAndGain = {
  /** linear RGB 0…1 in the output primaries (interpretation scrgb) */
  sdr: VImage;
  /** 8-bit single-channel recovery map at half resolution, or undefined if the image isn't HDR */
  gain?: VImage;
  maxBoost: number;
  peak: number;
};

export function sdrAndGain(img: VImage, T: Track, maxPeak = 16): SdrAndGain {
  const c = T(img.maxpair([0, 0, 0])); // out-of-gamut negatives → 0
  const m = T(T(T(c.extractBand(0)).maxpair(T(c.extractBand(1)))).maxpair(T(c.extractBand(2))));
  // 99.9th percentile of maxRGB, in 1/1000 steps up to 65.5× SDR white.
  const p999 = T(T(m.linear(1000, 0)).cast('ushort')).percent(99.9) / 1000;
  const peak = Math.min(maxPeak, Math.max(1, p999));
  if (peak <= 1.05) {
    return { sdr: T(T(c.minpair([1, 1, 1])).copy({ interpretation: 'scrgb' })), maxBoost: 1, peak };
  }
  const k = KNEE;
  const s = (peak - k) / (1 - k);
  const t = T(T(T(m.linear(1 / (peak - k), -k / (peak - k))).maxpair([0])).minpair([1]));
  const hi = T(T(T(t.linear(s, 0)).divide(T(t.linear(s - 1, 1)))).linear(1 - k, k));
  const y = T(T(m.more([k])).ifthenelse(hi, m));
  const ratio = T(y.divide(T(m.maxpair([1e-6]))));
  const sdr = T(T(T(T(c.multiply(ratio)).minpair([1, 1, 1])).cast('float')).copy({ interpretation: 'scrgb' }));
  const o = GAIN_OFFSET;
  const maxBoost = (peak + o) / (1 + o);
  const G = T(T(T(m.linear(1, o)).divide(T(y.linear(1, o)))).minpair([maxBoost]));
  const r = T(T(T(T(G.log()).linear(255 / Math.log(maxBoost), 0)).maxpair([0])).minpair([255]));
  const half = T(r.resize(0.5, { kernel: 'linear' }));
  const gain = T(T(T(half.linear(1, 0.5)).cast('uchar')).copy({ interpretation: 'b-w' }));
  return { sdr, gain, maxBoost, peak };
}

/** Gain-map metadata for a map made by sdrAndGain. */
export function setGainMetadata(img: VImage, maxBoost: number, scale: number, offset = GAIN_OFFSET): void {
  img.setArrayDouble('gainmap-max-content-boost', [maxBoost, maxBoost, maxBoost]);
  img.setArrayDouble('gainmap-min-content-boost', [1, 1, 1]);
  img.setArrayDouble('gainmap-gamma', [1, 1, 1]);
  img.setArrayDouble('gainmap-offset-sdr', [offset, offset, offset]);
  img.setArrayDouble('gainmap-offset-hdr', [offset, offset, offset]);
  img.setDouble('gainmap-hdr-capacity-min', 1);
  img.setDouble('gainmap-hdr-capacity-max', maxBoost);
  img.setInt('gainmap-use-base-cg', 1);
  img.setInt('gainmap-scale-factor', scale);
}
