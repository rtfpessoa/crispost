/**
 * Per-photo overrides of the "Fit & quality" choices. A photo stores only what differs from the
 * global settings, so later global changes still reach everything it didn't override.
 */
import type { Anchor, FitMode } from './layout';
import type { ProcessSettings } from './protocol';

export interface PhotoChoices {
  fit: FitMode;
  background: ProcessSettings['background'];
  anchor: Anchor;
  border: number;
  hdr: boolean;
  wideColour: boolean;
}
export type Overrides = Partial<PhotoChoices>;
export const OVERRIDE_KEYS = ['fit', 'background', 'anchor', 'border', 'hdr', 'wideColour'] as const;

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export function pickChoices(s: PhotoChoices): PhotoChoices {
  return { fit: s.fit, background: { ...s.background }, anchor: s.anchor, border: s.border, hdr: s.hdr, wideColour: s.wideColour };
}

/** Only the choices that differ from the global ones. */
export function diffOverrides(global: PhotoChoices, chosen: PhotoChoices): Overrides {
  const out: Overrides = {};
  for (const k of OVERRIDE_KEYS) if (!same(global[k], chosen[k])) (out as Record<string, unknown>)[k] = chosen[k];
  // A background only matters when there is padding to fill; keep it anyway so switching back to
  // "Fit whole photo" later still uses this photo's background.
  return out;
}

export function applyOverrides<T extends PhotoChoices>(global: T, ov: Overrides | undefined): T {
  return ov ? { ...global, ...ov } : global;
}

export const hasOverrides = (ov: Overrides | undefined): boolean => !!ov && Object.keys(ov).length > 0;

/** Overrides read back from storage (drafts): keep only well-formed values. */
export function sanitizeOverrides(raw: unknown): Overrides | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const out: Overrides = {};
  if (r.fit === 'pad' || r.fit === 'crop') out.fit = r.fit;
  if (r.anchor === 'start' || r.anchor === 'center' || r.anchor === 'end') out.anchor = r.anchor;
  if (typeof r.border === 'number' && r.border >= 0 && r.border <= 0.15) out.border = r.border;
  if (typeof r.hdr === 'boolean') out.hdr = r.hdr;
  if (typeof r.wideColour === 'boolean') out.wideColour = r.wideColour;
  const bg = r.background as Record<string, unknown> | undefined;
  if (bg && (bg.mode === 'blur' || bg.mode === 'color') && typeof bg.color === 'string' && /^#[0-9a-f]{6}$/i.test(bg.color)) {
    out.background = { mode: bg.mode, color: bg.color };
  }
  return hasOverrides(out) ? out : undefined;
}

/** Short human summary, e.g. "Fill & crop · black". */
export function describeOverrides(ov: Overrides | undefined): string {
  if (!ov) return '';
  const parts: string[] = [];
  if (ov.fit) parts.push(ov.fit === 'crop' ? 'Fill & crop' : 'Fit whole photo');
  if (ov.background) {
    const names: Record<string, string> = { '#ffffff': 'white', '#000000': 'black' };
    parts.push(ov.background.mode === 'blur' ? 'blurred background' : `${names[ov.background.color.toLowerCase()] ?? ov.background.color} background`);
  }
  if (ov.anchor) parts.push({ start: 'top/left', center: 'centred', end: 'bottom/right' }[ov.anchor]);
  if (ov.border !== undefined) parts.push(`border ${Math.round(ov.border * 100)}%`);
  if (ov.hdr !== undefined) parts.push(ov.hdr ? 'HDR on' : 'HDR off');
  if (ov.wideColour !== undefined) parts.push(ov.wideColour ? 'wide colour on' : 'wide colour off');
  return parts.join(' · ');
}
