const { chromium } = require('playwright');
// Per-photo "Adjust": only that photo changes, overrides survive a global re-convert, Reset works,
// drafts keep them.
// Usage: npm run build && npx vite preview --port 4173 &  then  node e2e/overrides.cjs <fixtures-dir> <out-dir>
const FX = process.argv[2];
const OUT = process.argv[3];
const URL_ = process.env.APP_URL ?? 'http://localhost:4173/';
const problems = [];
const check = (ok, msg) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`);
  if (!ok) problems.push(msg);
};

/** Colour of the pixel 3 px below the top centre of card n's image, and its URL. */
const top = (page, n) =>
  page.$eval(`.card:nth-child(${n}) img`, async (img) => {
    await img.decode();
    const c = document.createElement('canvas');
    c.width = img.naturalWidth;
    c.height = img.naturalHeight;
    const g = c.getContext('2d');
    g.drawImage(img, 0, 0);
    const [r, gg, b] = g.getImageData(Math.floor(c.width / 2), 3, 1, 1).data;
    return { rgb: [r, gg, b], url: img.src, size: `${img.naturalWidth}x${img.naturalHeight}` };
  });
const near = (rgb, want, tol = 12) => rgb.every((v, i) => Math.abs(v - want[i]) <= tol);
const done = (page, n) =>
  page.waitForFunction((n) => document.querySelector('#progress').hidden && document.querySelectorAll('.card a.dl').length === n && !document.querySelector('.card.pending'), n, { timeout: 120000 });

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1100, height: 1300 } });
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') problems.push(`${m.type()}: ${m.text()}`); });
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('dialog', (d) => d.accept());
  const open = async () => {
    await page.goto(URL_);
    await page.waitForFunction(() => globalThis.crossOriginIsolated, null, { timeout: 30000 });
    await page.waitForSelector('.type');
  };
  await open();
  const pick = (sel) => page.$eval(sel, (el) => el.checked || el.click());

  // Feed post, Portrait 4:5, fit whole photo on white: landscape photos get white bands top and bottom.
  await page.evaluate(() => document.querySelectorAll('details').forEach((d) => (d.open = true)));
  await pick('input[name="type"][value="post"]');
  await pick('input[name="preset"][value="portrait45"]');
  await pick('input[name="width"][value="1080"]');
  await pick('input[name="bg"][value="#ffffff"]');
  await page.setInputFiles('#file', ['photo.avif', 'p3.jpg'].map((f) => `${FX}/${f}`));
  await page.waitForFunction(() => document.querySelector('#count').textContent.startsWith('2'));
  await page.$eval('#process', (b) => b.click());
  await done(page, 2);
  let a = await top(page, 1);
  let b = await top(page, 2);
  check(near(a.rgb, [255, 255, 255]) && near(b.rgb, [255, 255, 255]), `both padded white: ${a.rgb} / ${b.rgb}`);

  // Adjust photo 2 → Fill & crop: only photo 2 is converted again.
  await page.click('.card:nth-child(2) button.adj');
  await page.waitForSelector('dialog#adjust[open]');
  check((await page.$eval('#adjust-apply', (b) => b.textContent)) === 'Apply & convert', 'sheet offers Apply & convert');
  await page.screenshot({ path: `${OUT}/adjust-sheet.png` });
  await page.waitForFunction(() => document.querySelector('.fr-img')?.complete && document.querySelector('.fr-status').hidden);
  await page.click('.fr-btn[data-act="fill"]');
  await page.click('#adjust-apply');
  await done(page, 2);
  const a2 = await top(page, 1);
  b = await top(page, 2);
  check(a2.url === a.url, 'photo 1 untouched (same file)');
  check(!near(b.rgb, [255, 255, 255]) && b.size === '1080x1350', `photo 2 now cropped, no white band: ${b.rgb} ${b.size}`);
  check(/Custom/.test(await page.$eval('.card:nth-child(2) .badges', (e) => e.innerText)), 'photo 2 has a Custom badge');
  check((await page.$$('#items .custom-dot')).length === 1, 'photo list marks the adjusted photo');

  // Global change → re-convert all: photo 1 follows it, photo 2 keeps its crop.
  await pick('input[name="bg"][value="#000000"]');
  await page.$eval('#process', (b) => b.click());
  await done(page, 2);
  a = await top(page, 1);
  b = await top(page, 2);
  check(near(a.rgb, [0, 0, 0]), `photo 1 follows the new global background (black): ${a.rgb}`);
  check(!near(b.rgb, [0, 0, 0]) && !near(b.rgb, [255, 255, 255]), `photo 2 keeps its crop: ${b.rgb}`);

  // Reset photo 2 → back to the global settings.
  await page.click('.card:nth-child(2) button.adj');
  await page.click('#adjust-reset');
  await done(page, 2);
  b = await top(page, 2);
  check(near(b.rgb, [0, 0, 0]) && (await page.$$('.badge.custom')).length === 0, `photo 2 reset to global (black band): ${b.rgb}`);

  // Photo 1 → custom red background, save as draft, reopen.
  await page.click('.card:nth-child(1) button.adj');
  await page.click('#adjust-form label:has(input[name="a-bg"][value="custom"])');
  await page.$eval('#a-bg-color', (el) => {
    el.value = '#ff0000';
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await page.click('#adjust-apply');
  await done(page, 2);
  a = await top(page, 1);
  check(near(a.rgb, [255, 0, 0], 20), `photo 1 red background: ${a.rgb}`);
  await page.screenshot({ path: `${OUT}/adjusted.png`, fullPage: true });
  await page.click('#save-draft');
  await page.waitForFunction(() => /saved/.test(document.querySelector('#draft-status').textContent));
  await open();
  await page.click('#draft-list li button.ghost');
  await done(page, 2);
  check((await page.$$('.badge.custom')).length === 1, 'draft keeps the per-photo setting');
  // Convert again from the draft: the override still applies.
  await page.$eval('input[name="bg"][value="#ffffff"]', (el) => el.click());
  await page.$eval('#process', (b) => b.click());
  await done(page, 2);
  a = await top(page, 1);
  b = await top(page, 2);
  check(near(a.rgb, [255, 0, 0], 20) && near(b.rgb, [255, 255, 255]), `after draft + re-convert: photo 1 red ${a.rgb}, photo 2 global white ${b.rgb}`);
  await page.click('#draft-list li button.danger');
  await page.waitForFunction(() => document.querySelector('#drafts').hidden);

  await browser.close();
  console.log('PROBLEMS:', problems.length ? '\n  ' + problems.join('\n  ') : '');
  process.exit(problems.length ? 1 : 0);
})();
