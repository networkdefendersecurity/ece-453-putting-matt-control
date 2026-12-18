// End-to-end check of the site in Chromium against tests/e2e/fake-board.js.
//   node tests/e2e/run.mjs [screenshot-dir]
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

// Playwright is installed globally in CI images; fall back to a local install.
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_PATH || 'playwright');
const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const shots = process.argv[2];
const server = spawn(process.execPath, [here('../../tools/serve.mjs'), '8799'], { stdio: 'pipe' });
await new Promise((r) => server.stdout.once('data', r));
const browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
const errors = [];
try {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true });
  await context.grantPermissions(['camera'], { origin: 'http://localhost:8799' });
  await context.addInitScript({ path: here('fake-board.js') });
  const page = await context.newPage();
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto('http://localhost:8799/');
  const board = (fn) => page.evaluate(fn);
  const snack = () => page.locator('#snackbar').textContent();

  // Disconnected: locked, controls disabled.
  assert.equal(await page.locator('#lock').textContent(), 'LOCKED');
  assert.ok(await page.locator('.hold').first().isDisabled());
  if (shots) await page.screenshot({ path: `${shots}/1-disconnected.png` });

  // Connect: position unknown -> flatten prompt appears; choose Later.
  await page.click('#bt');
  await page.waitForSelector('#dialog[open]');
  assert.equal(await page.locator('#dialog-title').textContent(), 'Green position unknown');
  assert.match(await page.locator('#dialog-body').textContent(), /about 28 seconds/);
  await page.click('#dialog-cancel');
  assert.equal(await page.locator('#lock').textContent(), 'UNLOCKED');
  const opts = await board(() => window.__board.requestOptions);
  assert.deepEqual(opts.optionalServices, ['55e75452-e2e1-498a-b8c8-314b46610002']);

  // Hold A2 EXT for ~1.15 s: start then stop, estimate ~0.32 in, green page updated.
  const ext = page.locator('.row').nth(1).locator('.hold.ext');
  const box = await ext.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(600);
  assert.ok(await ext.evaluate((b) => b.classList.contains('active')));
  if (shots) await page.screenshot({ path: `${shots}/2-holding.png` });
  await page.waitForTimeout(550);
  await page.mouse.up();
  await page.waitForTimeout(150);
  const log = await board(() => window.__board.log.slice());
  assert.deepEqual(log.slice(0, 2), [[1, 2], [3, 2]]);
  const detail = await page.locator('.row').nth(1).locator('.detail').textContent();
  const inches = parseFloat(detail);
  assert.ok(inches > 0.25 && inches < 0.4, detail);
  const greenH = await page.frameLocator('#green').locator('body').evaluate(() => document.getElementById('status')?.textContent ?? '');
  void greenH;
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('green.inches')));
  assert.ok(Math.abs(saved[1] - inches) < 0.01);

  // Mute toggles via opcode 8 and the status flag.
  await page.click('#mute');
  await page.waitForFunction(() => document.querySelector('#mute').classList.contains('muted'));

  // Putt in progress locks the actuators; MISS scores it.
  await board(() => window.__board.startPutt());
  await page.waitForFunction(() => document.querySelector('#lock').textContent === 'LOCKED');
  assert.ok(await ext.isDisabled());
  await page.click('#miss');
  await page.waitForFunction(() => document.querySelector('#snackbar').textContent === 'Putt missed.');

  // Stats page shows EEPROM totals.
  await page.click('.dest[data-page="1"]');
  assert.equal(await page.locator('#st-putts').textContent(), '6');
  assert.equal(await page.locator('#st-misses').textContent(), '2');
  assert.equal(await page.locator('#st-pct').textContent(), '67%');
  assert.equal(await page.locator('#conn-pill').textContent(), 'Connected');
  if (shots) await page.screenshot({ path: `${shots}/3-stats.png` });

  // Replay Putt: the tracker loads; its putt-ended goes to the board (opcode 7)
  // and the board's verdict comes back to the tracker.
  await page.click('.dest[data-page="2"]');
  const tracker = page.frameLocator('#page-replay iframe');
  await tracker.locator('#cam').waitFor();
  const frame = page.frames().find((f) => f.url().includes('/tracker/'));
  await frame.evaluate(() => { window.__results = []; const orig = window.boardResult; window.boardResult = (r) => { window.__results.push(r); orig(r); }; });
  await board(() => window.__board.startPutt());
  await page.waitForTimeout(1200);
  assert.equal(await frame.evaluate(() => reportEnded()), true);
  await frame.waitForFunction(() => window.__results.length > 0, null, { timeout: 8000 });
  assert.equal(await frame.evaluate(() => window.__results[0]), 'miss');
  assert.ok((await board(() => window.__board.log)).some(([o]) => o === 7));
  await tracker.locator('#cam').click();
  await page.waitForTimeout(1500);
  if (shots) await page.screenshot({ path: `${shots}/4-replay.png` });
  // Leaving the tab unloads the tracker (and its camera).
  await page.click('.dest[data-page="0"]');
  assert.equal(await page.locator('#page-replay iframe').count(), 0);

  // Flatten: runs A1, A2, A3 one at a time (shortened timings would take 28 s,
  // so check the first press and then stop it with RESET).
  await page.click('#flatten');
  await page.click('#dialog-ok');
  await page.waitForFunction(() => document.querySelector('#flatten span').textContent === 'FLATTENING');
  assert.match(await page.locator('.row').nth(0).locator('.detail').textContent(), /Flattening, press 1 of 2/);
  if (shots) await page.screenshot({ path: `${shots}/5-flattening.png` });
  await page.click('#reset');
  await page.waitForFunction(() => document.querySelector('#snackbar').textContent.startsWith('Flatten stopped.'));
  assert.match(await snack(), /A1 position unknown/);
  const flog = await board(() => window.__board.log.slice(-4));
  assert.ok(flog.some(([o, a]) => o === 2 && a === 1) && flog.some(([o, a]) => o === 3 && a === 1) && flog.some(([o]) => o === 4));

  // Link drop: back to disconnected and locked.
  await board(() => window.__board.dropLink());
  await page.waitForFunction(() => document.querySelector('#lock').textContent === 'LOCKED');
  assert.equal(await board(() => window.__board.overlaps), 0, 'GATT operations overlapped');

  // A browser without Web Bluetooth explains why instead of failing silently.
  const plain = await browser.newPage();
  await plain.goto('http://localhost:8799/');
  await plain.click('#bt');
  assert.match(await plain.locator('#snackbar').textContent(), /does not support Web Bluetooth/);

  const csp = errors.filter((e) => /Content Security Policy|Refused/.test(e));
  assert.deepEqual(csp, [], 'CSP violations');
  console.log('E2E OK');
  if (errors.length) console.log('console errors:', errors);
} finally {
  await browser.close();
  server.kill();
}
