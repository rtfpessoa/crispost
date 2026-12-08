const { chromium } = require('playwright');
// Usage: npm run build && npx vite preview --port 4173 &  then  node e2e/smoke.cjs <fixtures-dir> <out-dir>
const FX = process.argv[2];
(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ acceptDownloads: true, viewport: { width: 1280, height: 1600 } });
  const problems = [];
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') problems.push(`${m.type()}: ${m.text()}`); });
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('crash', () => console.log('PAGE CRASHED'));
  page.on('framenavigated', (f) => { if (f === page.mainFrame()) console.log('NAV', f.url()); });
  await page.goto(process.env.APP_URL ?? 'http://localhost:4173/');
  await page.waitForFunction(() => globalThis.crossOriginIsolated, null, { timeout: 30000 }); // GitHub Pages: one reload via sw.js
  await page.waitForSelector('.type');
  const files = ['phone_rotated.jpg','tall_screenshot.png','panorama.webp','logo_transparent.png','small.jpg','iphone.heic','photo.avif','ultrahdr.jpg','photo.jxl','hdr.jxl','p3.jpg','apple-hdr.heic','apple-hdr-rot.heic','pq.heic','evil.jpg','pixel_bomb.png','batch.zip','bomb.zip'].map(f => `${FX}/${f}`);
  await page.$eval('input[name="type"][value="post"]', (el) => el.checked || el.click());
  await page.$eval('input[name="preset"][value="auto"]', (el) => el.checked || el.click());
  await page.setInputFiles('#file', files);
  await page.waitForFunction(() => document.querySelector('#count').textContent.includes('photo'), null, { timeout: 30000 });
  await page.waitForTimeout(1500);
  console.log('COUNT:', await page.textContent('#count'));
  console.log('ITEMS:', await page.$$eval('#items li', (els) => els.map(e => e.textContent)));
  console.log('REJECTS:\n  ' + (await page.$$eval('#rejects li', (els) => els.map(e => e.textContent))).join('\n  '));
  const t0 = Date.now();
  await page.click('#process');
  // Done = every accepted photo has a finished card (result or error), none pending.
  await page.waitForFunction(() => {
    const n = parseInt(document.querySelector('#count').textContent, 10);
    return document.querySelector('#progress').hidden && !document.querySelector('.card.pending') && document.querySelectorAll('.card').length === n;
  }, null, { timeout: 300000 });
  console.log('PROCESS ms', Date.now() - t0, 'count:', await page.textContent('#count'));
  const cards = await page.$$eval('.card', (els) => els.map(e => e.innerText.replace(/\n+/g, ' | ')));
  console.log('CARDS:\n  ' + cards.join('\n  '));
  // Inspect output bytes: dims + no EXIF/APP1
  const fs = require('fs');
  const info = [];
  for (const a of await page.$$('a.dl')) {
    await page.waitForTimeout(1200); // Chromium throttles rapid repeated downloads from one tab
    const [dl] = await Promise.all([page.waitForEvent("download", { timeout: 15000 }), a.click()]);
    const b = fs.readFileSync(await dl.path());
    let app1 = false, icc = false, mpf = false, xmpHdr = false, sof = null;
    for (let i = 2; i < b.length - 4;) {
      if (b[i] !== 0xff) break; const m = b[i+1]; const len = (b[i+2] << 8) | b[i+3];
      const tag = b.subarray(i + 4, i + 4 + 12).toString('latin1');
      if (m === 0xe1 && tag.startsWith('Exif')) app1 = true;
      if (m === 0xe1 && b.subarray(i + 4, i + 2 + len).toString('latin1').includes('hdrgm')) xmpHdr = true;
      if (m === 0xe2 && tag.startsWith('ICC_PROFILE')) icc = true;
      if (m === 0xe2 && tag.startsWith('MPF')) mpf = true;
      if (m >= 0xc0 && m <= 0xc2) sof = { w: (b[i+7]<<8)|b[i+8], h: (b[i+5]<<8)|b[i+6], prog: m === 0xc2, samp: b[i+11].toString(16) };
      if (m === 0xda) break; i += 2 + len;
    }
    info.push(`${dl.suggestedFilename()}: ${b.length}B ${JSON.stringify(sof)} exif=${app1} icc=${icc} ultrahdr=${mpf && xmpHdr}`);
    if (info.length === 1) fs.copyFileSync(await dl.path(), process.argv[3] + '/out-first.jpg');
  }
  console.log('OUTPUTS:\n  ' + info.join('\n  '));
  await page.screenshot({ path: process.argv[3] + '/shot-auto.png', fullPage: true });
  console.log('PROBLEMS:\n  ' + problems.join('\n  '));
  await browser.close();
})().catch((e) => { console.error('E2E FAIL', e); process.exit(1); });
