/**
 * PQ (SMPTE ST 2084) and HLG (ARIB STD-B67 / BT.2100) HDR → linear scRGB float, relative to
 * HDR reference white = 203 cd/m² (ITU-R BT.2408) = 1.0. The result goes down the same path as
 * other float-HDR sources: libultrahdr computes the SDR base + gain map (Ultra HDR).
 *
 * CICP codes (ITU-T H.273): transfer 16 = PQ, 18 = HLG; primaries 1 = BT.709/sRGB,
 * 9 = BT.2020, 12 = Display P3 (D65), 11 = DCI-P3 (treated as P3 D65).
 */
import type VipsNS from 'wasm-vips';

type Vips = typeof VipsNS;
type VImage = VipsNS.Image;

export const REF_WHITE_NITS = 203;
export const isHdrTransfer = (t: number | undefined) => t === 16 || t === 18;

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

// Linear RGB → linear BT.709/sRGB primaries (D65).
const TO_709: Record<number, number[][]> = {
  9: [
    [1.660491, -0.587641, -0.07285],
    [-0.124551, 1.1329, -0.008349],
    [-0.018151, -0.100579, 1.11873],
  ],
  12: [
    [1.224940, -0.224940, 0],
    [-0.042057, 1.042057, 0],
    [-0.019638, -0.078636, 1.098274],
  ],
};
TO_709[11] = TO_709[12];
// Luminance weights per primaries (for the HLG OOTF).
const LUMA: Record<number, number[]> = { 1: [0.2126, 0.7152, 0.0722], 9: [0.2627, 0.678, 0.0593], 12: [0.2290, 0.6917, 0.0793] };

/**
 * Convert an RGB(A) image holding PQ/HLG code values (8 or 16 bit, full range) to scRGB.
 * HLG uses the BT.2100 OOTF for a 1000 cd/m² display (system gamma 1.2).
 */
export function hdrToScRgb(vips: Vips, img: VImage, transfer: number, primaries: number, T: (i: VImage) => VImage): VImage {
  const rgb = img.bands > 3 ? T(img.extractBand(0, { n: 3 })) : img;
  const deep = rgb.format === 'ushort';
  const n = deep ? 65536 : 256;
  const lut = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const e = i / (n - 1);
    lut[i] = transfer === 16 ? pqToNits(e) / REF_WHITE_NITS : hlgToScene(e);
  }
  const lutImg = T(vips.Image.newFromMemory(lut, n, 1, 1, vips.BandFormat.float));
  const idx = T(rgb.copy({ interpretation: 'multiband' }));
  let lin = T(idx.maplut(lutImg));
  if (transfer === 18) {
    const w = LUMA[primaries] ?? LUMA[9];
    const ys = T(T(lin.recomb(T(vips.Image.newMatrix(3, 1, w)))).linear(1, 1e-12));
    const gain = T(ys.pow([0.2])); // Ys^(γ−1), γ = 1.2
    lin = T(T(lin.multiply(gain)).linear(1000 / REF_WHITE_NITS, 0));
  }
  const m = TO_709[primaries];
  if (m) lin = T(lin.recomb(T(vips.Image.newMatrix(3, 3, m.flat()))));
  return T(T(lin.cast('float')).copy({ interpretation: 'scrgb' }));
}
