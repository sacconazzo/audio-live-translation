// Renders the PNG app icons in public/ from public/favicon.svg (yarn icons). Commit the output.
import { readFile, writeFile } from 'node:fs/promises';
import { launchBrowser } from '../test/browser.mjs';

const svg = await readFile(new URL('../public/favicon.svg', import.meta.url), 'utf8');
const bg = '#16191e';
// Maskable icons are cropped by the OS: full-bleed background, artwork inside the central 80%.
const icons = [
  ['icon-192.png', 192, `<body style="margin:0;background:transparent">${svg.replace('<svg ', '<svg width="192" height="192" ')}`],
  ['icon-512.png', 512, `<body style="margin:0;background:transparent">${svg.replace('<svg ', '<svg width="512" height="512" ')}`],
  ['icon-maskable-512.png', 512, `<body style="margin:0;background:${bg};display:grid;place-items:center;height:512px">${svg.replace('<svg ', '<svg width="400" height="400" ')}`],
];

const browser = await launchBrowser();
try {
  for (const [name, size, html] of icons) {
    const page = await browser.newPage({ viewport: { width: size, height: size } });
    await page.setContent(html);
    await writeFile(new URL(`../public/${name}`, import.meta.url), await page.screenshot({ omitBackground: true }));
    await page.close();
  }
} finally {
  await browser.close();
}
