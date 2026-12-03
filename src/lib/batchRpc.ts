/**
 * Batched JSON-RPC reads with real failover, for pages that read many values at once.
 *
 * Why not ethers' FallbackProvider: with `quorum: 1` it accepts an ERROR as the quorum answer, so one
 * 503 from the first endpoint is returned to the caller instead of moving on. Why not the wallet:
 * one HTTP request per value trips the per-IP limit of the endpoints (99 parallel reads → 41 × 503).
 *
 * Here up to `BATCH` reads travel in ONE HTTP request; a failed or incomplete batch is retried on the
 * next endpoint with a growing pause. A contract revert is an answer (`null`), not a failure. When
 * every attempt fails it throws — callers must show that, never render it as "empty".
 */
const RPC_URLS = (
  (import.meta.env.VITE_RPC_URLS as string) ||
  (import.meta.env.VITE_RPC_URL as string) ||
  'https://rpc1.gembascan.io,https://rpc2.gembascan.io,https://rpc3.gembascan.io'
)
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

export const BATCH = 100;
const ATTEMPTS = 6;
const TIMEOUT_MS = 10_000;

export interface RpcCall { method: string; params: unknown[] }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const isRevert = (e: any) => e?.code === 3 || /execution reverted/i.test(String(e?.message ?? ''));

/** One entry of a batch answer: a result, or the node's own error object (only for a revert). */
export type RpcAnswer = { result: any } | { error: any };

async function sendBatch(url: string, calls: RpcCall[]): Promise<RpcAnswer[]> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(calls.map((c, id) => ({ jsonrpc: '2.0', id, method: c.method, params: c.params }))),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`RPC HTTP ${res.status}`);
  const body = await res.json();
  if (!Array.isArray(body)) throw new Error('RPC: not a batch answer');
  const byId = new Map<number, any>(body.map((r: any) => [Number(r.id), r]));
  return calls.map((_, id) => {
    const r = byId.get(id);
    if (!r) throw new Error('RPC: incomplete batch');
    if (!r.error) return { result: r.result ?? null };
    if (isRevert(r.error)) return { error: r.error };
    throw new Error(`RPC: ${r.error.message ?? 'error'}`);
  });
}

async function sendWithRetry(calls: RpcCall[]): Promise<RpcAnswer[]> {
  let last: unknown;
  for (let i = 0; i < ATTEMPTS; i++) {
    try { return await sendBatch(RPC_URLS[i % RPC_URLS.length], calls); } catch (e) { last = e; }
    if (i < ATTEMPTS - 1) await sleep(250 * 2 ** i * (0.75 + Math.random() / 2));
  }
  throw last;
}

/** Answers in the order of `calls`. Throws if the chain is unreachable. */
export async function rpcBatchRaw(calls: RpcCall[]): Promise<RpcAnswer[]> {
  const out: RpcAnswer[] = [];
  for (let i = 0; i < calls.length; i += BATCH) out.push(...(await sendWithRetry(calls.slice(i, i + BATCH))));
  return out;
}

/** Same, with `null` for a call that reverted. */
export async function rpcBatch(calls: RpcCall[]): Promise<(any | null)[]> {
  return (await rpcBatchRaw(calls)).map((a) => ('error' in a ? null : a.result));
}

export const ethCall = (to: string, data: string): RpcCall => ({ method: 'eth_call', params: [{ to, data }, 'latest'] });
