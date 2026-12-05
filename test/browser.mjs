// Shared by test/e2e.mjs and scripts/screenshot.mjs: a mock server on a fixed port, a Chrome with
// fake media devices, and the app opened with deterministic settings.

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chromium } from 'playwright-core';

export const PORT = 5199;
export const BASE = `http://localhost:${PORT}`;
export const VIEWPORT = { width: 1280, height: 800 };

/**
 * Starts server.js in mock mode. `goAwayMs` makes the mock request a connection rotation.
 * @returns {Promise<import('node:child_process').ChildProcess>}
 */
export async function startServer({ goAwayMs = 0 } = {}) {
  const server = spawn(process.execPath, ['server.js'], {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, PORT: String(PORT), MOCK_GEMINI: '1', MOCK_GOAWAY_MS: String(goAwayMs), GEMINI_API_KEY: '' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await Promise.race([
    once(server.stdout, 'data'),
    once(server, 'exit').then(() => {
      throw new Error(`server did not start (is port ${PORT} busy?)`);
    }),
  ]);
  return server;
}

/** Browser: CHROME_PATH, else the installed Google Chrome, else Playwright's own. */
export async function launchBrowser() {
  const args = ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'];
  return chromium
    .launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH, args } : { channel: 'chrome', args })
    .catch(() => chromium.launch({ args }));
}

/**
 * Opens the app with explicit settings. Headless Chrome has no tab audio to share, so both channels
 * use the fake microphone. Targets do not depend on the browser language: the mock then speaks
 * Italian on the meeting channel (translated to English) and hears English on the microphone
 * (translated to Italian).
 */
export async function openApp(page) {
  await page.goto(BASE);
  await page.evaluate(() =>
    localStorage.setItem(
      'live-translate:settings',
      JSON.stringify({
        others: { enabled: true, source: 'default', target: 'en' },
        me: { enabled: true, source: 'default', target: 'it' },
      }),
    ),
  );
  await page.reload();
}
