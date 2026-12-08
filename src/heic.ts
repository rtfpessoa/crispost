/**
 * HEIC (HEVC) decoding. The wasm-vips build only has the AV1 (AVIF) decoder, so HEVC
 * HEIC goes through libheif-js (libheif + libde265, WASM), lazily loaded on first use.
 * Output: RGBA8 in the file's own colour space (the caller tags it from the HEIF 'colr' box).
 */
import { LIMITS } from './limits';

interface HeifImage {
  get_width(): number;
  get_height(): number;
  display(d: { data: Uint8ClampedArray; width: number; height: number }, cb: (r: unknown) => void): void;
  free(): void;
}
interface LibHeif {
  HeifDecoder: new () => { decode(b: Uint8Array): HeifImage[] };
}

let libheif: Promise<LibHeif> | undefined;

function load(): Promise<LibHeif> {
  libheif ??= (async () => {
    // @ts-expect-error – the pre-bundled ESM build ships no type declarations
    const mod = await import('libheif-js/libheif-wasm/libheif-bundle.mjs');
    let lib = mod.default();
    if (lib && typeof lib.then === 'function') lib = await lib;
    if (lib && lib.ready && typeof lib.ready.then === 'function') await lib.ready;
    return lib as LibHeif;
  })();
  return libheif;
}

export async function decodeHeic(bytes: Uint8Array): Promise<{ data: Uint8ClampedArray; width: number; height: number }> {
  const lib = await load();
  const images = new lib.HeifDecoder().decode(bytes);
  if (!images || images.length === 0) throw new Error('HEIC file contains no image.');
  try {
    const img = images[0]; // primary image
    const width = img.get_width();
    const height = img.get_height();
    if (!(width > 0 && height > 0) || width > LIMITS.maxSide || height > LIMITS.maxSide || width * height > LIMITS.maxPixels) {
      throw new Error(`HEIC is ${width}×${height}; the limit is ${LIMITS.maxPixels / 1e6} megapixels.`);
    }
    const data = new Uint8ClampedArray(width * height * 4);
    await new Promise<void>((resolve, reject) => img.display({ data, width, height }, (r) => (r ? resolve() : reject(new Error('HEIC decoding failed.')))));
    return { data, width, height };
  } finally {
    for (const i of images) i.free();
  }
}
