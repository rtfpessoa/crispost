import Vips from 'wasm-vips';
import { beforeAll, describe, expect, it } from 'vitest';
import { adobeRgbIcc, isWideProfile } from '../src/icc';

let vips: Awaited<ReturnType<typeof Vips>>;
beforeAll(async () => {
  vips = await Vips();
}, 60_000);

describe('ICC gamut classification (by primaries)', () => {
  const builtin = (name: string) => vips.Image.black(4, 4, { bands: 3 }).cast('uchar').copy({ interpretation: 'srgb' }).iccTransform(name, { input_profile: 'srgb' }).getBlob('icc-profile-data');
  it('sRGB → not wide; Display P3 / Adobe RGB → wide', () => {
    expect(isWideProfile(builtin('srgb'))).toBe(false);
    expect(isWideProfile(builtin('p3'))).toBe(true);
    expect(isWideProfile(adobeRgbIcc())).toBe(true);
  });
  it('garbage / truncated / non-RGB profiles are not wide and do not throw', () => {
    expect(isWideProfile(new Uint8Array(10))).toBe(false);
    const cmyk = new Uint8Array(200);
    cmyk.set([0x43, 0x4d, 0x59, 0x4b], 16);
    expect(isWideProfile(cmyk)).toBe(false);
  });
  it('the generated Adobe RGB profile is valid for LittleCMS', () => {
    const im = vips.Image.black(8, 8, { bands: 3 }).linear(1, [200, 30, 40]).cast('uchar').copy({ interpretation: 'srgb' }).copy();
    im.setBlob('icc-profile-data', adobeRgbIcc());
    const out = im.iccTransform('srgb', { embedded: true });
    const [r, g] = out.getpoint(2, 2);
    expect(r).toBeGreaterThan(220); // Adobe RGB red is more saturated than sRGB red → clips high
    expect(g).toBeLessThan(40);
  });
});
