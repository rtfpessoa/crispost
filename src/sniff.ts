/**
 * Identify files by their magic bytes (never by extension or browser-provided MIME type)
 * and read their pixel dimensions from the header WITHOUT decoding, so oversized
 * "decompression bomb" images can be rejected before they reach a decoder.
 */
export type Kind = 'jpeg' | 'png' | 'gif' | 'webp' | 'bmp' | 'avif' | 'heic' | 'jxl' | 'zip' | 'unknown';

export interface Sniffed {
  kind: Kind;
  width?: number;
  height?: number;
  /** HEIF/AVIF 'nclx' colour signalling (ITU-T H.273 codes), when present. */
  nclx?: { primaries: number; transfer: number };
  /** HEIF/AVIF embedded ICC profile ('colr' box of type prof/rICC), when present. */
  icc?: Uint8Array;
}

export const IMAGE_KINDS: readonly Kind[] = ['jpeg', 'png', 'gif', 'webp', 'bmp', 'avif', 'heic', 'jxl'];

const ascii = (b: Uint8Array, off: number, len: number): string => {
  let s = '';
  for (let i = off; i < off + len && i < b.length; i++) s += String.fromCharCode(b[i]);
  return s;
};

export function sniff(bytes: Uint8Array): Sniffed {
  const b = bytes;
  if (b.length < 12) return { kind: 'unknown' };
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);

  // JPEG
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { kind: 'jpeg', ...jpegSize(b, dv) };

  // PNG (IHDR must be the first chunk)
  if (b[0] === 0x89 && ascii(b, 1, 3) === 'PNG' && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) {
    if (b.length >= 24 && ascii(b, 12, 4) === 'IHDR') return { kind: 'png', width: dv.getUint32(16), height: dv.getUint32(20) };
    return { kind: 'png' };
  }

  // GIF
  const gif = ascii(b, 0, 6);
  if (gif === 'GIF87a' || gif === 'GIF89a') return { kind: 'gif', width: dv.getUint16(6, true), height: dv.getUint16(8, true) };

  // WebP
  if (ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 4) === 'WEBP') return { kind: 'webp', ...webpSize(b, dv) };

  // BMP
  if (b[0] === 0x42 && b[1] === 0x4d && b.length >= 26) {
    const hdr = dv.getUint32(14, true);
    if (hdr === 12) return { kind: 'bmp', width: dv.getUint16(18, true), height: dv.getUint16(20, true) };
    if (hdr >= 40) return { kind: 'bmp', width: Math.abs(dv.getInt32(18, true)), height: Math.abs(dv.getInt32(22, true)) };
    return { kind: 'unknown' };
  }

  // ZIP (local file header, or empty archive)
  if (b[0] === 0x50 && b[1] === 0x4b && ((b[2] === 3 && b[3] === 4) || (b[2] === 5 && b[3] === 6))) return { kind: 'zip' };

  // JPEG XL: bare codestream (FF 0A) or ISO-BMFF container ("JXL " signature box)
  if (b[0] === 0xff && b[1] === 0x0a) return { kind: 'jxl', ...jxlSize(b, 0) };
  if (dv.getUint32(0) === 12 && ascii(b, 4, 4) === 'JXL ' && dv.getUint32(8) === 0x0d0a870a) {
    const cs = jxlCodestreamOffset(b, dv);
    return { kind: 'jxl', ...(cs >= 0 ? jxlSize(b, cs) : {}) };
  }

  // ISO-BMFF (HEIF / AVIF)
  if (ascii(b, 4, 4) === 'ftyp') {
    const kind = isobmffKind(b, dv);
    if (kind) {
      const nclx = nclxInfo(b, dv);
      const icc = colrIcc(b, dv);
      return { kind, ...ispeSize(b, dv), ...(nclx ? { nclx } : {}), ...(icc ? { icc } : {}) };
    }
  }

  return { kind: 'unknown' };
}

function jpegSize(b: Uint8Array, dv: DataView): { width?: number; height?: number } {
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) { i++; continue; } // tolerate fill bytes / garbage
    const m = b[i + 1];
    if (m === 0xff) { i++; continue; }
    if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; } // markers without length
    if (m === 0xd9 || m === 0xda) break; // EOI / start of scan before SOF → give up
    const len = dv.getUint16(i + 2);
    if (len < 2) break;
    const isSOF = m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc;
    if (isSOF) return { height: dv.getUint16(i + 5), width: dv.getUint16(i + 7) };
    i += 2 + len;
  }
  return {};
}

function webpSize(b: Uint8Array, dv: DataView): { width?: number; height?: number } {
  const chunk = ascii(b, 12, 4);
  if (chunk === 'VP8X' && b.length >= 30) {
    const w = 1 + (b[24] | (b[25] << 8) | (b[26] << 16));
    const h = 1 + (b[27] | (b[28] << 8) | (b[29] << 16));
    return { width: w, height: h };
  }
  if (chunk === 'VP8 ' && b.length >= 30) {
    return { width: dv.getUint16(26, true) & 0x3fff, height: dv.getUint16(28, true) & 0x3fff };
  }
  if (chunk === 'VP8L' && b.length >= 25 && b[20] === 0x2f) {
    const bits = dv.getUint32(21, true);
    return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >> 14) & 0x3fff) };
  }
  return {};
}

