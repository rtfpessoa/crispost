import { describe, expect, it } from 'vitest';
import { appleGainToRecovery, appleHeadroom, appleMakerTags, xmpHeadroom } from '../src/heic-gain';

describe('Apple gain map maths', () => {
  it('headroom follows Apple\'s published piecewise formula', () => {
    expect(appleHeadroom(1.2, 0.005)).toBeCloseTo(2 ** 2.65, 6);
    expect(appleHeadroom(1.2, 0.5)).toBeCloseTo(2 ** (2.303 - 0.303 * 0.5), 6);
    expect(appleHeadroom(0.5, 0.005)).toBeCloseTo(2 ** 1.7, 6);
    expect(appleHeadroom(0.5, 8)).toBe(2 ** Math.max(0, 1.601 - 0.808)); // clamps at ≥ 0 stops
    expect(appleHeadroom(1.5, 20)).toBe(1);
  });

  it('recovery map reproduces Apple\'s HDR exactly: H^r = 1 + (H−1)·rec709⁻¹(v)', () => {
    const H = 4;
    const v = new Uint8Array(256).map((_, i) => i);
    const r = appleGainToRecovery(v, H);
    expect(r[0]).toBe(0);
    expect(r[255]).toBe(255);
    for (const i of [32, 100, 180, 230]) {
      const x = i / 255;
      const g = x < 0.081 ? x / 4.5 : ((x + 0.099) / 1.099) ** (1 / 0.45);
      const want = 1 + (H - 1) * g;
      expect(H ** (r[i] / 255) / want).toBeCloseTo(1, 1); // within 8-bit quantisation
    }
  });

  it('reads XMP headroom in element and attribute form', () => {
    expect(xmpHeadroom('<HDRGainMap:HDRGainMapHeadroom>3.586325</HDRGainMap:HDRGainMapHeadroom>')).toBeCloseTo(3.586325);
    expect(xmpHeadroom('HDRGainMap:HDRGainMapHeadroom="5.65"')).toBeCloseTo(5.65);
    expect(xmpHeadroom('nothing')).toBeUndefined();
  });

  it('MakerNote parser rejects truncated / hostile Exif without throwing', () => {
    expect(appleMakerTags(new Uint8Array(4))).toBeUndefined();
    expect(appleMakerTags(new Uint8Array([0, 0, 0, 0, 0x4d, 0x4d, 0, 42, 0xff, 0xff, 0xff, 0xff]))).toBeUndefined();
    const junk = new Uint8Array(4096).map((_, i) => (i * 7919) & 255);
    junk.set([0, 0, 0, 0, 0x4d, 0x4d, 0, 42, 0, 0, 0, 8]);
    expect(() => appleMakerTags(junk)).not.toThrow();
  });
});

import { hlgToScene, pqToNits } from '../src/hdr-transfer';
describe('HDR transfer functions', () => {
  it('PQ: 0.5806 ≈ 203 cd/m², 1.0 = 10000 cd/m²', () => {
    expect(pqToNits(0.5806)).toBeGreaterThan(200);
    expect(pqToNits(0.5806)).toBeLessThan(206);
    expect(pqToNits(1)).toBeCloseTo(10000, 0);
    expect(pqToNits(0)).toBe(0);
  });
  it('HLG: 0.5 → 1/12, 1.0 → 1, 75% → ~0.265 (reference white)', () => {
    expect(hlgToScene(0.5)).toBeCloseTo(1 / 12, 6);
    expect(hlgToScene(1)).toBeCloseTo(1, 4);
    expect(hlgToScene(0.75)).toBeCloseTo(0.2647, 3);
  });
});
