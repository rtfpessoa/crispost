/** Turn an untrusted (possibly path-like) file name into a safe, short base name. */
export function safeBaseName(name: string): string {
  let n = String(name);
  n = n.split(/[\\/]/).pop() ?? '';
  n = n.normalize('NFC');
  n = n.replace(/\.[^.]{1,10}$/, ''); // drop extension
  n = n.replace(/[^\p{L}\p{N} ._-]+/gu, '_'); // allow-list characters (drops control chars, quotes, etc.)
  n = n.replace(/[\s_]+/g, '_').replace(/^[._-]+|[._-]+$/g, '');
  n = Array.from(n).slice(0, 80).join('');
  return n || 'image';
}

/** Returns a function that hands out unique names (case-insensitive). */
export function uniqueNamer(): (name: string) => string {
  const used = new Set<string>();
  return (name: string) => {
    const dot = name.lastIndexOf('.');
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : '';
    let candidate = name;
    for (let i = 2; used.has(candidate.toLowerCase()); i++) candidate = `${stem}-${i}${ext}`;
    used.add(candidate.toLowerCase());
    return candidate;
  };
}
