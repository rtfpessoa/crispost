/**
 * Full-screen Story preview: plays the prepared Stories in order the way Instagram shows them
 * (progress bars, 5 s per photo, tap right/left to skip, hold to pause), with a mock of
 * Instagram's own top and bottom bars so you can see what they will cover.
 */

export interface Slide {
  url: string;
  alt: string;
}

const PHOTO_MS = 5000; // Instagram shows a photo Story for 5 seconds

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = ''): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}

export function playStories(slides: Slide[], start = 0): void {
  if (!slides.length) return;
  const dlg = el('dialog', 'player');
  dlg.setAttribute('aria-label', 'Story preview');
  const stage = el('div', 'stage');
  const bars = el('div', 'bars');
  const fills = slides.map(() => {
    const track = el('i');
    const fill = el('b');
    track.append(fill);
    bars.append(track);
    return fill;
  });
  const who = el('div', 'who');
  who.append(el('span', 'av'), el('b', '', 'Your story'), el('small', '', 'now'));
  const img = el('img');
  img.decoding = 'async';
  const reply = el('div', 'reply');
  reply.append(el('span', '', 'Send message'), el('span', 'heart', '♡'));
  const count = el('span', 'count');
  const prev = el('button', 'nav prev');
  prev.type = 'button';
  prev.setAttribute('aria-label', 'Previous story');
  const next = el('button', 'nav next');
  next.type = 'button';
  next.setAttribute('aria-label', 'Next story');
  const close = el('button', 'close', '×');
  close.type = 'button';
  close.setAttribute('aria-label', 'Close preview');
  stage.append(img, bars, who, count, reply, prev, next, close);
  dlg.append(stage);
  document.body.append(dlg);

  let i = Math.min(Math.max(start, 0), slides.length - 1);
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;

  const show = () => {
    img.src = slides[i].url;
    img.alt = slides[i].alt;
    count.textContent = `${i + 1} / ${slides.length}`;
    fills.forEach((f, k) => {
      f.getAnimations().forEach((a) => a.cancel());
      f.style.transform = k < i ? 'scaleX(1)' : 'scaleX(0)';
    });
    const anim = fills[i].animate([{ transform: 'scaleX(0)' }, { transform: 'scaleX(1)' }], {
      duration: PHOTO_MS,
      easing: 'linear',
      fill: 'forwards',
    });
    if (reduce) anim.pause(); // no auto-advance: tap to move on
    anim.onfinish = () => go(1);
  };
  const go = (d: number) => {
    const n = i + d;
    if (n >= slides.length) return dlg.close();
    i = Math.max(0, n);
    show();
  };
  const current = () => fills[i].getAnimations()[0];

  prev.addEventListener('click', () => go(-1));
  next.addEventListener('click', () => go(1));
  close.addEventListener('click', () => dlg.close());
  // Hold to pause, like Instagram.
  stage.addEventListener('pointerdown', () => current()?.pause());
  const resume = () => {
    const a = current();
    if (a && !reduce && a.playState === 'paused') a.play();
  };
  stage.addEventListener('pointerup', resume);
  stage.addEventListener('pointercancel', resume);
  dlg.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowRight') go(1);
    else if (e.key === 'ArrowLeft') go(-1);
    else return;
    e.preventDefault();
  });
  dlg.addEventListener('close', () => {
    fills.forEach((f) => f.getAnimations().forEach((a) => a.cancel()));
    dlg.remove();
  });
  dlg.showModal();
  next.focus();
  show();
}
