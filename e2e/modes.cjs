const { chromium } = require('playwright');
// Usage: npm run build && npx vite preview --port 4173 &  then  node e2e/smoke.cjs <fixtures-dir> <out-dir>
const FX = process.argv[2];
const OUT = process.argv[3];
async function run(page, label, setup) {
  await page.goto(process.env.APP_URL ?? 'http://localhost:4173/');
  await page.waitForFunction(() => globalThis.crossOriginIsolated, null, { timeout: 30000 }); // GitHub Pages: one reload via sw.js
  await page.waitForSelector('.preset');
  await page.setInputFiles('#file', ['phone_rotated.jpg', 'panorama.webp', 'iphone.heic', 'logo_transparent.png'].map((f) => `${FX}/${f}`));
  await page.waitForFunction(() => document.querySelector('#count').textContent.startsWith('4'));
  await setup(page);
  await page.click('#process');
  await page.waitForFunction(() => document.querySelector('#progress').hidden && document.querySelectorAll('.card a.dl').length === 4, null, { timeout: 120000 });
  const cards = await page.$$eval('.card', (els) => els.map((e) => e.innerText.replace(/\n+/g, ' | ')));
  console.log(label + ':\n  ' + cards.join('\n  '));
  const res = await page.$('#results');
  await res.screenshot({ path: `${OUT}/shot-${label}.png` });
}
(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 1400 } });
  const problems = [];
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') problems.push(`${m.type()}: ${m.text()}`); });
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  await run(page, 'story-blur', async (p) => {
    // Story is the default preset — don't select it, so this also checks the default.
    await p.check('input[name="bg"][value="blur"]');
  });
  await run(page, 'story-1440-crop', async (p) => {
    // The experimental 1440×2560 Story size (its radio group only shows for the Story preset).
    await p.check('input[name="swidth"][value="1440"]');
    await p.check('input[name="fit"][value="crop"]');
  });
  await run(page, 'crop-45-carousel', async (p) => {
    await p.check('input[name="preset"][value="portrait45"]');
    await p.check('input[name="fit"][value="crop"]');
    await p.check('input[name="width"][value="1080"]');
  });
  await run(page, 'auto-carousel-border', async (p) => {
    await p.check('input[name="preset"][value="auto"]');
    await p.check('#carousel');
    await p.fill('#border', '6');
    await p.dispatchEvent('#border', 'input');
    await p.check('input[name="bg"][value="#000000"]');
  });
  await page.goto(process.env.APP_URL ?? 'http://localhost:4173/');
  await page.waitForFunction(() => globalThis.crossOriginIsolated, null, { timeout: 30000 }); // GitHub Pages: one reload via sw.js
  await page.screenshot({ path: `${OUT}/shot-settings.png`, clip: { x: 0, y: 560, width: 1280, height: 420 } });
  console.log('PROBLEMS:\n  ' + problems.join('\n  '));
  await browser.close();
})().catch((e) => { console.error('E2E FAIL', e); process.exit(1); });
