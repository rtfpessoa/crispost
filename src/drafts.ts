/**
 * Drafts: a prepared batch (originals, finished JPEGs, order and settings) kept in this browser's
 * IndexedDB so it can be posted later. Nothing leaves the device. Saved only when the user taps
 * "Save draft"; deleted with "Delete".
 *
 * Bytes are stored as ArrayBuffers (not Blobs) for the widest IndexedDB support.
 */

export interface DraftResult {
  jpeg: ArrayBuffer;
  stem: string;
  width: number;
  height: number;
  quality: number;
  hdr: boolean;
  colour: 'srgb' | 'p3';
  warnings: string[];
}

export interface DraftItem {
  name: string;
  kind: string;
  bytes: ArrayBuffer;
  width: number;
  height: number;
  overrides?: unknown; // per-photo Adjust choices; checked on load (overrides.ts → sanitizeOverrides)
  result?: DraftResult;
}

export interface Draft {
  id: string;
  saved: number; // ms since epoch
  type: string; // post type
  settings: Record<string, string | boolean>;
  items: DraftItem[];
}

/** What the list shows, without loading every photo. */
export interface DraftSummary {
  id: string;
  saved: number;
  type: string;
  count: number;
  bytes: number;
  thumb?: ArrayBuffer;
}

const DB = 'crispost';
const STORE = 'drafts';
const SUMMARIES = 'draft-summaries';

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'id' });
      if (!db.objectStoreNames.contains(SUMMARIES)) db.createObjectStore(SUMMARIES, { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('Draft storage is busy in another tab.'));
  });
}

async function tx<T>(mode: IDBTransactionMode, fn: (t: IDBTransaction) => IDBRequest<T> | void): Promise<T | undefined> {
  const db = await open();
  try {
    return await new Promise<T | undefined>((resolve, reject) => {
      const t = db.transaction([STORE, SUMMARIES], mode);
      const req = fn(t);
      t.oncomplete = () => resolve(req ? req.result : undefined);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error ?? new Error('Draft storage aborted.'));
    });
  } finally {
    db.close();
  }
}

export const draftsAvailable = (): boolean => typeof indexedDB !== 'undefined';

export function summarize(d: Draft): DraftSummary {
  let bytes = 0;
  for (const it of d.items) bytes += it.bytes.byteLength + (it.result?.jpeg.byteLength ?? 0);
  return { id: d.id, saved: d.saved, type: d.type, count: d.items.length, bytes, thumb: d.items.find((i) => i.result)?.result?.jpeg };
}

export async function saveDraft(d: Draft): Promise<void> {
  // Ask the browser not to evict drafts under storage pressure (best effort, may be refused).
  void navigator.storage?.persist?.().catch(() => false);
  await tx('readwrite', (t) => {
    t.objectStore(STORE).put(d);
    t.objectStore(SUMMARIES).put(summarize(d));
  });
}

export async function listDrafts(): Promise<DraftSummary[]> {
  const all = (await tx<DraftSummary[]>('readonly', (t) => t.objectStore(SUMMARIES).getAll())) ?? [];
  return all.sort((a, b) => b.saved - a.saved);
}

export async function loadDraft(id: string): Promise<Draft | undefined> {
  return tx<Draft>('readonly', (t) => t.objectStore(STORE).get(id));
}

export async function deleteDraft(id: string): Promise<void> {
  await tx('readwrite', (t) => {
    t.objectStore(STORE).delete(id);
    t.objectStore(SUMMARIES).delete(id);
  });
}

export const newDraftId = (): string => crypto.randomUUID();
