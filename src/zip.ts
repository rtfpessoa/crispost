import { Unzip, UnzipInflate, type UnzipFile } from 'fflate';
import { LIMITS } from './limits';

/**
 * Defensive zip extraction (in memory only — nothing is ever written to a file system,
 * so "zip slip" path traversal cannot escape anywhere; names are still sanitised later).
 *
 * Guards:
 *  - zip bombs: real inflated bytes are COUNTED while inflating (headers are never trusted),
 *    with per-entry, per-batch and compression-ratio caps; inflation is aborted the moment
 *    a cap is crossed, so memory never grows past the cap.
 *  - entry-count floods (huge central directories / many tiny files).
 *  - only STORE (0) and DEFLATE (8) are accepted; anything else (e.g. encrypted AES, bzip2,
 *    deflate64, LZMA) is skipped without being decoded.
 *  - nested archives are NOT expanded (the caller rejects zip-in-zip after sniffing).
 *  - junk entries (directories, __MACOSX, dotfiles/AppleDouble, Thumbs.db) are skipped.
 */

export interface ZipEntry { name: string; bytes: Uint8Array }
export interface ZipSkip { name: string; reason: string }
export interface ZipResult { entries: ZipEntry[]; skipped: ZipSkip[]; error?: string }

/** Shared across all zips of one batch so many small archives can't add up to a bomb. */
export interface ZipBudget { totalBytes: number; images: number }

export class ZipLimitError extends Error {}

function isJunk(name: string): boolean {
  if (name.endsWith('/') || name.endsWith('\\')) return true; // directory
  if (/(^|[\\/])__MACOSX[\\/]/i.test(name)) return true;
  const base = name.split(/[\\/]/).pop() ?? '';
  return base.startsWith('.') || /^(thumbs\.db|desktop\.ini)$/i.test(base); // dotfiles, AppleDouble ._x
}

/**
 * Names of entries flagged as encrypted (general-purpose flag bit 0) in the central directory.
 * fflate doesn't expose the flag, and a ZipCrypto entry with method DEFLATE would otherwise fail
 * mid-inflate and abort the whole archive. Bounds-checked; a malformed directory yields no names.
 */
function encryptedEntryNames(b: Uint8Array, decode: (n: Uint8Array) => string): Set<string> {
  const out = new Set<string>();
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const stop = Math.max(0, b.length - 22 - 65535);
  let eocd = -1;
  for (let i = b.length - 22; i >= stop; i--) {
    if (dv.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return out;
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  for (let n = 0; n < count && n < LIMITS.maxZipEntries; n++) {
    if (p + 46 > b.length || dv.getUint32(p, true) !== 0x02014b50) break;
    const flags = dv.getUint16(p + 8, true);
    const nameLen = dv.getUint16(p + 28, true);
    const extra = dv.getUint16(p + 30, true);
    const comment = dv.getUint16(p + 32, true);
    if (p + 46 + nameLen > b.length) break;
    if (flags & 1) out.add(decode(b.subarray(p + 46, p + 46 + nameLen)));
    p += 46 + nameLen + extra + comment;
  }
  return out;
}

export async function safeUnzip(zip: Uint8Array, budget: ZipBudget): Promise<ZipResult> {
  const entries: ZipEntry[] = [];
  const skipped: ZipSkip[] = [];
  if (zip.byteLength > LIMITS.maxZipBytes) return { entries, skipped, error: 'Zip file is too large.' };

  let entryCount = 0;
  let consumed = 0; // compressed bytes pushed so far
  let inflated = 0; // real bytes produced from this zip so far
  let abortReason: string | undefined; // first guard that fired (fflate may re-wrap our throw)
  const abort = (msg: string): never => {
    abortReason ??= msg;
    throw new ZipLimitError(msg);
  };
  const unzip = new Unzip();
  unzip.register(UnzipInflate);
  // Names are only used for display + output naming (sanitised later). Decode leniently.
  const td = new TextDecoder('utf-8', { fatal: false });
  unzip.filenameDecoder = (b: Uint8Array) => td.decode(b).replace(/[\u0000-\u001f\u007f]/g, '');

  const encrypted = encryptedEntryNames(zip, unzip.filenameDecoder);
  unzip.onfile = (file: UnzipFile) => {
    entryCount++;
    if (entryCount > LIMITS.maxZipEntries) abort(`Zip has more than ${LIMITS.maxZipEntries} entries.`);
    const name = file.name;
    if (isJunk(name)) return; // not started → data is discarded unread
    if (encrypted.has(name)) {
      skipped.push({ name, reason: 'Password-protected zip entry.' });
      return;
    }
    if (file.compression !== 0 && file.compression !== 8) {
      skipped.push({ name, reason: 'Unsupported or encrypted zip entry.' });
      return;
    }
    if (budget.images >= LIMITS.maxImages) {
      skipped.push({ name, reason: `Batch limit of ${LIMITS.maxImages} images reached.` });
      return;
    }
    // Fast reject using declared size (cheap); the real guard is the byte counter below.
    if (file.originalSize !== undefined && file.originalSize > LIMITS.maxZipEntryBytes) {
      skipped.push({ name, reason: 'File inside zip is too large.' });
      return;
    }

    const chunks: Uint8Array[] = [];
    let got = 0;
    file.ondata = (err, chunk, final) => {
      if (abortReason) throw new ZipLimitError(abortReason);
      if (err) abort(`Corrupt zip entry "${name}".`);
      got += chunk.length;
      inflated += chunk.length;
      budget.totalBytes += chunk.length;
      if (got > LIMITS.maxZipEntryBytes) abort(`"${name}" inflates beyond ${LIMITS.maxZipEntryBytes >> 20} MiB — refusing (possible zip bomb).`);
      if (budget.totalBytes > LIMITS.maxZipTotalBytes) abort('Total uncompressed size of the zip(s) is too large (possible zip bomb).');
      if (file.size && got > 1 << 20 && got / file.size > LIMITS.maxCompressionRatio) {
        abort(`"${name}" has a suspicious compression ratio (possible zip bomb).`);
      }
      if (inflated > 1 << 20 && inflated / consumed > LIMITS.maxCompressionRatio) {
        abort('Suspicious compression ratio (possible zip bomb).');
      }
      chunks.push(chunk);
      if (final) {
        const bytes = concat(chunks, got);
        chunks.length = 0;
        budget.images++;
        entries.push({ name, bytes });
      }
    };
    file.start();
  };

  // Small slices matter: fflate inflates each pushed slice in one go, and DEFLATE can expand
  // ~1000×, so a 16 KiB slice bounds a single allocation to ~16 MiB before the guards run.
  const CHUNK = 16 * 1024;
  try {
    for (let off = 0, n = 0; off < zip.byteLength; off += CHUNK, n++) {
      const end = Math.min(zip.byteLength, off + CHUNK);
      consumed = end;
      unzip.push(zip.subarray(off, end), end === zip.byteLength);
      if ((n & 255) === 255) await new Promise((r) => setTimeout(r, 0)); // keep UI responsive
    }
  } catch (e) {
    const msg = abortReason ?? (e instanceof ZipLimitError ? e.message : 'The zip file is corrupt or unsupported.');
    return { entries, skipped, error: msg };
  }
  return { entries, skipped };
}

function concat(chunks: Uint8Array[], total: number): Uint8Array {
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}
