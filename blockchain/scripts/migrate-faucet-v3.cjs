// Migrate the EduChain faucet: ETHFaucet v2 (self-claim) → v3 (relayer-only, pays the gas, daily cap, pause).
//   live: KEY_FILE=<file holding the founder key> RELAYER=0x… node scripts/migrate-faucet-v3.cjs
//   fork: IMPERSONATE=1 RPC_URL=http://127.0.0.1:8546 RELAYER=0x… RECORD=/tmp/x.json node scripts/migrate-faucet-v3.cjs
// The founder key is found by deriving each 64-hex string's address in-process; nothing from KEY_FILE is
// printed. Idempotent: each step is skipped when the chain already shows it done. The record (with raw tx
// hashes) is gitignored — every tx is public on GembaScan.
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");

const RPC = process.env.RPC_URL || "https://rpc2.gembascan.io";
const RECORD = process.env.RECORD || path.join(__dirname, "../deployed/faucet-v3-migration.local.json");
const FOUNDER = "0x5578c75F22dE0bf1caA4BdD46BA28406C696a5dC";
const WHITELIST = "0x76D8ddb79F91df2FB494Ef5375A67F778860AcFE";
const OLD = "0x76c46FF20A2770e564052A60dcB3990f2D8082AB";
// Slavy 30.11.2026: 0.05 GMB per student per 24 h, 5 GMB per day for everybody — both owner-adjustable.
const CLAIM = ethers.parseEther(process.env.CLAIM_AMOUNT || "0.05");
const COOLDOWN = BigInt(process.env.COOLDOWN_SEC || 86400);
const DAILY_CAP = ethers.parseEther(process.env.DAILY_CAP || "5");
const RELAYER_GAS = ethers.parseEther(process.env.RELAYER_GAS || "2");
const RELAYER = ethers.getAddress(process.env.RELAYER || "");

const art = JSON.parse(fs.readFileSync(path.join(__dirname, "../artifacts/contracts/ETHFaucet.sol/ETHFaucet.json"), "utf8"));
const OLD_ABI = ["function emergencyWithdrawAll()", "function owner() view returns (address)", "function VERSION() view returns (string)"];

async function main() {
  const provider = new ethers.JsonRpcProvider(RPC, 821207, { staticNetwork: true, cacheTimeout: -1 });
  const rec = fs.existsSync(RECORD) ? JSON.parse(fs.readFileSync(RECORD, "utf8")) : { network: "gemba-testnet-1", chainId: 821207, txs: {} };
  const save = () => { fs.mkdirSync(path.dirname(RECORD), { recursive: true }); fs.writeFileSync(RECORD, JSON.stringify(rec, null, 2) + "\n"); };

  let founder;
  if (process.env.IMPERSONATE) {
    await provider.send("anvil_impersonateAccount", [FOUNDER]);
    founder = await provider.getSigner(FOUNDER);
  } else {
    for (const m of fs.readFileSync(process.env.KEY_FILE, "utf8").matchAll(/(?:0x)?([0-9a-fA-F]{64})(?![0-9a-fA-F])/g)) {
      try { const w = new ethers.Wallet("0x" + m[1]); if (w.address === FOUNDER) { founder = w.connect(provider); break; } } catch {}
    }
    if (!founder) throw new Error("founder key not found in KEY_FILE");
  }
  console.log(`founder ${FOUNDER} · ${ethers.formatEther(await provider.getBalance(FOUNDER))} GMB · rpc ${RPC}`);

  const send = async (label, c, fn, args, overrides = {}, floor = 100_000n) => {
    const est = await c[fn].estimateGas(...args, overrides);
    const tx = await c[fn](...args, { ...overrides, gasLimit: est * 2n > floor ? est * 2n : floor });
    const rc = await tx.wait();
    if (rc.status !== 1) throw new Error(`${label} failed`);
    rec.txs[label] = tx.hash; save();
    console.log(`✓ ${label}  ${tx.hash}`);
  };

  // 1. deploy v3
  if (!rec.faucetV3 || (await provider.getCode(rec.faucetV3)) === "0x") {
    const f = await new ethers.ContractFactory(art.abi, art.bytecode, founder).deploy(WHITELIST, FOUNDER, CLAIM, COOLDOWN, DAILY_CAP);
    const rc = await f.deploymentTransaction().wait();
    rec.faucetV3 = await f.getAddress(); rec.txs.deployV3 = rc.hash; save();
    console.log(`✓ deploy ETHFaucet v3 ${rec.faucetV3}  ${rc.hash}`);
  }
  const v3 = new ethers.Contract(rec.faucetV3, art.abi, founder);

  // 2. relayer + its gas
  if (!(await v3.relayers(RELAYER))) await send("setRelayer", v3, "setRelayer", [RELAYER, true]);
  if ((await provider.getBalance(RELAYER)) < RELAYER_GAS / 2n) {
    const tx = await founder.sendTransaction({ to: RELAYER, value: RELAYER_GAS, gasLimit: 50_000n });
    await tx.wait(); rec.txs.fundRelayer = tx.hash; save();
    console.log(`✓ fund relayer ${ethers.formatEther(RELAYER_GAS)} GMB  ${tx.hash}`);
  }

  // 3. stop the old faucet (v2 has no pause): drain it to the founder, then move that amount into v3
  const old = new ethers.Contract(OLD, OLD_ABI, founder);
  const oldBal = await provider.getBalance(OLD);
  if (oldBal > 0n) {
    await send("drainOld", old, "emergencyWithdrawAll", []);
    rec.movedFromOld = oldBal.toString(); save();
  }
  if (rec.movedFromOld && !rec.txs.fundV3) {
    await send("fundV3", v3, "fundFaucet", [], { value: BigInt(rec.movedFromOld) });
  }

  // 4. state
  console.log("\n=== state ===");
  console.log(`v3 ${rec.faucetV3} · VERSION ${await v3.VERSION()} · balance ${ethers.formatEther(await provider.getBalance(rec.faucetV3))} GMB`);
  console.log(`  claim ${ethers.formatEther(await v3.claimAmount())} GMB / ${Number(await v3.cooldown()) / 3600} h · daily cap ${ethers.formatEther(await v3.dailyCap())} GMB · paused ${await v3.paused()}`);
  console.log(`  relayer ${RELAYER} ok=${await v3.relayers(RELAYER)} gas ${ethers.formatEther(await provider.getBalance(RELAYER))} GMB`);
  console.log(`old v2 ${OLD} · balance ${ethers.formatEther(await provider.getBalance(OLD))} GMB (claims now revert: InsufficientFaucetBalance)`);
  rec.state = { at: new Date().toISOString(), relayer: RELAYER, claim: ethers.formatEther(CLAIM), dailyCap: ethers.formatEther(DAILY_CAP) };
  save();
}
main().catch((e) => { console.error(e.shortMessage || e.message); process.exit(1); });
