/// <reference lib="webworker" />
import resize from '@jsquash/resize';
import encodeJpeg from '@jsquash/jpeg/encode';
import { computeLayout } from './layout';
import { INSTAGRAM, LIMITS } from './limits';
import type { ProcessRequest, ProcessResponse, ProcessSettings } from './protocol';

declare const self: DedicatedWorkerGlobalScope;

type Source = ImageBitmap;

self.onmessage = async (ev: MessageEvent<ProcessRequest>) => {
  const req = ev.data;
  if (!req || req.type !== 'process') return;
  try {
    const res = await processImage(req);
    self.postMessage(res, [res.jpeg]);
  } catch (e) {
    const msg: ProcessResponse = { type: 'error', id: req.id, message: e instanceof Error ? e.message : 'Processing failed.' };
    self.postMessage(msg);
  }
};

function assertPixels(w: number, h: number): void {
  if (!(w > 0 && h > 0)) throw new Error('Image has no pixels.');
  if (w > LIMITS.maxSide || h > LIMITS.maxSide || w * h > LIMITS.maxPixels) {
    throw new Error(`Image is ${w}×${h}; the limit is ${LIMITS.maxPixels / 1e6} megapixels.`);
  }
}

async function decode(bytes: ArrayBuffer, kind: string, warnings: string[]): Promise<Source> {
  const blob = new Blob([bytes]);
  const opts: ImageBitmapOptions = { imageOrientation: 'from-image', premultiplyAlpha: 'none', colorSpaceConversion: 'default' };
  try {
    return await createImageBitmap(blob, opts);
  } catch (err) {
    if (kind !== 'heic') throw new Error('This image could not be decoded by your browser.');
  }
  // HEIC outside Safari: decode with libheif (WASM), lazily loaded only when needed.
  return decodeHeic(new Uint8Array(bytes), warnings);
}

type LibHeif = { HeifDecoder: new () => { decode(b: Uint8Array): HeifImage[] } };
type HeifImage = {
  get_width(): number;
  get_height(): number;
  display(d: ImageData, cb: (r: ImageData | null) => void): void;
  free(): void;
};
let libheifPromise: Promise<LibHeif> | undefined;

async function loadLibheif(): Promise<LibHeif> {
  libheifPromise ??= (async () => {
    // @ts-expect-error – the .mjs bundle ships no types for this entry point
    const mod = await import('libheif-js/libheif-wasm/libheif-bundle.mjs');
    let lib = mod.default();
    if (lib && typeof lib.then === 'function') lib = await lib;
    if (lib && lib.ready && typeof lib.ready.then === 'function') await lib.ready;
    return lib as LibHeif;
  })();
  return libheifPromise;
}

async function decodeHeic(bytes: Uint8Array, warnings: string[]): Promise<Source> {
  const lib = await loadLibheif();
  const images = new lib.HeifDecoder().decode(bytes);
  if (!images || images.length === 0) throw new Error('HEIC file contains no image.');
  const img = images[0];
  try {
    const w = img.get_width();
    const h = img.get_height();
    assertPixels(w, h);
    const data = new ImageData(w, h);
    await new Promise<void>((resolve, reject) =>
      img.display(data, (r) => (r ? resolve() : reject(new Error('HEIC decoding failed.')))),
    );
    warnings.push('HEIC decoded in software: its wide-gamut colour profile is not applied (Safari decodes it natively).');
    return await createImageBitmap(data);
  } finally {
    for (const i of images) i.free();
  }
}

function ctx2d(c: OffscreenCanvas): OffscreenCanvasRenderingContext2D {
  const ctx = c.getContext('2d', { alpha: false, colorSpace: 'srgb', willReadFrequently: true });
  if (!ctx) throw new Error('Canvas 2D is not available.');
  return ctx;
}

