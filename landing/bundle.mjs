/**
 * Bundle the landing page into one file.
 *
 * Development keeps index.html and the Allo webfont separate, because a 384 KB
 * base64 blob makes a stylesheet miserable to edit. Shipping wants the opposite:
 * one file that works from a desk, a static host or an email attachment.
 *
 *   node landing/bundle.mjs   → landing/dist/bailey-landing.html
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const here = import.meta.dirname;
const html = await readFile(path.join(here, 'index.html'), 'utf8');
const font = await readFile(path.join(here, 'allo-variable.woff2'));

const bundled = html
  .replace(
    'url(allo-variable.woff2)',
    `url(data:font/woff2;base64,${font.toString('base64')})`,
  )
  // the single file carries the font itself, so the preload has nothing to point at
  .replace('<link rel="preload" as="font" type="font/woff2" href="allo-variable.woff2" crossorigin>\n', '');
if (!bundled.includes('data:font/woff2;base64,')) throw new Error('the font reference moved; nothing was bundled');

await mkdir(path.join(here, 'dist'), { recursive: true });
await writeFile(path.join(here, 'dist/bailey-landing.html'), bundled);
process.stdout.write(`landing/dist/bailey-landing.html — ${(bundled.length / 1024).toFixed(0)} KB\n`);
