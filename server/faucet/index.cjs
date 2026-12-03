// ── EduChain faucet relayer (2026-11-30) ─────────────────────────────────────────────────────────────
// ETHFaucet v3 accepts claims ONLY from this backend's relayer, which pays the gas — so a student with a
// brand-new 0-GMB wallet can get their first GMB. Flow:
//   GET  /api/faucet/message?address=0x…  → a one-time message (random nonce, 5 min) to sign in the wallet
//   POST /api/faucet/claim {address, signature, turnstileToken}
//        → Turnstile → the signature recovers to `address` (proves the student holds the wallet; free, no gas)
//        → nonce consumed (single use) → on-chain canUserClaim (whitelist, cooldown, balance, daily cap, pause)
//        → relayer sends claimFor(address) and waits for 1 confirmation.
// No per-IP limit on purpose: a whole classroom shares one school IP. The gate is the whitelist (a teacher
// adds each student) plus the wallet signature; the contract enforces cooldown + the global daily cap.
// Env: EDU_FAUCET_ADDRESS, EDU_FAUCET_RELAYER_PK (generated on the server, never leaves it).
const express = require("express");
const crypto = require("crypto");
const { ethers } = require("ethers");

const FAUCET_ABI = [
  "function claimFor(address user)",
  "function canUserClaim(address user) view returns (bool ok, uint256 code)",
  "function getUserClaimStats(address user) view returns (tuple(uint256 lastClaim, uint256 claimCount, uint256 totalClaimed, bool canClaimNow, uint256 secondsUntilNextClaim, uint256 nextClaimAmount))",
  "function relayers(address) view returns (bool)",
  "function paused() view returns (bool)",
  "function claimAmount() view returns (uint256)",
  "function remainingToday() view returns (uint256)",
];
const ERRORS = new ethers.Interface([
  "error NotRelayer()", "error NotWhitelisted(address user)", "error CooldownActive(uint256 secondsRemaining)",
  "error InsufficientFaucetBalance(uint256 requested, uint256 available)", "error DailyCapReached(uint256 remaining)",
  "error EnforcedPause()", "error TransferFailed()",
]);
const CODE = { 1: "not_whitelisted", 2: "cooldown", 3: "faucet_empty", 4: "daily_cap", 5: "paused" };
const NONCE_RETRY_MS = 1500; // about one block
const NONCE_TTL_MS = 5 * 60 * 1000;

function message(address, nonce, expiresAt) {
  return [
    "EduChain faucet — request test GMB",
    `address: ${address.toLowerCase()}`,
    `nonce: ${nonce}`,
    `expires: ${new Date(expiresAt).toISOString()}`,
    "Signing is free and sends no transaction.",
  ].join("\n");
}