function drawBlurBackground(ctx: OffscreenCanvasRenderingContext2D, src: Source, W: number, H: number, flatten: string): void {
  const tw = Math.max(2, Math.round(W / 40));
  const th = Math.max(2, Math.round(H / 40));
  const small = new OffscreenCanvas(tw, th);
  const sctx = ctx2d(small);
  sctx.fillStyle = flatten;
  sctx.fillRect(0, 0, tw, th);
  sctx.imageSmoothingQuality = 'high';
  const scale = Math.max(tw / src.width, th / src.height);
  const cw = tw / scale;
  const ch = th / scale;
  sctx.drawImage(src, (src.width - cw) / 2, (src.height - ch) / 2, cw, ch, 0, 0, tw, th);
  const mid = new OffscreenCanvas(tw * 6, th * 6);
  const mctx = ctx2d(mid);
  mctx.imageSmoothingQuality = 'high';
  if ('filter' in mctx) mctx.filter = 'blur(4px)';
  mctx.drawImage(small, -6, -6, tw * 6 + 12, th * 6 + 12);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(mid, 0, 0, W, H);
  ctx.fillStyle = 'rgba(0,0,0,0.12)';
  ctx.fillRect(0, 0, W, H);
}

async function processImage(req: ProcessRequest): Promise<Extract<ProcessResponse, { type: 'done' }>> {
  const s: ProcessSettings = req.settings;
  const warnings: string[] = [];
  const src = await decode(req.bytes, req.kind, warnings);
  try {
    assertPixels(src.width, src.height);
    const L = computeLayout(src.width, src.height, s);
    const flatten = s.background.mode === 'color' ? s.background.color : '#ffffff';

    // 1. Copy the region we keep 1:1 (no resampling yet), flattening transparency.
    const region = new OffscreenCanvas(L.src.w, L.src.h);
    const rctx = ctx2d(region);
    rctx.fillStyle = flatten;
    rctx.fillRect(0, 0, L.src.w, L.src.h);
    rctx.drawImage(src, L.src.x, L.src.y, L.src.w, L.src.h, 0, 0, L.src.w, L.src.h);
    let pixels = rctx.getImageData(0, 0, L.src.w, L.src.h);
    region.width = region.height = 1; // release memory early

    // 2. High-quality resample in linear light.
    if (pixels.width !== L.dst.w || pixels.height !== L.dst.h) {
      pixels = await resize(pixels, {
        width: L.dst.w,
        height: L.dst.h,
        method: s.resampler,
        fitMethod: 'stretch',
        premultiply: false, // already opaque
        linearRGB: true,
      });
    }

    // 3. Compose onto the final canvas (padding / border background).
    let finalPixels = pixels;
    if (L.dst.w !== L.outW || L.dst.h !== L.outH) {
      const out = new OffscreenCanvas(L.outW, L.outH);
      const octx = ctx2d(out);
      if (s.background.mode === 'blur') drawBlurBackground(octx, src, L.outW, L.outH, flatten);
      else {
        octx.fillStyle = s.background.color;
        octx.fillRect(0, 0, L.outW, L.outH);
      }
      octx.putImageData(pixels, L.dst.x, L.dst.y);
      finalPixels = octx.getImageData(0, 0, L.outW, L.outH);
    }

    // 4. Encode with MozJPEG. Output has no EXIF/GPS/ICC metadata → privacy + implicit sRGB.
    let quality = Math.round(Math.min(100, Math.max(50, s.quality)));
    let jpeg: ArrayBuffer;
    for (;;) {
      jpeg = await encodeJpeg(finalPixels, {
        quality,
        progressive: true,
        optimize_coding: true,
        auto_subsample: false,
        chroma_subsample: s.chroma444 ? 1 : 2,
        separate_chroma_quality: false,
        trellis_multipass: true,
      });
      if (jpeg.byteLength <= INSTAGRAM.maxOutputBytes || quality <= 60) break;
      quality -= 4;
    }
    if (quality !== Math.round(s.quality)) warnings.push(`Quality lowered to ${quality} to stay under Instagram's 8 MB limit.`);
    if (jpeg.byteLength > INSTAGRAM.maxOutputBytes) warnings.push('Output is still larger than 8 MB.');
    if (L.dst.w > L.src.w * 1.01) warnings.push(`Upscaled ×${(L.dst.w / L.src.w).toFixed(2)} — the original is smaller than the target.`);

    return {
      type: 'done',
      id: req.id,
      jpeg,
      width: L.outW,
      height: L.outH,
      quality,
      srcW: src.width,
      srcH: src.height,
      cropped: L.cropped,
      padded: L.padded,
      warnings,
    };
  } finally {
    src.close();
  }
}
