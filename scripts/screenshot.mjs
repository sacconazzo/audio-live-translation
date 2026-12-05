// Produces docs/screenshot.png for the README (yarn screenshot).
//
// Not a test: headless Chrome has no tab to share and only fake devices, so the frame is staged.
// The mock runs without goAway so its script plays through, the source labels are replaced with
// what a real run shows, the demo banner is hidden and only the latest segments are kept, so the
// feed fits the viewport with nothing cut off. test/e2e.mjs (SCREENSHOT=path) takes the honest frame.
//
// Usage: yarn screenshot [output.png]   (Chrome: see test/browser.mjs)

import { launchBrowser, openApp, startServer, VIEWPORT } from '../test/browser.mjs';

const output = process.argv[2] ?? 'docs/screenshot.png';
const SHOWN = 5;

const server = await startServer();
let browser;
try {
  browser = await launchBrowser();
  const page = await (await browser.newContext({ viewport: VIEWPORT })).newPage();
  await openApp(page);
  await page.click('#start');
  await page.waitForFunction(
    (n) => {
      const texts = [...document.querySelectorAll('.seg-text')];
      return texts.length >= n && texts.slice(-n).every((t) => t.textContent) && texts.at(-1).textContent.length > 20;
    },
    SHOWN,
    { polling: 100, timeout: 30_000 },
  );
  await page.evaluate((n) => {
    document.querySelector('#banner').hidden = true;
    const label = (key, source, status) => {
      const card = document.querySelector(`#card-${key}`);
      card.querySelector('[data-field="source"]').selectedOptions[0].text = source;
      Object.assign(card.querySelector('[data-role="status"]'), { textContent: status, title: status });
    };
    label('others', 'Shared tab or screen', 'Listening · tab');
    label('me', 'Default microphone', 'Listening · Built-in mic');
    for (const seg of [...document.querySelectorAll('.seg')].slice(0, -n)) seg.remove();
    document.querySelector('#feed').scrollTop = 0;
  }, SHOWN);
  await page.screenshot({ path: output });
  console.log(`saved ${output}`);
} finally {
  await browser?.close();
  server.kill();
}
