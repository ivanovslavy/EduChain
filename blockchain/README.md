# EduChain — Smart Contracts

Hardhat project holding the nine Solidity contracts that power the [EduChain](https://educhain.gembait.com) platform. All contracts are deployed on the GembaBlockchain testnet (chain ID 821207).

Part of [EduChain](../README.md) — an open-source public good for Ethereum education. For the platform overview, curriculum, and funding context, see the [root README](../README.md).

## Requirements

- Node.js 20+
- npm 10+
- A wallet holding a small amount of testnet GMB (for deployment / testing)
- No RPC or explorer API key is required: the public GembaBlockchain RPC and GembaScan (Blockscout) are used by default

## Setup

```bash
cd blockchain
npm install
cp .env.example .env
# edit .env and fill in the keys you need
```

### Environment variables

| Variable | Purpose |
|---|---|
| `GEMBA_RPC_URL` | GembaBlockchain RPC endpoint (optional — a public one is used by default) |
| `USER1_PRIVATE_KEY` … `USER5_PRIVATE_KEY` | Signing keys; index 1 is the deployer |
| `ALCHEMY_API_KEY`, `INFURA_API_KEY`, `ETHERSCAN_API_KEY` | Legacy — only for the Ethereum networks kept in `hardhat.config.js` for reference |
| `REPORT_GAS` | Set to any non-empty value to enable gas reporting during tests |

If `GEMBA_RPC_URL` is not set, the public `https://rpc1.gembascan.io` endpoint is used.

## Common tasks

```bash
npm run compile              # compile all contracts
npm run test                 # 119 Hardhat tests (10 spec files); forge test adds 14 fuzz/invariant runs
npm run node                 # local hardhat node on :8545

# Deploy the full stack to GembaBlockchain
npx hardhat run scripts/deploy.js --network gemba

# Verify a deployed contract on GembaScan
npx hardhat verify --network gemba <ADDRESS> <constructor-args...>
```

Deployment output is written to `deployed/latest.json` and to a timestamped snapshot alongside it (e.g. `deployment-gemba-YYYY-MM-DD-HH-MM-SS.json`). Compiled ABIs are emitted into `abi/`.

## Contracts

| File | Description |
|---|---|
| `Whitelist.sol` | Central access-control registry. Other contracts consult it before executing privileged actions. |
| `GameToken.sol` | ERC-20 utility token (`GAME`). Priced at 0.01 GMB, with per-address purchase limits and on-chain sale stats. |
| `GameNFTPredefined.sol` | ERC-721A collection with fixed metadata and an owner-adjustable supply cap, deployed at **10 000** items to match the Kotkata metadata collection (`0.json`..`9999.json`); price 0.01 GMB. |
| `GameNFTCustom.sol` | ERC-721A collection where users supply their own metadata URI. Mintable with GMB (0.03 GMB) or GAME tokens (1 GAME). |
| `TokenMarketplace.sol` | Non-custodial P2P marketplace for GAME and both NFT collections. Fixed-price listings with `ReentrancyGuard` + `SafeERC20`. |
| `TrackingContract.sol` | Aggregates per-address activity (buys, mints, trades) and exposes leaderboard queries. |
| `ETHFaucet.sol` | Drip faucet — sends 0.05 testnet GMB per claim, with a 24-hour cooldown per address. |
| `CertificateRegistry.sol` | Course certificates: a soulbound ERC-721 plus a public registry. Transfers and approvals revert. Only a hash of the certificate is stored on-chain — no personal data. Two separated keys: a hot `issuer` that may only `issue()`, and a cold `owner` that may revoke. |
| `ClassroomRegistry.sol` | Classrooms: an educator (Whitelist admin, not blacklisted) creates one and the contract draws a six-digit number that is never reused; learners (only whitelisted) are added in batches of up to 100, at most 200 per classroom, and can always leave. Stores only addresses — no names, no free text, no value. Points are not computed here: the ranking reads `TrackingContract.getEntriesBatch`. `Ownable2Step`, renounce disabled. |

All contracts compile with:

```
solc 0.8.28
optimizer: enabled (200 runs)
evmVersion: cancun
```

## Deployed on GembaBlockchain

See [`../README.md`](../README.md#smart-contract-addresses) for the address table (read from `src/contracts/addresses.json`, so it cannot drift from what the app loads), or inspect `deployed/latest.json` for the full deployment record (including constructor arguments, tx hashes, and block numbers).

## Architecture notes

- **Access control.** `Whitelist` is deployed first; every subsequent contract is constructed with its address and consults it for gated operations.
- **Re-entrancy safety.** All contracts that move native coin or ERC-20 value inherit `ReentrancyGuard` and use `SafeERC20` for token transfers.
- **Gas-efficient mints.** Both NFT contracts extend ERC-721A (Chiru Labs) to keep batch-mint gas costs low.
- **No admin back-doors on user funds.** Owner privileges are limited to pausing, price updates, and whitelist management. Listings and balances cannot be moved by the owner.

## License

MIT — see [`../LICENSE`](../LICENSE).