function createRouter({ verifyTurnstile, faucetAddress, relayerPk, rpcUrls, chainId, log = console.log, now = () => Date.now() }) {
  const router = express.Router();
  router.use(express.json({ limit: "4kb" }));

  const enabled = ethers.isAddress(faucetAddress || "") && /^0x[0-9a-fA-F]{64}$/.test(relayerPk || "");
  const providers = (rpcUrls || []).map((u) => new ethers.JsonRpcProvider(u, chainId, { staticNetwork: true, cacheTimeout: -1 }));
  let rpcIdx = 0;
  const provider = () => providers[rpcIdx % providers.length];
  const relayer = enabled ? new ethers.Wallet(relayerPk) : null;
  const nonces = new Map(); // address(lower) -> { nonce, exp }
  const inFlight = new Set();
  let queue = Promise.resolve();

  setInterval(() => { const t = now(); for (const [k, v] of nonces) if (v.exp < t) nonces.delete(k); }, 60_000).unref();

  const transport = (e) => /\b(502|503|429|ECONN|ETIMEDOUT|NETWORK_ERROR|TIMEOUT)\b/.test(`${e?.code} ${e?.message}`);
  async function withRpc(fn) {
    let last;
    for (let i = 0; i < providers.length; i++) {
      try { return await fn(provider()); } catch (e) { last = e; if (!transport(e)) throw e; rpcIdx++; }
    }
    throw last;
  }
  const nonceCollision = (e) => e?.code === "NONCE_EXPIRED" || e?.code === "REPLACEMENT_UNDERPRICED"
    || /nonce too low|invalid nonce|invalid sequence|replacement transaction underpriced/i.test(`${e?.message} ${e?.info?.error?.message || ""}`);
  const reason = (e) => {
    const data = e?.data || e?.info?.error?.data || e?.error?.data;
    try { return ERRORS.parseError(data)?.name || null; } catch { return null; }
  };

  router.get("/health", async (_req, res) => {
    if (!enabled) return res.status(503).json({ ok: false, error: "disabled" });
    try {
      const out = await withRpc(async (p) => {
        const f = new ethers.Contract(faucetAddress, FAUCET_ABI, p);
        const [gas, reserve, isRelayer, paused, left] = await Promise.all([
          p.getBalance(relayer.address), p.getBalance(faucetAddress), f.relayers(relayer.address), f.paused(), f.remainingToday(),
        ]);
        return { relayer: relayer.address, relayerGas: ethers.formatEther(gas), faucetGmb: ethers.formatEther(reserve), isRelayer, paused, remainingToday: ethers.formatEther(left) };
      });
      res.json({ ok: true, faucet: faucetAddress, ...out });
    } catch { res.status(503).json({ ok: false, error: "chain" }); }
  });

  router.get("/message", (req, res) => {
    if (!enabled) return res.status(503).json({ error: "disabled" });
    const a = String(req.query.address || "");
    if (!ethers.isAddress(a) || /^0x0{40}$/i.test(a)) return res.status(400).json({ error: "invalid_address" });
    const nonce = crypto.randomBytes(16).toString("hex");
    const exp = now() + NONCE_TTL_MS;
    nonces.set(a.toLowerCase(), { nonce, exp });
    res.set("Cache-Control", "no-store").json({ message: message(a, nonce, exp), expiresAt: exp });
  });

  router.post("/claim", async (req, res) => {
    if (!enabled) return res.status(503).json({ error: "disabled" });
    const { address, signature, turnstileToken } = req.body || {};
    if (typeof address !== "string" || !ethers.isAddress(address) || /^0x0{40}$/i.test(address)) return res.status(400).json({ error: "invalid_address" });
    if (typeof signature !== "string" || signature.length > 200) return res.status(400).json({ error: "invalid_signature" });
    const key = address.toLowerCase();
    const ip = String(req.headers["cf-connecting-ip"] || req.socket.remoteAddress || "");

    if (!turnstileToken || !(await verifyTurnstile(String(turnstileToken), ip))) return res.status(403).json({ error: "turnstile_failed" });

    const n = nonces.get(key);
    if (!n || n.exp < now()) return res.status(401).json({ error: "message_expired" });
    let signer;
    try { signer = ethers.verifyMessage(message(address, n.nonce, n.exp), signature); } catch { signer = null; }
    if (!signer || signer.toLowerCase() !== key) return res.status(401).json({ error: "invalid_signature" });
    nonces.delete(key); // single use — a captured signature cannot be replayed

    if (inFlight.has(key)) return res.status(409).json({ error: "busy" });
    inFlight.add(key);
    try {
      const to = ethers.getAddress(address);
      const [ok, code] = await withRpc((p) => new ethers.Contract(faucetAddress, FAUCET_ABI, p).canUserClaim(to));
      if (!ok) {
        const stats = await withRpc((p) => new ethers.Contract(faucetAddress, FAUCET_ABI, p).getUserClaimStats(to)).catch(() => null);
        return res.status(429).json({ error: CODE[Number(code)] || "not_allowed", retryInSec: stats ? Number(stats.secondsUntilNextClaim) : null });
      }
      const run = async () => {
        const { p, est } = await withRpc(async (p) => {
          const f = new ethers.Contract(faucetAddress, FAUCET_ABI, relayer.connect(p));
          await f.claimFor.staticCall(to);
          return { p, est: await f.claimFor.estimateGas(to) };
        });
        const f = new ethers.Contract(faucetAddress, FAUCET_ABI, relayer.connect(p));
        // The nonce comes from the chain for every claim: a remembered one goes stale as soon as
        // anything else sends from the relayer wallet. A collision in between means our transaction
        // was NOT accepted, so it is safe to read the nonce again and resend once.
        const send = async () => f.claimFor(to, {
          gasLimit: est * 2n > 150_000n ? est * 2n : 150_000n,
          nonce: await p.getTransactionCount(relayer.address, "pending"),
        });
        const tx = await send().catch(async (e) => {
          if (!nonceCollision(e)) throw e;
          log(`[faucet] ${to} nonce collision, retrying once`);
          await new Promise((r) => setTimeout(r, NONCE_RETRY_MS));
          return send();
        });
        const rc = await tx.wait(1, 60_000);
        if (!rc || rc.status !== 1) throw new Error("claim tx failed");
        return tx.hash;
      };
      const pr = queue.then(run, run);
      queue = pr.catch(() => {});
      const tx = await pr;
      const amount = await withRpc((p) => new ethers.Contract(faucetAddress, FAUCET_ABI, p).claimAmount()).catch(() => null);
      log(`[faucet] ${to} tx ${tx}`);
      res.json({ ok: true, tx, amount: amount === null ? null : ethers.formatEther(amount) });
    } catch (e) {
      const why = reason(e);
      log(`[faucet] ${address} failed: ${why || e.shortMessage || e.message}`);
      res.status(why ? 429 : 502).json({ error: why ? `chain_${why}` : "chain_error" });
    } finally {
      inFlight.delete(key);
    }
  });

  return router;
}

module.exports = { createRouter, message };
