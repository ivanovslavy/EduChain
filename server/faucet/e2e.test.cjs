// E2E: real Whitelist + ETHFaucet v3 on a local anvil chain, the real faucet router behind express,
// real wallet signatures; Turnstile is injected (pass/fail by token). Needs `anvil` (Foundry) and the
// Hardhat artifacts (cd blockchain && npx hardhat compile).   Run: node --test server/faucet/e2e.test.cjs
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const express = require("express");
const { ethers } = require("ethers");
const { createRouter } = require("./index.cjs");

const ART = path.join(__dirname, "../../blockchain/artifacts/contracts");
const art = (f, c) => JSON.parse(fs.readFileSync(path.join(ART, f, `${c}.json`), "utf8"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PORT = 18745;
let anvil, server, base, provider, owner, whitelist, faucet, relayer;
const usedTs = new Set();
let tsN = 0;
const okTs = () => `ok-${++tsN}`;
const verifyTurnstile = async (t) => { if (usedTs.has(t)) return false; usedTs.add(t); return t.startsWith("ok-"); };

before(async () => {
  anvil = spawn("anvil", ["--port", String(PORT), "--chain-id", "821207", "--silent"], { stdio: "ignore" });
  provider = new ethers.JsonRpcProvider(`http://127.0.0.1:${PORT}`, 821207, { staticNetwork: true, cacheTimeout: -1 });
  for (let i = 0; i < 50; i++) { try { await provider.getBlockNumber(); break; } catch { await sleep(200); } }
  owner = await provider.getSigner(0);
  const W = art("Whitelist.sol", "Whitelist"), F = art("ETHFaucet.sol", "ETHFaucet");
  whitelist = await new ethers.ContractFactory(W.abi, W.bytecode, owner).deploy(await owner.getAddress());
  await whitelist.waitForDeployment();
  faucet = await new ethers.ContractFactory(F.abi, F.bytecode, owner).deploy(
    await whitelist.getAddress(), await owner.getAddress(), ethers.parseEther("0.05"), 86400, ethers.parseEther("0.15"));
  await faucet.waitForDeployment();
  await (await owner.sendTransaction({ to: await faucet.getAddress(), value: ethers.parseEther("1") })).wait();
  relayer = ethers.Wallet.createRandom();
  await (await owner.sendTransaction({ to: relayer.address, value: ethers.parseEther("1") })).wait();
  await (await faucet.setRelayer(relayer.address, true)).wait();

  const app = express();
  app.use("/api/faucet", createRouter({
    verifyTurnstile, faucetAddress: await faucet.getAddress(), relayerPk: relayer.privateKey,
    rpcUrls: [`http://127.0.0.1:${PORT}`], chainId: 821207, log: () => {},
  }));
  server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
  base = `http://127.0.0.1:${server.address().port}/api/faucet`;
});
after(() => { server?.close(); anvil?.kill(); });

async function student() {
  const w = ethers.Wallet.createRandom();
  await (await whitelist.addToWhitelist(w.address)).wait();
  return w;
}
async function signFor(wallet, address = wallet.address) {
  const j = await (await fetch(`${base}/message?address=${address}`)).json();
  return { message: j.message, signature: await wallet.signMessage(j.message) };
}
const claim = (body) => fetch(`${base}/claim`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
  .then(async (r) => ({ status: r.status, ...(await r.json()) }));

test("health: relayer is set and funded", async () => {
  const j = await (await fetch(`${base}/health`)).json();
  assert.equal(j.ok, true); assert.equal(j.isRelayer, true); assert.equal(j.paused, false);
});

test("a whitelisted student with a brand-new 0-GMB wallet receives 0.05 GMB (relayer pays gas)", async () => {
  const s = await student();
  assert.equal(await provider.getBalance(s.address), 0n);
  const { signature } = await signFor(s);
  const r = await claim({ address: s.address, signature, turnstileToken: okTs() });
  assert.equal(r.status, 200, JSON.stringify(r));
  assert.equal(await provider.getBalance(s.address), ethers.parseEther("0.05"));
});

test("not whitelisted → refused, nothing sent", async () => {
  const w = ethers.Wallet.createRandom();
  const { signature } = await signFor(w);
  const r = await claim({ address: w.address, signature, turnstileToken: okTs() });
  assert.equal(r.error, "not_whitelisted");
  assert.equal(await provider.getBalance(w.address), 0n);
});

test("someone else's signature for a student's address → refused", async () => {
  const s = await student();
  const thief = ethers.Wallet.createRandom();
  const j = await (await fetch(`${base}/message?address=${s.address}`)).json();
  const r = await claim({ address: s.address, signature: await thief.signMessage(j.message), turnstileToken: okTs() });
  assert.equal(r.status, 401); assert.equal(r.error, "invalid_signature");
});

test("replayed signature (nonce already used) → refused", async () => {
  const s = await student();
  const { signature } = await signFor(s);
  assert.equal((await claim({ address: s.address, signature, turnstileToken: okTs() })).status, 200);
  const r = await claim({ address: s.address, signature, turnstileToken: okTs() });
  assert.equal(r.error, "message_expired");
});

test("second claim the same day → cooldown", async () => {
  const s = await student();
  let { signature } = await signFor(s);
  assert.equal((await claim({ address: s.address, signature, turnstileToken: okTs() })).status, 200);
  ({ signature } = await signFor(s));
  const r = await claim({ address: s.address, signature, turnstileToken: okTs() });
  assert.equal(r.error, "cooldown"); assert.ok(r.retryInSec > 80_000);
});

test("bad / missing / replayed Turnstile → 403", async () => {
  const s = await student();
  let { signature } = await signFor(s);
  assert.equal((await claim({ address: s.address, signature, turnstileToken: "bad" })).error, "turnstile_failed");
  assert.equal((await claim({ address: s.address, signature })).error, "turnstile_failed");
  const t = okTs(); await verifyTurnstile(t); // burn it
  assert.equal((await claim({ address: s.address, signature, turnstileToken: t })).error, "turnstile_failed");
});

test("invalid address / signature shape → 400", async () => {
  assert.equal((await claim({ address: "0x123", signature: "0x", turnstileToken: okTs() })).status, 400);
  assert.equal((await claim({ address: ethers.ZeroAddress, signature: "0x", turnstileToken: okTs() })).status, 400);
});

test("a script calling the contract directly is rejected (NotRelayer)", async () => {
  const s = await student();
  const attacker = await provider.getSigner(5);
  await assert.rejects(faucet.connect(attacker).claimFor(s.address), /NotRelayer|reverted/);
});

test("global daily cap (0.15 = 3 claims, already used) → daily_cap", async () => {
  const s = await student();
  const { signature } = await signFor(s);
  const r = await claim({ address: s.address, signature, turnstileToken: okTs() });
  assert.equal(r.error, "daily_cap", JSON.stringify(r));
});

test("pause → paused; unpause + next day → claims work again", async () => {
  await (await faucet.pause()).wait();
  const s = await student();
  let { signature } = await signFor(s);
  assert.equal((await claim({ address: s.address, signature, turnstileToken: okTs() })).error, "paused");
  await (await faucet.unpause()).wait();
  await provider.send("evm_increaseTime", [86_401]); await provider.send("evm_mine", []);
  ({ signature } = await signFor(s));
  const r = await claim({ address: s.address, signature, turnstileToken: okTs() });
  assert.equal(r.status, 200, JSON.stringify(r));
});

test("two students back-to-back (nonce stream) both succeed", async () => {
  const a = await student(), b = await student();
  const [sa, sb] = [await signFor(a), await signFor(b)];
  const [ra, rb] = await Promise.all([
    claim({ address: a.address, signature: sa.signature, turnstileToken: okTs() }),
    claim({ address: b.address, signature: sb.signature, turnstileToken: okTs() }),
  ]);
  assert.equal(ra.status, 200, JSON.stringify(ra)); assert.equal(rb.status, 200, JSON.stringify(rb));
});

// Not mined between the read and the send: exactly what a second sender on the same wallet causes.
const rawRelayerTx = () => new ethers.Wallet(relayer.privateKey, provider).sendTransaction({ to: ethers.ZeroAddress, value: 0n });

test("another sender used the relayer wallet since the last claim → the next claim still succeeds", async () => {
  await provider.send("evm_increaseTime", [86_401]); await provider.send("evm_mine", []);
  for (let i = 0; i < 2; i++) {
    const s = await student();
    const { signature } = await signFor(s);
    const r = await claim({ address: s.address, signature, turnstileToken: okTs() });
    assert.equal(r.status, 200, JSON.stringify(r));
    await (await rawRelayerTx()).wait();
  }
});

test("nonce taken between the read and the send → one retry, paid exactly once", async () => {
  await provider.send("evm_increaseTime", [86_401]); await provider.send("evm_mine", []);
  const s = await student();
  const { signature } = await signFor(s);
  const orig = ethers.JsonRpcProvider.prototype.getTransactionCount;
  let raced = 0;
  ethers.JsonRpcProvider.prototype.getTransactionCount = async function (a, t) {
    const n = await orig.call(this, a, t);
    if (t === "pending" && a === relayer.address && this !== provider && raced++ === 0) { await (await rawRelayerTx()).wait(); }
    return n;
  };
  try {
    const r = await claim({ address: s.address, signature, turnstileToken: okTs() });
    assert.equal(r.status, 200, JSON.stringify(r));
    assert.equal(raced, 2); // first read was raced, second read is the retry
    assert.equal(await provider.getBalance(s.address), ethers.parseEther("0.05"));
  } finally { ethers.JsonRpcProvider.prototype.getTransactionCount = orig; }
});
