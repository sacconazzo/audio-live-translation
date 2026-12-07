// Browser end-to-end check against the mock Gemini (yarn test:e2e).
// Chrome's fake media devices feed both channels; the mock sends goAway early
// so a connection rotation happens during the run.
//
// SCREENSHOT=path saves a frame of the running app after the rotation, unstaged.
// Browser: CHROME_PATH, else the installed Google Chrome, else Playwright's own (see browser.mjs).

import assert from 'node:assert/strict';
import { launchBrowser, openApp, startServer, VIEWPORT } from './browser.mjs';

const server = await startServer({ goAwayMs: 4000 });
const problems = [];
const step = (name) => console.log(`· ${name}`);
let browser;

try {
  browser = await launchBrowser();
  const context = await browser.newContext({ viewport: VIEWPORT });
  const page = await context.newPage();
  page.on('console', (m) => m.type() === 'error' && problems.push(`console: ${m.text()}`));
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));

  await openApp(page);
  const cdp = await context.newCDPSession(page);
  const { installabilityErrors } = await cdp.send('Page.getInstallabilityErrors');
  // Playwright contexts are incognito, which Chrome reports as its own (expected) error.
  const blocking = installabilityErrors.filter((e) => e.errorId !== 'in-incognito');
  assert.deepEqual(blocking, [], 'installable as an app');
  assert.equal((await cdp.send('Page.getAppManifest')).errors.length, 0, 'manifest parses');
  step('installable as an app');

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
  assert.match(first, /^(Yes|Can|That)\b/);
  const mine = await page.locator('.seg[data-speaker="me"] .seg-text').first().textContent();
  assert.match(mine, /^(Buongiorno|Prima|Il|Dobbiamo|Qualcuno)\b/);
  step('translated segments rendered for both speakers');

  // goAway arrives after 4 s: the session must rotate without errors and keep translating.
  const before = await page.locator('.seg').count();
  await page.waitForTimeout(9_000);
  assert.equal(await page.locator('[data-role="status"][data-state="error"]').count(), 0, 'no channel in error');
  assert.ok((await page.locator('.seg').count()) > before, 'segments keep arriving after rotation');
  step('rotation after goAway is seamless');

  if (process.env.SCREENSHOT) await page.screenshot({ path: process.env.SCREENSHOT });

  // Floating captions in a small window: they overflow, follow the newest line, hold still while
  // scrolled up and return to the end with "Back to live".
  const [pipPage] = await Promise.all([context.waitForEvent('page'), page.click('#pip')]);
  await pipPage.setViewportSize({ width: 480, height: 160 });
  const pipState = () =>
    page.evaluate(() => {
      const doc = documentPictureInPicture.window.document;
      const list = doc.querySelector('.pip-feed');
      return {
        lines: list.children.length,
        segments: document.querySelectorAll('.seg').length,
        overflow: list.scrollHeight > list.clientHeight,
        top: list.scrollTop,
        atEnd: list.scrollHeight - list.scrollTop - list.clientHeight < 2,
        jump: !doc.querySelector('.jump').hidden,
      };
    });
  const nextLine = async (after) => {
    await pipPage.waitForFunction((n) => document.querySelector('.pip-feed').children.length > n, after, { timeout: 15_000 });
    return pipState();
  };
  let pipNow = await pipState();
  assert.equal(pipNow.lines, pipNow.segments, 'captions mirror the whole transcript');
  pipNow = await nextLine(pipNow.lines);
  assert.ok(pipNow.overflow && pipNow.atEnd && !pipNow.jump, `captions follow the newest line: ${JSON.stringify(pipNow)}`);
  await pipPage.locator('.pip-feed').evaluate((list) => list.scrollTo(0, 0));
  await pipPage.waitForTimeout(100);
  pipNow = await nextLine((await pipState()).lines);
  assert.ok(pipNow.top === 0 && pipNow.jump, `scrolled-up captions hold still: ${JSON.stringify(pipNow)}`);
  await pipPage.click('.jump');
  pipNow = await nextLine((await pipState()).lines);
  assert.ok(pipNow.atEnd && !pipNow.jump, `"Back to live" follows again: ${JSON.stringify(pipNow)}`);
  await Promise.all([pipPage.waitForEvent('close'), page.click('#pip')]);
  step('floating captions scroll and follow the newest line');

  // With a single channel running, switching its source restarts it instead of stopping the session.
  await page.click('#card-others [data-field="enabled"]');
  await page.locator('#card-others [data-role="status"][data-state="stopped"]').waitFor();
  await page.selectOption('#card-me [data-field="source"]', { index: 0 });
  await page.locator('#card-me [data-field="source"]').dispatchEvent('change');
  await page.locator('#card-me [data-role="status"][data-state="live"]').waitFor({ timeout: 10_000 });
  assert.equal(await page.textContent('#start'), 'Stop');
  await page.click('#card-others [data-field="enabled"]');
  await page.locator('#card-others [data-role="status"][data-state="live"]').waitFor({ timeout: 10_000 });
  step('source change and channel toggles while live');

  await page.click('#start');
  for (const key of ['others', 'me']) {
    await page.locator(`#card-${key} [data-role="status"][data-state="stopped"]`).waitFor();
  }
  assert.equal(await page.textContent('#start'), 'Start');
  step('stop');

  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#export')]);
  assert.match(download.suggestedFilename(), /^transcript-.*\.md$/);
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
