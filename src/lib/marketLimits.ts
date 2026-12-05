/**
 * Marketplace daily limits — pure logic, no ethers/React (unit-tested in tests/marketLimits.test.ts).
 *
 * The contract (TokenMarketplace v2.1) allows `listingsPerDayLimit` listings and `purchasesPerDayLimit`
 * purchases per 24-hour window. A window starts at the first action after the previous window ended
 * (INTERACTION_PERIOD = 1 day). Until 05.12.2026 the UI did not ask first: a user at the limit was
 * sent through `approve` (gas spent) and only then did `createERC721Listing` revert with
 * ExceedsListingsPerDay. Now the page asks `canUserList` / `canUserPurchase` before anything is signed
 * and, at the limit, shows when the window ends — `getUserInteractionStats(user).listingWindowResetAt`
 * (= listingWindowStart + 24h, computed by the contract itself).
 */

export type LimitKind = 'list' | 'purchase';

export type LimitStatus =
  | { state: 'checking' }
  | { state: 'error' }
  | { state: 'ok' }
  | { state: 'notWhitelisted' }
  | { state: 'limit'; used: number; max: number; resetAt: number /* unix seconds, chain time */ };

/**
 * Map the contract's answer to a UI state.
 * @param code     second return value of canUserList / canUserPurchase: 0 ok | 1 not whitelisted | 2 daily limit
 * @param used     listingsThisWindow / purchasesThisWindow from getUserInteractionStats
 * @param max      listingsPerDayLimit / purchasesPerDayLimit
 * @param resetAt  listingWindowResetAt / purchaseWindowResetAt (0 when no window is active)
 */
export function decideLimit(code: number | bigint, used: number | bigint, max: number | bigint, resetAt: number | bigint): LimitStatus {
  const c = Number(code);
  if (c === 0) return { state: 'ok' };
  if (c === 1) return { state: 'notWhitelisted' };
  if (c === 2) return { state: 'limit', used: Number(used), max: Number(max), resetAt: Number(resetAt) };
  return { state: 'error' }; // unknown code from a future contract: do not guess
}

/** Only `ok` may start a transaction. `error` is re-checked right before signing. */
export const canAct = (s: LimitStatus): boolean => s.state === 'ok';

/** Milliseconds until the window ends (+1 s margin for the next block), at least `minMs`. */
export function msUntilReset(resetAt: number, nowMs: number, minMs = 3000): number {
  return Math.min(2 ** 31 - 1, Math.max(minMs, resetAt * 1000 - nowMs + 1000));
}

const LOCALES: Record<string, string> = { bg: 'bg-BG', en: 'en-GB', es: 'es-ES' };

/**
 * Local time (and date, when it is not today) at which the user may act again.
 * `timeZone` is only for tests; the page uses the browser's own zone.
 */
export function formatReset(resetAt: number, lang: string, now: Date = new Date(), timeZone?: string): { time: string; date: string | null } {
  const locale = LOCALES[(lang || 'en').slice(0, 2)] ?? 'en-GB';
  const at = new Date(resetAt * 1000);
  const time = new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZone }).format(at);
  const dayFmt = new Intl.DateTimeFormat(locale, { day: '2-digit', month: '2-digit', year: 'numeric', timeZone });
  const date = dayFmt.format(at) === dayFmt.format(now) ? null : dayFmt.format(at);
  return { time, date };
}
