#!/usr/bin/env node
/**
 * Build gate for share cards (last step of `npm run build`). Fails the build LOUDLY
 * (exit 1) unless every URL in dist/sitemap.xml, as actually served by
 * static-server.cjs (which rewrites <head> per route), has:
 *   - its own og:image (no two pages share one; never the og/educhain.png fallback),
 *     absolute https:// on this site, with a ?v= cache-buster, twitter:image = og:image;
 *   - og:image:type / width / height that match the real file, og:image:alt, summary_large_image;
 *   - a file in dist/ that is PNG or JPEG, exactly 1200×630 and at most 100 KB.
 * It also enforces the indexing rules (sitemap pages indexable; /admin and /verify/<serial>
 * noindex in meta + X-Robots-Tag; aliases 301; no robots.txt Disallow for /admin).
 * Starts static-server.cjs on a free 127.0.0.1 port for the check and stops it.
 */
import fs from 'fs';
import net from 'net';
import path from 'path';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');
const SITE = 'https://educhain.gembait.com';
const MAX_BYTES = 100 * 1000;

function fail(lines) {
  console.error('\n\x1b[41m\x1b[97m OG CHECK FAILED \x1b[0m share cards are not right — build stopped:');
  for (const l of lines) console.error('  ✗ ' + l);
  console.error('Fix: npm run og:build (scripts/generate-og-images.mjs) and/or static-server.cjs ogImageFor().\n');
  process.exit(1);
}

function imageInfo(buf) {
  if (buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { type: 'image/png', w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
  }
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const m = buf[i + 1];
      if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) {
        return { type: 'image/jpeg', h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) };
      }
      i += 2 + buf.readUInt16BE(i + 2);
    }
  }
  return { type: 'unknown', w: 0, h: 0 };
}

const meta = (html, attr, name) => {
  const m = html.match(new RegExp(`<meta ${attr}="${name}" content="([^"]*)"`));
  return m ? m[1].replace(/&amp;/g, '&') : null;
};

const freePort = () => new Promise((res, rej) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
  s.on('error', rej);
});

const sitemap = fs.readFileSync(path.join(DIST, 'sitemap.xml'), 'utf-8');
const urls = [...sitemap.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)].map((m) => m[1]);
if (!urls.length) fail(['dist/sitemap.xml has no <loc> entries']);

const port = await freePort();
const srv = spawn(process.execPath, [path.join(ROOT, 'static-server.cjs')], {
  env: { ...process.env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'inherit'],
});
await new Promise((res, rej) => {
  const t = setTimeout(() => rej(new Error('static-server did not start in 15 s')), 15000);
  srv.stdout.on('data', (d) => { if (String(d).includes('listening')) { clearTimeout(t); res(); } });
  srv.on('exit', (c) => rej(new Error(`static-server exited (${c})`)));
}).catch((e) => fail([e.message]));

