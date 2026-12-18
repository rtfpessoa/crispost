import { zipSync } from 'fflate';
import workerUrl from './worker.ts?worker&url';
import { autoRatio, frameFromFit, type Anchor, type FitMode, type LayoutSettings } from './layout';
import { Framer } from './framer';
import { LIMITS, INSTAGRAM } from './limits';
import { safeBaseName, uniqueNamer } from './names';
import { DEFAULT_PRESET, PRESETS, getPreset, type PresetId } from './presets';
import type { ProcessRequest, ProcessResponse, ProcessSettings, Resampler } from './protocol';
import { IMAGE_KINDS, sniff, type Kind } from './sniff';
import { safeUnzip, type ZipBudget } from './zip';
import { deleteDraft, draftsAvailable, listDrafts, loadDraft, newDraftId, saveDraft, type Draft } from './drafts';
import { playStories } from './player';
import { detectPlatform, steps, type PostType } from './post-help';
import { applyOverrides, describeOverrides, diffOverrides, hasOverrides, pickChoices, sanitizeOverrides, type Overrides, type PhotoChoices } from './overrides';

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
  name: string; // export name, recomputed from `stem` and the item's position (renameResults)
  stem: string;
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
  overrides?: Overrides; // per-photo "Adjust" choices (only what differs from the global settings)
  preview?: Promise<Preview>; // small upright copy for the framing editor, made on first Adjust
}

type Preview = { url: string; srcW: number; srcH: number } | { error: string };

/** Forget a photo: free its object URLs. */
function dropItem(it: Item) {
  if (it.result) URL.revokeObjectURL(it.result.url);
  void it.preview?.then((p) => 'url' in p && URL.revokeObjectURL(p.url));
  it.preview = undefined;
}

let items: Item[] = [];
let nextId = 1;
let busy = false;
let currentDraft: string | null = null; // draft these items were opened from / last saved to
let storyStep = 0; // Android step-by-step Story sharing: next one to share
let lastForced: Partial<ProcessSettings> = {}; // carousel shape decided by the last full conversion

// ---------------------------------------------------------------------------
// Settings UI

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
    sharpen: $<HTMLInputElement>('sharpen').checked,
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
  renderPostHelp();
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

