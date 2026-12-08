/**
 * HEIC (HEVC) decoding. The wasm-vips build only has the AV1 (AVIF) decoder, so HEVC HEIC
 * goes through libheif-js (libheif + libde265, WASM), lazily loaded on first use.
 *
 * Uses libheif's C API directly (the JS wrapper only offers 8-bit RGBA of the first
 * top-level image), so that we get:
 *  - the *primary* image (not just the first one listed),
 *  - full precision: >8-bit HEIC (10-bit camera HEIF) is decoded to 16-bit,
 *  - Apple's HDR gain map (aux image "urn:com:apple:photo:2020:aux:hdrgainmap", iPhone 12+),
 *    with its headroom from the Apple MakerNote (tags 0x21/0x30) or the gain map's XMP.
 * Pixels are returned in the file's own colour space (the caller tags the ICC from the 'colr' box).
 */
import { appleHeadroom, appleMakerTags, xmpHeadroom } from './heic-gain';
import { LIMITS } from './limits';

export const APPLE_GAINMAP_URN = 'urn:com:apple:photo:2020:aux:hdrgainmap';

export type HeicDecoded = {
  data: Uint8Array | Uint16Array; // interleaved RGBA, 8 or 16 bit (16-bit is full-range 0…65535)
  width: number;
  height: number;
  bits: 8 | 16;
  /** colour info of the primary item: ICC ('prof'/'rICC') and/or CICP ('nclx') */
  icc?: Uint8Array;
  cicp?: { primaries: number; transfer: number };
  /** Apple HDR gain map: 8-bit, single channel, Rec.709-encoded, usually 1/4 resolution. */
  appleGain?: { data: Uint8Array; width: number; height: number; headroom: number };
};

type Lib = {
  HEAPU8: Uint8Array;
  _malloc(n: number): number;
  _free(p: number): void;
  [k: string]: unknown;
};

let libheif: Promise<Lib> | undefined;
function load(): Promise<Lib> {
  libheif ??= (async () => {
    // @ts-expect-error – the pre-bundled ESM build ships no type declarations
    const mod = await import('libheif-js/libheif-wasm/libheif-bundle.mjs');
    let lib = mod.default();
    if (lib && typeof lib.then === 'function') lib = await lib;
    if (lib && lib.ready && typeof lib.ready.then === 'function') await lib.ready;
    return lib as Lib;
  })();
  return libheif;
}

// libheif enum values (checked against the bundled build's embind enums in tests).
const RGB = 1, MONO = 2;
const CHROMA_MONO = 0, RGBA8 = 11, RRGGBBAA_LE = 15;
const CH_Y = 0, CH_INTERLEAVED = 10;
const AUX_OMIT_ALPHA_DEPTH = (1 << 1) | (1 << 2);

/** Thin, bounds-checked access to the WASM heap + libheif error structs. */
function api(lib: Lib) {
  const fn = (name: string) => {
    const f = lib[`_${name}`];
    if (typeof f !== 'function') throw new Error(`libheif: ${name} missing`);
    return f as (...a: number[]) => number;
  };
  const heap = () => lib.HEAPU8; // re-read: the views are replaced when memory grows
  const u32 = (p: number) => new DataView(heap().buffer).getUint32(p, true);
  const i32 = (p: number) => new DataView(heap().buffer).getInt32(p, true);
  const cstr = (p: number, max = 4096) => {
    if (!p) return '';
    const h = heap();
    let e = p;
    while (e < h.length && e - p < max && h[e] !== 0) e++;
    return new TextDecoder().decode(h.subarray(p, e));
  };
  const allocs: number[] = [];
  const alloc = (n: number) => {
    const p = lib._malloc(n);
    if (!p) throw new Error('Out of memory decoding HEIC.');
    allocs.push(p);
    heap().fill(0, p, p + n);
    return p;
  };
  const err = alloc(16);
  /** Call a libheif function that returns `struct heif_error` (sret as first arg). */
  const call = (name: string, ...a: number[]) => {
    fn(name)(err, ...a);
    const code = i32(err);
    if (code !== 0) throw new Error(`HEIC: ${cstr(u32(err + 8)) || `libheif error ${code}`}`);
  };
  const freeAll = () => {
    for (const p of allocs.splice(0)) lib._free(p);
  };
  return { fn, heap, u32, cstr, alloc, call, freeAll };
}

type Api = ReturnType<typeof api>;

