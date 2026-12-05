// Unit tests for the marketplace daily-limit logic (src/lib/marketLimits.ts).
// Run: npm test   (node --test with type stripping; Node >= 22.6)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decideLimit, canAct, formatReset, msUntilReset } from '../src/lib/marketLimits.ts';

// Live case 05.12.2026: 0x8eB8…e298 listed 3 times at 04.12 21:38:50 UTC → window ends 05.12 21:38:50 UTC.
const RESET = 1796506730;

test('code 0 → ok, the button is enabled', () => {
  const s = decideLimit(0n, 1n, 3n, RESET);
  assert.deepEqual(s, { state: 'ok' });
  assert.equal(canAct(s), true);
});

test('code 1 → not whitelisted, the button is disabled', () => {
  const s = decideLimit(1n, 0n, 3n, 0n);
  assert.equal(s.state, 'notWhitelisted');
  assert.equal(canAct(s), false);
});

test('code 2 → limit 3/3 with the window end, the button is disabled', () => {
  const s = decideLimit(2n, 3n, 3n, BigInt(RESET));
  assert.deepEqual(s, { state: 'limit', used: 3, max: 3, resetAt: RESET });
  assert.equal(canAct(s), false);
});

test('unknown code → error (never guessed as ok)', () => {
  assert.equal(decideLimit(7, 0, 3, 0).state, 'error');
  assert.equal(canAct({ state: 'error' }), false);
  assert.equal(canAct({ state: 'checking' }), false);
});

test('reset time in Sofia, same day → time only', () => {
  const now = new Date('2026-12-05T12:00:00Z');
  assert.deepEqual(formatReset(RESET, 'bg', now, 'Europe/Sofia'), { time: '23:38:50', date: null });
  assert.deepEqual(formatReset(RESET, 'en', now, 'UTC'), { time: '21:38:50', date: null });
});

test('reset time on another day → date as well', () => {
  const now = new Date('2026-12-04T22:00:00Z'); // UTC: still 04.12
  const r = formatReset(RESET, 'en', now, 'UTC');
  assert.equal(r.time, '21:38:50');
  assert.equal(r.date, '05/12/2026');
  const bg = formatReset(RESET, 'bg', new Date('2026-12-04T12:00:00Z'), 'Europe/Sofia');
  assert.match(bg.date ?? '', /^05\.12\.2026/);
  const es = formatReset(RESET, 'es', new Date('2026-12-04T12:00:00Z'), 'Europe/Madrid');
  assert.equal(es.time, '22:38:50');
  assert.equal(es.date, '05/12/2026');
});

test('timer: fires 1 s after the window ends, retries every 3 s once past', () => {
  assert.equal(msUntilReset(RESET, RESET * 1000 - 60_000), 61_000);
  assert.equal(msUntilReset(RESET, RESET * 1000 + 10_000), 3000);
});
