#!/usr/bin/env node
/**
 * Build-time prerender for educhain.gembait.com.
 *
 * Renders every indexable page (3 languages × 18 sections) with the real React
 * app (SSR bundle from `vite build --ssr src/entry-server.tsx --outDir .ssr-build`)
 * and writes dist/<lang>/<section>/index.html = the SPA shell with the page's
 * text and links inside #root. static-server.cjs serves that file (and still
 * rewrites the <head> per route); main.tsx's createRoot replaces the markup
 * with the live app, so wallet-dependent pages behave exactly as before.
 *
 * Run: npm run build (postbuild).
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');
const entry = path.join(ROOT, '.ssr-build', 'entry-server.js');
const shell = fs.readFileSync(path.join(DIST, 'index.html'), 'utf-8');
const ROOT_RE = /<div id="root"><\/div>/;
if (!ROOT_RE.test(shell)) {
  console.error('prerender: dist/index.html has no empty <div id="root"></div>');
  process.exit(1);
}

const { render, allPaths } = await import(pathToFileURL(entry).href);

let written = 0;
const empty = [];
for (const p of allPaths()) {
  const html = await render(p);
  if (html.length < 500 || !/<a\s[^>]*href=/.test(html)) empty.push(p);
  const lang = p.split('/')[1];
  const out = path.join(DIST, p.slice(1), 'index.html');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, shell.replace(/<html lang="[^"]*"/, `<html lang="${lang}"`).replace(ROOT_RE, () => `<div id="root">${html}</div>`));
  written++;
}
console.log(`prerender: wrote ${written} pages`);
if (empty.length) {
  console.error(`prerender: rendered without content/links: ${empty.join(', ')}`);
  process.exit(1);
}
// wagmi's WalletConnect connector (set when VITE_WALLETCONNECT_PROJECT_ID is) keeps
// handles open, so node would never exit on its own and the build would hang.
process.exit(0);
