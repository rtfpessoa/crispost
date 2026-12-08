import { zipSync } from 'fflate';
import workerUrl from './worker.ts?worker&url';
import { autoRatio, type Anchor, type FitMode } from './layout';
import { LIMITS, INSTAGRAM } from './limits';
import { safeBaseName, uniqueNamer } from './names';
import { DEFAULT_PRESET, PRESETS, getPreset, type PresetId } from './presets';
import type { ProcessRequest, ProcessResponse, ProcessSettings, Resampler } from './protocol';
import { IMAGE_KINDS, sniff, type Kind } from './sniff';
import { safeUnzip, type ZipBudget } from './zip';

// ---------------------------------------------------------------------------
// Tiny DOM helpers. All user-controlled text goes through textContent — never innerHTML.

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`#${id} missing`);
  return el as T;
};

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<Record<string, string>> = {},
  ...children: (Node | string | null | undefined | false)[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else el.setAttribute(k, v);
  }
  for (const c of children) if (c) el.append(c);
  return el;
}

const fmtBytes = (n: number) => (n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

// ---------------------------------------------------------------------------
// Workers. Module workers are created through a Trusted Types policy that only
// allows same-origin script URLs (CSP: require-trusted-types-for 'script').

type TTPolicy = { createScriptURL(u: string): unknown };
const tt = (globalThis as unknown as { trustedTypes?: { createPolicy(n: string, r: object): TTPolicy } }).trustedTypes;
const policy: TTPolicy | null = tt
  ? tt.createPolicy('crispost-worker', {
      createScriptURL(u: string) {
        const url = new URL(u, location.href);
        if (url.origin !== location.origin) throw new Error('Blocked cross-origin worker');
        return url.href;
      },
    })
  : null;

const JOB_TIMEOUT_MS = 120_000;

class Pool {
  private idle: Worker[] = [];
  private waiting: ((w: Worker) => void)[] = [];
  constructor(size: number) {
    for (let i = 0; i < size; i++) this.idle.push(Pool.spawn());
  }
  private static spawn(): Worker {
    const url = (policy ? policy.createScriptURL(workerUrl) : workerUrl) as string;
    return new Worker(url, { type: 'module', name: 'crispost' });
  }
  private acquire(): Promise<Worker> {
    const w = this.idle.pop();
    return w ? Promise.resolve(w) : new Promise((r) => this.waiting.push(r));
  }
  private release(w: Worker) {
    const next = this.waiting.shift();
    if (next) next(w);
    else this.idle.push(w);
  }
  async run(req: ProcessRequest): Promise<ProcessResponse> {
    let w = await this.acquire();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise<ProcessResponse>((resolve) => {
        const fail = (message: string) => {
          // A worker that crashed or hung (e.g. killed for memory) is replaced, never reused.
          w.terminate();
          w = Pool.spawn();
          resolve({ type: 'error', id: req.id, message });
        };
        w.onmessage = (e: MessageEvent<ProcessResponse>) => resolve(e.data);
        w.onerror = (e) => {
          e.preventDefault();
          fail('The image worker crashed (out of memory?).');
        };
        timer = setTimeout(() => fail('Timed out — the image is too heavy for this device.'), JOB_TIMEOUT_MS);
        // req.bytes is a private copy made by the caller, so it can be transferred (no extra copy).
        w.postMessage(req, [req.bytes]);
      });
    } finally {
      clearTimeout(timer);
      this.release(w);
    }
  }
}

// One engine worker: libvips is itself multi-threaded, and one instance keeps memory predictable.
const poolSize = 1;
let pool: Pool | null = null;
const getPool = () => (pool ??= new Pool(poolSize));

// ---------------------------------------------------------------------------
// State

interface Result {
  blob: Blob;
  url: string;
  name: string;
  width: number;
  height: number;
  quality: number;
  hdr: boolean;
  colour: 'srgb' | 'p3';
  warnings: string[];
}

interface Item {
  id: number;
  name: string; // original (untrusted) name, display only
  kind: Kind;
  bytes: Uint8Array;
  width: number;
  height: number;
  result?: Result;
  error?: string;
}

let items: Item[] = [];
let nextId = 1;
let busy = false;

// ---------------------------------------------------------------------------
// Settings UI

type PostType = 'story' | 'reel' | 'post' | 'carousel';
const POST_TYPES: readonly PostType[] = ['story', 'reel', 'post', 'carousel'];
const FULL_SCREEN = (t: PostType) => t === 'story' || t === 'reel';

