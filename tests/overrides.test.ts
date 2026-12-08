import { describe, expect, it } from 'vitest';
import { applyOverrides, describeOverrides, diffOverrides, sanitizeOverrides, type PhotoChoices } from '../src/overrides';

const global: PhotoChoices = { fit: 'pad', background: { mode: 'blur', color: '#ffffff' }, anchor: 'center', border: 0, hdr: true, wideColour: true };

describe('per-photo overrides', () => {
  it('stores only what differs from the global settings', () => {
    expect(diffOverrides(global, { ...global })).toEqual({});
    expect(diffOverrides(global, { ...global, fit: 'crop', border: 0.05 })).toEqual({ fit: 'crop', border: 0.05 });
    expect(diffOverrides(global, { ...global, background: { mode: 'color', color: '#000000' } })).toEqual({ background: { mode: 'color', color: '#000000' } });
  });

  it('lets later global changes reach settings the photo did not override', () => {
    const ov = diffOverrides(global, { ...global, fit: 'crop' });
    const later = { ...global, background: { mode: 'color' as const, color: '#000000' }, quality: 95 };
    expect(applyOverrides(later, ov)).toEqual({ ...later, fit: 'crop' });
    expect(applyOverrides(later, undefined)).toBe(later);
  });

  it('accepts only well-formed overrides from storage', () => {
    expect(sanitizeOverrides({ fit: 'crop', border: 0.1, background: { mode: 'color', color: '#ff0000' } })).toEqual({
      fit: 'crop',
      border: 0.1,
      background: { mode: 'color', color: '#ff0000' },
    });
    expect(sanitizeOverrides({ fit: 'stretch', border: 5, background: { mode: 'color', color: 'red;}' }, hdr: 'yes' })).toBeUndefined();
    expect(sanitizeOverrides(null)).toBeUndefined();
    expect(sanitizeOverrides('x')).toBeUndefined();
  });

  it('describes the changes in words', () => {
    expect(describeOverrides({ fit: 'crop', background: { mode: 'color', color: '#000000' }, hdr: false })).toBe('Fill & crop · black background · HDR off');
  });

  it('frame: stored only when chosen, validated from storage, described', () => {
    const frame = { zoom: 0.5, x: 0.2, y: 0.5 };
    expect(diffOverrides(global, { ...global, frame })).toEqual({ frame });
    expect(diffOverrides(global, { ...global, frame: undefined })).toEqual({});
    expect(applyOverrides({ ...global, quality: 90 }, { frame })).toEqual({ ...global, quality: 90, frame });
    expect(sanitizeOverrides({ frame: { zoom: 7, x: -1, y: 0.33333333 } })).toEqual({ frame: { zoom: 2, x: 0, y: 0.3333 } });
    expect(sanitizeOverrides({ frame: { zoom: 'a', x: 0, y: 0 } })).toBeUndefined();
    expect(sanitizeOverrides({ frame: { zoom: NaN, x: 0, y: 0 } })).toBeUndefined();
    expect(describeOverrides({ frame })).toBe('Between fit & fill, moved');
    expect(describeOverrides({ frame: { zoom: 1, x: 0.5, y: 0.5 } })).toBe('Fill & crop');
    expect(describeOverrides({ frame: { zoom: 1.5, x: 0.5, y: 0.5 }, anchor: 'start' })).toBe('Zoomed in ×2.0');
  });
});
