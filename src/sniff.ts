/**
 * Identify files by their magic bytes (never by extension or browser-provided MIME type)
 * and read their pixel dimensions from the header WITHOUT decoding, so oversized
 * "decompression bomb" images can be rejected before they reach a decoder.
 */
export type Kind = 'jpeg' | 'png' | 'gif' | 'webp' | 'bmp' | 'avif' | 'heic' | 'zip' | 'unknown';

export interface Sniffed {
  kind: Kind;
  width?: number;
  height?: number;
}

export const IMAGE_KINDS: readonly Kind[] = ['jpeg', 'png', 'gif', 'webp', 'bmp', 'avif', 'heic'];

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

  // ISO-BMFF (HEIF / AVIF)
  if (ascii(b, 4, 4) === 'ftyp') {
    const kind = isobmffKind(b, dv);
    if (kind) return { kind, ...ispeSize(b, dv) };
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
