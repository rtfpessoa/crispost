export type PresetId = 'auto' | 'portrait34' | 'portrait45' | 'square' | 'landscape' | 'story';

export interface Preset {
  id: PresetId;
  label: string;
  /** Short, measurement-free name for the shape picker. */
  short: string;
  /** One line under the short name. */
  sub: string;
  /** width / height. null = keep original ratio (clamped to what Instagram accepts). */
  ratio: number | null;
  /** Fixed output size regardless of the resolution setting (stories/reels). */
  fixed?: { width: number; height: number };
  hint: string;
  slug: string;
}

export const PRESETS: readonly Preset[] = [
  {
    id: 'story',
    label: 'Story / Reel / Reel cover 9:16',
    short: 'Full screen',
    sub: '9:16',
    ratio: 9 / 16,
    fixed: { width: 1080, height: 1920 },
    hint: 'Full-screen 1080×1920. Keep text out of the top ~14% and bottom ~35% (UI overlays).',
    slug: 'story-9x16',
  },
  {
    id: 'auto',
    label: 'Feed · keep original ratio',
    short: 'Original',
    sub: 'Keep the photo’s shape',
    ratio: null,
    hint: 'No cropping or padding unless the photo is taller than 3:4 or wider than 1.91:1.',
    slug: 'feed',
  },
  {
    id: 'portrait34',
    label: 'Feed · portrait 3:4',
    short: 'Tall',
    sub: '3:4 · biggest on screen',
    ratio: 3 / 4,
    hint: 'Tallest feed post. Matches the 3:4 profile grid, so nothing is cut off there.',
    slug: 'feed-3x4',
  },
  {
    id: 'portrait45',
    label: 'Feed · portrait 4:5',
    short: 'Portrait',
    sub: '4:5 · classic, ads',
    ratio: 4 / 5,
    hint: 'Classic portrait post. Use this for ads/boosted posts and API scheduling tools (they reject 3:4).',
    slug: 'feed-4x5',
  },
  { id: 'square', label: 'Feed · square 1:1', short: 'Square', sub: '1:1', ratio: 1, hint: 'Square post.', slug: 'feed-1x1' },
  {
    id: 'landscape',
    label: 'Feed · landscape 1.91:1',
    short: 'Wide',
    sub: '1.91:1 · landscape',
    ratio: 1.91,
    hint: 'Widest feed post. Shows small in the feed and is heavily cropped on the 3:4 grid.',
    slug: 'feed-191x1',
  },
] as const;

/** Preset selected when the app opens. */
export const DEFAULT_PRESET: PresetId = 'story';

export function getPreset(id: PresetId): Preset {
  const p = PRESETS.find((x) => x.id === id);
  if (!p) throw new Error(`Unknown preset ${id}`);
  return p;
}
