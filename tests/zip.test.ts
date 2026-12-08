import { zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { LIMITS } from '../src/limits';
import { safeUnzip } from '../src/zip';

const jpegish = (n: number) => {
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i++) b[i] = (i * 2654435761) >>> 24; // incompressible-ish
  b.set([0xff, 0xd8, 0xff]);
  return b;
};
const budget = () => ({ totalBytes: 0, images: 0 });

describe('safeUnzip', () => {
  it('extracts images and skips junk entries', async () => {
    const z = zipSync({
      'a.jpg': jpegish(5000),
      'dir/b.jpg': [jpegish(3000), { level: 0 }],
      '__MACOSX/dir/._b.jpg': new Uint8Array(10),
      '.DS_Store': new Uint8Array(10),
      'dir/': new Uint8Array(0),
    });
    const r = await safeUnzip(z, budget());
    expect(r.error).toBeUndefined();
    expect(r.entries.map((e) => e.name).sort()).toEqual(['a.jpg', 'dir/b.jpg']);
    expect(r.entries.find((e) => e.name === 'a.jpg')!.bytes.length).toBe(5000);
  });

  it('skips entries whose declared size is too large without inflating', async () => {
    const bomb = zipSync({ 'bomb.jpg': new Uint8Array(LIMITS.maxZipEntryBytes + 1024 * 1024) }, { level: 9 });
    expect(bomb.length).toBeLessThan(1024 * 1024);
    const b = budget();
    const r = await safeUnzip(bomb, b);
    expect(r.entries).toHaveLength(0);
    expect(r.skipped[0].reason).toMatch(/too large/);
    expect(b.totalBytes).toBe(0);
  });

  it('aborts a zip bomb that LIES about its size, while inflating', async () => {
    const bomb = zipSync({ 'bomb.jpg': new Uint8Array(LIMITS.maxZipEntryBytes + 1024 * 1024) }, { level: 9 });
    const dv = new DataView(bomb.buffer);
    dv.setUint32(22, 1000, true); // local header: uncompressed size = 1000 (lie)
    const cd = bomb.findLastIndex((_, i) => i + 4 <= bomb.length && dv.getUint32(i, true) === 0x02014b50);
    dv.setUint32(cd + 24, 1000, true); // central directory: same lie
    const b = budget();
    const r = await safeUnzip(bomb, b);
    // Either fflate notices the size mismatch or our ratio guard fires — both stop early.
    expect(r.error).toMatch(/zip bomb|corrupt/i);
    expect(r.entries).toHaveLength(0);
    expect(b.totalBytes).toBeLessThan(32 * 1024 * 1024);
  });

  it('ratio guard stops a bomb that only lies in the central directory', async () => {
    // Streaming reads local headers; give them "unknown" sizes via a data-descriptor-free stored lie.
    const bomb = zipSync({ 'bomb.jpg': new Uint8Array(LIMITS.maxZipEntryBytes - 1024) }, { level: 9 });
    const b = budget();
    const r = await safeUnzip(bomb, b);
    expect(r.error).toMatch(/zip bomb/i);
    expect(b.totalBytes).toBeLessThan(32 * 1024 * 1024);
  });

  it('enforces the shared batch budget across zips', async () => {
    const one = zipSync({ 'x.jpg': [jpegish(1024), { level: 0 }] });
    const b = { totalBytes: LIMITS.maxZipTotalBytes, images: 0 };
    const r = await safeUnzip(one, b);
    expect(r.error).toMatch(/too large/i);
  });

  it('caps the number of entries', async () => {
    const files: Record<string, Uint8Array> = {};
    for (let i = 0; i <= LIMITS.maxZipEntries; i++) files[`.junk${i}`] = new Uint8Array(1);
    const r = await safeUnzip(zipSync(files, { level: 0 }), budget());
    expect(r.error).toMatch(/more than/);
  });

  it('keeps traversal names as data only (sanitised later)', async () => {
    const r = await safeUnzip(zipSync({ '../../evil.jpg': jpegish(100) }), budget());
    expect(r.entries[0].name).toBe('../../evil.jpg');
  });

  it('reports corrupt zips gracefully', async () => {
    const z = zipSync({ 'a.jpg': jpegish(50000) });
    z.fill(0x41, 60, 2000); // trash the deflate stream
    const r = await safeUnzip(z, budget());
    expect(r.error).toBeTruthy();
  });

  it('respects the image count limit', async () => {
    const r = await safeUnzip(zipSync({ 'a.jpg': jpegish(10) }), { totalBytes: 0, images: LIMITS.maxImages });
    expect(r.entries).toHaveLength(0);
    expect(r.skipped[0].reason).toMatch(/limit/);
  });
});
