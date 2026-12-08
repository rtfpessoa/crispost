import { describe, expect, it } from 'vitest';
import { computeLayout, frameFromFit, frameGeometry, scaleFor, zoomFor, ZOOM_IN, type Frame, type LayoutSettings } from '../src/layout';
import type { PresetId } from '../src/presets';

const base: LayoutSettings = { preset: 'portrait45', width: 1080, fit: 'pad', anchor: 'center', border: 0, noUpscale: false };
const withFrame = (frame: Frame, s: Partial<LayoutSettings> = {}): LayoutSettings => ({ ...base, ...s, frame });

// Small deterministic PRNG so failures reproduce.
function rng(seed: number) {
  return () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
}

describe('frame: zoom & position', () => {
  it('frame equal to fit/anchor gives exactly the old layout', () => {
    for (const fit of ['pad', 'crop'] as const)
      for (const anchor of ['start', 'center', 'end'] as const)
        for (const [w, h] of [[3000, 2000], [1000, 3000], [8000, 2000], [1171, 2533], [640, 800]]) {
          const s = { ...base, preset: 'square' as PresetId, fit, anchor };
          expect(computeLayout(w, h, { ...s, frame: frameFromFit(fit, anchor) })).toEqual(computeLayout(w, h, s));
        }
  });

  it('zoom 0 shows the whole photo, zoom 1 fills the frame', () => {
    const fit = computeLayout(8000, 2000, withFrame({ zoom: 0, x: 0.5, y: 0.5 }));
    expect(fit.src).toEqual({ x: 0, y: 0, w: 8000, h: 2000 });
    expect(fit.padded && !fit.cropped).toBe(true);
    const fill = computeLayout(8000, 2000, withFrame({ zoom: 1, x: 0.5, y: 0.5 }));
    expect(fill.dst).toEqual({ x: 0, y: 0, w: 1080, h: 1350 });
    expect(fill.cropped && !fill.padded).toBe(true);
  });

  it('between fit and fill: one axis cropped, the other padded', () => {
    const L = computeLayout(8000, 2000, withFrame({ zoom: 0.5, x: 0.5, y: 0.5 }));
    expect(L.cropped && L.padded).toBe(true);
    expect(L.dst.w).toBe(1080); // full width, cropped sides
    expect(L.dst.h).toBeGreaterThan(270);
    expect(L.dst.h).toBeLessThan(1350);
    expect(L.src.h).toBe(2000);
    expect(L.src.w).toBeLessThan(8000);
    // Geometric middle: scale = sqrt(contain·cover).
    const g = frameGeometry(8000, 2000, base);
    expect(L.dst.h / 2000).toBeCloseTo(Math.sqrt(g.contain * g.cover), 3);
  });

  it('x pans the cropped axis, y places the padded one', () => {
    const at = (x: number, y: number) => computeLayout(8000, 2000, withFrame({ zoom: 0.5, x, y }));
    const tl = at(0, 0);
    const br = at(1, 1);
    expect(tl.src.x).toBe(0);
    expect(br.src.x).toBe(8000 - br.src.w);
    expect(tl.dst.y).toBe(0);
    expect(br.dst.y).toBe(1350 - br.dst.h);
    expect(at(0.5, 0.5).src.x).toBe(Math.floor((8000 - tl.src.w) / 2));
  });

  it('zoom past fill crops both axes, up to ZOOM_IN× and no further', () => {
    const L = computeLayout(4000, 5000, withFrame({ zoom: 2, x: 0.5, y: 0.5 }));
    expect(L.src.w).toBe(1000);
    expect(L.src.h).toBe(1250);
    expect(L.dst).toEqual({ x: 0, y: 0, w: 1080, h: 1350 });
    expect(computeLayout(4000, 5000, withFrame({ zoom: 9, x: 0.5, y: 0.5 }))).toEqual(L);
  });

  it('same ratio: zoom ≤ 1 is the whole photo, zoom-in still works', () => {
    for (const zoom of [0, 0.3, 1]) expect(computeLayout(4000, 5000, withFrame({ zoom, x: 0, y: 1 })).src).toEqual({ x: 0, y: 0, w: 4000, h: 5000 });
    const L = computeLayout(4000, 5000, withFrame({ zoom: 1.5, x: 1, y: 0 }));
    expect(L.src.x + L.src.w).toBe(4000);
    expect(L.src.y).toBe(0);
  });

  it('border: the frame lives inside it', () => {
    const L = computeLayout(8000, 2000, withFrame({ zoom: 0.5, x: 1, y: 1 }, { border: 0.05 }));
    expect(L.dst.x).toBe(54);
    expect(L.dst.x + L.dst.w).toBe(1080 - 54);
    expect(L.dst.y + L.dst.h).toBe(1350 - 54);
  });

  it('never upscale: output size is what fill gives; zooming in enlarges instead of shrinking the canvas', () => {
    const small = (zoom: number) => computeLayout(640, 800, withFrame({ zoom, x: 0.5, y: 0.5 }, { noUpscale: true }));
    expect(small(1).outW).toBe(640);
    expect(small(2).outW).toBe(640);
    expect(small(2).src.w).toBe(160);
    const L = computeLayout(1200, 1500, withFrame({ zoom: 2, x: 0.5, y: 0.5 }, { noUpscale: true }));
    expect(L.outW).toBe(1080);
    const c = computeLayout(1200, 1500, withFrame({ zoom: 2, x: 0.5, y: 0.5 }, { noUpscale: true, forcedRatio: 0.8 }));
    expect(c.outW).toBe(1080);
    const st = computeLayout(1200, 1500, withFrame({ zoom: 2, x: 0.5, y: 0.5 }, { noUpscale: true, preset: 'story' }));
    expect([st.outW, st.outH]).toEqual([1080, 1920]);
  });

  it('bad values are clamped, never thrown', () => {
    for (const f of [{ zoom: NaN, x: NaN, y: NaN }, { zoom: -3, x: -1, y: 7 }, { zoom: Infinity, x: 0.5, y: 0.5 }])
      expect(() => computeLayout(3000, 2000, withFrame(f))).not.toThrow();
  });

  it('scaleFor / zoomFor are inverses', () => {
    for (const [c, C] of [[0.1, 0.4], [0.27, 0.27], [1, 1.6]])
      for (const z of [0, 0.25, 0.5, 1, 1.4, 2]) {
        const zz = zoomFor(scaleFor(z, c, C), c, C);
        expect(c === C && z < 1 ? 1 : zz).toBeCloseTo(c === C && z < 1 ? 1 : z, 9);
      }
    expect(scaleFor(2, 0.1, 0.4)).toBeCloseTo(0.4 * ZOOM_IN, 9);
  });

  it('random sizes, presets and frames: rects valid, aspect kept, monotonic zoom', () => {
    const r = rng(42);
    const presets: PresetId[] = ['auto', 'square', 'portrait45', 'portrait34', 'landscape', 'story'];
    for (let i = 0; i < 4000; i++) {
      const w = 1 + Math.floor(r() ** 2 * 9000);
      const h = 1 + Math.floor(r() ** 2 * 9000);
      const s: LayoutSettings = {
        ...base,
        preset: presets[Math.floor(r() * presets.length)],
        width: [1080, 1440][Math.floor(r() * 2)],
        border: r() < 0.3 ? r() * 0.15 : 0,
        noUpscale: r() < 0.5,
        storyWidth: r() < 0.5 ? 1440 : 1080,
      };
      const f = { zoom: r() * 2, x: r(), y: r() };
      const L = computeLayout(w, h, { ...s, frame: f });
      const ints = [L.outW, L.outH, L.src.x, L.src.y, L.src.w, L.src.h, L.dst.x, L.dst.y, L.dst.w, L.dst.h];
      expect(ints.every(Number.isInteger)).toBe(true);
      expect(L.src.w >= 1 && L.src.h >= 1 && L.src.x >= 0 && L.src.y >= 0).toBe(true);
      expect(L.src.x + L.src.w <= w && L.src.y + L.src.h <= h).toBe(true);
      expect(L.dst.w >= 1 && L.dst.h >= 1 && L.dst.x >= 0 && L.dst.y >= 0).toBe(true);
      expect(L.dst.x + L.dst.w <= L.outW && L.dst.y + L.dst.h <= L.outH).toBe(true);
      // Aspect kept: horizontal and vertical scale agree within rounding (1 px each side) + 0.2 %.
      const sx = L.dst.w / L.src.w;
      const sy = L.dst.h / L.src.h;
      const tol = 1 / Math.min(L.src.w, L.src.h, L.dst.w, L.dst.h) + 1 / Math.min(L.src.w, L.src.h) + 0.0021;
      if (Math.min(L.src.w, L.src.h, L.dst.w, L.dst.h) >= 20) expect(Math.abs(sx / sy - 1)).toBeLessThanOrEqual(tol * 1.5);
      // More zoom never shows more of the photo.
      const M = computeLayout(w, h, { ...s, frame: { ...f, zoom: Math.min(2, f.zoom + 0.2) } });
      expect(M.src.w * M.src.h).toBeLessThanOrEqual(L.src.w * L.src.h);
    }
  });
});
