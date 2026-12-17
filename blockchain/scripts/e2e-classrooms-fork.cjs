// End-to-end test of ClassroomRegistry against the REAL EduChain contracts, on an anvil fork of
// GembaBlockchain testnet. Nothing here touches the live chain: it refuses to run unless the RPC is anvil.
//   anvil --fork-url https://rpc1.gembascan.io --port 8546
//   REGISTRY=0x… RPC_URL=http://127.0.0.1:8546 node scripts/e2e-classrooms-fork.cjs
// (REGISTRY = the address deploy-classrooms.cjs printed in IMPERSONATE mode on the same fork.)
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");

const RPC = process.env.RPC_URL || "http://127.0.0.1:8546";
const FOUNDER = "0x5578c75F22dE0bf1caA4BdD46BA28406C696a5dC";
const A = JSON.parse(fs.readFileSync(path.join(__dirname, "../../src/contracts/addresses.json"), "utf8"));
const art = JSON.parse(fs.readFileSync(path.join(__dirname, "../artifacts/contracts/ClassroomRegistry.sol/ClassroomRegistry.json"), "utf8"));
const trk = JSON.parse(fs.readFileSync(path.join(__dirname, "../artifacts/contracts/TrackingContract.sol/TrackingContract.json"), "utf8"));
const WL_ABI = [
  "function addAdmin(address)", "function addToBlacklist(address)", "function removeFromBlacklist(address)",
  "function checkWhitelist(address) view returns (bool)", "function getEverWhitelistedPaginated(uint256,uint256) view returns (address[],uint256)",
];

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => { if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ ${name} ${extra}`); } };
const reverts = async (name, p, errName, iface) => {
  try { await (await p()).wait(); ok(name, false, "(did not revert)"); }
  catch (e) {
    const data = e.data || e.info?.error?.data || e.error?.data;
    let got = "?"; try { got = iface.parseError(data)?.name; } catch {}
    ok(name, !errName || got === errName, `(got ${got}, want ${errName})`);
  }
};

async function main() {
  const provider = new ethers.JsonRpcProvider(RPC, 821207, { staticNetwork: true, cacheTimeout: -1 });
  const client = await provider.send("web3_clientVersion", []);
  if (!/anvil/i.test(client)) throw new Error(`refusing: ${RPC} is not an anvil fork (${client})`);
  const REG = process.env.REGISTRY;
  if (!REG || (await provider.getCode(REG)) === "0x") throw new Error("REGISTRY missing or has no code on this fork");

  const imp = async (a) => { await provider.send("anvil_impersonateAccount", [a]); await provider.send("anvil_setBalance", [a, "0x56BC75E2D63100000"]); return provider.getSigner(a); };
  const founder = await imp(FOUNDER);
  const wl = new ethers.Contract(A.whitelist, WL_ABI, founder);
  const tracking = new ethers.Contract(A.trackingContract, trk.abi, provider);
  const reg = new ethers.Contract(REG, art.abi, provider);

  // real learners: the first whitelisted addresses on the live chain (students + arena agents)
  const [ever] = await wl.getEverWhitelistedPaginated(0, 100);
  const learners = [];
  for (const a of ever) if (await wl.checkWhitelist(a)) learners.push(a);
  console.log(`fork of ${client} · registry ${REG} · ${learners.length} live whitelisted learners`);

  const teacherA = await imp(ethers.Wallet.createRandom().address);
  const teacherB = await imp(ethers.Wallet.createRandom().address);
  const stranger = await imp(ethers.Wallet.createRandom().address);
  await (await wl.addAdmin(teacherA.address)).wait();
  await (await wl.addAdmin(teacherB.address)).wait();

  console.log("roles");
  ok("teacher A is a teacher via the LIVE Whitelist", await reg.isTeacher(teacherA.address));
  ok("the founder (owner) is not a teacher", !(await reg.isTeacher(FOUNDER)));
  await reverts("a stranger cannot create", () => reg.connect(stranger).createClassroom(), "NotTeacher", reg.interface);

  console.log("create");
  const created = async (t) => { const rc = await (await reg.connect(t).createClassroom()).wait(); return reg.interface.parseLog(rc.logs[0]).args.id; };
  const id1 = await created(teacherA), id2 = await created(teacherA), id3 = await created(teacherB);
  for (const id of [id1, id2, id3]) ok(`number ${id} has six digits`, id >= 100000n && id <= 999999n);
  ok("the three numbers differ", new Set([id1, id2, id3]).size === 3);

  console.log("members + ranking from the LIVE TrackingContract");
  const cls = learners.slice(0, 12);
  const outsider = ethers.Wallet.createRandom().address;
  const added = await reg.connect(teacherA).addMembers.staticCall(id1, [...cls, outsider, ethers.ZeroAddress]);
  await (await reg.connect(teacherA).addMembers(id1, [...cls, outsider, ethers.ZeroAddress])).wait();
  ok(`added ${cls.length} live learners, skipped the outsider and zero`, added === BigInt(cls.length) && (await reg.memberCount(id1)) === BigInt(cls.length));
  const [members] = await reg.getMembers(id1, 0, 200);
  const entries = await tracking.getEntriesBatch([...members]);
  let same = true;
  for (const e of entries) if ((await tracking.getUserEntry(e.user)).totalPoints !== e.totalPoints) same = false;
  ok("classroom points == global points for every member", same);
  const ranked = [...entries].sort((x, y) => (y.totalPoints > x.totalPoints ? 1 : y.totalPoints < x.totalPoints ? -1 : 0));
  console.log("    classroom ranking:");
  ranked.forEach((e, i) => console.log(`      ${String(i + 1).padStart(2)}. ${e.user}  ${e.totalPoints} pts`));

  console.log("isolation");
  await reverts("teacher B cannot add to A's classroom", () => reg.connect(teacherB).addMembers(id1, [cls[0]]), "NotAuthorized", reg.interface);
  await reverts("teacher B cannot remove from A's classroom", () => reg.connect(teacherB).removeMembers(id1, [cls[0]]), "NotAuthorized", reg.interface);
  await reverts("a learner cannot manage", () => reg.connect(stranger).archiveClassroom(id1), "NotAuthorized", reg.interface);

  console.log("learner leaves");
  const leaver = await imp(cls[0]);
  await (await reg.connect(leaver).leaveClassroom(id1)).wait();
  ok("the learner left on their own", !(await reg.isMember(id1, cls[0])));
  await reverts("leaving twice reverts", () => reg.connect(leaver).leaveClassroom(id1), "NotMember", reg.interface);

  console.log("blacklist (A4) and moderation");
  await (await wl.addToBlacklist(teacherA.address)).wait();
  await reverts("a blacklisted teacher loses the classroom", () => reg.connect(teacherA).addMembers(id1, [cls[1]]), "NotAuthorized", reg.interface);
  await (await reg.connect(founder).transferClassroom(id1, teacherB.address)).wait();
  ok("the owner handed it to teacher B", (await reg.getClassroom(id1)).teacher === teacherB.address);
  await (await reg.connect(teacherB).archiveClassroom(id1)).wait();
  await reverts("archived: no additions", () => reg.connect(teacherB).addMembers(id1, [cls[0]]), "ClassroomIsArchived", reg.interface);
  await (await wl.removeFromBlacklist(teacherA.address)).wait();

  console.log("value");
  try { await (await stranger.sendTransaction({ to: REG, value: 1n })).wait(); ok("plain value refused", false); } catch { ok("plain value refused", true); }
  ok("registry balance is 0", (await provider.getBalance(REG)) === 0n);

  console.log("the eight existing contracts are untouched");
  for (const [k, a] of Object.entries(A)) if (k !== "classroomRegistry") ok(`${k} still has code`, (await provider.getCode(a)) !== "0x");

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
