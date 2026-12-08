const { chromium } = require('playwright');
// Usage: npm run build && npx vite preview --port 4173 &  then  node e2e/smoke.cjs <fixtures-dir> <out-dir>
const FX = process.argv[2];
(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ acceptDownloads: true, viewport: { width: 1280, height: 1600 } });
  const problems = [];
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') problems.push(`${m.type()}: ${m.text()}`); });
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  await page.goto('http://localhost:4173/');
  await page.waitForSelector('.preset');
  const files = ['phone_rotated.jpg','tall_screenshot.png','panorama.webp','logo_transparent.png','small.jpg','iphone.heic','photo.avif','evil.jpg','pixel_bomb.png','batch.zip','bomb.zip'].map(f => `${FX}/${f}`);
  await page.check('input[name="preset"][value="auto"]');
  await page.setInputFiles('#file', files);
  await page.waitForFunction(() => document.querySelector('#count').textContent.includes('photo'), null, { timeout: 30000 });
  await page.waitForTimeout(1500);
  console.log('COUNT:', await page.textContent('#count'));
  console.log('ITEMS:', await page.$$eval('#items li', (els) => els.map(e => e.textContent)));
  console.log('REJECTS:\n  ' + (await page.$$eval('#rejects li', (els) => els.map(e => e.textContent))).join('\n  '));
  const t0 = Date.now();
  await page.click('#process');
  await page.waitForFunction(() => !document.querySelector('#progress') || document.querySelector('#progress').hidden, null, { timeout: 180000 });
  await page.waitForFunction(() => document.querySelectorAll('.card:not(.pending)').length > 0);
  console.log('PROCESS ms', Date.now() - t0);
  const cards = await page.$$eval('.card', (els) => els.map(e => e.innerText.replace(/\n+/g, ' | ')));
  console.log('CARDS:\n  ' + cards.join('\n  '));
  // Inspect output bytes: dims + no EXIF/APP1
  const fs = require('fs');
  const info = [];
  for (const a of await page.$$('a.dl')) {
    const [dl] = await Promise.all([page.waitForEvent('download'), a.click()]);
    const b = fs.readFileSync(await dl.path());
    let app1 = false, icc = false, sof = null;
    for (let i = 2; i < b.length - 4;) {
      if (b[i] !== 0xff) break; const m = b[i+1]; const len = (b[i+2] << 8) | b[i+3];
      if (m === 0xe1) app1 = true; if (m === 0xe2) icc = true;
      if (m >= 0xc0 && m <= 0xc2) sof = { w: (b[i+7]<<8)|b[i+8], h: (b[i+5]<<8)|b[i+6], prog: m === 0xc2, samp: b[i+11].toString(16) };
      if (m === 0xda) break; i += 2 + len;
    }
    info.push(`${dl.suggestedFilename()}: ${b.length}B ${JSON.stringify(sof)} exif=${app1} icc=${icc}`);
    if (info.length === 1) fs.copyFileSync(await dl.path(), process.argv[3] + '/out-first.jpg');
  }
  console.log('OUTPUTS:\n  ' + info.join('\n  '));
  await page.screenshot({ path: process.argv[3] + '/shot-auto.png', fullPage: true });
  console.log('PROBLEMS:\n  ' + problems.join('\n  '));
  await browser.close();
})().catch((e) => { console.error('E2E FAIL', e); process.exit(1); });
