import { describe, expect, it } from 'vitest';
import { computeLayout, type LayoutSettings } from '../src/layout';

const base: LayoutSettings = { preset: 'auto', width: 1080, fit: 'pad', anchor: 'center', border: 0, noUpscale: true };

describe('computeLayout', () => {
  it('auto keeps an in-range ratio untouched (no crop, no pad)', () => {
    const L = computeLayout(4000, 3000, base);
    expect([L.outW, L.outH]).toEqual([1080, 810]);
    expect(L.src).toEqual({ x: 0, y: 0, w: 4000, h: 3000 });
    expect(L.cropped || L.padded).toBe(false);
  });

  it('auto clamps a 9:16 phone shot to 3:4 and pads it', () => {
    const L = computeLayout(1080 * 3, 1920 * 3, { ...base, width: 1440 });
    expect([L.outW, L.outH]).toEqual([1440, 1920]);
    expect(L.padded).toBe(true);
    expect(L.dst.h).toBe(1920);
    expect(L.dst.w).toBe(1080);
    expect(L.dst.x).toBe(180);
  });

  it('auto clamps a panorama to 1.91:1 and crops it centred', () => {
    const L = computeLayout(6000, 1000, { ...base, fit: 'crop' });
    expect(L.outW).toBe(1080);
    expect(L.outH).toBe(566);
    const w = Math.round(1000 * (L.outW / L.outH)); // crop matches the exact output ratio
    expect(L.src.w).toBe(w);
    expect(L.src.x).toBe(Math.floor((6000 - w) / 2));
    expect(L.cropped).toBe(true);
  });

  it('crop anchors respect start/end', () => {
    const s = computeLayout(3000, 2000, { ...base, preset: 'square', fit: 'crop', anchor: 'start' });
    expect(s.src).toEqual({ x: 0, y: 0, w: 2000, h: 2000 });
    const e = computeLayout(3000, 2000, { ...base, preset: 'square', fit: 'crop', anchor: 'end' });
    expect(e.src.x).toBe(1000);
  });

  it('presets produce Instagram sizes', () => {
    const big = (p: LayoutSettings['preset'], width = 1080) => {
      const L = computeLayout(8000, 8000, { ...base, preset: p, width });
      return `${L.outW}x${L.outH}`;
    };
    expect(big('portrait34')).toBe('1080x1440');
    expect(big('portrait45')).toBe('1080x1350');
    expect(big('square')).toBe('1080x1080');
    expect(big('landscape')).toBe('1080x566'); // 565 would be 1.9115:1, above the 1.91 limit
    expect(big('story')).toBe('1080x1920');
    expect(big('portrait34', 1440)).toBe('1440x1920');
    expect(big('portrait45', 1440)).toBe('1440x1800');
    expect(big('story', 1440)).toBe('1080x1920'); // stories ignore width
  });

  it('never upscales feed output when noUpscale is on, but keeps the shape', () => {
    const L = computeLayout(800, 1000, { ...base, preset: 'portrait45', width: 1440 });
    expect([L.outW, L.outH]).toEqual([800, 1000]);
    expect(L.dst).toEqual({ x: 0, y: 0, w: 800, h: 1000 });
  });

  it('noUpscale does not go below Instagram minimum width', () => {
    const L = computeLayout(100, 100, { ...base, preset: 'square' });
    expect(L.outW).toBe(320);
  });

  it('stories always come out 1080x1920 even from tiny inputs', () => {
    const L = computeLayout(300, 300, { ...base, preset: 'story' });
    expect([L.outW, L.outH]).toEqual([1080, 1920]);
    expect(L.dst.w).toBe(1080);
  });

  it('border adds uniform margin', () => {
    const L = computeLayout(1000, 1000, { ...base, preset: 'square', border: 0.1, noUpscale: false });
    expect(L.dst).toEqual({ x: 108, y: 108, w: 864, h: 864 });
    expect(L.padded).toBe(true);
  });

  it('pixel ratio never leaves Instagram\'s 3:4 … 1.91:1, for any width or source', () => {
    for (let w = 320; w <= 1440; w += 7) {
      for (const [sw, sh] of [[100000, 1], [1, 100000], [1910, 1000], [3, 4]]) {
        for (const noUpscale of [false, true]) {
          const L = computeLayout(sw, sh, { ...base, width: w, noUpscale });
          expect(L.outW / L.outH).toBeLessThanOrEqual(1.91);
          expect(L.outW / L.outH).toBeGreaterThanOrEqual(0.75);
        }
      }
    }
  });

  it('carousel: small photos are not shrunk, so every slide has the same size', () => {
    const a = computeLayout(4000, 5000, { ...base, width: 1440, forcedRatio: 0.8 });
    const b = computeLayout(640, 800, { ...base, width: 1440, forcedRatio: 0.8 });
    expect([b.outW, b.outH]).toEqual([a.outW, a.outH]);
    const single = computeLayout(640, 800, { ...base, width: 1440, preset: 'portrait45' });
    expect(single.outW).toBe(640); // outside carousel mode "never upscale" still applies
  });

  it('Story at 1440 × 2560 when asked', () => {
    const L = computeLayout(3000, 4000, { ...base, preset: 'story', storyWidth: 1440 });
    expect([L.outW, L.outH]).toEqual([1440, 2560]);
  });

  it('carousel forcedRatio wins over the image ratio', () => {
    const L = computeLayout(3000, 2000, { ...base, forcedRatio: 0.8 });
    expect([L.outW, L.outH]).toEqual([1080, 1350]);
  });

  it('dst always fits inside the canvas', () => {
    for (const [w, h] of [[1, 1], [1, 30000], [30000, 1], [4032, 3024], [3024, 4032], [999, 1001]]) {
      for (const fit of ['crop', 'pad'] as const) {
        for (const preset of ['auto', 'portrait34', 'portrait45', 'square', 'landscape', 'story'] as const) {
          const L = computeLayout(w, h, { ...base, fit, preset, border: 0.05 });
          expect(L.dst.x).toBeGreaterThanOrEqual(0);
          expect(L.dst.y).toBeGreaterThanOrEqual(0);
          expect(L.dst.x + L.dst.w).toBeLessThanOrEqual(L.outW);
          expect(L.dst.y + L.dst.h).toBeLessThanOrEqual(L.outH);
          expect(L.src.x + L.src.w).toBeLessThanOrEqual(w);
          expect(L.src.y + L.src.h).toBeLessThanOrEqual(h);
          expect(L.src.w).toBeGreaterThan(0);
          expect(L.outW / L.outH).toBeGreaterThanOrEqual(0.56);
        }
      }
    }
  });
});