/** Decode one image handle into a tightly packed buffer. */
function decodeHandle(a: Api, handle: number, colorspace: number, chroma: number, channel: number, bpp: number) {
  const out = a.alloc(4);
  // Bilinear chroma upsampling (libheif's default here is nearest neighbour, which leaves 2×2
  // colour blocks). struct heif_decoding_options (v5+, wasm32): color_conversion_options at +28
  // = { u8 version; i32 downsampling @+4; i32 upsampling @+8; u8 only_use_preferred @+12 }.
  const opts = a.fn('heif_decoding_options_alloc')();
  try {
    if (opts && a.heap()[opts] >= 5) {
      new DataView(a.heap().buffer).setInt32(opts + 28 + 8, 2, true); // heif_chroma_upsampling_bilinear
      a.heap()[opts + 28 + 12] = 1;
    }
    a.call('heif_decode_image', handle, out, colorspace, chroma, opts);
  } finally {
    if (opts) a.fn('heif_decoding_options_free')(opts);
  }
  const img = a.u32(out);
  try {
    const w = a.fn('heif_image_get_width')(img, channel);
    const h = a.fn('heif_image_get_height')(img, channel);
    const strideP = a.alloc(4);
    const p = a.fn('heif_image_get_plane_readonly2')(img, channel, strideP);
    const stride = a.u32(strideP);
    const row = w * bpp;
    if (!p || w <= 0 || h <= 0 || stride < row || p + stride * (h - 1) + row > a.heap().length) throw new Error('HEIC: bad image plane');
    const bits = a.fn('heif_image_get_bits_per_pixel_range')(img, channel);
    const bytes = new Uint8Array(row * h);
    const heap = a.heap();
    for (let y = 0; y < h; y++) bytes.set(heap.subarray(p + y * stride, p + y * stride + row), y * row);
    return { bytes, w, h, bits };
  } finally {
    a.fn('heif_image_release')(img);
  }
}

function auxType(a: Api, handle: number): string {
  const out = a.alloc(4);
  a.call('heif_image_handle_get_auxiliary_type', handle, out);
  const p = a.u32(out);
  const s = a.cstr(p, 256);
  a.fn('heif_image_handle_release_auxiliary_type')(handle, out);
  return s;
}

/** The primary item's own colour info ('colr' boxes associated with *this* item, not the first in the file). */
function colourInfo(a: Api, handle: number): { icc?: Uint8Array; cicp?: { primaries: number; transfer: number } } {
  const out: { icc?: Uint8Array; cicp?: { primaries: number; transfer: number } } = {};
  try {
    const size = a.fn('heif_image_handle_get_raw_color_profile_size')(handle);
    if (size >= 128 && size <= 4 << 20) {
      const buf = a.alloc(size);
      a.call('heif_image_handle_get_raw_color_profile', handle, buf);
      out.icc = a.heap().slice(buf, buf + size);
    }
  } catch {
    /* no ICC */
  }
  try {
    const pp = a.alloc(4);
    a.call('heif_image_handle_get_nclx_color_profile', handle, pp);
    const p = a.u32(pp);
    if (p) {
      const dv = new DataView(a.heap().buffer);
      // struct heif_color_profile_nclx: uint8 version; enum primaries @4; enum transfer @8; …
      out.cicp = { primaries: dv.getInt32(p + 4, true), transfer: dv.getInt32(p + 8, true) };
      a.fn('heif_nclx_color_profile_free')(p);
    }
  } catch {
    /* no nclx */
  }
  return out;
}

/** All metadata blocks of a handle: [type, content-type, bytes]. */
function metadata(a: Api, handle: number): { type: string; contentType: string; data: Uint8Array }[] {
  const n = a.fn('heif_image_handle_get_number_of_metadata_blocks')(handle, 0);
  if (n <= 0 || n > 64) return [];
  const ids = a.alloc(4 * n);
  const got = a.fn('heif_image_handle_get_list_of_metadata_block_IDs')(handle, 0, ids, n);
  const out = [];
  for (let i = 0; i < got; i++) {
    const id = a.u32(ids + 4 * i);
    const size = a.fn('heif_image_handle_get_metadata_size')(handle, id);
    if (size <= 0 || size > 4 << 20) continue;
    const buf = a.alloc(size);
    a.call('heif_image_handle_get_metadata', handle, id, buf);
    out.push({
      type: a.cstr(a.fn('heif_image_handle_get_metadata_type')(handle, id), 64),
      contentType: a.cstr(a.fn('heif_image_handle_get_metadata_content_type')(handle, id), 128),
      data: a.heap().slice(buf, buf + size),
    });
  }
  return out;
}

