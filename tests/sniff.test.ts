import { describe, expect, it } from 'vitest';
import { sniff } from '../src/sniff';

const bytes = (...parts: (number[] | string)[]) => {
  const out: number[] = [];
  for (const p of parts) typeof p === 'string' ? out.push(...Array.from(p, (c) => c.charCodeAt(0))) : out.push(...p);
  while (out.length < 64) out.push(0);
  return new Uint8Array(out);
};
const u32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const u16 = (n: number) => [(n >>> 8) & 255, n & 255];

describe('sniff', () => {
  it('PNG', () => {
    expect(sniff(bytes([0x89], 'PNG', [13, 10, 26, 10], u32(13), 'IHDR', u32(4000), u32(3000)))).toEqual({ kind: 'png', width: 4000, height: 3000 });
  });
  it('JPEG with APP segments before SOF2', () => {
    const b = bytes([0xff, 0xd8], [0xff, 0xe1], u16(8), [1, 2, 3, 4, 5, 6], [0xff, 0xc2], u16(17), [8], u16(3024), u16(4032), [3]);
    expect(sniff(b)).toEqual({ kind: 'jpeg', height: 3024, width: 4032 });
  });
  it('JPEG skips DHT (C4) which is not a SOF', () => {
    const b = bytes([0xff, 0xd8], [0xff, 0xc4], u16(4), [0, 0], [0xff, 0xc0], u16(17), [8], u16(10), u16(20), [3]);
    expect(sniff(b)).toEqual({ kind: 'jpeg', height: 10, width: 20 });
  });
  it('GIF', () => {
    expect(sniff(bytes('GIF89a', [0x40, 0x01, 0xf0, 0x00]))).toEqual({ kind: 'gif', width: 320, height: 240 });
  });
  it('WebP VP8X', () => {
    const w = 5000 - 1, h = 3000 - 1;
    const b = bytes('RIFF', [0, 0, 0, 0], 'WEBP', 'VP8X', [10, 0, 0, 0], [0, 0, 0, 0], [w & 255, (w >> 8) & 255, w >> 16, h & 255, (h >> 8) & 255, h >> 16]);
    expect(sniff(b)).toEqual({ kind: 'webp', width: 5000, height: 3000 });
  });
  it('HEIC via ftyp + ispe', () => {
    const b = bytes(u32(24), 'ftyp', 'heic', u32(0), 'mif1', 'heic', u32(20), 'ispe', u32(0), u32(4032), u32(3024));
    expect(sniff(b)).toEqual({ kind: 'heic', width: 4032, height: 3024 });
  });
  it('AVIF beats mif1', () => {
    const b = bytes(u32(24), 'ftyp', 'mif1', u32(0), 'mif1', 'avif', u32(20), 'ispe', u32(0), u32(100), u32(50));
    expect(sniff(b).kind).toBe('avif');
  });
  it('ZIP', () => {
    expect(sniff(bytes('PK', [3, 4])).kind).toBe('zip');
  });
  it('rejects SVG / HTML / PDF / TIFF disguised as anything', () => {
    expect(sniff(bytes('<svg xmlns="http://www.w3.org/2000/svg">')).kind).toBe('unknown');
    expect(sniff(bytes('<!doctype html><script>')).kind).toBe('unknown');
    expect(sniff(bytes('%PDF-1.7')).kind).toBe('unknown');
    expect(sniff(bytes('II*', [0])).kind).toBe('unknown');
  });
  it('does not crash on truncated input', () => {
    expect(sniff(new Uint8Array([0xff, 0xd8, 0xff])).kind).toBe('unknown');
    expect(sniff(bytes([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xff])).kind).toBe('jpeg');
  });
});
