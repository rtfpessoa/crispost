/// <reference lib="webworker" />
import { decodeHeic } from './heic';
import { configureVips, runPipeline, type Vips } from './pipeline';
import type { ProcessRequest, ProcessResponse } from './protocol';

declare const self: DedicatedWorkerGlobalScope;

// wasm-vips starts its pthread pool with `new Worker(new URL('vips-es6.js', import.meta.url))`.
// Under `require-trusted-types-for 'script'` that needs a policy; this one only allows
// same-origin script URLs.
type TT = { defaultPolicy?: unknown; createPolicy(n: string, r: object): unknown };
const tt = (self as unknown as { trustedTypes?: TT }).trustedTypes;
if (tt && !tt.defaultPolicy) {
  tt.createPolicy('default', {
    createScriptURL(u: string) {
      const url = new URL(u, self.location.href);
      if (url.origin !== self.location.origin) throw new TypeError('Blocked cross-origin script URL');
      return url.href;
    },
  });
}

let vipsPromise: Promise<Vips> | undefined;
function getVips(): Promise<Vips> {
  vipsPromise ??= (async () => {
    if (!self.crossOriginIsolated) {
      throw new Error('This page is not cross-origin isolated (COOP/COEP headers missing), so the image engine cannot start.');
    }
    // Self-hosted, version-pinned copy of wasm-vips (see vite.config.ts → wasmVipsAssets).
    const base = new URL(`${import.meta.env.BASE_URL}vips/${__VIPS_VERSION__}/`, self.location.origin).href;
    const mod = await import(/* @vite-ignore */ `${base}vips-es6.js`);
    const vips = (await mod.default({
      dynamicLibraries: ['vips-jxl.wasm', 'vips-heif.wasm'],
      locateFile: (f: string) => base + f,
    })) as Vips;
    configureVips(vips);
    return vips;
  })();
  return vipsPromise;
}

/** BMP: libvips has no BMP loader in this build, so the browser decodes it (into sRGB). */
async function decodeWithBrowser(bytes: Uint8Array) {
  const bmp = await createImageBitmap(new Blob([bytes as BlobPart]), { imageOrientation: 'from-image', premultiplyAlpha: 'none' });
  try {
    const c = new OffscreenCanvas(bmp.width, bmp.height);
    const ctx = c.getContext('2d', { colorSpace: 'srgb', willReadFrequently: true });
    if (!ctx) throw new Error('Canvas 2D is not available.');
    ctx.drawImage(bmp, 0, 0);
    const d = ctx.getImageData(0, 0, bmp.width, bmp.height);
    return { data: d.data, width: d.width, height: d.height };
  } finally {
    bmp.close();
  }
}

self.onmessage = async (ev: MessageEvent<ProcessRequest>) => {
  const req = ev.data;
  if (!req || req.type !== 'process') return;
  try {
    const vips = await getVips();
    const r = await runPipeline(vips, {
      bytes: new Uint8Array(req.bytes),
      kind: req.kind,
      nclx: req.nclx,
      icc: req.icc,
      settings: req.settings,
      decodeExternal: (bytes, kind, o) => (kind === 'heic' ? decodeHeic(bytes, o) : decodeWithBrowser(bytes)),
    });
    const jpeg = r.jpeg.buffer as ArrayBuffer;
    const msg: ProcessResponse = { type: 'done', id: req.id, ...r, jpeg };
    self.postMessage(msg, [jpeg]);
  } catch (e) {
    const message = e instanceof Error ? e.message : typeof e === 'string' ? e : 'The image could not be processed (corrupt or unsupported file).';
    const msg: ProcessResponse = { type: 'error', id: req.id, message };
    self.postMessage(msg);
  }
};
