/**
 * Apple HDR gain maps (iPhone 12+ HEIC, aux type urn:com:apple:photo:2020:aux:hdrgainmap):
 * headroom + conversion to an Ultra HDR / ISO 21496-1 recovery map. Pure functions, no WASM.
 * Source: Apple, "Applying Apple HDR effect to your photos".
 */
/** Headroom from Apple MakerNote tags 0x21 (33) and 0x30 (48) — Apple's documented formula. */
export function appleHeadroom(maker33: number, maker48: number): number {
  let stops: number;
  if (maker33 < 1.0) stops = maker48 <= 0.01 ? -20.0 * maker48 + 1.8 : -0.101 * maker48 + 1.601;
  else stops = maker48 <= 0.01 ? -70.0 * maker48 + 3.0 : -0.303 * maker48 + 2.303;
  return 2 ** Math.max(stops, 0);
}

/** Read tags 0x21/0x30 from the Apple MakerNote inside HEIF Exif (bounds-checked; returns undefined if absent). */
export function appleMakerTags(exifBlock: Uint8Array): { m33: number; m48: number } | undefined {
  // HEIF Exif item: 4-byte big-endian offset to the TIFF header, then (optionally "Exif\0\0") TIFF.
  if (exifBlock.length < 12) return undefined;
  const skip = new DataView(exifBlock.buffer, exifBlock.byteOffset).getUint32(0, false);
  let t0 = 4 + skip;
  if (t0 + 8 > exifBlock.length) return undefined;
  if (exifBlock[t0] === 0x45 && exifBlock[t0 + 1] === 0x78) t0 += 6; // "Exif\0\0"
  const b = exifBlock.subarray(t0);
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const tiffLE = b[0] === 0x49;
  if (!(b[0] === b[1] && (b[0] === 0x49 || b[0] === 0x4d))) return undefined;
  const ok = (o: number, n: number) => o >= 0 && o + n <= b.length;
  const ifdFind = (base: number, off: number, le: boolean, tag: number) => {
    if (!ok(base + off, 2)) return undefined;
    const n = dv.getUint16(base + off, le);
    if (n > 512 || !ok(base + off + 2, n * 12)) return undefined;
    for (let i = 0; i < n; i++) {
      const e = base + off + 2 + i * 12;
      if (dv.getUint16(e, le) === tag) return { e, type: dv.getUint16(e + 2, le), count: dv.getUint32(e + 4, le), value: dv.getUint32(e + 8, le) };
    }
    return undefined;
  };
  const exifIfd = ifdFind(0, dv.getUint32(4, tiffLE), tiffLE, 0x8769);
  if (!exifIfd) return undefined;
  const mn = ifdFind(0, exifIfd.value, tiffLE, 0x927c);
  if (!mn || !ok(mn.value, Math.max(16, mn.count))) return undefined;
  const m = mn.value; // Apple MakerNote: "Apple iOS\0" 00 01 "MM" IFD@14, offsets relative to m
  if (new TextDecoder('latin1').decode(b.subarray(m, m + 9)) !== 'Apple iOS') return undefined;
  const le = b[m + 12] === 0x49;
  const num = (tag: number) => {
    const f = ifdFind(m, 14, le, tag);
    if (!f || f.count !== 1) return undefined;
    const at = (o: number, n: number) => (ok(m + o, n) ? m + o : -1);
    switch (f.type) {
      case 5: case 10: { // (S)RATIONAL, stored at offset
        const p = at(f.value, 8);
        if (p < 0) return undefined;
        const nume = f.type === 10 ? dv.getInt32(p, le) : dv.getUint32(p, le);
        const den = f.type === 10 ? dv.getInt32(p + 4, le) : dv.getUint32(p + 4, le);
        return den ? nume / den : undefined;
      }
      case 11: return dv.getFloat32(f.e + 8, le); // FLOAT, inline
      case 12: { const p = at(f.value, 8); return p < 0 ? undefined : dv.getFloat64(p, le); }
      case 3: return dv.getUint16(f.e + 8, le);
      case 4: return f.value;
      case 9: return dv.getInt32(f.e + 8, le);
      default: return undefined;
    }
  };
  const m33 = num(0x21);
  const m48 = num(0x30);
  return m33 !== undefined && m48 !== undefined && Number.isFinite(m33) && Number.isFinite(m48) ? { m33, m48 } : undefined;
}

/** HDRGainMap:HDRGainMapHeadroom from the gain map's XMP (attribute or element form). */
export function xmpHeadroom(xmp: string): number | undefined {
  const m = /HDRGainMap:HDRGainMapHeadroom(?:="|>)\s*([0-9.eE+-]+)/.exec(xmp);
  const v = m ? Number(m[1]) : NaN;
  return Number.isFinite(v) && v > 0 ? v : undefined;
}

/** Rec.709 OETF⁻¹ — Apple stores the gain map Rec.709-encoded. */
const rec709ToLinear = (v: number) => (v < 0.081 ? v / 4.5 : ((v + 0.099) / 1.099) ** (1 / 0.45));

/**
 * Re-express an Apple gain map as an Ultra HDR / ISO 21496-1 one, exactly:
 *   Apple:     hdr = sdr · (1 + (H − 1)·g),   g = rec709⁻¹(v)
 *   Ultra HDR: hdr = sdr · H^r   (min boost 1, max boost H, gamma 1, offsets 0)
 * ⇒ r = log2(1 + (H − 1)·g) / log2(H). Returns the 8-bit recovery map.
 */
export function appleGainToRecovery(gain: Uint8Array, headroom: number): Uint8Array {
  const lut = new Uint8Array(256);
  const lh = Math.log2(headroom);
  for (let v = 0; v < 256; v++) {
    const g = rec709ToLinear(v / 255);
    lut[v] = Math.round(Math.min(1, Math.max(0, Math.log2(1 + (headroom - 1) * g) / lh)) * 255);
  }
  const out = new Uint8Array(gain.length);
  for (let i = 0; i < gain.length; i++) out[i] = lut[gain[i]];
  return out;
}

