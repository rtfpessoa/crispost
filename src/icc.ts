/**
 * Small ICC helpers:
 *  - gamut classification from a matrix profile's actual primaries (rXYZ/gXYZ/bXYZ), not its name;
 *  - an Adobe RGB (1998) profile for camera JPEGs that only say "Adobe RGB" in EXIF
 *    (InteroperabilityIndex "R03", ColorSpace = Uncalibrated) and embed no ICC profile.
 */

type XY = [number, number];

function tagTable(icc: Uint8Array): Map<string, { off: number; size: number }> {
  const m = new Map<string, { off: number; size: number }>();
  if (icc.length < 132) return m;
  const dv = new DataView(icc.buffer, icc.byteOffset, icc.byteLength);
  const n = dv.getUint32(128, false);
  if (n > 200 || 132 + n * 12 > icc.length) return m;
  for (let i = 0; i < n; i++) {
    const e = 132 + i * 12;
    const sig = String.fromCharCode(icc[e], icc[e + 1], icc[e + 2], icc[e + 3]);
    const off = dv.getUint32(e + 4, false);
    const size = dv.getUint32(e + 8, false);
    if (off + size <= icc.length) m.set(sig, { off, size });
  }
  return m;
}

function xyzTag(icc: Uint8Array, t: { off: number; size: number } | undefined): XY | undefined {
  if (!t || t.size < 20) return undefined;
  const dv = new DataView(icc.buffer, icc.byteOffset, icc.byteLength);
  if (String.fromCharCode(...icc.subarray(t.off, t.off + 4)) !== 'XYZ ') return undefined;
  const X = dv.getInt32(t.off + 8, false) / 65536;
  const Y = dv.getInt32(t.off + 12, false) / 65536;
  const Z = dv.getInt32(t.off + 16, false) / 65536;
  const s = X + Y + Z;
  return s > 0 ? [X / s, Y / s] : undefined;
}

const area = ([r, g, b]: XY[]) => Math.abs((g[0] - r[0]) * (b[1] - r[1]) - (b[0] - r[0]) * (g[1] - r[1])) / 2;
// sRGB primaries, chromatically adapted to D50 (as stored in ICC matrix profiles).
const SRGB_D50: XY[] = [
  [0.6485, 0.3309],
  [0.3212, 0.5978],
  [0.1559, 0.066],
];

/**
 * true  → wider than sRGB (Display P3, Adobe RGB, ProPhoto, Rec.2020…): keep as Display P3
 * false → sRGB-sized (or grey / unknown non-RGB)
 */
export function isWideProfile(icc: Uint8Array): boolean {
  if (icc.length < 132) return false;
  const space = String.fromCharCode(...icc.subarray(16, 20));
  if (space !== 'RGB ') return false;
  const t = tagTable(icc);
  const p = [xyzTag(icc, t.get('rXYZ')), xyzTag(icc, t.get('gXYZ')), xyzTag(icc, t.get('bXYZ'))];
  if (p.every((x): x is XY => !!x)) return area(p) > area(SRGB_D50) * 1.08;
  // LUT-based RGB profile: fall back to its name.
  let text = '';
  for (const c of icc) if (c >= 0x20 && c < 0x7f) text += String.fromCharCode(c);
  return !/sRGB|IEC ?61966/i.test(text);
}

// ---------------------------------------------------------------------------

let adobeCache: Uint8Array | undefined;

/** A minimal ICC v2 matrix/TRC profile equivalent to Adobe RGB (1998): D50-adapted primaries, γ = 563/256. */
export function adobeRgbIcc(): Uint8Array {
  if (adobeCache) return adobeCache;
  const s15 = (v: number) => Math.round(v * 65536);
  const xyz = (x: number, y: number, z: number) => {
    const b = new DataView(new ArrayBuffer(20));
    b.setUint32(0, 0x58595a20); // 'XYZ '
    b.setInt32(8, s15(x));
    b.setInt32(12, s15(y));
    b.setInt32(16, s15(z));
    return new Uint8Array(b.buffer);
  };
  const curv = () => {
    const b = new DataView(new ArrayBuffer(14));
    b.setUint32(0, 0x63757276); // 'curv'
    b.setUint32(8, 1);
    b.setUint16(12, 0x0233); // u8Fixed8 2.19921875
    return new Uint8Array(b.buffer);
  };
  const ascii = (s: string) => new TextEncoder().encode(s);
  const desc = (s: string) => {
    const str = ascii(s);
    const b = new Uint8Array(12 + str.length + 1 + 4 + 4 + 2 + 1 + 67);
    const dv = new DataView(b.buffer);
    dv.setUint32(0, 0x64657363); // 'desc'
    dv.setUint32(8, str.length + 1);
    b.set(str, 12);
    return b;
  };
  const text = (s: string) => {
    const str = ascii(s);
    const b = new Uint8Array(8 + str.length + 1);
    new DataView(b.buffer).setUint32(0, 0x74657874); // 'text'
    b.set(str, 8);
    return b;
  };
  const trc = curv();
  const tags: [string, Uint8Array][] = [
    ['desc', desc('Adobe RGB (1998) compatible')],
    ['cprt', text('No copyright, use freely')],
    ['wtpt', xyz(0.9642, 1.0, 0.8249)],
    ['rXYZ', xyz(0.60974, 0.31111, 0.01947)],
    ['gXYZ', xyz(0.20528, 0.62567, 0.06087)],
    ['bXYZ', xyz(0.14919, 0.06322, 0.74457)],
    ['rTRC', trc],
    ['gTRC', trc],
    ['bTRC', trc],
  ];
  const pad4 = (n: number) => (n + 3) & ~3;
  let off = 128 + 4 + tags.length * 12;
  const placed = new Map<Uint8Array, number>();
  const entries: [string, number, number][] = [];
  for (const [sig, data] of tags) {
    let at = placed.get(data);
    if (at === undefined) {
      at = off;
      placed.set(data, at);
      off = pad4(off + data.length);
    }
    entries.push([sig, at, data.length]);
  }
  const out = new Uint8Array(off);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, off);
  dv.setUint32(8, 0x02100000); // v2.1
  dv.setUint32(12, 0x6d6e7472); // 'mntr'
  dv.setUint32(16, 0x52474220); // 'RGB '
  dv.setUint32(20, 0x58595a20); // 'XYZ '
  dv.setUint32(36, 0x61637370); // 'acsp'
  dv.setInt32(68, s15(0.9642));
  dv.setInt32(72, s15(1.0));
  dv.setInt32(76, s15(0.8249));
  dv.setUint32(128, tags.length);
  entries.forEach(([sig, at, len], i) => {
    const e = 132 + i * 12;
    for (let k = 0; k < 4; k++) out[e + k] = sig.charCodeAt(k);
    dv.setUint32(e + 4, at);
    dv.setUint32(e + 8, len);
  });
  for (const [data, at] of placed) out.set(data, at);
  adobeCache = out;
  return out;
}