const errors = [];
const owner = new Map();
try {
  for (const u of urls) {
    const p = new URL(u).pathname.replace(/\/+$/, '') || '/';
    const r = await fetch(`http://127.0.0.1:${port}${p}`, { redirect: 'manual' });
    if (r.status !== 200) { errors.push(`${u}: HTTP ${r.status}`); continue; }
    const html = await r.text();
    const img = meta(html, 'property', 'og:image');
    if (!img) { errors.push(`${u}: no og:image`); continue; }
    if (!img.startsWith(`${SITE}/`)) errors.push(`${u}: og:image not absolute on ${SITE}: ${img}`);
    if (!/\?v=\d+/.test(img)) errors.push(`${u}: og:image has no ?v= cache-buster: ${img}`);
    if (/\/og\/educhain\.png/.test(img)) errors.push(`${u}: falls back to the shared og/educhain.png — no own card`);
    if (meta(html, 'name', 'twitter:image') !== img) errors.push(`${u}: twitter:image differs from og:image`);
    if (meta(html, 'name', 'twitter:card') !== 'summary_large_image') errors.push(`${u}: twitter:card is not summary_large_image`);
    if (!meta(html, 'property', 'og:image:alt')) errors.push(`${u}: no og:image:alt`);
    const key = img.split('?')[0];
    if (owner.has(key)) errors.push(`${u}: shares ${key} with ${owner.get(key)}`); else owner.set(key, u);
    const file = path.join(DIST, decodeURIComponent(new URL(key).pathname));
    if (!fs.existsSync(file)) { errors.push(`${u}: card file missing: ${path.relative(ROOT, file)}`); continue; }
    const buf = fs.readFileSync(file);
    const info = imageInfo(buf);
    if (buf.length > MAX_BYTES) errors.push(`${u}: card ${path.relative(ROOT, file)} is ${buf.length} B > ${MAX_BYTES} B (WhatsApp crops heavy cards)`);
    if (info.w !== 1200 || info.h !== 630) errors.push(`${u}: card is ${info.w}×${info.h}, must be 1200×630`);
    if (meta(html, 'property', 'og:image:type') !== info.type) errors.push(`${u}: og:image:type ${meta(html, 'property', 'og:image:type')} but file is ${info.type}`);
    if (meta(html, 'property', 'og:image:width') !== String(info.w) || meta(html, 'property', 'og:image:height') !== String(info.h)) {
      errors.push(`${u}: og:image:width/height do not match the file (${info.w}×${info.h})`);
    }
  }
  // Indexing rules (2026-12-05), checked against the same running server:
  //  - every sitemap page is indexable (no noindex in meta or header);
  //  - the admin panel and /verify/<serial> say noindex in BOTH meta robots and X-Robots-Tag;
  //  - the aliases 301 to their real page instead of answering 200;
  //  - robots.txt does not Disallow them (Google would never see the noindex).
  for (const u of urls) {
    const p = new URL(u).pathname.replace(/\/+$/, '') || '/';
    const r = await fetch(`http://127.0.0.1:${port}${p}`, { redirect: 'manual' });
    const html = await r.text();
    if (/noindex/i.test(r.headers.get('x-robots-tag') || '') || /noindex/i.test(meta(html, 'name', 'robots') || '')) {
      errors.push(`${u}: in the sitemap but marked noindex`);
    }
  }
  for (const l of ['en', 'bg', 'es']) {
    for (const p of [`/${l}/admin`, `/${l}/verify/TEST-SERIAL`]) {
      const r = await fetch(`http://127.0.0.1:${port}${p}`, { redirect: 'manual' });
      const html = await r.text();
      if (r.status !== 200) errors.push(`${p}: HTTP ${r.status}, expected 200`);
      if (!/noindex/i.test(r.headers.get('x-robots-tag') || '')) errors.push(`${p}: no X-Robots-Tag noindex`);
      if (!/noindex/i.test(meta(html, 'name', 'robots') || '')) errors.push(`${p}: no <meta name="robots" content="noindex…">`);
    }
    for (const [from, to] of [[`/${l}/ethereum-foundation`, `/${l}/philosophy`], [`/${l}/home`, `/${l}`]]) {
      const r = await fetch(`http://127.0.0.1:${port}${from}`, { redirect: 'manual' });
      if (r.status !== 301 || r.headers.get('location') !== to) errors.push(`${from}: expected 301 -> ${to}, got ${r.status} ${r.headers.get('location') || ''}`);
    }
  }
  const robots = fs.readFileSync(path.join(DIST, 'robots.txt'), 'utf-8');
  if (/^Disallow:\s*\/(?:(?:en|bg|es)\/)?admin/m.test(robots)) errors.push('robots.txt Disallows /admin — Google would never see its noindex');
} finally {
  srv.kill();
}
if (errors.length) fail(errors);
const sizes = [...owner.keys()].map((k) => fs.statSync(path.join(DIST, new URL(k).pathname)).size);
console.log(`og-check: ${urls.length} pages, ${owner.size} own cards, max ${Math.max(...sizes)} B — OK`);
process.exit(0);