/** One file through the share sheet; tells "shared" from "closed without sharing". */
async function shareOne(file: File): Promise<'done' | 'cancel' | 'unsupported'> {
  if (!canShare([file])) return 'unsupported';
  try {
    await navigator.share({ files: [file] });
    return 'done';
  } catch (e) {
    return (e as DOMException)?.name === 'AbortError' ? 'cancel' : 'unsupported';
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
  // Phones: one tap opens the share sheet (Instagram, Save Image…). Elsewhere it downloads.
  const sharing = done.length > 0 && canShare(asFiles(done.map((i) => i.result!)));
  const verb = sharing ? 'Share' : 'Download';
  $('save-all').textContent = done.length === 1 ? `${verb} photo` : `${verb} all ${done.length}`;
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
        dropItem(it);
        items = items.filter((x) => x !== it);
        renderItems();
        renderResults();
      });
      const idx = items.indexOf(it);
      const nm = safeBaseName(it.name);
      const move = (d: number, label: string, glyph: string) => {
        const b = h('button', { type: 'button', class: 'mv', 'aria-label': `Move ${nm} ${label}`, title: `Move ${label}`, text: glyph });
        b.disabled = busy || idx + d < 0 || idx + d >= items.length;
        b.addEventListener('click', () => moveItem(it, d));
        return b;
      };
      return h(
        'li',
        {},
        h('span', { class: 'ord', text: String(idx + 1) }),
        h('span', { class: 'nm', title: it.name, text: it.name.split(/[\\/]/).pop() ?? it.name }),
        h('span', { class: 'dim', text: `${it.width}×${it.height}` }),
        hasOverrides(it.overrides) && h('span', { class: 'custom-dot', title: `Custom: ${describeOverrides(it.overrides)}`, 'aria-label': 'Custom settings' }),
        adjustButton(it, 'mv adj', '⚙'),
        items.length > 1 && move(-1, 'earlier', '↑'),
        items.length > 1 && move(1, 'later', '↓'),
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

/** Change the order. Finished photos keep their pixels; only their numbers change. */
function moveItem(it: Item, d: number) {
  const i = items.indexOf(it);
  const j = i + d;
  if (busy || i < 0 || j < 0 || j >= items.length) return;
  [items[i], items[j]] = [items[j], items[i]];
  // A carousel in "keep ratio" mode takes its shape from the first photo: a new first photo
  // means converting again.
  const s = readSettings();
  if (s.carousel && s.preset === 'auto' && (i === 0 || j === 0) && items.some((x) => x.result)) {
    stale = true;
  }
  storyStep = 0;
  renameResults();
  renderItems();
  renderResults();
}

/** Export names follow the current order: 01_…, 02_… */
function renameResults() {
  const s = readSettings();
  const namer = uniqueNamer();
  const pad = Math.max(2, String(items.length).length);
  items.forEach((it, i) => {
    if (it.result) it.result.name = namer(`${s.numbered ? `${String(i + 1).padStart(pad, '0')}_` : ''}${it.result.stem}.jpg`);
  });
}

// ---------------------------------------------------------------------------
// Processing

/** Global settings for the worker, and the file-name slug for the post type. */
function baseSettings(): { settings: ProcessSettings; slug: string; s: ReturnType<typeof readSettings> } {
  const s = readSettings();
  const preset = getPreset(s.preset);
  const slug = readType() === 'reel' ? 'reel-cover-9x16' : preset.slug;
  const settings: ProcessSettings = { ...s };
  delete (settings as Partial<typeof s>).numbered;
  delete (settings as Partial<typeof s>).carousel;
  return { settings, slug, s };
}

/** Convert one photo: global settings, then its own overrides, then anything forced (carousel shape). */
async function convertItem(it: Item, settings: ProcessSettings, slug: string, extra: Partial<ProcessSettings> = {}) {
  const req: ProcessRequest = {
    type: 'process',
    id: it.id,
    bytes: it.bytes.slice().buffer as ArrayBuffer,
    kind: it.kind,
    settings: { ...applyOverrides(settings, it.overrides), ...extra },
  };
  const res = await getPool().run(req);
  if (it.result) URL.revokeObjectURL(it.result.url);
  it.result = undefined;
  it.error = undefined;
  if (res.type === 'done') {
    const stem = `${safeBaseName(it.name)}_${slug}_${res.width}x${res.height}`;
    const blob = new Blob([res.jpeg], { type: 'image/jpeg' });
    it.result = {
      blob,
      url: URL.createObjectURL(blob),
      name: `${stem}.jpg`,
      stem,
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
}

async function processAll() {
  if (busy || items.length === 0) return;
  busy = true;
  renderItems();
  const { settings, slug, s } = baseSettings();
  stale = false;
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

  const queue = [...items];
  let forced: Partial<ProcessSettings> = {};
  // Carousel in "keep ratio" mode: the first photo decides the shape for all others.
  if (s.carousel && s.preset === 'auto' && queue.length > 1) {
    while (queue.length) {
      const it = queue.shift()!;
      const r = await convertItem(it, settings, slug);
      progress.value++;
      renameResults();
      renderResults();
      renderDock();
      if (r) {
        forced = { forcedRatio: autoRatio(r.srcW, r.srcH) };
        break;
      }
    }
  }
  lastForced = forced;

  await Promise.all(
    Array.from({ length: poolSize }, async () => {
      for (let it = queue.shift(); it; it = queue.shift()) {
        await convertItem(it, settings, slug, forced);
        progress.value++;
        renameResults();
        renderResults();
        renderDock();
      }
    }),
  );

  progress.hidden = true;
  busy = false;
  storyStep = 0;
  renameResults();
  renderItems();
  renderResults();
  $('out').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

/** Re-convert just one photo (after Adjust), keeping everything else as it is. */
async function processOne(it: Item) {
  if (busy || stale || !items.includes(it)) return;
  busy = true;
  const { settings, slug } = baseSettings();
  if (it.result) URL.revokeObjectURL(it.result.url);
  it.result = undefined;
  it.error = undefined;
  renderItems();
  renderResults();
  const isFirstOfAutoCarousel = readSettings().carousel && readSettings().preset === 'auto' && items[0] === it;
  await convertItem(it, settings, slug, isFirstOfAutoCarousel ? {} : lastForced);
  busy = false;
  renameResults();
  renderItems();
  renderResults();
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
  const type = readType();
  const ordered = (type === 'story' || type === 'carousel') && items.length > 1;
  const cards = items
    .filter((it) => it.result || it.error || busy)
    .map((it) => {
      if (it.result) {
        const r = it.result;
        const img = h('img', { src: r.url, alt: `Preview of ${r.name}`, loading: 'lazy', decoding: 'async' });
        const frame = h('div', { class: 'frame' }, img);
        frame.style.aspectRatio = `${r.width} / ${r.height}`;
        overlays(frame, r.width, r.height, isStory && r.width / r.height < 0.6);
        if (ordered) frame.append(h('span', { class: 'seq', text: String(items.indexOf(it) + 1), 'aria-label': `Number ${items.indexOf(it) + 1}` }));
        if (type === 'story') {
          const play = h('button', { type: 'button', class: 'play-at', 'aria-label': `Preview from Story ${items.indexOf(it) + 1}` });
          play.addEventListener('click', () => preview(it));
          frame.append(play);
        }
        return h(
          'figure',
          { class: stale ? 'card stale' : 'card' },
          frame,
          h('span', { class: 'nm', text: r.name }),
          h('span', { class: 'meta', title: `JPEG quality ${r.quality}` }, h('span', { text: `${r.width}×${r.height}` }), h('span', { text: fmtBytes(r.blob.size) })),
          (r.hdr || r.colour === 'p3' || hasOverrides(it.overrides)) &&
            h(
              'span',
              { class: 'badges' },
              hasOverrides(it.overrides) && h('span', { class: 'badge custom', text: 'Custom', title: describeOverrides(it.overrides) }),
              r.hdr && h('span', { class: 'badge hdr', text: 'Ultra HDR', title: 'Gain-map JPEG: brighter highlights on HDR screens' }),
              r.colour === 'p3' && h('span', { class: 'badge p3', text: 'Display P3', title: 'Wide colour kept' }),
            ),
          ...r.warnings.map((w) => h('p', { class: 'warn', text: w })),
          h('span', { class: 'card-actions' }, saveButton(r), h('a', { class: 'dl', href: r.url, download: r.name, text: 'Download' }), adjustButton(it, 'link adj', 'Adjust')),
        );
      }
      if (it.error) {
        return h('figure', { class: 'card' }, h('span', { class: 'nm', text: safeBaseName(it.name) }), h('p', { class: 'err', text: it.error }), adjustButton(it, 'link adj', 'Adjust'));
      }
      const frame = h('div', { class: 'frame', text: 'Converting…' });
      frame.style.aspectRatio = '4 / 5';
      return h('figure', { class: 'card pending' }, frame, h('span', { class: 'nm', text: safeBaseName(it.name) }));
    });
  root.replaceChildren(...cards);
  $('out').hidden = cards.length === 0;
  $<HTMLButtonElement>('download-all').disabled = busy || !items.some((i) => i.result);
  $<HTMLButtonElement>('save-draft').disabled = busy || items.length === 0;
  renderPostHelp();
}

// ---------------------------------------------------------------------------
// Posting: Story preview, step-by-step sharing and instructions

const finished = () => items.filter((i) => i.result);

function preview(from?: Item) {
  const done = finished();
  playStories(
    done.map((i, k) => ({ url: i.result!.url, alt: `Story ${k + 1} of ${done.length}` })),
    from ? Math.max(0, done.indexOf(from)) : 0,
  );
}

/** "**bold**" markers → <b> elements, everything else as text. */
function richText(line: string): HTMLElement {
  const li = h('li');
  line.split(/\*\*(.+?)\*\*/g).forEach((part, k) => li.append(k % 2 ? h('b', { text: part }) : part));
  return li;
}

function renderPostHelp() {
  const box = $('post-help');
  const done = finished();
  const type = readType();
  box.hidden = busy || stale || done.length === 0;
  if (box.hidden) return;
  const platform = detectPlatform();
  const n = done.length;
  $('post-title').textContent =
    type === 'story' ? (n === 1 ? 'Post your Story' : `Post your ${n} Stories`) : type === 'reel' ? 'Use it as your Reel cover' : 'Post it on Instagram';
  $('preview-stories').hidden = type !== 'story';
  const step = $<HTMLButtonElement>('share-step');
  step.hidden = !(type === 'story' && platform === 'android' && canShare(asFiles([done[0].result!])));
  if (storyStep >= n) {
    step.textContent = n === 1 ? 'Story shared ✓ · share again' : `All ${n} shared ✓ · start again`;
  } else step.textContent = `Share story ${storyStep + 1} of ${n}`;
  $('post-steps').replaceChildren(...steps(type, n, platform).map(richText));
}

async function shareNextStory() {
  const done = finished();
  if (!done.length) return;
  if (storyStep >= done.length) storyStep = 0;
  const r = done[storyStep].result!;
  const outcome = await shareOne(new File([r.blob], r.name, { type: 'image/jpeg' }));
  if (outcome === 'done') storyStep++;
  renderPostHelp();
}

// ---------------------------------------------------------------------------
// Per-photo "Adjust": fit, background, position, border, HDR and wide colour for one photo

let adjusting: Item | null = null;
const globalChoices = (): PhotoChoices => pickChoices(readSettings());

function adjustButton(it: Item, cls: string, text: string): HTMLButtonElement {
  const nm = safeBaseName(it.name);
  const b = h('button', { type: 'button', class: cls, text, title: 'Adjust this photo', 'aria-label': `Adjust ${nm}` });
  b.disabled = busy;
  b.addEventListener('click', () => void openAdjust(it));
  return b;
}

const radio = (name: string, value: string) => {
  for (const el of Array.from(document.querySelectorAll<HTMLInputElement>(`#adjust-form input[type="radio"]`))) {
    if (el.name === name) el.checked = el.value === value;
  }
};
const radioValue = (name: string) =>
  Array.from(document.querySelectorAll<HTMLInputElement>('#adjust-form input[type="radio"]')).find((el) => el.name === name && el.checked)?.value;

let framer: Framer | null = null;
/** Layout settings of the photo being adjusted, before the sheet's own border and frame. */
let adjustLayout: LayoutSettings | null = null;

/** The framing editor's preview: the whole photo, upright, small (HEIC, JPEG XL, HDR… all work). */
function previewFor(it: Item): Promise<Preview> {
  it.preview ??= (async (): Promise<Preview> => {
    const { settings } = baseSettings();
    const req: ProcessRequest = {
      type: 'process',
      id: -it.id,
      bytes: it.bytes.slice().buffer as ArrayBuffer,
      kind: it.kind,
      settings: { ...settings, hdr: false, wideColour: false, quality: 85, chroma444: false, background: { mode: 'color', color: '#ffffff' }, preview: 1600 },
    };
    const res = await getPool().run(req);
    if (res.type !== 'done') {
      it.preview = undefined; // try again next time (a crash or timeout may not repeat)
      return { error: res.message };
    }
    return { url: URL.createObjectURL(new Blob([res.jpeg], { type: 'image/jpeg' })), srcW: res.srcW, srcH: res.srcH };
  })();
  return it.preview;
}

/** What a conversion of this photo would force on it (carousel in "keep ratio": the first photo's shape). */
async function forcedFor(it: Item): Promise<Partial<ProcessSettings>> {
  const s = readSettings();
  if (!(s.carousel && s.preset === 'auto' && items.length > 1) || items[0] === it) return {};
  if (it.result && !stale) return lastForced; // what "Apply & convert" (processOne) will use
  // Not converted yet: "Convert" will take the shape of the first photo that converts.
  for (const first of items) {
    const p = await previewFor(first);
    if ('url' in p) return { forcedRatio: autoRatio(p.srcW, p.srcH) };
  }
  return {};
}

async function openAdjust(it: Item) {
  if (busy) return;
  adjusting = it;
  const c = applyOverrides(globalChoices(), it.overrides);
  const col = c.background.color.toLowerCase();
  const preset = c.background.mode === 'blur' ? 'blur' : col === '#ffffff' || col === '#000000' ? col : 'custom';
  radio('a-bg', preset);
  if (preset === 'custom') $<HTMLInputElement>('a-bg-color').value = col;
  $<HTMLInputElement>('a-border').value = String(Math.round(c.border * 100));
  $<HTMLInputElement>('a-hdr').checked = c.hdr;
  $<HTMLInputElement>('a-wide').checked = c.wideColour;
  $('adjust-name').textContent = it.name.split(/[\\/]/).pop() ?? it.name;
  const thumb = $('adjust-thumb');
  thumb.replaceChildren();
  if (it.result) thumb.append(h('img', { src: it.result.url, alt: '' }));
  $('adjust-reset').hidden = !hasOverrides(it.overrides);
  $<HTMLButtonElement>('adjust-apply').textContent = it.result && !stale ? 'Apply & convert' : 'Apply';

  framer ??= new Framer($('a-framer'));
  framer.onChange = () => syncAdjustUI();
  framer.setFrame(c.frame ?? frameFromFit(c.fit, c.anchor));
  framer.setPhoto(null, 0, 0);
  framer.setStatus('Loading preview…');
  adjustLayout = null;
  syncAdjustUI();
  $<HTMLDialogElement>('adjust').showModal();

  const { settings } = baseSettings();
  const [p, forced] = await Promise.all([previewFor(it), forcedFor(it)]);
  if (adjusting !== it) return; // closed, or another photo opened meanwhile
  adjustLayout = { ...applyOverrides(settings, it.overrides), ...forced, frame: undefined };
  if ('url' in p) {
    framer.setPhoto(p.url, p.srcW, p.srcH);
    framer.setStatus('');
  } else framer.setStatus(`No preview: ${p.error}`);
  syncAdjustUI();
}

function readAdjust(): PhotoChoices {
  const g = globalChoices();
  const bg = radioValue('a-bg') ?? 'blur';
  const custom = $<HTMLInputElement>('a-bg-color').value.toLowerCase();
  const color = bg === 'custom' ? custom : bg === 'blur' ? '#ffffff' : bg;
  // The editor's frame replaces fit & position; kept only when it differs from what the global
  // settings give, so a photo left alone keeps following them.
  // "Differs" means a different picture: Fill on a photo that already has the shape, or a drag
  // back to where it was, changes nothing and doesn't make the photo custom.
  const f = framer?.frame;
  const dflt = frameFromFit(g.fit, g.anchor);
  const a = framer?.layout(f);
  const b = framer?.layout(dflt);
  const differs = a && b ? JSON.stringify(a) !== JSON.stringify(b) : !!f && (f.zoom !== dflt.zoom || f.x !== dflt.x || f.y !== dflt.y);
  const frame = differs ? f : undefined;
  return {
    fit: g.fit,
    background: { mode: bg === 'blur' ? 'blur' : 'color', color: /^#[0-9a-f]{6}$/i.test(color) ? color : '#ffffff' },
    anchor: g.anchor,
    border: Number($<HTMLInputElement>('a-border').value) / 100,
    hdr: $<HTMLInputElement>('a-hdr').checked,
    wideColour: $<HTMLInputElement>('a-wide').checked,
    ...(frame ? { frame } : {}),
  };
}

function syncAdjustUI() {
  const c = readAdjust();
  $('a-border-out').textContent = `${Math.round(c.border * 100)}%`;
  if (framer && adjustLayout) framer.setSettings({ ...adjustLayout, border: c.border }, c.background);
  const L = framer?.layout();
  // The background only shows where the photo doesn't cover the canvas.
  const padded = L ? L.dst.w < L.outW || L.dst.h < L.outH : true;
  $('a-bg-row').classList.toggle('dim-off', !padded);
}

function finishAdjust(next: Overrides | undefined) {
  const it = adjusting;
  adjusting = null;
  $<HTMLDialogElement>('adjust').close();
  if (!it || !items.includes(it)) return;
  const changed = JSON.stringify(it.overrides ?? {}) !== JSON.stringify(next ?? {});
  it.overrides = hasOverrides(next) ? next : undefined;
  if (changed && it.result && !stale) void processOne(it);
  else {
    renderItems();
    renderResults();
  }
}

// ---------------------------------------------------------------------------
// Drafts (IndexedDB, this device only)

/** The form's choices, for a draft. File input excluded. */
function formState(): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  for (const el of Array.from($<HTMLFormElement>('settings').elements)) {
    if (el instanceof HTMLInputElement) {
      if (el.type === 'file') continue;
      if (el.type === 'radio') {
        if (el.checked) out[`r:${el.name}`] = el.value;
      } else if (el.type === 'checkbox') {
        if (el.id) out[`c:${el.id}`] = el.checked;
      } else if (el.id) out[`v:${el.id}`] = el.value;
    } else if (el instanceof HTMLSelectElement && el.id) out[`v:${el.id}`] = el.value;
  }
  return out;
}

function applyFormState(st: Record<string, string | boolean>) {
  const form = $<HTMLFormElement>('settings');
  for (const [k, v] of Object.entries(st)) {
    const key = k.slice(2);
    if (k.startsWith('r:')) {
      for (const el of Array.from(form.elements)) {
        if (el instanceof HTMLInputElement && el.type === 'radio' && el.name === key && el.value === String(v)) el.checked = true;
      }
    } else {
      const el = form.elements.namedItem(key) ?? document.getElementById(key);
      if (!(el instanceof HTMLInputElement || el instanceof HTMLSelectElement) || !form.contains(el)) continue;
      if (k.startsWith('c:') && el instanceof HTMLInputElement && el.type === 'checkbox') el.checked = v === true;
      else if (k.startsWith('v:') && !(el instanceof HTMLInputElement && (el.type === 'file' || el.type === 'checkbox' || el.type === 'radio'))) el.value = String(v);
    }
  }
}

const draftStatus = (t: string) => ($('draft-status').textContent = t);

async function saveCurrentDraft() {
  if (busy || !items.length) return;
  const id = currentDraft ?? newDraftId();
  draftStatus('Saving…');
  try {
    const d: Draft = {
      id,
      saved: Date.now(),
      type: readType(),
      settings: formState(),
      items: await Promise.all(
        items.map(async (it) => ({
          name: it.name,
          kind: it.kind,
          bytes: it.bytes.slice().buffer as ArrayBuffer,
          width: it.width,
          height: it.height,
          overrides: it.overrides,
          result:
            it.result && !stale
              ? {
                  jpeg: await it.result.blob.arrayBuffer(),
                  stem: it.result.stem,
                  width: it.result.width,
                  height: it.result.height,
                  quality: it.result.quality,
                  hdr: it.result.hdr,
                  colour: it.result.colour,
                  warnings: it.result.warnings,
                }
              : undefined,
        })),
      ),
    };
    await saveDraft(d);
    currentDraft = id;
    draftStatus('Draft saved on this device ✓');
  } catch (e) {
    const quota = (e as DOMException)?.name === 'QuotaExceededError';
    draftStatus(quota ? 'Not enough browser storage for this draft. Delete an old draft or use fewer photos.' : 'Couldn’t save the draft (private browsing blocks storage in some browsers).');
  }
  void renderDrafts();
}

let draftThumbs: string[] = [];
async function renderDrafts() {
  const box = $('drafts');
  if (!draftsAvailable()) return;
  let list: Awaited<ReturnType<typeof listDrafts>> = [];
  try {
    list = await listDrafts();
  } catch {
    box.hidden = true;
    return;
  }
  for (const u of draftThumbs) URL.revokeObjectURL(u);
  draftThumbs = [];
  box.hidden = list.length === 0;
  const names: Record<string, [string, string]> = { story: ['Story', 'Stories'], reel: ['Reel cover', 'Reel covers'], post: ['post photo', 'post photos'], carousel: ['carousel slide', 'carousel slides'] };
  $('draft-list').replaceChildren(
    ...list.map((d) => {
      const [one, many] = names[d.type] ?? ['photo', 'photos'];
      const when = new Date(d.saved).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
      const thumb = h('span', { class: 'thumb' });
      if (d.thumb) {
        const u = URL.createObjectURL(new Blob([d.thumb], { type: 'image/jpeg' }));
        draftThumbs.push(u);
        thumb.append(h('img', { src: u, alt: '' }));
      }
      const open = h('button', { type: 'button', class: 'ghost', text: 'Open' });
      open.addEventListener('click', () => void openDraft(d.id));
      const del = h('button', { type: 'button', class: 'link danger', text: 'Delete' });
      del.addEventListener('click', async () => {
        if (!confirm('Delete this draft from this device?')) return;
        await deleteDraft(d.id).catch(() => undefined);
        if (currentDraft === d.id) currentDraft = null;
        void renderDrafts();
      });
      return h(
        'li',
        {},
        thumb,
        h('span', { class: 'what' }, h('b', { text: `${d.count} ${d.count === 1 ? one : many}` }), h('small', { text: `${when} · ${fmtBytes(d.bytes)}` })),
        open,
        del,
      );
    }),
  );
}

async function openDraft(id: string) {
  if (busy) return;
  if (items.length && currentDraft !== id && !confirm('Replace the photos you have now with this draft?')) return;
  const d = await loadDraft(id).catch(() => undefined);
  if (!d) {
    void renderDrafts();
    return;
  }
  for (const it of items) dropItem(it);
  items = [];
  $('rejects').replaceChildren();
  applyFormState(d.settings ?? {});
  syncSettingsUI();
  for (const di of d.items ?? []) {
    if (!(di.bytes instanceof ArrayBuffer)) continue;
    const bytes = new Uint8Array(di.bytes);
    const sn = sniff(bytes); // stored bytes are re-checked like any other input
    if (!IMAGE_KINDS.includes(sn.kind) || !sn.width || !sn.height || items.length >= LIMITS.maxImages) continue;
    const it: Item = { id: nextId++, name: String(di.name ?? 'image'), kind: sn.kind, bytes, width: sn.width, height: sn.height, overrides: sanitizeOverrides(di.overrides) };
    const r = di.result;
    if (r && r.jpeg instanceof ArrayBuffer && sniff(new Uint8Array(r.jpeg)).kind === 'jpeg') {
      const blob = new Blob([r.jpeg], { type: 'image/jpeg' });
      it.result = {
        blob,
        url: URL.createObjectURL(blob),
        stem: String(r.stem).replace(/[^\p{L}\p{N} ._-]+/gu, '_').slice(0, 160) || 'image',
        name: '',
        width: Number(r.width) || 0,
        height: Number(r.height) || 0,
        quality: Number(r.quality) || 0,
        hdr: r.hdr === true,
        colour: r.colour === 'p3' ? 'p3' : 'srgb',
        warnings: Array.isArray(r.warnings) ? r.warnings.map(String) : [],
      };
    }
    items.push(it);
  }
  currentDraft = id;
  stale = false;
  storyStep = 0;
  renameResults();
  renderItems();
  renderResults();
  draftStatus('');
  (items.some((i) => i.result) ? $('out') : $('h-files')).scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function saveButton(r: Result): HTMLElement | null {
  if (!canShare(asFiles([r]))) return null;
  const b = h('button', { type: 'button', class: 'save', text: 'Share' });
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
  $('preview-stories').addEventListener('click', () => preview());
  $('share-step').addEventListener('click', () => void shareNextStory());
  $('save-draft').addEventListener('click', () => void saveCurrentDraft());
  const adjustForm = $<HTMLFormElement>('adjust-form');
  adjustForm.addEventListener('input', syncAdjustUI);
  adjustForm.addEventListener('submit', (e) => {
    e.preventDefault();
    finishAdjust(diffOverrides(globalChoices(), readAdjust()));
  });
  $('adjust-reset').addEventListener('click', () => finishAdjust(undefined));
  $('adjust-close').addEventListener('click', () => {
    adjusting = null;
    $<HTMLDialogElement>('adjust').close();
  });
  $('adjust').addEventListener('close', () => (adjusting = null));
  void renderDrafts();
  $('clear').addEventListener('click', () => {
    if (busy) return;
    for (const it of items) dropItem(it);
    items = [];
    stale = false;
    currentDraft = null;
    storyStep = 0;
    draftStatus('');
    $('rejects').replaceChildren();
    renderItems();
    renderResults();
  });
  renderItems();
}

void init();
