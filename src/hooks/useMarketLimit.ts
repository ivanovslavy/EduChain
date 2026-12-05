import { useCallback, useEffect, useRef, useState } from 'react';
import { publicReadContracts } from '../lib/publicReader';
import { decideLimit, msUntilReset, type LimitKind, type LimitStatus } from '../lib/marketLimits';

/** One read of the contract's own view functions (batched into one RPC request by publicReader). */
export async function readMarketLimit(kind: LimitKind, account: string): Promise<LimitStatus> {
  const m = publicReadContracts.marketplace;
  const [can, stats, max] = await Promise.all([
    kind === 'list' ? m.canUserList(account) : m.canUserPurchase(account),
    m.getUserInteractionStats(account),
    kind === 'list' ? m.listingsPerDayLimit() : m.purchasesPerDayLimit(),
  ]);
  const code = can.code ?? can[1];
  return kind === 'list'
    ? decideLimit(code, stats.listingsThisWindow ?? stats[0], max, stats.listingWindowResetAt ?? stats[4])
    : decideLimit(code, stats.purchasesThisWindow ?? stats[1], max, stats.purchaseWindowResetAt ?? stats[5]);
}

/**
 * Daily listing / purchase limit of `account`, re-read when the account or the wallet's chain changes,
 * and again by itself when the 24-hour window ends (no reload needed).
 * `refresh()` re-reads now and returns the fresh status — call it right before asking for a signature.
 */
export function useMarketLimit(kind: LimitKind, account: string | undefined, chainId: number | undefined) {
  const [status, setStatus] = useState<LimitStatus>({ state: 'checking' });
  const seq = useRef(0);

  const refresh = useCallback(async (): Promise<LimitStatus> => {
    const my = ++seq.current;
    if (!account) { const s: LimitStatus = { state: 'checking' }; setStatus(s); return s; }
    let s: LimitStatus;
    try { s = await readMarketLimit(kind, account); } catch (e) { console.warn('[marketLimit] read failed', e); s = { state: 'error' }; }
    if (my === seq.current) setStatus(s); // an older answer must not overwrite a newer one (account switch)
    return s;
  }, [kind, account]);

  useEffect(() => {
    setStatus({ state: 'checking' });
    refresh();
  }, [refresh, chainId]);

  // At the limit: wake up when the window ends and ask the chain again. If the next block is not
  // there yet the answer is still "limit" with a past resetAt → msUntilReset retries every 3 s.
  useEffect(() => {
    if (status.state !== 'limit') return;
    const id = setTimeout(() => { refresh(); }, msUntilReset(status.resetAt, Date.now()));
    return () => clearTimeout(id);
  }, [status, refresh]);

  return { status, refresh };
}
