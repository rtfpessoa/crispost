// Standalone harness for src/framer.ts (no worker, no app state): the browser decodes the photo.
import '../../src/styles.css';
import { Framer } from '../../src/framer';
import type { LayoutSettings } from '../../src/layout';
import type { PresetId } from '../../src/presets';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const fr = new Framer($('framer'));
let url: string | null = null;

const settings = (): LayoutSettings => ({
  preset: $<HTMLSelectElement>('preset').value as PresetId,
  width: 1080,
  fit: 'pad',
  anchor: 'center',
  border: Number($<HTMLInputElement>('border').value) / 100,
  noUpscale: false,
});
const bg = () => {
  const v = $<HTMLSelectElement>('bg').value;
  return v === 'blur' ? { mode: 'blur' as const, color: '#ffffff' } : { mode: 'color' as const, color: v };
};
const show = () => ($('state').textContent = JSON.stringify({ frame: fr.frame, layout: fr.layout() }));
const apply = () => {
  fr.setSettings(settings(), bg());
  show();
};
fr.onChange = show;
for (const id of ['preset', 'border', 'bg']) $(id).addEventListener('input', apply);
$<HTMLInputElement>('file').addEventListener('change', async (e) => {
  const f = (e.target as HTMLInputElement).files?.[0];
  if (!f) return;
  if (url) URL.revokeObjectURL(url);
  url = URL.createObjectURL(f);
  const im = new Image();
  im.src = url;
  await im.decode(); // <img> applies EXIF orientation: natural size is the upright size
  fr.setPhoto(url, im.naturalWidth, im.naturalHeight);
  apply();
  document.body.dataset.ready = '1';
});
Object.assign(window, { fr, apply });
apply();