// ---------------------------------------------------------------------------

export async function decodeHeic(bytes: Uint8Array, opts: { wantGain?: boolean } = {}): Promise<HeicDecoded> {
  const lib = await load();
  const a = api(lib);
  const ctx = a.fn('heif_context_alloc')();
  if (!ctx) throw new Error('HEIC: out of memory');
  const handles: number[] = [];
  try {
    const src = a.alloc(bytes.length);
    a.heap().set(bytes, src);
    a.call('heif_context_read_from_memory', ctx, src, bytes.length, 0);
    const hp = a.alloc(4);
    a.call('heif_context_get_primary_image_handle', ctx, hp);
    const primary = a.u32(hp);
    handles.push(primary);

    const width = a.fn('heif_image_handle_get_width')(primary);
    const height = a.fn('heif_image_handle_get_height')(primary);
    if (!(width > 0 && height > 0) || width > LIMITS.maxSide || height > LIMITS.maxSide || width * height > LIMITS.maxPixels) {
      throw new Error(`HEIC is ${width}×${height}; the limit is ${LIMITS.maxPixels / 1e6} megapixels.`);
    }
    const lumaBits = a.fn('heif_image_handle_get_luma_bits_per_pixel')(primary);
    // 16-bit for >8-bit files, except very large ones (≈8 bytes/px in JS + the WASM heap).
    const deep = lumaBits > 8 && width * height <= 50e6;
    const px = decodeHandle(a, primary, RGB, deep ? RRGGBBAA_LE : RGBA8, CH_INTERLEAVED, deep ? 8 : 4);
    let data: Uint8Array | Uint16Array = px.bytes;
    if (deep) {
      // libheif returns 0…(2^bits−1) in little-endian uint16 → scale to full range.
      const d16 = new Uint16Array(px.bytes.buffer, px.bytes.byteOffset, px.bytes.byteLength / 2);
      const max = (1 << px.bits) - 1;
      if (px.bits < 16) for (let i = 0; i < d16.length; i++) d16[i] = Math.round((d16[i] * 65535) / max);
      data = d16;
    }
    const result: HeicDecoded = { data, width: px.w, height: px.h, bits: deep ? 16 : 8, ...colourInfo(a, primary) };

    if (opts.wantGain) {
      try {
        const n = a.fn('heif_image_handle_get_number_of_auxiliary_images')(primary, AUX_OMIT_ALPHA_DEPTH);
        if (n > 0 && n < 64) {
          const ids = a.alloc(4 * n);
          const got = a.fn('heif_image_handle_get_list_of_auxiliary_image_IDs')(primary, AUX_OMIT_ALPHA_DEPTH, ids, n);
          for (let i = 0; i < got && !result.appleGain; i++) {
            const out = a.alloc(4);
            a.call('heif_image_handle_get_auxiliary_image_handle', primary, a.u32(ids + 4 * i), out);
            const aux = a.u32(out);
            handles.push(aux);
            if (auxType(a, aux) !== APPLE_GAINMAP_URN) continue;
            const gw = a.fn('heif_image_handle_get_width')(aux);
            const gh = a.fn('heif_image_handle_get_height')(aux);
            const big = Math.max(width, height);
            if (!(gw > 0 && gh > 0) || gw > big || gh > big) continue;
            let headroom: number | undefined;
            for (const m of metadata(a, primary)) {
              if (m.type === 'Exif') {
                const t = appleMakerTags(m.data);
                if (t) headroom = appleHeadroom(t.m33, t.m48);
              }
            }
            if (headroom === undefined) {
              for (const m of metadata(a, aux)) {
                if (m.type === 'mime' && /xml|xmp/i.test(m.contentType)) headroom = xmpHeadroom(new TextDecoder().decode(m.data));
              }
            }
            if (!headroom || headroom <= 1.0001) continue; // no HDR boost in this photo
            const g = decodeHandle(a, aux, MONO, CHROMA_MONO, CH_Y, 1);
            result.appleGain = { data: g.bytes, width: g.w, height: g.h, headroom: Math.min(headroom, 64) };
          }
        }
      } catch {
        /* a broken gain map must never break the photo: fall back to SDR */
      }
    }
    return result;
  } finally {
    for (const h of handles.reverse()) a.fn('heif_image_handle_release')(h);
    a.fn('heif_context_free')(ctx);
    a.freeAll();
  }
}
