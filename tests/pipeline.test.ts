import Vips from 'wasm-vips';
import { beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { decodeHeic } from '../src/heic';
import { configureVips, fullRange16, metaNumbers, runPipeline, type Vips as VipsT } from '../src/pipeline';
import type { ProcessSettings } from '../src/protocol';
import { sniff } from '../src/sniff';

let vips: VipsT;
beforeAll(async () => {
  vips = (await Vips({ dynamicLibraries: ['vips-jxl.wasm', 'vips-heif.wasm'] })) as VipsT;
}, 60_000);

const S = (o: Partial<ProcessSettings> = {}): ProcessSettings => ({
  preset: 'auto',
  width: 1080,
  fit: 'pad',
  anchor: 'center',
  border: 0,
  noUpscale: false,
  quality: 95,
  chroma444: true,
  resampler: 'lanczos3',
  background: { mode: 'color', color: '#ffffff' },
  hdr: true,
  wideColour: true,
  sharpen: false,
  ...o,
});

/** A test photo: horizontal gradient + a pure-red block (out of nothing special). */
function photo(w: number, h: number) {
  const x = vips.Image.xyz(w, h);
  const r = x.extractBand(0).linear(255 / w, 0);
  const g = x.extractBand(1).linear(255 / h, 0);
  const b = r.linear(-1, 255);
  return r.bandjoin([g, b]).cast('uchar').copy({ interpretation: 'srgb' });
}

const run = (bytes: Uint8Array, settings: ProcessSettings) => {
  const sn = sniff(bytes);
  return runPipeline(vips, { bytes, kind: sn.kind, settings, decodeExternal: (b, _k, o) => decodeHeic(b, o) });
};
/** Test-side decode (the pipeline re-blocks all loaders after each job). */
const load = (b: Uint8Array) => {
  vips.operationBlock('VipsForeignLoad', false);
  for (const l of ['VipsForeignLoadJpeg', 'VipsForeignLoadUhdr']) vips.operationBlock(l, false);
  return vips.Image.newFromBuffer(b);
};
const hasIcc = (im: ReturnType<typeof load>) => im.getTypeof('icc-profile-data') !== 0;

describe('pipeline (libvips)', () => {
  beforeAll(() => configureVips(vips));

  it('sRGB JPEG → exact size, metadata stripped, 4:4:4 progressive', async () => {
    const src = photo(3000, 2000).jpegsaveBuffer({ Q: 95 });
    const out = await run(src, S({ preset: 'portrait45', fit: 'crop' }));
    expect([out.width, out.height]).toEqual([1080, 1350]);
    const im = load(out.jpeg);
    expect([im.width, im.height]).toEqual([1080, 1350]);
    expect(im.getTypeof('exif-data')).toBe(0);
    expect(hasIcc(im)).toBe(false);
    expect(out.colour).toBe('srgb');
    expect(out.hdr).toBe(false);
    expect(im.getString('vips-loader')).toBe('jpegload_buffer');
    expect(im.getInt('interlaced')).toBe(1);
    expect(im.getString('jpeg-chroma-subsample')).toBe('4:4:4');
  });

  it('applies EXIF orientation before cropping', async () => {
    const im = photo(400, 200).copy();
    im.setInt('orientation', 6);
    const out = await run(im.jpegsaveBuffer({ Q: 95, keep: 'exif' }), S({ preset: 'auto' }));
    expect(out.srcW).toBe(200);
    expect(out.srcH).toBe(400);
  });

  it('resamples in linear light (1-px checkerboard → ~188, not 128)', async () => {
    const x = vips.Image.xyz(800, 800);
    const check = x.extractBand(0).add(x.extractBand(1)).remainder(2).linear(255, 0).cast('uchar');
    const rgb = check.bandjoin([check, check]).copy({ interpretation: 'srgb' });
    const out = await run(rgb.pngsaveBuffer(), S({ preset: 'square', width: 400 }));
    const mean = load(out.jpeg).avg();
    expect(mean).toBeGreaterThan(180);
    expect(mean).toBeLessThan(195);
  });

  it('keeps Display P3 for wide-gamut sources (or converts when asked)', async () => {
    const p3 = photo(1200, 1200).iccTransform('p3', { input_profile: 'srgb' }).jpegsaveBuffer({ Q: 95, keep: 'icc' });
    const keep = await run(p3, S({ preset: 'square' }));
    expect(keep.colour).toBe('p3');
    expect(hasIcc(load(keep.jpeg))).toBe(true);
    const conv = await run(p3, S({ preset: 'square', wideColour: false }));
    expect(conv.colour).toBe('srgb');
    expect(hasIcc(load(conv.jpeg))).toBe(false);
  });

  it('flattens transparency onto the chosen colour', async () => {
    const rgba = photo(300, 300).bandjoin(vips.Image.black(300, 300).cast('uchar')); // fully transparent
    const out = await run(rgba.pngsaveBuffer(), S({ preset: 'square', width: 320, background: { mode: 'color', color: '#000000' } }));
    expect(load(out.jpeg).avg()).toBeLessThan(2);
  });

  it('reads gain-map metadata by its real type (wasm-vips getArrayDouble returns garbage for scalars)', () => {
    const uhdr = photo(400, 200).colourspace('scrgb').linear([4, 4, 4], [0, 0, 0]).uhdrsaveBuffer({ Q: 90 });
    const im = load(uhdr);
    expect(metaNumbers(im, 'gainmap-scale-factor')).toEqual([2]); // an int, read as an int
    expect(metaNumbers(im, 'gainmap-max-content-boost')).toHaveLength(3); // a double array
    const cap = metaNumbers(im, 'gainmap-hdr-capacity-max');
    expect(cap).toHaveLength(1);
    expect(cap![0]).toBeGreaterThan(1);
    expect(metaNumbers(im, 'gainmap-no-such-field')).toBeUndefined();
  });

  it('carries an Ultra HDR gain map through crop + resize', async () => {
    const hdr = photo(2000, 1600).colourspace('scrgb').linear([4, 4, 4], [0, 0, 0]);
    const uhdr = hdr.uhdrsaveBuffer({ Q: 95 });
    const out = await run(uhdr, S({ preset: 'square', fit: 'crop' }));
    expect(out.hdr).toBe(true);
    const im = load(out.jpeg);
    expect(im.getString('vips-loader')).toBe('uhdrload_buffer');
    const g = im.gainmap!;
    expect(g.width / im.width).toBeCloseTo(0.5, 1);
    expect(g.height / im.height).toBeCloseTo(0.5, 1);
    expect(g.avg()).toBeGreaterThan(20); // still boosting
  });

  it('pads the gain map with a neutral (no-boost) value', async () => {
    const hdr = photo(2000, 1000).colourspace('scrgb').linear([4, 4, 4], [0, 0, 0]);
    const out = await run(hdr.uhdrsaveBuffer({ Q: 95 }), S({ preset: 'square', fit: 'pad' }));
    const g = load(out.jpeg).gainmap!;
    // Top rows of the gain map are padding → neutral.
    const top = g.crop(0, 0, g.width, Math.floor(g.height * 0.2)).avg();
    const mid = g.crop(0, Math.floor(g.height * 0.4), g.width, Math.floor(g.height * 0.2)).avg();
    expect(top).toBeLessThan(5);
    expect(mid).toBeGreaterThan(20);
  });

  it('drops the gain map when HDR output is off', async () => {
    const uhdr = photo(1200, 1200).colourspace('scrgb').linear([4, 4, 4], [0, 0, 0]).uhdrsaveBuffer({ Q: 95 });
    const out = await run(uhdr, S({ preset: 'square', hdr: false }));
    expect(out.hdr).toBe(false);
    expect(load(out.jpeg).getString('vips-loader')).toBe('jpegload_buffer');
  });

  it('JPEG XL input (SDR) with header dimensions known before decoding', async () => {
    const jxl = photo(1500, 1000).jxlsaveBuffer({ Q: 95 });
    const sn = sniff(jxl);
    expect(sn).toMatchObject({ kind: 'jxl', width: 1500, height: 1000 });
    const out = await run(jxl, S({ preset: 'auto' }));
    expect([out.width, out.height]).toEqual([1080, 720]);
  });

  it('HDR JPEG XL → Ultra HDR (gain map computed)', async () => {
    const jxl = photo(1200, 1500).colourspace('scrgb').linear([3, 3, 3], [0, 0, 0]).jxlsaveBuffer({ Q: 95 });
    const out = await run(jxl, S({ preset: 'portrait45' }));
    expect(out.hdr).toBe(true);
    expect(load(out.jpeg).getString('vips-loader')).toBe('uhdrload_buffer');
    const sdr = await run(jxl, S({ preset: 'portrait45', hdr: false }));
    expect(sdr.hdr).toBe(false);
    expect(load(sdr.jpeg).getString('vips-loader')).toBe('jpegload_buffer');
  });

  it('only the decoder for the sniffed type can run (SVG, TIFF, mislabelled files)', async () => {
    const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>');
    await expect(runPipeline(vips, { bytes: svg, kind: 'jpeg', settings: S() })).rejects.toBeTruthy();
    const tiff = photo(50, 50).tiffsaveBuffer();
    await expect(runPipeline(vips, { bytes: tiff, kind: 'jpeg', settings: S() })).rejects.toBeTruthy();
    // A real JXL that claims to be a JPEG must not reach libjxl.
    const jxl = photo(50, 50).jxlsaveBuffer({ Q: 90 });
    await expect(runPipeline(vips, { bytes: jxl, kind: 'jpeg', settings: S() })).rejects.toBeTruthy();
    // A PNG claimed as PNG is fine.
    await expect(runPipeline(vips, { bytes: photo(50, 50).pngsaveBuffer(), kind: 'png', settings: S({ preset: 'square' }) })).resolves.toBeTruthy();
  });

  it('rejects pixel bombs from the header, before decoding', async () => {
    const big = vips.Image.black(12000, 9000).cast('uchar').pngsaveBuffer({ compression: 9 });
    await expect(run(big, S())).rejects.toThrow(/megapixels/);
  });

  it('HEIC (HEVC) via libheif, keeping its embedded Display P3 profile', async () => {
    const heic = new Uint8Array(readFileSync(new URL('./fixtures/p3.heic', import.meta.url)));
    const sn = sniff(heic);
    expect(sn.kind).toBe('heic');
    expect(sn.icc?.byteLength).toBeGreaterThan(128);
    const out = await run(heic, S({ preset: 'auto', noUpscale: true }));
    expect([out.width, out.height]).toEqual([400, 300]);
    expect(out.colour).toBe('p3');
    const im = load(out.jpeg);
    // the red block keeps its colour (P3 red stays P3 red), and the image isn't black/blank
    const px = im.getpoint(70, 70);
    expect(px[0]).toBeGreaterThan(200);
    expect(px[1]).toBeLessThan(60);
    const srgb = await run(heic, S({ preset: 'auto', noUpscale: true, wideColour: false }));
    expect(srgb.colour).toBe('srgb');
    // P3 red is outside sRGB: converting must clip it to (close to) pure sRGB red.
    const q = load(srgb.jpeg).getpoint(70, 70);
    expect(q[0]).toBeGreaterThan(240);
  });

  it('pads with a blurred copy of the photo', async () => {
    const out = await run(photo(2000, 800).jpegsaveBuffer({ Q: 95 }), S({ preset: 'story', background: { mode: 'blur', color: '#ffffff' } }));
    expect([out.width, out.height]).toEqual([1080, 1920]);
    const im = load(out.jpeg);
    expect(im.crop(0, 0, 1080, 200).deviate()).toBeGreaterThan(2); // not a flat colour
  });
});

describe('framing (Adjust: zoom & position)', () => {
  beforeAll(() => configureVips(vips));
  const px = (im: ReturnType<typeof load>, x: number, y: number) => im.getpoint(x, y).map((v) => Math.round(v));

  it('between fit and fill: sides cropped where x says, photo placed where y says', async () => {
    const src = photo(2000, 500).jpegsaveBuffer({ Q: 95 }); // red rises left → right
    const at = async (x: number, y: number) => load((await run(src, S({ preset: 'portrait45', frame: { zoom: 0.5, x, y } }))).jpeg);
    const left = await at(0, 1);
    expect([left.width, left.height]).toEqual([1080, 1350]);
    expect(px(left, 540, 5)).toEqual([255, 255, 255]); // padding on top (photo pushed to the bottom)
    expect(px(left, 540, 1345)[0]).toBeLessThan(200); // photo at the bottom
    expect(px(left, 3, 1300)[0]).toBeLessThan(8); // left edge of the photo kept
    const right = await at(1, 0);
    expect(px(right, 540, 1345)).toEqual([255, 255, 255]); // padding below
    expect(px(right, 1076, 40)[0]).toBeGreaterThan(247); // right edge of the photo kept
    expect(px(right, 3, 40)[0]).toBeGreaterThan(20); // left part cropped away
  });

  it('zoomed in: both axes cropped, warns when enlarging past the original', async () => {
    const out = await run(photo(1080, 1350).jpegsaveBuffer({ Q: 95 }), S({ preset: 'portrait45', noUpscale: true, frame: { zoom: 1.5, x: 0, y: 0 } }));
    expect([out.width, out.height]).toEqual([1080, 1350]);
    expect(out.warnings.join()).toMatch(/Enlarged ×2\.00/);
    const im = load(out.jpeg);
    expect(px(im, 1076, 3)[0]).toBeLessThan(140); // only the left half of the red ramp
  });

  it('Ultra HDR gain map follows a mixed crop + pad', async () => {
    const hdr = photo(2000, 500).colourspace('scrgb').linear([4, 4, 4], [0, 0, 0]);
    const out = await run(hdr.uhdrsaveBuffer({ Q: 95 }), S({ preset: 'portrait45', frame: { zoom: 0.5, x: 0.2, y: 1 } }));
    expect(out.hdr).toBe(true);
    const im = load(out.jpeg);
    const g = im.gainmap!;
    expect(g.width / im.width).toBeCloseTo(0.5, 1);
    expect(g.height / im.height).toBeCloseTo(0.5, 1);
    expect(g.crop(0, 0, g.width, Math.floor(g.height * 0.1)).avg()).toBeLessThan(5); // padding above: neutral
    expect(g.crop(0, Math.floor(g.height * 0.9), g.width, Math.floor(g.height * 0.1)).avg()).toBeGreaterThan(20); // photo: boost
  });

  it('blurred background around a framed photo', async () => {
    const out = await run(photo(2000, 500).jpegsaveBuffer({ Q: 95 }), S({ preset: 'story', background: { mode: 'blur', color: '#ffffff' }, frame: { zoom: 0.4, x: 0.5, y: 0 } }));
    const im = load(out.jpeg);
    expect([im.width, im.height]).toEqual([1080, 1920]);
    expect(im.crop(0, 1700, 1080, 200).deviate()).toBeGreaterThan(2); // blurred photo below, not flat
  });

  it('preview mode: whole photo, upright, small, full size reported', async () => {
    const src = photo(1500, 1000).jpegsaveBuffer({ Q: 90 });
    const im0 = load(src).copy();
    im0.setInt('orientation', 6);
    const rotated = im0.jpegsaveBuffer({ Q: 90, keep: 'exif' });
    const out = await run(rotated, S({ preset: 'square', fit: 'crop', hdr: false, wideColour: false, quality: 85, preview: 800 }));
    expect([out.srcW, out.srcH]).toEqual([1000, 1500]);
    expect([out.width, out.height]).toEqual([533, 800]);
    expect(out.colour).toBe('srgb');
    const hdrSrc = photo(1000, 500).colourspace('scrgb').linear([4, 4, 4], [0, 0, 0]).uhdrsaveBuffer({ Q: 95 });
    const p = await run(hdrSrc, S({ hdr: false, wideColour: false, preview: 400 }));
    expect([p.width, p.height, p.hdr]).toEqual([400, 200, false]);
  });
});

describe('Ultra HDR XMP (v1.0 compatibility)', () => {
  beforeAll(() => configureVips(vips));
  const latin = (b: Uint8Array) => new TextDecoder('latin1').decode(b);

  it('writes hdrgm XMP in both images and keeps MPF + ISO 21496-1 consistent', async () => {
    const uhdr = photo(1600, 1200).colourspace('scrgb').linear([4, 4, 4], [0, 0, 0]).uhdrsaveBuffer({ Q: 95 });
    const out = await run(uhdr, S({ preset: 'square', fit: 'pad' }));
    const s = latin(out.jpeg);
    expect(s).toContain('hdrgm:Version="1.0"');
    expect(s).toContain('Item:Semantic="GainMap"');
    expect(s).toMatch(/hdrgm:GainMapMax="[0-9.]+"/);
    expect(s).toContain('urn:iso:std:iso:ts:21496:-1');
    // Item:Length must equal the gain-map JPEG's real length, and the MPF must point at it.
    const len = Number(/Item:Length="(\d+)"/.exec(s)![1]);
    const gain = out.jpeg.subarray(out.jpeg.length - len);
    expect([gain[0], gain[1]]).toEqual([0xff, 0xd8]);
    expect(latin(gain)).toContain('hdrgm:HDRCapacityMax');
    // libultrahdr still decodes it as Ultra HDR, with the same gain map size.
    const im = load(out.jpeg);
    expect(im.getString('vips-loader')).toBe('uhdrload_buffer');
    expect(im.gainmap!.width).toBe(Math.round(im.width / 2));
    // and both JPEGs decode on their own (independent of the MPF container)
    expect(load(gain).width).toBe(im.gainmap!.width);
  });

  it('Display P3 + Ultra HDR keeps both the P3 profile and the gain map', async () => {
    const uhdr = photo(1200, 900).colourspace('scrgb').linear([4, 4, 4], [0, 0, 0]).uhdrsaveBuffer({ Q: 95 });
    const base = load(uhdr).copy(); // base + gain map + all gain-map metadata
    // Tag the base as Display P3 (as a Pixel/Samsung wide-gamut Ultra HDR photo would be).
    const p3 = photo(8, 8).iccTransform('p3', { input_profile: 'srgb' });
    base.setBlob('icc-profile-data', p3.getBlob('icc-profile-data'));
    const src = base.uhdrsaveBuffer({ Q: 95, keep: 'icc|gainmap' });
    expect(sniff(src).kind).toBe('jpeg');
    const out = await run(src, S({ preset: 'auto' }));
    expect(out.hdr).toBe(true);
    expect(out.colour).toBe('p3');
    const im = load(out.jpeg);
    expect(im.getString('vips-loader')).toBe('uhdrload_buffer');
    const desc = new TextDecoder('latin1').decode(im.getBlob('icc-profile-data')).replace(/\0/g, '');
    expect(desc).toMatch(/P3/);
    expect(desc).not.toMatch(/sRGB/);
  });

  it('HDR JPEG XL output gets the XMP too', async () => {
    const jxl = photo(800, 1000).colourspace('scrgb').linear([3, 3, 3], [0, 0, 0]).jxlsaveBuffer({ Q: 95 });
    const out = await run(jxl, S({ preset: 'portrait45' }));
    expect(latin(out.jpeg)).toContain('hdrgm:GainMapMax');
  });
});

describe('Apple HDR HEIC (iPhone gain map) → Ultra HDR', () => {
  beforeAll(() => configureVips(vips));
  const fx = (n: string) => new Uint8Array(readFileSync(new URL(`./fixtures/${n}`, import.meta.url)));

  it('converts the aux gain map with headroom from the Apple MakerNote', async () => {
    const out = await run(fx('apple-hdr.heic'), S({ preset: 'auto', noUpscale: true }));
    expect([out.width, out.height]).toEqual([640, 480]);
    expect(out.hdr).toBe(true);
    expect(out.colour).toBe('p3');
    const im = load(out.jpeg);
    expect(im.getString('vips-loader')).toBe('uhdrload_buffer');
    expect(im.getArrayDouble('gainmap-max-content-boost')[0]).toBeCloseTo(2 ** 2.65, 1);
    const g = im.gainmap!;
    const sx = g.width / 640;
    const sy = g.height / 480;
    const block = g.crop(Math.round(60 * sx), Math.round(60 * sy), Math.round(200 * sx), Math.round(120 * sy)).avg();
    const rest = g.crop(Math.round(400 * sx), Math.round(300 * sy), Math.round(200 * sx), Math.round(150 * sy)).avg();
    expect(block).toBeGreaterThan(200);
    expect(rest).toBeLessThan(10);
  });

  it('turns an unrotated gain map with the photo (irot on the primary only), headroom from XMP', async () => {
    const out = await run(fx('apple-hdr-rot.heic'), S({ preset: 'auto', noUpscale: true }));
    expect([out.width, out.height]).toEqual([480, 640]);
    expect(out.hdr).toBe(true);
    const im = load(out.jpeg);
    expect(im.getArrayDouble('gainmap-max-content-boost')[0]).toBeCloseTo(4, 1);
    // The bright block was top-left; a 90° anticlockwise turn puts it bottom-left.
    const g = im.gainmap!;
    const q = (x: number, y: number) => g.crop(Math.round(x * g.width), Math.round(y * g.height), Math.round(g.width / 4), Math.round(g.height / 4)).avg();
    expect(q(0.1, 0.6)).toBeGreaterThan(150);
    expect(q(0.6, 0.1)).toBeLessThan(10);
    // the SDR base agrees: the bright block is bottom-left
    expect(im.crop(60, 400, 80, 120).avg()).toBeGreaterThan(220);
  });

  it('HDR off → plain SDR JPEG from the same HEIC', async () => {
    const out = await run(fx('apple-hdr.heic'), S({ preset: 'auto', hdr: false }));
    expect(out.hdr).toBe(false);
    expect(load(out.jpeg).getString('vips-loader')).toBe('jpegload_buffer');
  });
});

describe('PQ / HLG HDR (AVIF, 10-bit HEIF) → Ultra HDR', () => {
  beforeAll(() => configureVips(vips));
  const PQ = (nits: number) => {
    const m1 = 2610 / 16384, m2 = (2523 / 4096) * 128, c1 = 3424 / 4096, c2 = (2413 / 4096) * 32, c3 = (2392 / 4096) * 32;
    const y = (nits / 10000) ** m1;
    return ((c1 + c2 * y) / (1 + c3 * y)) ** m2;
  };
  /** 10-bit AVIF holding a 100-nit background and a 1000-nit block (as code values). */
  /** 16-bit HDR image (CICP-tagged by libvips) holding a 100-nit background and a 1000-nit block. */
  const hdrImage = (sig: (n: number) => number, transfer: number, primaries = 9) => {
    const bg = vips.Image.black(400, 300).linear(1, Math.round(sig(100) * 65535));
    const block = vips.Image.black(150, 100).linear(1, Math.round(sig(1000) * 65535));
    const one = bg.insert(block, 50, 50).cast('ushort');
    const im = one.bandjoin([one, one]).copy({ interpretation: 'rgb16' });
    im.setInt('cicp-colour-primaries', primaries);
    im.setInt('cicp-transfer-characteristics', transfer);
    im.setInt('cicp-matrix-coefficients', 0);
    im.setInt('cicp-full-range-flag', 1);
    return im;
  };
  const avif = (sig: (n: number) => number, transfer = 16) => hdrImage(sig, transfer).heifsaveBuffer({ compression: 'av1', bitdepth: 10, Q: 95 });
  const runNclx = (bytes: Uint8Array, _transfer: number, settings = S({ preset: 'auto', noUpscale: true })) => run(bytes, settings);

  it('PQ AVIF: highlights go into the gain map, diffuse areas stay in the SDR base', async () => {
    const out = await runNclx(avif(PQ), 16);
    expect(out.hdr).toBe(true);
    const im = load(out.jpeg);
    expect(im.getString('vips-loader')).toBe('uhdrload_buffer');
    const g = im.gainmap!;
    const sx = g.width / 400;
    const gBlock = g.crop(Math.round(80 * sx), Math.round(70 * sx), Math.round(80 * sx), Math.round(50 * sx)).avg();
    const gBg = g.crop(Math.round(250 * sx), Math.round(200 * sx), Math.round(100 * sx), Math.round(80 * sx)).avg();
    expect(gBlock).toBeGreaterThan(gBg + 40);
    // 100 nits ≈ half of reference white → a mid-grey (not black, not clipped) in the base
    const base = im.crop(250, 200, 100, 80).avg();
    expect(base).toBeGreaterThan(110);
    expect(base).toBeLessThan(215);
  });

  it('should keep HDR highlights above SDR white when sharpen is on', async () => {
    const plain = await runNclx(avif(PQ), 16);
    const crisp = await runNclx(avif(PQ), 16, S({ preset: 'auto', noUpscale: true, sharpen: true }));
    expect(crisp.hdr).toBe(true);
    const boost = (o: typeof plain) => load(o.jpeg).getArrayDouble('gainmap-max-content-boost')[0];
    expect(boost(crisp)).toBeGreaterThan(boost(plain) * 0.9); // no clip at 1.0 before the HDR split
  });

  it('HLG AVIF converts too, and HDR off gives a tone-mapped SDR JPEG', async () => {
    const hlg = (nits: number) => {
      // inverse of BT.2100 HLG for grey at a 1000-nit display: scene = (nits/1000)^(1/1.2)
      const e = Math.min(1, (nits / 1000) ** (1 / 1.2));
      const a = 0.17883277, b = 1 - 4 * a, c = 0.5 - a * Math.log(4 * a);
      return e <= 1 / 12 ? Math.sqrt(3 * e) : a * Math.log(12 * e - b) + c;
    };
    const out = await runNclx(avif(hlg, 18), 18);
    expect(out.hdr).toBe(true);
    const sdr = await runNclx(avif(hlg, 18), 18, S({ preset: 'auto', noUpscale: true, hdr: false }));
    expect(sdr.hdr).toBe(false);
    const im = load(sdr.jpeg);
    expect(im.getString('vips-loader')).toBe('jpegload_buffer');
    expect(im.crop(80, 70, 80, 50).avg()).toBeGreaterThan(im.crop(250, 200, 100, 80).avg() + 20);
  });

  it('own SDR base + gain map: boost matches the content, diffuse white stays bright, progressive base, P3 kept', async () => {
    const out = await runNclx(avif(PQ), 16);
    expect(out.colour).toBe('p3'); // BT.2020 source → Display P3 output, not clipped to sRGB
    const im = load(out.jpeg);
    // MozJPEG progressive base (SOF2), not libultrahdr's own baseline encoder
    const sof = (() => { const b = out.jpeg; for (let i = 2; i + 4 < b.length; ) { if (b[i] !== 0xff) return 0; const m = b[i + 1]; if (m >= 0xc0 && m <= 0xc2) return m; i += 2 + ((b[i + 2] << 8) | b[i + 3]); } return 0; })();
    expect(sof).toBe(0xc2);
    const boost = im.getArrayDouble('gainmap-max-content-boost')[0];
    expect(boost).toBeGreaterThan(4.3); // 1000 / 203 ≈ 4.9 (libultrahdr's one-pass mode always wrote 49.3)
    expect(boost).toBeLessThan(5.2);
    expect(im.getDouble('gainmap-hdr-capacity-max')).toBeCloseTo(boost, 3);
    // 203-nit (reference) white must come out near white in the SDR base, not dull grey.
    const white = hdrImage(PQ, 16);
    const flat = white.crop(0, 0, 400, 300).linear(0, Math.round(PQ(203) * 65535)).cast('ushort').copy({ interpretation: 'rgb16' });
    for (const [k, v] of [['cicp-colour-primaries', 9], ['cicp-transfer-characteristics', 16], ['cicp-matrix-coefficients', 0], ['cicp-full-range-flag', 1]] as const) flat.setInt(k, v);
    const withBlock = flat.insert(white.crop(50, 50, 150, 100), 50, 50);
    for (const [k, v] of [['cicp-colour-primaries', 9], ['cicp-transfer-characteristics', 16], ['cicp-matrix-coefficients', 0], ['cicp-full-range-flag', 1]] as const) withBlock.setInt(k, v);
    const o2 = await run(withBlock.heifsaveBuffer({ compression: 'av1', bitdepth: 10, Q: 95 }), S({ preset: 'auto', noUpscale: true }));
    expect(load(o2.jpeg).crop(250, 200, 100, 80).avg()).toBeGreaterThan(235);
  });

  it('integer PQ JPEG XL and 16-bit PNG with cICP are detected as HDR (from the decoder\'s CICP)', async () => {
    const jxl = await run(hdrImage(PQ, 16).jxlsaveBuffer({ lossless: true }), S({ preset: 'auto', noUpscale: true }));
    expect(jxl.hdr).toBe(true);
    expect(load(jxl.jpeg).getString('vips-loader')).toBe('uhdrload_buffer');
    const png = await run(hdrImage(PQ, 16).pngsaveBuffer(), S({ preset: 'auto', noUpscale: true }));
    expect(png.hdr).toBe(true);
  });

  it('10-bit PQ BT.2020 HEIC (libheif, 16-bit decode, nclx from the file) → Ultra HDR', async () => {
    const heic = new Uint8Array(readFileSync(new URL('./fixtures/pq.heic', import.meta.url)));
    const sn = sniff(heic);
    expect(sn.nclx).toMatchObject({ primaries: 9, transfer: 16 });
    const out = await run(heic, S({ preset: 'auto', noUpscale: true }));
    expect(out.hdr).toBe(true);
    const g = load(out.jpeg).gainmap!;
    const sx = g.width / 320;
    expect(g.crop(Math.round(60 * sx), Math.round(60 * sx), Math.round(80 * sx), Math.round(40 * sx)).avg())
      .toBeGreaterThan(g.crop(Math.round(10 * sx), Math.round(180 * sx), Math.round(60 * sx), Math.round(40 * sx)).avg() + 40);
  });
});

describe('colour classification', () => {
  beforeAll(() => configureVips(vips));
  it('camera "Adobe RGB" JPEG (EXIF R03, no ICC) is treated as Adobe RGB, kept wide', async () => {
    const im = photo(800, 600).copy();
    im.setString('exif-ifd2-ColorSpace', '65535');
    im.setString('exif-ifd4-InteroperabilityIndex', 'R03');
    const out = await run(im.jpegsaveBuffer({ Q: 95, keep: 'exif' }), S({ preset: 'auto', noUpscale: true }));
    expect(out.colour).toBe('p3');
    const plain = await run(photo(800, 600).jpegsaveBuffer({ Q: 95 }), S({ preset: 'auto', noUpscale: true }));
    expect(plain.colour).toBe('srgb');
  });
});

describe('resampling quality', () => {
  beforeAll(() => configureVips(vips));
  it('no black halos next to bright edges (anti-ringing in linear light)', async () => {
    // dark grey (30) next to bright (230), downscaled 4032 → 1440: Lanczos undershoot must not reach black.
    const w = 4032, h = 400;
    const x = vips.Image.xyz(w, h).extractBand(0);
    const one = x.more([w / 2]).ifthenelse(230, 30).cast('uchar');
    const rgb = one.bandjoin([one, one]).copy({ interpretation: 'srgb' });
    const out = await run(rgb.pngsaveBuffer(), S({ preset: 'landscape', width: 1440, fit: 'crop' }));
    const im = load(out.jpeg);
    expect(im.min()).toBeGreaterThanOrEqual(26); // JPEG noise only; unclamped linear Lanczos gives ~1
    expect(im.max()).toBeLessThanOrEqual(234);
  });

  /** Dark (30) | bright (230) vertical step, as a PNG. */
  const step = (w: number, h: number) => {
    const one = vips.Image.xyz(w, h).extractBand(0).more([w / 2]).ifthenelse(230, 30).cast('uchar');
    return one.bandjoin([one, one]).copy({ interpretation: 'srgb' }).pngsaveBuffer();
  };
  /** Largest jump between neighbouring pixels along row y (green channel). */
  const steepest = (im: ReturnType<typeof load>, y: number) => {
    let best = 0;
    for (let x = 1; x < im.width; x++) best = Math.max(best, Math.abs(im.getpoint(x, y)[1] - im.getpoint(x - 1, y)[1]));
    return best;
  };

  it('should make edges steeper when sharpen is on', async () => {
    const src = step(4032, 400);
    const s = { preset: 'landscape', width: 1440, fit: 'crop', quality: 100 } as const;
    const soft = load((await run(src, S(s))).jpeg);
    const crisp = load((await run(src, S({ ...s, sharpen: true }))).jpeg);
    expect(steepest(crisp, 100)).toBeGreaterThan(steepest(soft, 100) + 10);
  });

  it('should leave flat areas and the halo bounded when sharpen is on', async () => {
    const out = await run(step(4032, 400), S({ preset: 'landscape', width: 1440, fit: 'crop', quality: 100, sharpen: true }));
    const im = load(out.jpeg);
    expect(Math.abs(im.getpoint(100, 100)[1] - 30)).toBeLessThanOrEqual(1); // far from the edge: untouched
    expect(Math.abs(im.getpoint(1340, 100)[1] - 230)).toBeLessThanOrEqual(1);
    expect(im.min()).toBeGreaterThanOrEqual(30 - 20); // capped boost lands near 12.5; room for JPEG noise
    expect(im.max()).toBeLessThanOrEqual(230 + 18);
  });

  it('should not sharpen the editor preview', async () => {
    const src = step(4032, 400);
    const a = load((await run(src, S({ preview: 800 }))).jpeg);
    const b = load((await run(src, S({ preview: 800, sharpen: true }))).jpeg);
    expect(steepest(b, 50)).toBe(steepest(a, 50));
  });
});

describe('precision & encode', () => {
  beforeAll(() => configureVips(vips));

  it('rounds to the nearest 8-bit value (16-bit source, no resize)', async () => {
    // 90 flat 16-px stripes of arbitrary 16-bit levels; Q100 4:4:4 reproduces flat blocks exactly.
    const w = 1440, h = 1440, n = w / 16;
    const levels = Array.from({ length: n }, (_, i) => (i * 7919 + 123) % 65536);
    const data = new Uint16Array(w * h * 3);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) data.fill(levels[x >> 4], (y * w + x) * 3, (y * w + x) * 3 + 3);
    const src = vips.Image.newFromMemory(data, w, h, 3, vips.BandFormat.ushort).copy({ interpretation: 'rgb16' });
    const out = await run(src.pngsaveBuffer(), S({ preset: 'square', width: 1440, quality: 100 }));
    const im = load(out.jpeg);
    expect([im.width, im.height]).toEqual([w, h]);
    let exact = 0;
    for (let i = 0; i < n; i++) if (im.getpoint(i * 16 + 8, 700)[1] === Math.round(levels[i] / 257)) exact++;
    expect(exact / n).toBeGreaterThanOrEqual(0.97);
  });

  it('10-bit AVIF is rescaled to full 16-bit range (white = 65535, not 65472)', () => {
    const white = vips.Image.black(64, 64, { bands: 3 }).linear(0, 65535).cast('ushort').copy({ interpretation: 'rgb16' });
    const avif = white.heifsaveBuffer({ bitdepth: 10, lossless: true, compression: 'av1' });
    vips.operationBlock('VipsForeignLoad', false);
    const im = vips.Image.newFromBuffer(avif);
    expect(im.format).toBe('ushort');
    expect(im.max()).toBeLessThan(65535); // libheif hands back MSB-aligned samples…
    const T = (i: typeof im) => i;
    expect(fullRange16(im, T).max()).toBe(65535); // …which we rescale
  });

  it('over 8 MB: keeps the highest quality that fits, not a blind step down', async () => {
    // A very noisy 1440×2560 story: Q100 4:4:4 is over 8 MB.
    const w = 1440, h = 2560;
    const n3 = () => vips.Image.gaussnoise(w, h, { sigma: 45, mean: 128 });
    const noisy = n3().bandjoin([n3(), n3()]).cast('uchar').copy({ interpretation: 'srgb' });
    const out = await run(noisy.pngsaveBuffer(), S({ preset: 'story', storyWidth: 1440, quality: 100 }));
    expect(out.jpeg.byteLength).toBeLessThanOrEqual(8 * 1024 * 1024);
    expect(out.quality).toBeLessThan(100);
    expect(out.quality).toBeGreaterThanOrEqual(95);
  }, 300_000);

  it('a still GIF is not reported as animated', async () => {
    const gif = photo(300, 300).gifsaveBuffer();
    const out = await run(gif, S());
    expect(out.warnings.join(' ')).not.toMatch(/Animated/);
  });
});

describe('HEIC chroma upsampling', () => {
  it('is smooth (bilinear), not 2×2 colour blocks (nearest neighbour)', async () => {
    const d = await decodeHeic(new Uint8Array(readFileSync(new URL('./fixtures/p3.heic', import.meta.url))), {});
    const { data, width, height } = d;
    let within = 0, across = 0;
    // chroma proxy R−G: with nearest-neighbour upsampling it is identical inside each 2-px pair.
    for (let y = 0; y < height; y++)
      for (let x = 0; x + 2 < width; x += 2) {
        const i = (y * width + x) * 4;
        const c = (k: number) => data[k] - data[k + 1];
        within += Math.abs(c(i) - c(i + 4));
        across += Math.abs(c(i + 4) - c(i + 8));
      }
    expect(within / across).toBeGreaterThan(0.15); // nearest neighbour gives ~0.01
  });
});
