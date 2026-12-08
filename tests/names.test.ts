import { describe, expect, it } from 'vitest';
import { safeBaseName, uniqueNamer } from '../src/names';

describe('safeBaseName', () => {
  it('strips paths and traversal', () => {
    expect(safeBaseName('../../etc/passwd')).toBe('passwd');
    expect(safeBaseName('..\\..\\Windows\\win.ini')).toBe('win');
    expect(safeBaseName('/abs/path/IMG_0001.HEIC')).toBe('IMG_0001');
  });
  it('removes control and markup characters', () => {
    expect(safeBaseName('a\u0000b‮<script>"x".jpg')).toBe('a_b_script_x');
  });
  it('keeps unicode letters', () => {
    expect(safeBaseName('Praia Açores 東京.jpg')).toBe('Praia_Açores_東京');
  });
  it('falls back for empty / dot names', () => {
    expect(safeBaseName('.....')).toBe('image');
    expect(safeBaseName('')).toBe('image');
  });
  it('limits length', () => {
    expect(Array.from(safeBaseName('x'.repeat(500) + '.jpg')).length).toBe(80);
  });
});

describe('uniqueNamer', () => {
  it('dedupes case-insensitively', () => {
    const n = uniqueNamer();
    expect(n('a.jpg')).toBe('a.jpg');
    expect(n('A.jpg')).toBe('A-2.jpg');
    expect(n('a.jpg')).toBe('a-3.jpg');
  });
});
