// Redeploy ONLY the TokenMarketplace (v2.1 — token allowlist, audit 26.11.2026 F1).
//
//   npx hardhat run scripts/deploy-marketplace.js --network gemba
//   RESUME_TX=0x… npx hardhat run …   ← finish a deploy that mined but whose checks/records failed
//
// The marketplace is a leaf: no other contract stores its address, so the rest of the ecosystem stays.
// It reads the live addresses from deployed/latest.json, refuses to run while the OLD marketplace still
// holds an active listing (its sellers would have to cancel first), deploys with the allowlist
// GameToken (ERC-20) + GameNFTPredefined & GameNFTCustom (ERC-721), checks the result on-chain,
// verifies on GembaScan and updates deployed/latest.json, deployed/addresses.json and the frontend
// src/contracts/addresses.json (only the `marketplace` key; everything else is kept).
const { ethers, run, network } = require("hardhat");
const fs = require("fs");
const path = require("path");

const DEPLOYED = path.join(__dirname, "..", "deployed");
const FRONTEND_ADDR = path.join(__dirname, "..", "..", "src", "contracts", "addresses.json");

async function main() {
  const latestFile = path.join(DEPLOYED, "latest.json");
  const latest = JSON.parse(fs.readFileSync(latestFile, "utf8"));
  const c = latest.contracts;
  const whitelist = c.Whitelist.address, gameToken = c.GameToken.address;
  const predefined = c.GameNFTPredefined.address, custom = c.GameNFTCustom.address;
  const oldMarket = c.TokenMarketplace.address;

  const [deployer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  if (deployer.address.toLowerCase() !== latest.deployer.toLowerCase()) {
    throw new Error(`signer ${deployer.address} is not the ecosystem deployer ${latest.deployer}`);
  }
  console.log(`network ${network.name} (${net.chainId}) · deployer ${deployer.address}`);
  for (const [n, a] of Object.entries({ whitelist, gameToken, predefined, custom })) {
    if ((await ethers.provider.getCode(a)) === "0x") throw new Error(`${n} ${a} has no code`);
  }

  const old = await ethers.getContractAt(
    ["function activeListingsCount() view returns (uint256)", "function VERSION() view returns (string)"], oldMarket);
  const active = await old.activeListingsCount();
  console.log(`old marketplace ${oldMarket} v${await old.VERSION()} · active listings: ${active}`);
  if (active !== 0n) throw new Error("the old marketplace still holds active listings — sellers must cancel first");

  const args = [whitelist, deployer.address, [gameToken], [predefined, custom]];
  const F = await ethers.getContractFactory("TokenMarketplace");
  let m, receipt;
  if (process.env.RESUME_TX) {
    // A deploy that mined but whose follow-up calls failed (e.g. an RPC 503): finish it, do not deploy twice.
    receipt = await ethers.provider.getTransactionReceipt(process.env.RESUME_TX);
    if (!receipt || receipt.status !== 1 || !receipt.contractAddress) throw new Error("RESUME_TX is not a successful contract creation");
    if (receipt.from.toLowerCase() !== deployer.address.toLowerCase()) throw new Error("RESUME_TX was not sent by the deployer");
    const tx = await ethers.provider.getTransaction(process.env.RESUME_TX);
    if (tx.data !== (await F.getDeployTransaction(...args)).data) throw new Error("RESUME_TX bytecode/args differ from this build");
    m = F.attach(receipt.contractAddress);
    console.log(`↻ resuming the deploy of ${receipt.contractAddress} (tx ${receipt.hash})`);
  } else {
    m = await F.deploy(...args);
    await m.waitForDeployment();
    receipt = await m.deploymentTransaction().wait();
  }
  const address = await m.getAddress();
  console.log(`✅ TokenMarketplace v2.1 → ${address} (tx ${receipt.hash}, gas ${receipt.gasUsed})`);

  // on-chain checks before anything points at it
  const checks = [
    [await m.VERSION(), "2.1.0"], [await m.owner(), deployer.address],
    [String(await m.whitelist()).toLowerCase(), whitelist.toLowerCase()],
    [await m.isAllowedERC20(gameToken), true], [await m.isAllowedERC721(predefined), true],
    [await m.isAllowedERC721(custom), true], [await m.isAllowedERC721(gameToken), false],
    [await m.isAllowedERC20(predefined), false], [await m.nextListingId(), 1n],
  ];
  checks.forEach(([got, want], i) => { if (got !== want) throw new Error(`check ${i}: got ${got}, want ${want}`); });
  console.log(`   ${checks.length}/${checks.length} on-chain checks ok`);

  // records
  const ts = new Date().toISOString();
  const entry = { address, args, txHash: receipt.hash, blockNumber: receipt.blockNumber, version: "2.1.0",
    replaces: oldMarket, reason: "audit 2026-11-26 F1: token allowlist", deployedAt: ts };
  fs.writeFileSync(path.join(DEPLOYED, `deployment-gemba-marketplace-${ts.replace(/[:.]/g, "-")}.json`),
    JSON.stringify({ network: { name: network.name, chainId: Number(net.chainId) }, deployer: deployer.address,
      TokenMarketplace: entry, previous: c.TokenMarketplace }, null, 2) + "\n");
  latest.contracts.TokenMarketplace = { address, args, txHash: receipt.hash, blockNumber: receipt.blockNumber };
  latest.marketplaceRedeployedAt = ts;
  fs.writeFileSync(latestFile, JSON.stringify(latest, null, 2));
  for (const f of [path.join(DEPLOYED, "addresses.json"), FRONTEND_ADDR]) {
    const a = JSON.parse(fs.readFileSync(f, "utf8"));
    if (a.marketplace?.toLowerCase() !== oldMarket.toLowerCase()) throw new Error(`${f}: marketplace is not the old one`);
    a.marketplace = address;
    fs.writeFileSync(f, JSON.stringify(a, null, 2) + "\n");
  }
  console.log("💾 deployed/latest.json, deployed/addresses.json, src/contracts/addresses.json updated");

  if (network.name === "gemba") {
    await new Promise((r) => setTimeout(r, 20000));
    try {
      await run("verify:verify", { address, constructorArguments: args });
      console.log("✅ verified on GembaScan");
    } catch (e) {
      if (/already verified/i.test(e.message)) console.log("✓ already verified");
      else console.warn(`⚠ verification failed: ${e.message.split("\n")[0]}`);
    }
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
