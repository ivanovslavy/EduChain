#!/usr/bin/env node
/**
 * Share-card (Open Graph) generator for educhain.gembait.com.
 * One PNG 1200×630 per page and language: public/og/<lang>/<section>.png
 * (home = public/og/<lang>/home.png). Text comes from src/i18n/<lang>.json
 * `seo.<section>` — the same copy as the page's <title>/description.
 * Same visual language as gembait.com's generator (scripts/generate-og-images.mjs
 * in ivanovslavy/gembait). Needs the Inter font installed (fonts-inter) for
 * Latin + Cyrillic.
 *
 * Runs automatically as the first step of `npm run build` (so a new section or
 * language gets its card without anyone remembering), then scripts/check-og.mjs
 * fails the build if a sitemap page has no own card / the card is >100 KB / not
 * 1200×630. Light by design: flat background + palette PNG (~20–60 KB) so
 * WhatsApp shows the large preview instead of cropping it to a thumbnail.
 * Manual: npm run og:build
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import sharp from 'sharp';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'public', 'og');
const LANGS = ['en', 'bg', 'es'];
// Must match KNOWN_SECTIONS in src/components/SEOHead.tsx (+ home).
const SECTIONS = ['home', 'gallery', 'marketplace', 'shop', 'faucet', 'leaderboard', 'classrooms', 'rankings', 'about', 'contact',
  'partnership', 'teachers', 'curriculum', 'demo', 'privacy', 'terms', 'philosophy', 'certificates', 'verify'];

const BG = '#0a0e1a', PANEL = '#151b2e', T1 = '#e8e9ed', T2 = '#9ba1b4', T3 = '#5e6472';
const BRAND_A = '#4F46E5', BRAND_B = '#06B6D4', AMBER = '#D97706';
const FONT = "Inter, system-ui, -apple-system, 'Segoe UI', sans-serif";

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
function wrap(str, maxChars, maxLines) {
  const words = String(str).split(/\s+/).filter(Boolean);
  const lines = [];
  let cur = '';
  for (const w of words) {
    if (cur && (cur + ' ' + w).length > maxChars) { lines.push(cur); cur = w; } else cur = cur ? `${cur} ${w}` : w;
  }
  if (cur) lines.push(cur);
  if (lines.length > maxLines) {
    const kept = lines.slice(0, maxLines);
    let last = kept[maxLines - 1];
    while (last.length > maxChars - 1) last = last.replace(/\s*\S+$/, '');
    kept[maxLines - 1] = last.replace(/[,.;:—–-]*$/, '') + '…';
    return kept;
  }
  return lines;
}

function mark() {
  return `<g transform="translate(60, 60) scale(0.15625)">
    <defs><linearGradient id="b" x1="0%" y1="0%" x2="100%" y2="100%"><stop offset="0%" stop-color="${BRAND_A}"/><stop offset="100%" stop-color="${BRAND_B}"/></linearGradient></defs>
    <circle cx="256" cy="256" r="220" fill="none" stroke="url(#b)" stroke-width="12" opacity="0.3"/>
    <circle cx="256" cy="256" r="170" fill="none" stroke="url(#b)" stroke-width="20"/>
    <path d="M256 130 A126 126 0 1 0 382 256 L300 256" fill="none" stroke="url(#b)" stroke-width="32" stroke-linecap="round" stroke-linejoin="round"/>
    <circle cx="256" cy="130" r="14" fill="${BRAND_A}"/><circle cx="382" cy="256" r="14" fill="${BRAND_B}"/><circle cx="300" cy="256" r="12" fill="#6366F1"/>
  </g>`;
}

function card({ title, desc, url, badge }) {
  const tl = wrap(title, 30, 2);
  const size = tl.length > 1 ? 58 : (title.length > 22 ? 64 : 80);
  const tTop = tl.length > 1 ? 240 : 290;
  const dTop = tTop + (tl.length - 1) * size * 1.15 + 62;
  const dl = wrap(desc, 62, 3);
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
  <rect width="1200" height="630" fill="${BG}"/>
  <rect x="40" y="40" width="1120" height="550" rx="24" fill="${PANEL}" fill-opacity="0.55" stroke="${T3}" stroke-opacity="0.22"/>
  ${mark()}
  <text x="160" y="105" font-family="${FONT}" font-weight="600" font-size="28" fill="${T2}" letter-spacing="3">EDUCHAIN · GEMBA IT</text>
  <line x1="160" y1="124" x2="220" y2="124" stroke="${BRAND_A}" stroke-width="2"/>
  <g font-family="${FONT}" fill="${T1}" font-size="${size}" font-weight="700">
    ${tl.map((l, i) => `<text x="88" y="${Math.round(tTop + i * size * 1.15)}">${esc(l)}</text>`).join('\n    ')}
  </g>
  <g font-family="${FONT}" fill="${T2}" font-size="28">
    ${dl.map((l, i) => `<text x="88" y="${Math.round(dTop + i * 38)}">${esc(l)}</text>`).join('\n    ')}
  </g>
  <g transform="translate(88, 505)">
    <rect width="${28 + badge.length * 15}" height="44" rx="10" fill="${AMBER}" fill-opacity="0.18" stroke="${AMBER}" stroke-opacity="0.6"/>
    <text x="14" y="29" font-family="${FONT}" font-size="20" font-weight="600" fill="${AMBER}" letter-spacing="1.5">${esc(badge)}</text>
  </g>
  <text x="1112" y="535" text-anchor="end" font-family="${FONT}" font-size="22" fill="${T3}">${esc(url)}</text>
</svg>`;
}

const BADGE = { en: 'TESTNET · FREE', bg: 'TESTNET · БЕЗПЛАТНО', es: 'TESTNET · GRATIS' };
let n = 0;
for (const lang of LANGS) {
  const seo = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'i18n', `${lang}.json`), 'utf-8')).seo || {};
  fs.mkdirSync(path.join(OUT, lang), { recursive: true });
  for (const s of SECTIONS) {
    const e = seo[s] || seo.home;
    const title = s === 'home' ? e.title.replace(/^EduChain\s*[—-]\s*/, '') : e.title;
    const url = `educhain.gembait.com/${lang}${s === 'home' ? '' : `/${s}`}`;
    await sharp(Buffer.from(card({ title, desc: e.description, url, badge: BADGE[lang] }))).png({ palette: true, colours: 128, compressionLevel: 9, effort: 10 }).toFile(path.join(OUT, lang, `${s}.png`));
    n++;
  }
}
console.log(`OG cards: ${n} PNG → public/og/<lang>/<section>.png`);
