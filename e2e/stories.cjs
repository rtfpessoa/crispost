const { chromium, devices } = require('playwright');
// Stories flow: order, renumbering, preview player, posting steps, drafts (save, reload, open, delete).
// Usage: npm run build && npx vite preview --port 4173 &  then  node e2e/stories.cjs <fixtures-dir> <out-dir>
const FX = process.argv[2];
const OUT = process.argv[3];
const URL_ = process.env.APP_URL ?? 'http://localhost:4173/';
const problems = [];
const check = (ok, msg) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`);
  if (!ok) problems.push(msg);
};
const names = (p) => p.$$eval('.card .nm', (els) => els.map((e) => e.textContent));

(async () => {
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ ...devices['iPhone 13'] });
  const page = await ctx.newPage();
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') problems.push(`${m.type()}: ${m.text()}`); });
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('dialog', (d) => d.accept());
  const open = async () => {
    await page.goto(URL_);
    await page.waitForFunction(() => globalThis.crossOriginIsolated, null, { timeout: 30000 });
    await page.waitForSelector('.type');
  };
  await open();

  // Three Stories, then Fill & crop so a restored draft can be told apart from the defaults.
  await page.evaluate(() => document.querySelectorAll('details').forEach((d) => (d.open = true)));
  await page.$eval('input[name="fit"][value="crop"]', (el) => el.checked || el.click());
  await page.setInputFiles('#file', ['small.jpg', 'p3.jpg', 'photo.avif'].map((f) => `${FX}/${f}`));
  await page.waitForFunction(() => document.querySelector('#count').textContent.startsWith('3'));
  await page.$eval('#process', (b) => b.click());
  await page.waitForFunction(() => document.querySelector('#progress').hidden && document.querySelectorAll('.card a.dl').length === 3, null, { timeout: 120000 });

  let n = await names(page);
  check(n[0].startsWith('01_small') && n[1].startsWith('02_p3') && n[2].startsWith('03_photo'), `numbered in order: ${n.join(', ')}`);
  const seq = await page.$$eval('.frame .seq', (els) => els.map((e) => e.textContent).join(''));
  check(seq === '123', `order badges ${seq}`);

  // Move the last photo to the front: names follow, pixels are reused (no Convert needed).
  await page.click('#items li:nth-child(3) button.mv[title="Move earlier"]');
  await page.click('#items li:nth-child(2) button.mv[title="Move earlier"]');
  n = await names(page);
  check(n[0].startsWith('01_photo') && n[1].startsWith('02_small') && n[2].startsWith('03_p3'), `renumbered after reorder: ${n.join(', ')}`);
  check(await page.$eval('#process', (b) => b.hidden), 'no re-convert needed after reordering Stories');

  // Posting help (iPhone): batch save + multi-select steps.
  const help = await page.$eval('#post-help', (e) => (e.hidden ? '' : e.innerText));
  check(/Post your 3 Stories/.test(help) && /Share all/.test(help) && /Save 3 Images/.test(help) && /Separate/.test(help), 'iPhone posting steps shown');
  const dockI = await page.$eval('#save-all', (b) => b.textContent);
  check(/^(Share|Download) all 3$/.test(dockI), `dock button: ${dockI}`);
  check(await page.$eval('#share-step', (b) => b.hidden), 'step-by-step share hidden on iPhone');

  // Preview player.
  await page.click('#preview-stories');
  await page.waitForSelector('dialog.player[open]');
  const c1 = await page.$eval('.player .count', (e) => e.textContent);
  await page.click('.player .nav.next');
  const c2 = await page.$eval('.player .count', (e) => e.textContent);
  await page.screenshot({ path: `${OUT}/player.png` });
  await page.click('.player .nav.prev');
  const c3 = await page.$eval('.player .count', (e) => e.textContent);
  check(c1 === '1 / 3' && c2 === '2 / 3' && c3 === '1 / 3', `player navigation ${c1} → ${c2} → ${c3}`);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('dialog.player'));
  // Tapping a card starts from that Story.
  await page.click('.card:nth-child(3) .play-at');
  check((await page.$eval('.player .count', (e) => e.textContent)) === '3 / 3', 'preview from a tapped Story');
  await page.keyboard.press('Escape');

  // Draft: save, reload, the list shows it; clear, open, everything is back.
  await page.click('#save-draft');
  await page.waitForFunction(() => /saved/.test(document.querySelector('#draft-status').textContent));
  await page.screenshot({ path: `${OUT}/stories-out.png`, fullPage: true });
  await open();
  const listed = await page.$eval('#drafts', (e) => (e.hidden ? '' : e.innerText));
  check(/3 Stories/.test(listed), `draft listed after reload: ${listed.split('\n')[1] ?? listed}`);
  await page.screenshot({ path: `${OUT}/drafts.png` });
  await page.click('#draft-list li button.ghost');
  await page.waitForFunction(() => document.querySelectorAll('.card a.dl').length === 3);
  n = await names(page);
  check(n[0].startsWith('01_photo') && n[2].startsWith('03_p3'), `draft restores order: ${n.join(', ')}`);
  check(await page.$eval('input[name="fit"][value="crop"]', (e) => e.checked), 'draft restores settings (Fill & crop)');
  check(await page.$eval('#process', (b) => b.hidden), 'draft restores finished photos (no re-convert)');
  const sizes = await page.$$eval('.card .meta', (els) => els.map((e) => e.innerText.split('\n')[0]));
  check(sizes.every((s) => s === '1440×2560'), `restored sizes ${sizes.join(', ')}`);

  // Delete it.
  await page.click('#draft-list li button.danger');
  await page.waitForFunction(() => document.querySelector('#drafts').hidden);
  check(true, 'draft deleted');
  await ctx.close();

  // Android: step-by-step "Share story k of n" is offered when the browser can share files.
  const actx = await browser.newContext({ ...devices['Pixel 7'] });
  const ap = await actx.newPage();
  await ap.addInitScript(() => {
    navigator.canShare = () => true;
    navigator.share = async () => { globalThis.__shared = (globalThis.__shared ?? 0) + 1; };
  });
  ap.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  await ap.goto(URL_);
  await ap.waitForFunction(() => globalThis.crossOriginIsolated, null, { timeout: 30000 });
  await ap.setInputFiles('#file', ['small.jpg', 'photo.avif'].map((f) => `${FX}/${f}`));
  await ap.waitForFunction(() => document.querySelector('#count').textContent.startsWith('2'));
  await ap.$eval('#process', (b) => b.click());
  await ap.waitForFunction(() => document.querySelector('#progress').hidden && document.querySelectorAll('.card a.dl').length === 2, null, { timeout: 120000 });
  const dock = await ap.$eval('#save-all', (b) => b.textContent);
  check(dock === 'Share all 2', `dock button where sharing works: ${dock}`);
  const t1 = await ap.$eval('#share-step', (b) => (b.hidden ? 'hidden' : b.textContent));
  await ap.click('#share-step');
  const t2 = await ap.$eval('#share-step', (b) => b.textContent);
  await ap.click('#share-step');
  const t3 = await ap.$eval('#share-step', (b) => b.textContent);
  check(t1 === 'Share story 1 of 2' && t2 === 'Share story 2 of 2' && /All 2 shared/.test(t3), `Android step share: ${t1} → ${t2} → ${t3}`);
  await ap.screenshot({ path: `${OUT}/android-post.png`, fullPage: true });
  await actx.close();

  await browser.close();
  console.log('PROBLEMS:', problems.length ? '\n  ' + problems.join('\n  ') : '');
  process.exit(problems.length ? 1 : 0);
})();
