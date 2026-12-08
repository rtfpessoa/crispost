/**
 * "Post it on Instagram" instructions, per post type and platform.
 *
 * A web page can't publish to Instagram itself (Meta's API needs a server, a professional account
 * and a public copy of the photo, and drops HDR and Display P3). What a page can do is hand the
 * finished files to the phone's share sheet and say exactly what to tap next.
 * Text uses **bold** markers; main.ts turns them into <b> elements (never HTML).
 */

export type Platform = 'ios' | 'android' | 'desktop';
export type PostType = 'story' | 'reel' | 'post' | 'carousel';

/** Instagram's Story picker takes up to this many photos at once. */
export const STORY_BATCH = 10;

export function detectPlatform(ua = navigator.userAgent, touchPoints = navigator.maxTouchPoints, coarse = matchMedia('(pointer: coarse)').matches): Platform {
  if (/iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && touchPoints > 1)) return 'ios';
  if (/Android/.test(ua)) return 'android';
  return coarse ? 'android' : 'desktop';
}

/** Story order shown as batches Instagram's picker can take, e.g. "1–10, 11–15". */
export function batches(n: number, size = STORY_BATCH): string[] {
  const out: string[] = [];
  for (let a = 1; a <= n; a += size) {
    const b = Math.min(n, a + size - 1);
    out.push(a === b ? `${a}` : `${a}–${b}`);
  }
  return out;
}

export function steps(type: PostType, n: number, p: Platform): string[] {
  const all = n === 1 ? 'the photo' : `all ${n}`;
  const order = n > 1 ? ` in order, 1 → ${n}` : '';
  const more = n > STORY_BATCH ? ` Instagram takes ${STORY_BATCH} at a time: post ${batches(n).join(', then ')}.` : '';

  if (p === 'desktop') {
    if (type === 'story' || type === 'reel')
      return [
        `Instagram only posts ${type === 'story' ? 'Stories' : 'Reels'} from its phone app.`,
        `**Download .zip**, move it to your phone (AirDrop, Nearby Share, or a cloud drive set to original quality), or open Crispost on your phone and convert there.`,
        'Avoid messengers: they recompress photos.',
      ];
    return [
      type === 'carousel' && n > 1
        ? `On instagram.com, click **Create** and pick the files${order} (they become a carousel).`
        : `On instagram.com, click **Create** and pick ${n === 1 ? 'the photo' : 'one photo per post'}.`,
      'Choose **Original** in the crop step so nothing is cut or rescaled.',
      'Skip filters and edits, then **Share**.',
    ];
  }

  if (type === 'story') {
    const multi = [
      p === 'ios'
        ? `Tap **Share all** and choose **Save ${n === 1 ? 'Image' : `${n} Images`}**. They go to your camera roll.`
        : `Or tap **Share all** and save ${all} to your gallery.`,
      `In Instagram, tap **+** → **Story**, then the **select multiple** icon and tap your Stories${order}.${more}`,
      n > 1 ? 'Tap **Next**, choose **Separate** (not Layout) so each photo is its own Story, then **Share**.' : 'Don’t zoom or crop, then **Share**.',
    ];
    if (p === 'android')
      return [
        `Tap **Share story 1 of ${n}**, pick **Instagram → Stories** and post it. Come back here for the next one.`,
        ...multi,
      ];
    return multi;
  }

  if (type === 'carousel')
    return [
      `Tap **Share all** and pick **Instagram → Feed** (or save ${all} first and pick them in Instagram${order}).`,
      'Keep the original ratio: don’t tap the crop/expand button. Skip filters and edits.',
      'HDR shows in feed posts and carousels on HDR screens.',
    ];

  if (type === 'reel')
    return [
      'Tap **Share** and choose **Save Image** to put the cover in your camera roll.',
      'When posting the Reel, tap **Edit cover** → **Add from camera roll** and pick it.',
      'Your grid shows the middle 3:4 of the cover: turn on **Safe zones** to see it.',
    ];

  return [
    `Tap **Share** under ${n === 1 ? 'the photo' : 'each photo'} and pick **Instagram → Feed**, or save it and post from Instagram.`,
    'Keep the original ratio: don’t tap the crop/expand button. Skip filters and edits.',
    'HDR shows in feed posts on HDR screens.',
  ];
}
