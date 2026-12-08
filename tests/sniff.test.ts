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

describe('sniff: JPEG XL', () => {
  // Build a SizeHeader bit stream (LSB-first) for tests.
  const jxl = (fields: [number, number][]) => {
    const out = [0xff, 0x0a];
    let acc = 0, n = 0;
    for (const [value, width] of fields) for (let i = 0; i < width; i++) {
      acc |= ((value >> i) & 1) << n++;
      if (n === 8) { out.push(acc); acc = 0; n = 0; }
    }
    if (n) out.push(acc);
    while (out.length < 64) out.push(0);
    return new Uint8Array(out);
  };
  it('small (div8) header with explicit width', () => {
    // small=1, h=(9+1)*8=80, ratio=0, w=(19+1)*8=160
    expect(sniff(jxl([[1, 1], [9, 5], [0, 3], [19, 5]]))).toEqual({ kind: 'jxl', width: 160, height: 80 });
  });
  it('large header with ratio 16:9', () => {
    // small=0, sel=1 (13 bits) h-1=2159, ratio=5 → w = floor(2160*16/9) = 3840
    expect(sniff(jxl([[0, 1], [1, 2], [2159, 13], [5, 3]]))).toEqual({ kind: 'jxl', width: 3840, height: 2160 });
  });
  it('large header with explicit 30-bit width', () => {
    expect(sniff(jxl([[0, 1], [0, 2], [299, 9], [0, 3], [3, 2], [99999, 30]]))).toEqual({ kind: 'jxl', width: 100000, height: 300 });
  });
  it('container with jxlp parts', () => {
    const cs = jxl([[1, 1], [0, 5], [1, 3]]).slice(0, 8); // 8×8
    const box = (type: string, payload: number[]) => [...u32(8 + payload.length), ...Array.from(type, (c) => c.charCodeAt(0)), ...payload];
    const bytes = new Uint8Array([...u32(12), ...Array.from('JXL ', (c) => c.charCodeAt(0)), 0x0d, 0x0a, 0x87, 0x0a,
      ...box('ftyp', [...Array.from('jxl ', (c) => c.charCodeAt(0)), 0, 0, 0, 0, ...Array.from('jxl ', (c) => c.charCodeAt(0))]),
      ...box('jxlp', [0, 0, 0, 0, ...cs]), ...new Array(32).fill(0)]);
    expect(sniff(bytes)).toEqual({ kind: 'jxl', width: 8, height: 8 });
  });
});

describe('sniff: HEIF colour', () => {
  it('reads nclx primaries / transfer', () => {
    const b = bytes(u32(24), 'ftyp', 'avif', u32(0), 'mif1', 'avif', u32(20), 'ispe', u32(0), u32(100), u32(50), u32(19), 'colr', 'nclx', u16(9), u16(16), u16(9), [0x80]);
    expect(sniff(b)).toEqual({ kind: 'avif', width: 100, height: 50, nclx: { primaries: 9, transfer: 16 } });
  });
});