/** Shape picker for posts and carousels: friendly names, the ratio only as small print. */
function buildShapes() {
  const fs = $('shape-row');
  for (const p of PRESETS) {
    if (p.fixed) continue; // Story / Reel cover are chosen by type
    const r = p.ratio ?? 0.86;
    const box = 30;
    const w = r >= 1 ? box : Math.round(box * r);
    const hgt = r >= 1 ? Math.round(box / r) : box;
    const icon = h('span', { class: 'shape', 'aria-hidden': 'true' }, h('i'));
    const i_ = icon.firstElementChild as HTMLElement;
    i_.style.width = `${w}px`;
    i_.style.height = `${hgt}px`;
    if (p.ratio === null) i_.classList.add('free');
    const input = h('input', { type: 'radio', name: 'preset', value: p.id });
    if (p.id === 'auto') input.checked = true;
    fs.append(h('label', { class: 'preset', title: p.hint }, input, icon, h('b', { text: p.short }), h('small', { text: p.sub })));
  }
}

function readType(): PostType {
  const v = new FormData($<HTMLFormElement>('settings')).get('type');
  return POST_TYPES.includes(v as PostType) ? (v as PostType) : 'story';
}

function readSettings(): ProcessSettings & { numbered: boolean; carousel: boolean } {
  const form = $<HTMLFormElement>('settings');
  const fd = new FormData(form);
  const type = readType();
  const chosen = fd.get('preset') as PresetId | null;
  const preset: PresetId = FULL_SCREEN(type) ? DEFAULT_PRESET : chosen && chosen !== 'story' ? chosen : 'auto';
  const bg = String(fd.get('bg') ?? '#ffffff');
  const custom = $<HTMLInputElement>('bg-color').value;
  const color = bg === 'custom' ? custom : bg === 'blur' ? '#ffffff' : bg;
  return {
    preset,
    width: Number(fd.get('width')) === 1080 ? 1080 : 1440,
    storyWidth: Number(fd.get('swidth')) === 1440 ? 1440 : 1080,
    fit: (fd.get('fit') === 'crop' ? 'crop' : 'pad') as FitMode,
    anchor: (['start', 'center', 'end'].includes(String(fd.get('anchor'))) ? fd.get('anchor') : 'center') as Anchor,
    border: Number($<HTMLInputElement>('border').value) / 100,
    noUpscale: $<HTMLInputElement>('noup').checked,
    quality: Number($<HTMLInputElement>('quality').value),
    chroma444: $<HTMLInputElement>('chroma').checked,
    hdr: $<HTMLInputElement>('hdr').checked,
    wideColour: $<HTMLInputElement>('wide').checked,
    resampler: $<HTMLSelectElement>('resampler').value as Resampler,
    background: { mode: bg === 'blur' ? 'blur' : 'color', color: /^#[0-9a-f]{6}$/i.test(color) ? color : '#ffffff' },
    numbered: $<HTMLInputElement>('numbered').checked,
    carousel: type === 'carousel',
  };
}

function outputSize(s: ReturnType<typeof readSettings>): string {
  const preset = getPreset(s.preset);
  if (preset.fixed) return s.storyWidth === 1440 ? '1440 × 2560' : '1080 × 1920';
  if (preset.ratio === null) return `${s.width} px wide`;
  return `${s.width} × ${Math.round(s.width / preset.ratio)}`;
}

let stale = false;

function syncSettingsUI() {
  const s = readSettings();
  const type = readType();
  const preset = getPreset(s.preset);
  $('shape-wrap').hidden = FULL_SCREEN(type);
  const what: Record<PostType, string> = {
    story: 'Full-screen Story',
    reel: 'Reel cover — full screen, shown as a 3:4 tile on your grid',
    post: preset.ratio === null ? 'Feed post in your photo’s own shape (kept between 1.91:1 and 3:4)' : `${preset.short} feed post`,
    carousel:
      preset.ratio === null ? 'Carousel — every slide takes the first photo’s shape' : `Carousel — every slide ${preset.short.toLowerCase()}`,
  };
  $('summary').textContent = `${what[type]} · ${outputSize(s)} · max-quality JPEG`;
  const bgName = s.background.mode === 'blur' ? 'blurred background' : ({ '#ffffff': 'white', '#000000': 'black' } as Record<string, string>)[s.background.color] ?? 'colour';
  $('opts-summary').textContent = s.fit === 'crop' ? 'Fill & crop' : `Fit whole photo · ${bgName}`;
  $('q-out').textContent = String(s.quality);
  $('border-out').textContent = `${Math.round(s.border * 100)}%`;
  $('feed-res').hidden = !!preset.fixed;
  $('story-res').hidden = !preset.fixed;
  $('width-note').textContent = preset.fixed
    ? s.storyWidth === 1440
      ? 'The most detail Instagram is given. Meta recommends 1440 × 2560 for Story ads; for regular Stories it isn’t documented whether the extra pixels are kept or scaled to 1080 × 1920. Photos smaller than this are enlarged.'
      : 'Instagram’s documented full-screen size: shown without resizing on most phones.'
    : s.width === 1440
      ? 'Meta documents 1440 px as the maximum width it accepts; the app may still display at 1080. Use Standard if you want pixel-exact control over the 1080 version.'
      : 'Instagram’s classic display width. Pixel-exact on most phones.';
  $('bg-row').classList.toggle('dim-off', s.fit === 'crop' && s.border === 0);
  if (items.some((i) => i.result || i.error)) {
    stale = true;
    for (const el of Array.from(document.querySelectorAll('.card'))) el.classList.add('stale');
  }
  renderDock();
}

// ---------------------------------------------------------------------------
// Saving. On phones the share sheet's "Save Image" puts the untouched JPEG in the camera roll;
// a download link would only save it to Files. Desktops get normal downloads.

const touch = () => matchMedia('(pointer: coarse)').matches;
const asFiles = (rs: Result[]) => rs.map((r) => new File([r.blob], r.name, { type: 'image/jpeg' }));
function canShare(files: File[]): boolean {
  try {
    return touch() && typeof navigator.share === 'function' && !!navigator.canShare?.({ files });
  } catch {
    return false;
  }
}
/** true if the share sheet handled it (or the user closed it); false → caller should download instead. */
async function share(files: File[]): Promise<boolean> {
  if (!canShare(files)) return false;
  try {
    await navigator.share({ files });
    return true;
  } catch (e) {
    return (e as DOMException)?.name === 'AbortError';
  }
}

function renderDock() {
  const n = items.length;
  const done = items.filter((i) => i.result);
  const finished = n > 0 && !busy && !stale && items.every((i) => i.result || i.error);
  const show = (id: string, on: boolean) => ($(id).hidden = !on);
  show('pick', n === 0);
  show('add-more', n > 0);
  show('process', n > 0 && !finished);
  show('save-all', finished && done.length > 0);
  $<HTMLButtonElement>('add-more').disabled = busy;
  const pb = $<HTMLButtonElement>('process');
  pb.disabled = n === 0 || busy;
  const prog = $<HTMLProgressElement>('progress');
  pb.textContent = busy ? `Converting ${Math.min(prog.value + 1, n)} of ${n}…` : `Convert ${n} photo${n === 1 ? '' : 's'}`;
  $('save-all').textContent = done.length === 1 ? 'Save photo' : `Save all ${done.length}`;
}

// ---------------------------------------------------------------------------
// Input handling (all untrusted)

function reject(name: string, reason: string, warn = false) {
  const li = h('li', { text: `${safeBaseName(name) || 'file'}: ${reason}` });
  if (warn) li.classList.add('warn');
  $('rejects').append(li);
}

function acceptImage(name: string, bytes: Uint8Array): void {
  if (items.length >= LIMITS.maxImages) return reject(name, `batch limit of ${LIMITS.maxImages} photos reached.`);
  const sn = sniff(bytes);
  if (sn.kind === 'zip') return reject(name, 'zips inside zips are not opened.');
  if (!IMAGE_KINDS.includes(sn.kind)) return reject(name, 'not a supported image (checked by content, not by extension).');
  if (!sn.width || !sn.height) return reject(name, 'could not read the image size — file may be corrupt.');
  if (sn.width > LIMITS.maxSide || sn.height > LIMITS.maxSide || sn.width * sn.height > LIMITS.maxPixels) {
    return reject(name, `${sn.width}×${sn.height} exceeds the ${LIMITS.maxPixels / 1e6} MP safety limit.`);
  }
  if (sn.kind === 'gif') reject(name, 'animated GIFs: only the first frame is used.', true);
  items.push({ id: nextId++, name, kind: sn.kind, bytes, width: sn.width, height: sn.height });
}

async function addFiles(files: File[]) {
  $('rejects').replaceChildren();
  const budget: ZipBudget = { totalBytes: 0, images: items.length };
  for (const f of files) {
    if (items.length >= LIMITS.maxImages) {
      reject(f.name, `batch limit of ${LIMITS.maxImages} photos reached.`);
      continue;
    }
    if (f.size === 0) {
      reject(f.name, 'empty file.');
      continue;
    }
    const head = new Uint8Array(await f.slice(0, 64).arrayBuffer());
    const kind = sniff(head.length >= 12 ? head : new Uint8Array(12)).kind;
    if (kind === 'zip') {
      if (f.size > LIMITS.maxZipBytes) {
        reject(f.name, `zip is larger than ${fmtBytes(LIMITS.maxZipBytes)}.`);
        continue;
      }
      const res = await safeUnzip(new Uint8Array(await f.arrayBuffer()), budget);
      for (const e of res.entries) acceptImage(e.name, e.bytes);
      for (const s of res.skipped) reject(s.name, s.reason);
      if (res.error) reject(f.name, res.error);
      if (!res.error && res.entries.length === 0) reject(f.name, 'zip contains no images.');
      budget.images = items.length;
    } else {
      if (f.size > LIMITS.maxImageFileBytes) {
        reject(f.name, `larger than ${fmtBytes(LIMITS.maxImageFileBytes)}.`);
        continue;
      }
      acceptImage(f.name, new Uint8Array(await f.arrayBuffer()));
      budget.images = items.length;
    }
  }
  renderItems();
}

function renderItems() {
  const list = $('items');
  list.replaceChildren(
    ...items.map((it) => {
      const btn = h('button', { type: 'button', 'aria-label': `Remove ${safeBaseName(it.name)}`, text: '×' });
      btn.addEventListener('click', () => {
        if (busy) return;
        if (it.result) URL.revokeObjectURL(it.result.url);
        items = items.filter((x) => x !== it);
        renderItems();
        renderResults();
      });
      return h(
        'li',
        {},
        h('span', { class: 'nm', title: it.name, text: it.name.split(/[\\/]/).pop() ?? it.name }),
        h('span', { class: 'dim', text: `${it.width}×${it.height}` }),
        btn,
      );
    }),
  );
  const n = items.length;
  let countText = n === 0 ? 'No photos yet' : `${n} photo${n === 1 ? '' : 's'}`;
  if (n > INSTAGRAM.maxCarouselItems && readSettings().carousel) countText += ` — a carousel holds at most ${INSTAGRAM.maxCarouselItems}`;
  $('count').textContent = countText;
  $<HTMLButtonElement>('clear').disabled = n === 0 || busy;
  renderDock();
}

// ---------------------------------------------------------------------------
// Processing

async function processAll() {
  if (busy || items.length === 0) return;
  busy = true;
  renderItems();
  const s = readSettings();
  const preset = getPreset(s.preset);
  const slug = readType() === 'reel' ? 'reel-cover-9x16' : preset.slug;
  stale = false;
  const namer = uniqueNamer();
  const progress = $<HTMLProgressElement>('progress');
  progress.hidden = false;
  progress.max = items.length;
  progress.value = 0;

  for (const it of items) {
    if (it.result) URL.revokeObjectURL(it.result.url);
    it.result = undefined;
    it.error = undefined;
  }
  renderResults();

  const settings: ProcessSettings = { ...s };
  delete (settings as Partial<typeof s>).numbered;
  delete (settings as Partial<typeof s>).carousel;
  const pad = String(items.length).length < 2 ? 2 : String(items.length).length;

  const runOne = async (it: Item, index: number, extra: Partial<ProcessSettings> = {}) => {
    const req: ProcessRequest = {
      type: 'process',
      id: it.id,
      bytes: it.bytes.slice().buffer as ArrayBuffer,
      kind: it.kind,
      settings: { ...settings, ...extra },
    };
    const res = await getPool().run(req);
    if (res.type === 'done') {
      const prefix = s.numbered ? `${String(index + 1).padStart(pad, '0')}_` : '';
      const name = namer(`${prefix}${safeBaseName(it.name)}_${slug}_${res.width}x${res.height}.jpg`);
      const blob = new Blob([res.jpeg], { type: 'image/jpeg' });
      it.result = {
        blob,
        url: URL.createObjectURL(blob),
        name,
        width: res.width,
        height: res.height,
        quality: res.quality,
        hdr: res.hdr,
        colour: res.colour,
        warnings: res.warnings,
      };
      return res;
    }
    it.error = res.message;
    return null;
  };

  const queue = items.map((it, i) => ({ it, i }));
  let forced: Partial<ProcessSettings> = {};
  // Carousel in "keep ratio" mode: the first photo decides the shape for all others.
  if (s.carousel && s.preset === 'auto' && queue.length > 1) {
    while (queue.length) {
      const { it, i } = queue.shift()!;
      const r = await runOne(it, i);
      progress.value++;
      renderResults();
      renderDock();
      if (r) {
        forced = { forcedRatio: autoRatio(r.srcW, r.srcH) };
        break;
      }
    }
  }

  await Promise.all(
    Array.from({ length: poolSize }, async () => {
      for (let job = queue.shift(); job; job = queue.shift()) {
        await runOne(job.it, job.i, forced);
        progress.value++;
        renderResults();
        renderDock();
      }
    }),
  );

  progress.hidden = true;
  busy = false;
  renderItems();
  renderResults();
  $('out').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function overlays(fr: HTMLElement, w: number, hgt: number, isStory: boolean) {
  if (isStory) {
    const top = h('div', { class: 'ov band', text: 'profile & buttons' });
    top.style.top = '0';
    top.style.height = '14%';
    const bottom = h('div', { class: 'ov band', text: 'captions & buttons (Reels)' });
    bottom.style.bottom = '0';
    bottom.style.height = '35%';
    const left = h('div', { class: 'ov band side' });
    left.style.left = '0';
    left.style.width = '6%';
    const right = h('div', { class: 'ov band side' });
    right.style.right = '0';
    right.style.width = '6%';
    // A Reel cover appears on the profile grid as a centred 3:4 crop.
    const cover = h('div', { class: 'ov grid cover', title: 'Reel cover as shown on your profile grid (3:4)' });
    cover.style.left = '0';
    cover.style.width = '100%';
    cover.style.top = '12.5%';
    cover.style.height = '75%';
    fr.append(top, bottom, left, right, cover);
    return;
  }
  // Profile grid shows a centred 3:4 crop.
  const gridW = (hgt * 3) / 4;
  if (gridW < w - 1) {
    const g = h('div', { class: 'ov grid', title: 'Visible on your profile grid (3:4)' });
    g.style.left = `${((w - gridW) / 2 / w) * 100}%`;
    g.style.width = `${(gridW / w) * 100}%`;
    fr.append(g);
  }
}

function renderResults() {
  const root = $('results');
  root.classList.toggle('overlays', $<HTMLInputElement>('overlays').checked);
  const isStory = !!getPreset(readSettings().preset).fixed;
  const cards = items
    .filter((it) => it.result || it.error || busy)
    .map((it) => {
      if (it.result) {
        const r = it.result;
        const img = h('img', { src: r.url, alt: `Preview of ${r.name}`, loading: 'lazy', decoding: 'async' });
        const frame = h('div', { class: 'frame' }, img);
        frame.style.aspectRatio = `${r.width} / ${r.height}`;
        overlays(frame, r.width, r.height, isStory && r.width / r.height < 0.6);
        return h(
          'figure',
          { class: 'card' },
          frame,
          h('span', { class: 'nm', text: r.name }),
          h('span', { class: 'meta', title: `JPEG quality ${r.quality}` }, h('span', { text: `${r.width}×${r.height}` }), h('span', { text: fmtBytes(r.blob.size) })),
          (r.hdr || r.colour === 'p3') &&
            h(
              'span',
              { class: 'badges' },
              r.hdr && h('span', { class: 'badge hdr', text: 'Ultra HDR', title: 'Gain-map JPEG: brighter highlights on HDR screens' }),
              r.colour === 'p3' && h('span', { class: 'badge p3', text: 'Display P3', title: 'Wide colour kept' }),
            ),
          ...r.warnings.map((w) => h('p', { class: 'warn', text: w })),
          h('span', { class: 'card-actions' }, saveButton(r), h('a', { class: 'dl', href: r.url, download: r.name, text: 'Download' })),
        );
      }
      if (it.error) {
        return h('figure', { class: 'card' }, h('span', { class: 'nm', text: safeBaseName(it.name) }), h('p', { class: 'err', text: it.error }));
      }
      const frame = h('div', { class: 'frame', text: 'Converting…' });
      frame.style.aspectRatio = '4 / 5';
      return h('figure', { class: 'card pending' }, frame, h('span', { class: 'nm', text: safeBaseName(it.name) }));
    });
  root.replaceChildren(...cards);
  $('out').hidden = cards.length === 0;
  $<HTMLButtonElement>('download-all').disabled = busy || !items.some((i) => i.result);
}

function saveButton(r: Result): HTMLElement | null {
  if (!canShare(asFiles([r]))) return null;
  const b = h('button', { type: 'button', class: 'save', text: 'Save' });
  b.addEventListener('click', () => void share(asFiles([r])));
  return b;
}

async function saveAll() {
  const done = items.filter((i) => i.result).map((i) => i.result!);
  if (!done.length) return;
  if (!(await share(asFiles(done)))) {
    if (done.length === 1) {
      const a = h('a', { href: done[0].url, download: done[0].name });
      document.body.append(a);
      a.click();
      a.remove();
    } else downloadAll();
  }
}

function downloadAll() {
  const files: Record<string, [Uint8Array, { level: 0 }]> = {};
  const done = items.filter((i) => i.result);
  if (!done.length) return;
  Promise.all(done.map(async (i) => [i.result!.name, new Uint8Array(await i.result!.blob.arrayBuffer())] as const)).then((pairs) => {
    for (const [name, data] of pairs) files[name] = [data, { level: 0 }]; // JPEG is already compressed → store
    const zipped = zipSync(files);
    const url = URL.createObjectURL(new Blob([zipped.buffer as ArrayBuffer], { type: 'application/zip' }));
    const a = h('a', { href: url, download: 'crispost.zip' });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
  });
}

// ---------------------------------------------------------------------------
// Wiring

/**
 * On hosts that can't send COOP/COEP (GitHub Pages), install dist/sw.js, which adds them, and
 * reload once. Returns true if a reload is on its way. A session flag stops reload loops: if the
 * page still isn't isolated after the reload, give up and show the error.
 */
const ISOLATION_TRY = 'crispost-isolation-reload';
async function enableIsolation(): Promise<boolean> {
  let tried = false;
  try {
    tried = sessionStorage.getItem(ISOLATION_TRY) === '1';
    sessionStorage.removeItem(ISOLATION_TRY);
  } catch {
    return false; // storage blocked: we couldn't stop a loop, so don't start one
  }
  if (globalThis.crossOriginIsolated || tried || !isSecureContext || !('serviceWorker' in navigator)) return false;
  if (import.meta.env.DEV) return false; // the dev server sends the headers itself
  const swUrl = `${import.meta.env.BASE_URL}sw.js`;
  try {
    await navigator.serviceWorker.register((policy ? policy.createScriptURL(swUrl) : swUrl) as string, {
      scope: import.meta.env.BASE_URL,
    });
    await navigator.serviceWorker.ready;
  } catch {
    return false;
  }
  sessionStorage.setItem(ISOLATION_TRY, '1');
  location.reload();
  return true;
}

async function init() {
  $('max-images').textContent = String(LIMITS.maxImages);
  if (!globalThis.crossOriginIsolated) {
    if (await enableIsolation()) return;
    const f = $('fatal');
    f.textContent =
      'This page is not cross-origin isolated, so the image engine cannot start. Use a current browser over HTTPS or localhost, with cookies/site data allowed for this site (see README).';
    f.hidden = false;
  }
  buildShapes();
  document.documentElement.classList.toggle('touch', touch());
  syncSettingsUI();

  const input = $<HTMLInputElement>('file');
  input.addEventListener('change', () => {
    const files = Array.from(input.files ?? []);
    input.value = '';
    if (!busy) void addFiles(files);
  });

  const drop = $('drop');
  drop.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      input.click();
    }
  });
  drop.addEventListener('dragover', (e) => {
    e.preventDefault();
    drop.classList.add('over');
  });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', (e) => {
    e.preventDefault();
    drop.classList.remove('over');
    if (busy) return;
    void addFiles(Array.from(e.dataTransfer?.files ?? []));
  });
  // Dropping outside the zone must not navigate the tab to the file.
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => e.preventDefault());

  $('settings').addEventListener('input', () => {
    syncSettingsUI();
    renderItems();
  });
  $('settings').addEventListener('submit', (e) => e.preventDefault());
  $('process').addEventListener('click', () => void processAll());
  $('pick').addEventListener('click', () => input.click());
  $('add-more').addEventListener('click', () => !busy && input.click());
  $('save-all').addEventListener('click', () => void saveAll());
  $('download-all').addEventListener('click', downloadAll);
  $('overlays').addEventListener('change', renderResults);
  $('clear').addEventListener('click', () => {
    if (busy) return;
    for (const it of items) if (it.result) URL.revokeObjectURL(it.result.url);
    items = [];
    stale = false;
    $('rejects').replaceChildren();
    renderItems();
    renderResults();
  });
  renderItems();
}

void init();