const HEIC_BRANDS = new Set(['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'hevm', 'hevs', 'mif1', 'msf1', 'mif2']);
const AVIF_BRANDS = new Set(['avif', 'avis']);

function isobmffKind(b: Uint8Array, dv: DataView): Kind | null {
  const size = dv.getUint32(0);
  if (size < 16 || size > 4096) return null;
  const brands = [ascii(b, 8, 4)];
  for (let o = 16; o + 4 <= size && o + 4 <= b.length; o += 4) brands.push(ascii(b, o, 4));
  if (brands.some((x) => AVIF_BRANDS.has(x))) return 'avif';
  if (brands.some((x) => HEIC_BRANDS.has(x))) return 'heic';
  return null;
}

/** Largest 'ispe' (image spatial extent) property in the first 4 MiB = full image size (grids included). */
function ispeSize(b: Uint8Array, dv: DataView): { width?: number; height?: number } {
  let best: { width: number; height: number } | undefined;
  const end = Math.min(b.length - 20, 4 * 1024 * 1024);
  for (let i = 4; i < end; i++) {
    if (b[i] === 0x69 && b[i + 1] === 0x73 && b[i + 2] === 0x70 && b[i + 3] === 0x65) {
      const w = dv.getUint32(i + 8);
      const h = dv.getUint32(i + 12);
      if (w > 0 && h > 0 && (!best || w * h > best.width * best.height)) best = { width: w, height: h };
    }
  }
  return best ?? {};
}

/** First 'colr' box of type 'nclx' (H.273 colour primaries / transfer characteristics). */
function nclxInfo(b: Uint8Array, dv: DataView): { primaries: number; transfer: number } | undefined {
  const end = Math.min(b.length - 12, 4 * 1024 * 1024);
  for (let i = 4; i < end; i++) {
    if (b[i] === 0x63 && b[i + 1] === 0x6f && b[i + 2] === 0x6c && b[i + 3] === 0x72 && ascii(b, i + 4, 4) === 'nclx') {
      return { primaries: dv.getUint16(i + 8), transfer: dv.getUint16(i + 10) };
    }
  }
  return undefined;
}

/** First 'colr' box carrying an ICC profile (types 'prof' / 'rICC'). Size-checked against the buffer. */
function colrIcc(b: Uint8Array, dv: DataView): Uint8Array | undefined {
  const end = Math.min(b.length - 12, 4 * 1024 * 1024);
  for (let i = 4; i < end; i++) {
    if (b[i] === 0x63 && b[i + 1] === 0x6f && b[i + 2] === 0x6c && b[i + 3] === 0x72) {
      const t = ascii(b, i + 4, 4);
      if (t !== 'prof' && t !== 'rICC') continue;
      const boxSize = dv.getUint32(i - 4);
      const len = boxSize - 12;
      if (len < 128 || len > 1024 * 1024 || i + 8 + len > b.length) return undefined;
      return b.slice(i + 8, i + 8 + len);
    }
  }
  return undefined;
}

/** Offset of the codestream inside a JPEG XL container ('jxlc', or the first 'jxlp' part). */
function jxlCodestreamOffset(b: Uint8Array, dv: DataView): number {
  let off = 12;
  for (let n = 0; n < 64 && off + 8 <= b.length; n++) {
    let size = dv.getUint32(off);
    const type = ascii(b, off + 4, 4);
    let header = 8;
    if (size === 1) {
      if (off + 16 > b.length) return -1;
      size = dv.getUint32(off + 8) * 2 ** 32 + dv.getUint32(off + 12);
      header = 16;
    }
    if (type === 'jxlc') return off + header;
    if (type === 'jxlp') return off + header + 4; // 4-byte part index precedes the data
    if (size === 0 || size < header) return -1; // box runs to EOF (not a codestream) or corrupt
    off += size;
  }
  return -1;
}

/** JPEG XL SizeHeader (ISO/IEC 18181-1 §D.2). Bits are read least-significant first. */
function jxlSize(b: Uint8Array, start: number): { width?: number; height?: number } {
  if (b[start] !== 0xff || b[start + 1] !== 0x0a) return {};
  let pos = (start + 2) * 8;
  const bits = (n: number): number => {
    let v = 0;
    for (let i = 0; i < n; i++, pos++) {
      const byte = b[pos >> 3];
      if (byte === undefined) throw new RangeError('truncated');
      v += ((byte >> (pos & 7)) & 1) * 2 ** i;
    }
    return v;
  };
  const u32dim = () => bits([9, 13, 18, 30][bits(2)]) + 1;
  try {
    const small = bits(1) === 1;
    const height = small ? (bits(5) + 1) * 8 : u32dim();
    const ratio = bits(3);
    const RATIOS: Record<number, [number, number]> = { 1: [1, 1], 2: [12, 10], 3: [4, 3], 4: [3, 2], 5: [16, 9], 6: [5, 4], 7: [2, 1] };
    let width: number;
    if (ratio === 0) width = small ? (bits(5) + 1) * 8 : u32dim();
    else width = Math.floor((height * RATIOS[ratio][0]) / RATIOS[ratio][1]);
    return { width, height };
  } catch {
    return {};
  }
}
