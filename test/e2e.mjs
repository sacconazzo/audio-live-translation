// Browser end-to-end check against the mock Gemini (npm run test:e2e).
// Chrome's fake media devices feed both channels; the mock sends goAway early
// so a connection rotation happens during the run.
//
// Browser: CHROME_PATH, else the installed Google Chrome, else Playwright's own.
// SCREENSHOT=path saves a screenshot of the running app.

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const PORT = 5199;
const BASE = `http://localhost:${PORT}`;

const server = spawn(process.execPath, ['server.js'], {
  cwd: new URL('..', import.meta.url),
  env: { ...process.env, PORT: String(PORT), MOCK_GEMINI: '1', MOCK_GOAWAY_MS: '4000', GEMINI_API_KEY: '' },
  stdio: ['ignore', 'pipe', 'inherit'],
});
await Promise.race([
  once(server.stdout, 'data'),
  once(server, 'exit').then(() => {
    throw new Error(`server did not start (is port ${PORT} busy?)`);
  }),
]);

const args = ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'];
const problems = [];
const step = (name) => console.log(`· ${name}`);
let browser;

try {
  browser = await chromium
    .launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH, args } : { channel: 'chrome', args })
    .catch(() => chromium.launch({ args }));
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  page.on('console', (m) => m.type() === 'error' && problems.push(`console: ${m.text()}`));
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));

  // Headless Chrome has no tab audio to share: both channels use the fake microphone.
  await page.goto(BASE);
  await page.evaluate(() =>
    localStorage.setItem('live-translate:settings', JSON.stringify({ others: { source: 'default' }, me: { source: 'default' } })),
  );
  await page.reload();
  await page.locator('#banner[data-tone="info"]').waitFor();
  step('demo banner shown');

  await page.click('#start');
  for (const key of ['others', 'me']) {
    await page.locator(`#card-${key} [data-role="status"][data-state="live"]`).waitFor({ timeout: 10_000 });
  }
  step('both channels live');

  for (const speaker of ['others', 'me']) {
    await page.locator(`.seg[data-speaker="${speaker}"] .seg-text:not(:empty)`).first().waitFor({ timeout: 15_000 });
  }
  const first = await page.locator('.seg[data-speaker="others"] .seg-text').first().textContent();
  assert.match(first, /Buongiorno|trimestre|fatturato|onboarding|domande/);
  step('translated segments rendered for both speakers');

  // goAway arrives after 4 s: the session must rotate without errors and keep translating.
  const before = await page.locator('.seg').count();
  await page.waitForTimeout(9_000);
  assert.equal(await page.locator('[data-role="status"][data-state="error"]').count(), 0, 'no channel in error');
  assert.ok((await page.locator('.seg').count()) > before, 'segments keep arriving after rotation');
  step('rotation after goAway is seamless');

  if (process.env.SCREENSHOT) await page.screenshot({ path: process.env.SCREENSHOT });

  // With a single channel running, switching its source restarts it instead of stopping the session.
  await page.click('#card-others [data-field="enabled"]');
  await page.locator('#card-others [data-role="status"][data-state="stopped"]').waitFor();
  await page.selectOption('#card-me [data-field="source"]', { index: 0 });
  await page.locator('#card-me [data-field="source"]').dispatchEvent('change');
  await page.locator('#card-me [data-role="status"][data-state="live"]').waitFor({ timeout: 10_000 });
  assert.equal(await page.textContent('#start'), 'Ferma');
  await page.click('#card-others [data-field="enabled"]');
  await page.locator('#card-others [data-role="status"][data-state="live"]').waitFor({ timeout: 10_000 });
  step('source change and channel toggles while live');

  await page.click('#start');
  for (const key of ['others', 'me']) {
    await page.locator(`#card-${key} [data-role="status"][data-state="stopped"]`).waitFor();
  }
  assert.equal(await page.textContent('#start'), 'Avvia');
  step('stop');

  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#export')]);
  assert.match(download.suggestedFilename(), /^trascrizione-.*\.md$/);
  step('markdown export');

  await page.reload();
  assert.ok((await page.locator('.seg').count()) > 0, 'transcript restored after reload');
  step('transcript persisted');

  assert.deepEqual(problems, [], 'no console errors');
  console.log('e2e ok');
} finally {
  await browser?.close();
  server.kill();
}
