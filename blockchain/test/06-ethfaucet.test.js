const { expect } = require("chai");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const { ethers } = require("hardhat");
const { deployEcosystem } = require("./helpers/fixtures");

describe("ETHFaucet", () => {
  it("v3: relayer sends claimAmount to a whitelisted user (user pays NO gas); cooldown blocks 2nd; resets after", async () => {
    const { faucet, alice, relayer } = await loadFixture(deployEcosystem);
    const amt = await faucet.claimAmount();
    const cd = await faucet.cooldown();
    const before = await ethers.provider.getBalance(alice.address);
    await faucet.connect(relayer).claimFor(alice.address);
    expect(await ethers.provider.getBalance(alice.address)).to.equal(before + amt); // exact: alice paid no gas
    await expect(faucet.connect(relayer).claimFor(alice.address)).to.be.revertedWithCustomError(faucet, "CooldownActive");
    await time.increase(Number(cd) + 1);
    await expect(faucet.connect(relayer).claimFor(alice.address)).to.not.be.reverted;
  });

  it("v3: a brand-new wallet with 0 ETH can be served", async () => {
    const { faucet, owner, whitelist, relayer } = await loadFixture(deployEcosystem);
    const fresh = ethers.Wallet.createRandom().address;
    await whitelist.connect(owner).addToWhitelist(fresh);
    expect(await ethers.provider.getBalance(fresh)).to.equal(0n);
    await faucet.connect(relayer).claimFor(fresh);
    expect(await ethers.provider.getBalance(fresh)).to.equal(await faucet.claimAmount());
  });

  it("v3: NO self-claim — anyone but a relayer (incl. whitelisted users and the owner) is rejected", async () => {
    const { faucet, alice, owner, outsider } = await loadFixture(deployEcosystem);
    for (const who of [alice, owner, outsider]) {
      await expect(faucet.connect(who).claimFor(alice.address)).to.be.revertedWithCustomError(faucet, "NotRelayer");
    }
    expect(faucet.interface.getFunction("claim()")).to.equal(null); // the old path is gone
  });

  it("v3: revoked relayer is rejected; only the owner manages relayers", async () => {
    const { faucet, owner, alice, relayer } = await loadFixture(deployEcosystem);
    await expect(faucet.connect(alice).setRelayer(alice.address, true)).to.be.revertedWithCustomError(faucet, "OwnableUnauthorizedAccount");
    await expect(faucet.connect(owner).setRelayer(ethers.ZeroAddress, true)).to.be.revertedWithCustomError(faucet, "ZeroAddress");
    await faucet.connect(owner).setRelayer(relayer.address, false);
    await expect(faucet.connect(relayer).claimFor(alice.address)).to.be.revertedWithCustomError(faucet, "NotRelayer");
  });

  it("non-whitelisted recipient cannot be served; zero address rejected", async () => {
    const { faucet, outsider, relayer } = await loadFixture(deployEcosystem);
    await expect(faucet.connect(relayer).claimFor(outsider.address)).to.be.revertedWithCustomError(faucet, "NotWhitelisted");
    await expect(faucet.connect(relayer).claimFor(ethers.ZeroAddress)).to.be.revertedWithCustomError(faucet, "ZeroAddress");
  });

  it("claim reverts when faucet is underfunded", async () => {
    const { faucet, owner, alice, relayer } = await loadFixture(deployEcosystem);
    await faucet.connect(owner).emergencyWithdrawAll();
    await expect(faucet.connect(relayer).claimFor(alice.address)).to.be.revertedWithCustomError(faucet, "InsufficientFaucetBalance");
  });

  it("v3: global daily cap — stops at the cap, reopens after 24h, owner-adjustable", async () => {
    const { faucet, owner, whitelist, relayer } = await loadFixture(deployEcosystem);
    await owner.sendTransaction({ to: await faucet.getAddress(), value: ethers.parseEther("10") });
    await faucet.connect(owner).setDailyCap(ethers.parseEther("0.1")); // = 2 claims
    const users = [];
    for (let i = 0; i < 3; i++) { const w = ethers.Wallet.createRandom().address; await whitelist.connect(owner).addToWhitelist(w); users.push(w); }
    await faucet.connect(relayer).claimFor(users[0]);
    await faucet.connect(relayer).claimFor(users[1]);
    expect(await faucet.remainingToday()).to.equal(0n);
    await expect(faucet.connect(relayer).claimFor(users[2])).to.be.revertedWithCustomError(faucet, "DailyCapReached");
    expect((await faucet.canUserClaim(users[2]))[1]).to.equal(4n);
    await time.increase(24 * 60 * 60);
    await expect(faucet.connect(relayer).claimFor(users[2])).to.not.be.reverted;
  });

  it("v3: cap bounds — cap >= claimAmount (constructor, setDailyCap, setClaimAmount); owner only", async () => {
    const { faucet, owner, alice, whitelist } = await loadFixture(deployEcosystem);
    await expect(faucet.connect(owner).setDailyCap(ethers.parseEther("0.01"))).to.be.revertedWithCustomError(faucet, "DailyCapTooLow");
    await expect(faucet.connect(alice).setDailyCap(ethers.parseEther("10"))).to.be.revertedWithCustomError(faucet, "OwnableUnauthorizedAccount");
    await faucet.connect(owner).setDailyCap(ethers.parseEther("0.5"));
    await expect(faucet.connect(owner).setClaimAmount(ethers.parseEther("0.6"))).to.be.revertedWithCustomError(faucet, "DailyCapTooLow");
    const F = await ethers.getContractFactory("ETHFaucet");
    await expect(F.deploy(await whitelist.getAddress(), owner.address, ethers.parseEther("0.05"), 86400, ethers.parseEther("0.01")))
      .to.be.revertedWithCustomError(faucet, "DailyCapTooLow");
  });

  it("v3: pause blocks claims (code 5), unpause restores; owner only", async () => {
    const { faucet, owner, alice, relayer } = await loadFixture(deployEcosystem);
    await expect(faucet.connect(alice).pause()).to.be.revertedWithCustomError(faucet, "OwnableUnauthorizedAccount");
    await faucet.connect(owner).pause();
    await expect(faucet.connect(relayer).claimFor(alice.address)).to.be.revertedWithCustomError(faucet, "EnforcedPause");
    expect((await faucet.canUserClaim(alice.address))[1]).to.equal(5n);
    expect((await faucet.getUserClaimStats(alice.address)).canClaimNow).to.equal(false);
    await faucet.connect(owner).unpause();
    await expect(faucet.connect(relayer).claimFor(alice.address)).to.not.be.reverted;
  });

  it("funding via fundFaucet + receive emits Funded", async () => {
    const { faucet, alice } = await loadFixture(deployEcosystem);
    await expect(faucet.connect(alice).fundFaucet({ value: ethers.parseEther("0.01") }))
      .to.emit(faucet, "Funded");
    await expect(alice.sendTransaction({ to: await faucet.getAddress(), value: ethers.parseEther("0.01") }))
      .to.emit(faucet, "Funded");
  });

  it("bounds: claimAmount <= 1 ETH, cooldown <= 7 days (constructor + setters)", async () => {
    const { faucet, owner } = await loadFixture(deployEcosystem);
    await expect(faucet.connect(owner).setClaimAmount(ethers.parseEther("1.01")))
      .to.be.revertedWithCustomError(faucet, "ClaimAmountTooHigh");
    await expect(faucet.connect(owner).setCooldown(7 * 24 * 60 * 60 + 1))
      .to.be.revertedWithCustomError(faucet, "CooldownOutOfRange");
    await expect(faucet.connect(owner).setClaimAmount(ethers.parseEther("1"))).to.not.be.reverted;
  });

  it("owner withdraw + emergencyWithdrawAll; non-owner blocked", async () => {
    const { faucet, owner, alice } = await loadFixture(deployEcosystem);
    await expect(faucet.connect(alice).withdraw(alice.address, 1))
      .to.be.revertedWithCustomError(faucet, "OwnableUnauthorizedAccount");
    await expect(faucet.connect(owner).withdraw(owner.address, ethers.parseEther("0.01")))
      .to.emit(faucet, "Withdrawn");
    await expect(faucet.connect(owner).emergencyWithdrawAll()).to.emit(faucet, "Withdrawn");
    await expect(faucet.connect(owner).emergencyWithdrawAll())
      .to.be.revertedWithCustomError(faucet, "NothingToWithdraw");
  });

  describe("A6 FIX — a mistyped ETH-bearing call now reverts (no silent swallow)", () => {
    it("a call with bad calldata + ETH reverts; a plain send still funds", async () => {
      const { faucet, alice } = await loadFixture(deployEcosystem);
      // bad calldata + value → no fallback → revert (funds stay with the sender)
      await expect(alice.sendTransaction({
        to: await faucet.getAddress(),
        data: "0xdeadbeef",
        value: ethers.parseEther("0.02"),
      })).to.be.reverted;
      // a plain ETH send (empty calldata) still hits receive() and funds the faucet
      await expect(alice.sendTransaction({ to: await faucet.getAddress(), value: ethers.parseEther("0.02") }))
        .to.emit(faucet, "Funded");
    });
  });

  it("renounceOwnership disabled", async () => {
    const { faucet, owner } = await loadFixture(deployEcosystem);
    await expect(faucet.connect(owner).renounceOwnership())
      .to.be.revertedWithCustomError(faucet, "OwnershipNotRenounceable");
  });
});
