const { chromium } = require('playwright');
const fs = require('node:fs');
// The framing editor on its own (e2e/framer/, no worker): drag, wheel, keyboard and touch pinch.
// Saves a screenshot of the editor and the chosen frame for each case; tests/framer-compare.test.ts
// then converts the same photo with the real pipeline and checks it looks the same.
// Usage: npx vite e2e/framer --port 5199 &  then  node e2e/framer.cjs <fixtures-dir>/smooth <out-dir>
// (fixtures from e2e/make-fixtures.py)
const FX = process.argv[2];
const OUT = process.argv[3];
const URL_ = process.env.DEMO_URL ?? 'http://localhost:5199/';
const problems = [];
const check = (ok, msg) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`);
  if (!ok) problems.push(msg);
};
const cases = [];

(async () => {
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 600, height: 1000 }, hasTouch: true });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('console', (m) => m.type() === 'error' && problems.push(`console: ${m.text()}`));
  await page.goto(URL_);
  const state = () => page.$eval('#state', (e) => JSON.parse(e.textContent));
  const box = () => page.$eval('.fr-canvas', (e) => { const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; });
  const setup = async (file, preset, border = 0, bg = '#ffffff') => {
    await page.evaluate(() => delete document.body.dataset.ready);
    await page.setInputFiles('#file', `${FX}/${file}`);
    await page.waitForFunction(() => document.body.dataset.ready);
    await page.selectOption('#preset', preset);
    await page.fill('#border', String(border));
    await page.$eval('#border', (e) => e.dispatchEvent(new Event('input', { bubbles: true })));
    await page.selectOption('#bg', bg);
    await page.evaluate(() => { window.fr.setFrame({ zoom: 1, x: 0.5, y: 0.5 }); window.apply(); });
  };
  const drag = async (dx, dy) => {
    const b = await box();
    await page.mouse.move(b.x + b.w / 2, b.y + b.h / 2);
    await page.mouse.down();
    for (let i = 1; i <= 8; i++) await page.mouse.move(b.x + b.w / 2 + (dx * i) / 8, b.y + b.h / 2 + (dy * i) / 8);
    await page.mouse.up();
  };
  const snap = async (name, file, preset, border, bg) => {
    const st = await state();
    await page.locator('.fr-canvas').screenshot({ path: `${OUT}/${name}.png` });
    cases.push({ name, file, preset, border, bg, frame: st.frame, layout: st.layout });
    return st;
  };

  // A. Panorama in 4:5: Fit, then wheel-zoom partway to fill, drag right & down.
  await setup('panorama.jpg', 'portrait45');
  await page.click('.fr-btn[data-act="fit"]');
  let st = await state();
  check(st.frame.zoom === 0 && st.layout.src.w === 8000, 'Fit shows the whole panorama');
  const b = await box();
  await page.mouse.move(b.x + b.w / 2, b.y + b.h / 2);
  await page.mouse.wheel(0, -300);
  await page.waitForTimeout(100);
  check((await state()).frame.zoom === 0, 'plain wheel does not zoom (it scrolls the sheet)');
  await page.keyboard.down('Control');
  for (let i = 0; i < 5; i++) await page.mouse.wheel(0, -100);
  await page.keyboard.up('Control');
  st = await state();
  check(st.frame.zoom > 0.2 && st.frame.zoom < 0.9, `Ctrl + wheel zooms partway: ${st.frame.zoom.toFixed(3)}`);
  check(st.layout.src.w < 8000 && st.layout.dst.h < 1350, 'between fit and fill: sides cropped, top/bottom padded');
  await drag(60, 80);
  st = await state();
  check(st.frame.x < 0.5 && st.frame.y > 0.5, `drag right shows more of the left (x ${st.frame.x.toFixed(3)}), drag down moves it down (y ${st.frame.y.toFixed(3)})`);
  await snap('a-panorama-mid', 'panorama.jpg', 'portrait45', 0, '#ffffff');
  await drag(2000, 2000);
  st = await state();
  check(st.frame.x === 0 && st.frame.y === 1 && st.layout.src.x === 0 && st.layout.dst.y + st.layout.dst.h === 1350, 'a long drag stops at the edges');

  // B. Rotated phone photo (EXIF 6) in 1.91:1, black, fill, drag up = see the lower part.
  await setup('phone_rotated.jpg', 'landscape', 0, '#000000');
  await page.click('.fr-btn[data-act="fill"]');
  await drag(0, -120);
  st = await state();
  check(st.frame.zoom === 1 && st.frame.y > 0.6 && st.frame.y < 1 && st.frame.x === 0.5 && st.layout.src.w === 3024, `upright 3024 wide, dragged to the lower part: y ${st.frame.y.toFixed(3)}`);
  await snap('b-rotated-fill', 'phone_rotated.jpg', 'landscape', 0, '#000000');

  // C. Square, zoom in with the keyboard and move with arrows.
  await setup('p3.jpg', 'square');
  await page.click('.fr-btn[data-act="fill"]');
  await page.focus('.fr-canvas');
  for (let i = 0; i < 8; i++) await page.keyboard.press('+');
  for (let i = 0; i < 3; i++) await page.keyboard.press('Shift+ArrowRight');
  await page.keyboard.press('ArrowUp');
  st = await state();
  check(Math.abs(st.frame.zoom - 1.4) < 1e-9 && st.layout.src.h < 1800, `keyboard zoom in past fill: ${st.frame.zoom}`);
  check(Math.abs(st.frame.x - 0.2) < 1e-9 && Math.abs(st.frame.y - 0.52) < 1e-9, `arrow right moves the photo right (x ${st.frame.x.toFixed(2)}), up moves it up (y ${st.frame.y.toFixed(2)})`);
  await snap('c-square-zoomed', 'p3.jpg', 'square', 0, '#ffffff');

  // D. Story with border + blurred background, slider at 0.3, dragged.
  await setup('photo.jpg', 'story', 5, 'blur');
  await page.$eval('.fr-zoom', (e) => { e.value = '0.3'; e.dispatchEvent(new Event('input', { bubbles: true })); });
  await drag(-40, 30);
  st = await state();
  check(st.layout.dst.x === 54 && st.layout.dst.w === 972 && st.layout.src.w < 2000, 'border kept, sides cropped inside it');
  await snap('d-story-border-blur', 'photo.jpg', 'story', 5, 'blur');

  // E. Touch: pinch out on a tall screenshot in 4:5 (fills at zoom 1 → pinch zooms in).
  await setup('tall_screenshot.png', 'portrait45');
  await page.click('.fr-btn[data-act="fit"]');
  const cdp = await ctx.newCDPSession(page);
  const bb = await box();
  const cx = bb.x + bb.w / 2, cy = bb.y + bb.h / 2;
  const tp = (d) => [{ x: cx - d, y: cy, id: 1 }, { x: cx + d, y: cy, id: 2 }];
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: tp(20) });
  for (let d = 24; d <= 120; d += 8) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: tp(d) });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  st = await state();
  check(st.frame.zoom > 0.5, `pinch out zooms in: ${st.frame.zoom.toFixed(3)}`);
  await snap('e-pinch', 'tall_screenshot.png', 'portrait45', 0, '#ffffff');

  // F. Same ratio (auto): slider starts at Fill, dragging does nothing until zoomed in.
  await setup('photo.jpg', 'auto');
  check((await page.$eval('.fr-zoom', (e) => e.min)) === '1', 'same shape: slider starts at Fill');
  await page.click('.fr-btn[data-act="fill"]');
  const before = await state();
  await drag(80, 80);
  check(JSON.stringify((await state()).frame) === JSON.stringify(before.frame), 'same shape: nothing to drag');

  // Layout on a phone-width sheet: editor fits, controls visible.
  await page.setViewportSize({ width: 390, height: 844 });
  await setup('panorama.jpg', 'story');
  const pb = await box();
  check(pb.w <= 390 - 32 && pb.h <= 844 * 0.47, `fits a phone: ${Math.round(pb.w)}×${Math.round(pb.h)}`);
  await page.screenshot({ path: `${OUT}/phone.png` });

  fs.writeFileSync(`${OUT}/cases.json`, JSON.stringify(cases, null, 1));
  await browser.close();
  console.log('PROBLEMS:', problems.length ? '\n  ' + problems.join('\n  ') : '');
  process.exit(problems.length ? 1 : 0);
})();
