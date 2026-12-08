import { describe, expect, it } from 'vitest';
import { batches, detectPlatform, steps } from '../src/post-help';

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const IPAD_DESKTOP_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
const PIXEL = 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';

describe('posting help', () => {
  it('detects platforms, including iPads that report a Mac', () => {
    expect(detectPlatform(IPHONE, 5, true)).toBe('ios');
    expect(detectPlatform(IPAD_DESKTOP_UA, 5, true)).toBe('ios');
    expect(detectPlatform(IPAD_DESKTOP_UA, 0, false)).toBe('desktop');
    expect(detectPlatform(PIXEL, 5, true)).toBe('android');
  });

  it('splits Stories into batches Instagram’s picker can take', () => {
    expect(batches(3)).toEqual(['1–3']);
    expect(batches(10)).toEqual(['1–10']);
    expect(batches(11)).toEqual(['1–10', '11']);
    expect(batches(25)).toEqual(['1–10', '11–20', '21–25']);
  });

  it('tells iPhone users to save all and multi-select in order, in batches of 10', () => {
    const s = steps('story', 12, 'ios').join(' ');
    expect(s).toContain('Save 12 Images');
    expect(s).toContain('in order, 1 → 12');
    expect(s).toContain('post 1–10, then 11–12');
    expect(s).toContain('Separate');
  });

  it('offers step-by-step sharing on Android and phone-only posting on desktop', () => {
    expect(steps('story', 4, 'android')[0]).toContain('Share story 1 of 4');
    expect(steps('story', 4, 'desktop').join(' ')).toContain('only posts Stories from its phone app');
    expect(steps('carousel', 5, 'desktop').join(' ')).toContain('Original');
    expect(steps('carousel', 5, 'desktop')[0]).toContain('carousel');
    expect(steps('post', 2, 'desktop')[0]).toContain('one photo per post');
    expect(steps('reel', 1, 'ios').join(' ')).toContain('Edit cover');
  });
});
