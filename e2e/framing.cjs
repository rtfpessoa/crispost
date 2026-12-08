const { chromium, devices } = require('playwright');
// Adjust → framing editor in the app: drag & zoom between fit and fill, the converted photo looks
// like the editor showed, the frame survives re-open / global changes / drafts, HEIC previews,
// carousel shape, phone layout.
// Usage: npm run build && npx vite preview --port 4173 &  then  node e2e/framing.cjs <fixtures-dir> <out-dir>
const FX = process.argv[2];
const OUT = process.argv[3];
const URL_ = process.env.APP_URL ?? 'http://localhost:4173/';
const problems = [];
const check = (ok, msg) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`);
  if (!ok) problems.push(msg);
};
const fs = require('node:fs');
const file = (name, mimeType) => ({ name, mimeType, buffer: fs.readFileSync(`${FX}/${name}`) });
const done = (page, n) =>
  page.waitForFunction((n) => document.querySelector('#progress').hidden && document.querySelectorAll('.card a.dl').length === n && !document.querySelector('.card.pending'), n, { timeout: 120000 });

/** A smooth test photo with big markers (fine detail would make the comparison test resampling, not framing). */
const makePhoto = (page, w, h) =>
  page.evaluate(async ([w, h]) => {
    const c = new OffscreenCanvas(w, h);
    const g = c.getContext('2d');
    const gr = g.createLinearGradient(0, 0, w, h);
    gr.addColorStop(0, '#3050c0');
    gr.addColorStop(0.5, '#60b080');
    gr.addColorStop(1, '#e0a040');
    g.fillStyle = gr;
    g.fillRect(0, 0, w, h);
    const m = Math.min(w, h);
    g.fillStyle = '#f5d000';
    g.beginPath(); g.arc(w * 0.08 + m * 0.12, h * 0.1 + m * 0.12, m * 0.12, 0, 7); g.fill();
    g.fillStyle = '#d02040';
    g.beginPath(); g.arc(w * 0.55, h * 0.5, m * 0.1, 0, 7); g.fill();
    g.fillStyle = '#151520';
    g.fillRect(w * 0.82, h * 0.55, m * 0.15, m * 0.3);
    const b = await c.convertToBlob({ type: 'image/jpeg', quality: 0.95 });
    return Array.from(new Uint8Array(await b.arrayBuffer()));
  }, [w, h]).then((a) => Buffer.from(a));

/** Mean |Δ| between a PNG screenshot of the editor and card n's photo, at the editor's size. */
const compare = (page, png, n) =>
  page.evaluate(async ([b64, n]) => {
    const bin = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const shot = await createImageBitmap(new Blob([bin], { type: 'image/png' }));
    const img = document.querySelector(`.card:nth-child(${n}) img`);
    await img.decode();
    const out = await createImageBitmap(img, { resizeWidth: shot.width, resizeHeight: shot.height, resizeQuality: 'high' });
    const px = (bmp) => {
      const c = new OffscreenCanvas(shot.width, shot.height);
      const g = c.getContext('2d', { willReadFrequently: true });
      g.drawImage(bmp, 0, 0);
      return g.getImageData(0, 0, shot.width, shot.height).data;
    };
    const a = px(shot), b = px(out);
    let s = 0;
    for (let i = 0; i < a.length; i += 4) s += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
    return s / (a.length / 4) / 3;
  }, [png.toString('base64'), n]);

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
  const ready = () => page.waitForFunction(() => document.querySelector('dialog#adjust[open]') && document.querySelector('.fr-img')?.complete && document.querySelector('.fr-img').naturalWidth > 0 && document.querySelector('.fr-status').hidden, null, { timeout: 60000 });
  const info = () => page.$eval('.fr-info', (e) => e.textContent);
  const zoomTo = (v) => page.$eval('.fr-zoom', (e, v) => { e.value = String(v); e.dispatchEvent(new Event('input', { bubbles: true })); }, v);
  const drag = async (dx, dy) => {
    const r = await page.$eval('.fr-canvas', (e) => { const b = e.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; });
    await page.mouse.move(r.x, r.y);
    await page.mouse.down();
    for (let i = 1; i <= 10; i++) await page.mouse.move(r.x + (dx * i) / 10, r.y + (dy * i) / 10);
    await page.mouse.up();
  };

  // Feed post, 4:5, white: a 4:1 panorama fits with bands.
  await page.evaluate(() => document.querySelectorAll('details').forEach((d) => (d.open = true)));
  await pick('input[name="type"][value="post"]');
  await pick('input[name="preset"][value="portrait45"]');
  await pick('input[name="width"][value="1080"]');
  await pick('input[name="bg"][value="#ffffff"]');
  const pano = await makePhoto(page, 4000, 1000);
  await page.setInputFiles('#file', [{ name: 'pano.jpg', mimeType: 'image/jpeg', buffer: pano }, file('phone_rotated.jpg', 'image/jpeg')]);
  await page.waitForFunction(() => document.querySelector('#count').textContent.startsWith('2'));
  await page.$eval('#process', (b) => b.click());
  await done(page, 2);

  // Adjust the panorama: halfway between fit and fill, moved to the top and to its left end.
  await page.click('.card:nth-child(1) button.adj');
  await ready();
  check((await page.$eval('.fr-zoom', (e) => e.value)) === '0', 'opens at the global choice: Fit (zoom 0)');
  check(/Whole photo · 1080×1350/.test(await info()), `info: ${await info()}`);
  await zoomTo(0.5);
  await drag(1500, -1500);
  const said = await info();
  check(/Shows \d+% of the photo/.test(said), `info after zoom: ${said}`);
  check(!(await page.$eval('#a-bg-row', (e) => e.classList.contains('dim-off'))), 'background choice active (photo still has bands)');
  const shot = await page.locator('.fr-canvas').screenshot();
  await page.screenshot({ path: `${OUT}/framing-sheet.png` });
  await page.click('#adjust-apply');
  await done(page, 2);
  const diff = await compare(page, shot, 1);
  check(diff < 4, `converted photo looks like the editor (mean |Δ| ${diff.toFixed(2)})`);
  const top = await page.$eval('.card:nth-child(1) img', async (img) => {
    const c = new OffscreenCanvas(img.naturalWidth, img.naturalHeight);
    const g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(img, 0, 0);
    const at = (x, y) => Array.from(g.getImageData(x, y, 1, 1).data.slice(0, 3));
    return { tl: at(3, 3), bottom: at(540, img.naturalHeight - 3), size: `${img.naturalWidth}x${img.naturalHeight}` };
  });
  check(top.size === '1080x1350' && top.tl.some((v) => v < 200) && top.bottom.every((v) => v > 250), `photo at the top, white band below: ${JSON.stringify(top)}`);
  check((await page.$eval('.card:nth-child(1) .badge.custom', (e) => e.title)) === 'Between fit & fill, moved', 'Custom badge describes the frame');

  // Re-open: same frame; Apply without changes converts nothing.
  const url1 = await page.$eval('.card:nth-child(1) img', (i) => i.src);
  await page.click('.card:nth-child(1) button.adj');
  await ready();
  check((await page.$eval('.fr-zoom', (e) => e.value)) === '0.5' && (await info()) === said, 're-open shows the same frame');
  await page.click('#adjust-apply');
  await page.waitForTimeout(300);
  check((await page.$eval('.card:nth-child(1) img', (i) => i.src)) === url1, 'unchanged Apply does not convert again');

  // Photo 2 (EXIF-rotated) previews upright; Fill on a global "fit" = an override.
  await page.click('.card:nth-child(2) button.adj');
  await ready();
  const nat = await page.$eval('.fr-img', (i) => [i.naturalWidth, i.naturalHeight]);
  check(nat[1] > nat[0], `rotated phone photo previews upright: ${nat}`);
  await page.click('#adjust-close');

  // Global shape change → convert all: the frame stays (relative), photo 2 follows the globals.
  await pick('input[name="preset"][value="square"]');
  await page.$eval('#process', (b) => b.click());
  await done(page, 2);
  const sz = await page.$$eval('.card img', (a) => a.map((i) => `${i.naturalWidth}x${i.naturalHeight}`));
  check(sz.join() === '1080x1080,1080x1080', `square now: ${sz}`);
  check((await page.$$('.badge.custom')).length === 1, 'only the panorama is custom');

  // Draft round trip keeps the frame.
  await page.click('#save-draft');
  await page.waitForFunction(() => /saved/.test(document.querySelector('#draft-status').textContent));
  await open();
  await page.click('#draft-list li button.ghost');
  await done(page, 2);
  await page.click('.card:nth-child(1) button.adj');
  await ready();
  check((await page.$eval('.fr-zoom', (e) => e.value)) === '0.5', 'draft keeps the frame');
  // Reset: back to global.
  await page.click('#adjust-reset');
  await done(page, 2);
  check((await page.$$('.badge.custom')).length === 0, 'Reset removes the frame');
  await page.click('#draft-list li button.danger');

  // Carousel, keep ratio, not converted yet: photo 2's editor uses photo 1's shape.
  await page.click('#clear');
  await pick('input[name="type"][value="carousel"]');
  await pick('input[name="preset"][value="auto"]');
  await page.setInputFiles('#file', [{ name: 'pano.jpg', mimeType: 'image/jpeg', buffer: pano }, file('iphone.heic', 'image/heic')]);
  await page.waitForFunction(() => document.querySelector('#count').textContent.startsWith('2'));
  await page.click('#items li:nth-child(2) button.adj');
  await ready();
  const ar = await page.$eval('.fr-canvas', (e) => e.getBoundingClientRect().width / e.getBoundingClientRect().height);
  check(Math.abs(ar - 1.91) < 0.03, `carousel: photo 2 framed in photo 1's shape (${ar.toFixed(3)}), HEIC preview loaded`);
  await page.click('.fr-btn[data-act="fill"]');
  await drag(0, 400);
  await page.click('#adjust-apply'); // not converted yet: just stored
  check((await page.$$('#items .custom-dot')).length === 1, 'stored before converting');
  await page.$eval('#process', (b) => b.click());
  await done(page, 2);
  const cs = await page.$$eval('.card img', (a) => a.map((i) => `${i.naturalWidth}x${i.naturalHeight}`));
  check(cs[0] === cs[1] && cs[0] === '1080x566', `carousel slides same size: ${cs}`);

  // Same shape as the frame: Fill changes nothing, so the photo doesn't become "custom".
  await page.click('#clear');
  await pick('input[name="type"][value="post"]');
  await pick('input[name="preset"][value="portrait45"]');
  await page.setInputFiles('#file', [{ name: 'four-five.jpg', mimeType: 'image/jpeg', buffer: await makePhoto(page, 1080, 1350) }]);
  await page.waitForSelector('#items li button.adj');
  await page.click('#items li button.adj');
  await ready();
  const hgt = await page.$eval('.fr-canvas', (e) => e.getBoundingClientRect().height);
  check(hgt <= 461, `editor height capped on a tall window: ${Math.round(hgt)}px`);
  await page.click('.fr-btn[data-act="fill"]');
  await drag(50, 50);
  await page.click('#adjust-apply');
  check((await page.$$('#items .custom-dot')).length === 0, 'Fill + drag on a same-shape photo: not custom (no visible change)');

  // Phone: the sheet fits, Apply is reachable, the editor is inside the screen.
  const phone = await browser.newContext({ ...devices['iPhone 13'] });
  const p2 = await phone.newPage();
  p2.on('pageerror', (e) => problems.push(`phone pageerror: ${e.message}`));
  await p2.goto(URL_);
  await p2.waitForFunction(() => globalThis.crossOriginIsolated, null, { timeout: 30000 });
  await p2.$eval('input[name="type"][value="story"]', (el) => el.click());
  await p2.setInputFiles('#file', [{ name: 'pano.jpg', mimeType: 'image/jpeg', buffer: pano }]);
  await p2.waitForSelector('#items li button.adj');
  await p2.click('#items li button.adj');
  await p2.waitForFunction(() => document.querySelector('.fr-img')?.complete && document.querySelector('.fr-status').hidden, null, { timeout: 60000 });
  const fit = await p2.evaluate(() => {
    const r = document.querySelector('.fr-canvas').getBoundingClientRect();
    const a = document.querySelector('#adjust-apply').getBoundingClientRect();
    return { inside: r.left >= 0 && r.right <= innerWidth && r.top >= 0, apply: a.bottom <= innerHeight && a.top >= 0, w: r.width, h: r.height };
  });
  check(fit.inside && fit.apply, `phone sheet: editor ${Math.round(fit.w)}×${Math.round(fit.h)} on screen, Apply visible`);
  await p2.screenshot({ path: `${OUT}/framing-phone.png` });

  await browser.close();
  console.log('PROBLEMS:', problems.length ? '\n  ' + problems.join('\n  ') : '');
  process.exit(problems.length ? 1 : 0);
})();
