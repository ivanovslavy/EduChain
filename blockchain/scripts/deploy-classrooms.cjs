// Deploy ClassroomRegistry on GembaBlockchain testnet (2026-12-17). No existing contract is changed.
//   live: KEY_FILE=<file holding the founder key> node scripts/deploy-classrooms.cjs
//   fork: IMPERSONATE=1 RPC_URL=http://127.0.0.1:8546 RECORD=/tmp/x.json node scripts/deploy-classrooms.cjs
// The founder key is found by deriving each 64-hex string's address in-process; nothing from KEY_FILE is
// printed. Idempotent: if the record (or deployed/latest.json) already names a registry with code, nothing is
// deployed again. Every value is checked on-chain BEFORE anything is written down.
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");

const RPC = process.env.RPC_URL || "https://rpc2.gembascan.io";
const LIVE = !process.env.IMPERSONATE;
const RECORD = process.env.RECORD || path.join(__dirname, "../deployed/classrooms.local.json");
const LATEST = path.join(__dirname, "../deployed/latest.json");
const FRONTEND_ADDRS = path.join(__dirname, "../../src/contracts/addresses.json");
const FRONTEND_ABI = path.join(__dirname, "../../src/contracts/abis/ClassroomRegistry.json");
const FOUNDER = "0x5578c75F22dE0bf1caA4BdD46BA28406C696a5dC";
const WHITELIST = "0x76D8ddb79F91df2FB494Ef5375A67F778860AcFE";

const art = JSON.parse(fs.readFileSync(path.join(__dirname, "../artifacts/contracts/ClassroomRegistry.sol/ClassroomRegistry.json"), "utf8"));

async function main() {
  const provider = new ethers.JsonRpcProvider(RPC, 821207, { staticNetwork: true, cacheTimeout: -1 });
  if (Number((await provider.getNetwork()).chainId) !== 821207) throw new Error("refusing: not GembaBlockchain testnet 821207");
  const rec = fs.existsSync(RECORD) ? JSON.parse(fs.readFileSync(RECORD, "utf8")) : { network: "gemba-testnet-1", chainId: 821207, txs: {} };
  const save = () => { fs.mkdirSync(path.dirname(RECORD), { recursive: true }); fs.writeFileSync(RECORD, JSON.stringify(rec, null, 2) + "\n"); };

  let founder;
  if (!LIVE) {
    await provider.send("anvil_impersonateAccount", [FOUNDER]);
    founder = await provider.getSigner(FOUNDER);
  } else {
    for (const m of fs.readFileSync(process.env.KEY_FILE, "utf8").matchAll(/(?:0x)?([0-9a-fA-F]{64})(?![0-9a-fA-F])/g)) {
      try { const w = new ethers.Wallet("0x" + m[1]); if (w.address === FOUNDER) { founder = w.connect(provider); break; } } catch {}
    }
    if (!founder) throw new Error("founder key not found in KEY_FILE");
  }
  console.log(`founder ${FOUNDER} · ${ethers.formatEther(await provider.getBalance(FOUNDER))} GMB · rpc ${RPC}`);

  // the registry reads roles from the LIVE Whitelist — make sure it is the one we think it is
  const wl = new ethers.Contract(WHITELIST, ["function owner() view returns (address)", "function isAdmin(address) view returns (bool)"], provider);
  if ((await wl.owner()) !== FOUNDER) throw new Error("Whitelist owner is not the founder — wrong chain state?");

  // 1. deploy (once)
  if (!rec.registry || (await provider.getCode(rec.registry)) === "0x") {
    const f = await new ethers.ContractFactory(art.abi, art.bytecode, founder).deploy(WHITELIST, FOUNDER);
    const rc = await f.deploymentTransaction().wait();
    if (rc.status !== 1) throw new Error("deploy failed");
    rec.registry = await f.getAddress(); rec.txs.deploy = rc.hash; rec.blockNumber = rc.blockNumber; save();
    console.log(`✓ deploy ClassroomRegistry ${rec.registry}  ${rc.hash}`);
  } else console.log(`= ClassroomRegistry already at ${rec.registry}`);

  // 2. prove it from the chain before writing anything shared
  const reg = new ethers.Contract(rec.registry, art.abi, provider);
  const checks = {
    code: (await provider.getCode(rec.registry)) !== "0x",
    whitelist: (await reg.whitelist()) === WHITELIST,
    owner: (await reg.owner()) === FOUNDER,
    noPendingOwner: (await reg.pendingOwner()) === ethers.ZeroAddress,
    version: (await reg.VERSION()) === "1.0.0",
    limits: (await reg.MAX_BATCH()) === 100n && (await reg.MAX_MEMBERS()) === 200n && (await reg.ID_MIN()) === 100000n,
    noValue: (await provider.getBalance(rec.registry)) === 0n,
  };
  console.log("on-chain checks:", JSON.stringify(checks));
  const bad = Object.entries(checks).filter(([, v]) => !v).map(([k]) => k);
  if (bad.length) throw new Error(`post-deploy verification failed: ${bad.join(", ")}`);

  if (!LIVE) { console.log("fork run — latest.json and the frontend are NOT touched"); return; }

  // 3. record: deployed/latest.json + frontend address + ABI
  const latest = JSON.parse(fs.readFileSync(LATEST, "utf8"));
  latest.contracts.ClassroomRegistry = {
    address: rec.registry,
    args: [WHITELIST, FOUNDER],
    txHash: rec.txs.deploy,
    blockNumber: rec.blockNumber,
    type: "classrooms — six-digit numbered groups of learner addresses; ranking read from TrackingContract.getEntriesBatch; no personal data, no value",
    verified: `https://testnet.gembascan.io/address/${rec.registry}#code`,
  };
  fs.writeFileSync(LATEST, JSON.stringify(latest, null, 2) + "\n");
  const fa = JSON.parse(fs.readFileSync(FRONTEND_ADDRS, "utf8"));
  fa.classroomRegistry = rec.registry;
  fs.writeFileSync(FRONTEND_ADDRS, JSON.stringify(fa, null, 2) + "\n");
  fs.writeFileSync(FRONTEND_ABI, JSON.stringify({ abi: art.abi }, null, 2) + "\n");
  console.log(`recorded in latest.json, ${path.relative(process.cwd(), FRONTEND_ADDRS)} and the ABI`);
  console.log(`verify: npx hardhat verify --network gemba ${rec.registry} ${WHITELIST} ${FOUNDER}`);
}

main().catch((e) => { console.error(e.message || e); process.exit(1); });
