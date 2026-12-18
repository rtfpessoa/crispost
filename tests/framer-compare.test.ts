// Opt-in: does the framing editor's preview match what the converter makes?
// Run e2e/framer.cjs first, then: FRAMER_CASES=<its out-dir> FX=<fixtures-dir> npx vitest run tests/framer-compare.test.ts
import Vips from 'wasm-vips';
import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { decodeHeic } from '../src/heic';
import { configureVips, runPipeline, type Vips as VipsT } from '../src/pipeline';
import type { ProcessSettings } from '../src/protocol';
import { sniff } from '../src/sniff';

const DIR = process.env.FRAMER_CASES;
const FX = process.env.FX;
const run = DIR && FX && existsSync(`${DIR}/cases.json`) ? describe : describe.skip;

run('framing editor preview = converter output', () => {
  it('each case looks the same', async () => {
    const vips = (await Vips({ dynamicLibraries: ['vips-jxl.wasm', 'vips-heif.wasm'] })) as VipsT;
    configureVips(vips);
    const cases = JSON.parse(readFileSync(`${DIR}/cases.json`, 'utf8'));
    for (const c of cases) {
      const bytes = new Uint8Array(readFileSync(`${FX}/${c.file}`));
      const settings: ProcessSettings = {
        preset: c.preset, width: 1080, fit: 'pad', anchor: 'center', border: c.border / 100, noUpscale: false,
        quality: 90, chroma444: true, resampler: 'lanczos3', hdr: false, wideColour: false, sharpen: false,
        background: c.bg === 'blur' ? { mode: 'blur', color: '#ffffff' } : { mode: 'color', color: c.bg },
        frame: c.frame,
      };
      const out = await runPipeline(vips, { bytes, kind: sniff(bytes).kind, settings, decodeExternal: (b, _k, o) => decodeHeic(b, o) });
      expect([out.width, out.height]).toEqual([c.layout.outW, c.layout.outH]);
      vips.operationBlock('VipsForeignLoad', false);
      const shot = vips.Image.newFromBuffer(readFileSync(`${DIR}/${c.name}.png`)).extractBand(0, { n: 3 });
      const conv = vips.Image.newFromBuffer(out.jpeg);
      const small = conv.resize(shot.width / conv.width, { vscale: shot.height / conv.height, kernel: 'linear' });
      const diff = shot.cast('float').subtract(small.cast('float')).abs();
      const mean = diff.avg();
      // Where the photo is (dst), the two should match closely; blur is only approximated in CSS.
      const k = shot.width / c.layout.outW;
      const d = c.layout.dst;
      const inPhoto = diff.crop(Math.ceil(d.x * k) + 2, Math.ceil(d.y * k) + 2, Math.floor(d.w * k) - 4, Math.floor(d.h * k) - 4).avg();
      console.log(`${c.name}: mean |Δ| ${mean.toFixed(2)}, inside the photo ${inPhoto.toFixed(2)}`);
      if (process.env.FRAMER_SAVE) { const { writeFileSync } = await import("node:fs"); writeFileSync(`${DIR}/${c.name}.out.png`, small.cast("uchar").pngsaveBuffer()); }
      expect(inPhoto).toBeLessThan(3);
      expect(mean).toBeLessThan(c.bg === 'blur' ? 6 : 3);
    }
  }, 120_000);
});
