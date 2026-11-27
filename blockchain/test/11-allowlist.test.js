// F1 (independent audit 26.11.2026): the marketplace accepted ANY token contract, so a whitelisted
// student could list a worthless look-alike NFT/ERC-20 and get paid for it. v2.1 adds a per-type
// token allowlist (GameToken = ERC-20; GameNFTPredefined + GameNFTCustom = ERC-721).
const { expect } = require("chai");
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");
const { ethers } = require("hardhat");
const { deployEcosystem, buyGame, ERC20, ERC721 } = require("./helpers/fixtures");

async function mintPredefined(nft, user) {
  const price = await nft.mintPrice();
  await nft.connect(user).mint(user.address, 1, { value: price });
}

describe("TokenMarketplace v2.1 — token allowlist (F1)", () => {
  it("deploys with exactly our three tokens allowed, each for its own type", async () => {
    const { marketplace, gameToken, nftPredefined, nftCustom } = await loadFixture(deployEcosystem);
    expect(await marketplace.VERSION()).to.equal("2.1.0");
    expect(await marketplace.isAllowedERC20(await gameToken.getAddress())).to.equal(true);
    expect(await marketplace.isAllowedERC721(await nftPredefined.getAddress())).to.equal(true);
    expect(await marketplace.isAllowedERC721(await nftCustom.getAddress())).to.equal(true);
    // no cross-type entries
    expect(await marketplace.isAllowedERC721(await gameToken.getAddress())).to.equal(false);
    expect(await marketplace.isAllowedERC20(await nftPredefined.getAddress())).to.equal(false);
    expect(await marketplace.isAllowedToken(await nftCustom.getAddress(), ERC721)).to.equal(true);
    expect(await marketplace.isAllowedToken(await nftCustom.getAddress(), ERC20)).to.equal(false);
  });

  it("constructor emits AllowedTokenSet for every initial token", async () => {
    const { whitelist, gameToken, nftPredefined, nftCustom, owner } = await loadFixture(deployEcosystem);
    const F = await ethers.getContractFactory("TokenMarketplace");
    const m = await F.deploy(await whitelist.getAddress(), owner.address,
      [await gameToken.getAddress()], [await nftPredefined.getAddress(), await nftCustom.getAddress()]);
    const tx = m.deploymentTransaction();
    await expect(tx).to.emit(m, "AllowedTokenSet").withArgs(await gameToken.getAddress(), ERC20, true);
    await expect(tx).to.emit(m, "AllowedTokenSet").withArgs(await nftPredefined.getAddress(), ERC721, true);
    await expect(tx).to.emit(m, "AllowedTokenSet").withArgs(await nftCustom.getAddress(), ERC721, true);
  });

  it("constructor refuses a non-contract or a token given for both types", async () => {
    const { whitelist, gameToken, owner, alice } = await loadFixture(deployEcosystem);
    const F = await ethers.getContractFactory("TokenMarketplace");
    await expect(F.deploy(await whitelist.getAddress(), owner.address, [alice.address], []))
      .to.be.revertedWithCustomError(F, "NotAContract");
    const g = await gameToken.getAddress();
    await expect(F.deploy(await whitelist.getAddress(), owner.address, [g], [g]))
      .to.be.revertedWithCustomError(F, "TokenTypeConflict");
  });

  it("F1 PoC: a look-alike ERC-721 cannot be listed any more", async () => {
    const { marketplace, mallory } = await loadFixture(deployEcosystem);
    const fake = await (await ethers.getContractFactory("MockERC721")).deploy();
    await fake.mint(mallory.address); // token 0 — the same id as a real Custom NFT
    await fake.connect(mallory).approve(await marketplace.getAddress(), 0);
    await expect(marketplace.connect(mallory).createERC721Listing(await fake.getAddress(), 0, ethers.parseEther("1"), ethers.ZeroAddress))
      .to.be.revertedWithCustomError(marketplace, "TokenNotAllowed").withArgs(await fake.getAddress(), ERC721);
    expect(await marketplace.nextListingId()).to.equal(1n);
  });

  it("F1b PoC: a LYING ERC-721 (ownerOf lies, transferFrom no-op) is stopped before any call to it", async () => {
    const { marketplace, mallory } = await loadFixture(deployEcosystem);
    const mal = await (await ethers.getContractFactory("MaliciousERC721")).deploy();
    await mal.setFakeOwner(mallory.address);
    await expect(marketplace.connect(mallory).createERC721Listing(await mal.getAddress(), 0, 1, ethers.ZeroAddress))
      .to.be.revertedWithCustomError(marketplace, "TokenNotAllowed");
  });

  it("F1c PoC: a look-alike ERC-20 (shown as 'GAME' in the old UI) cannot be listed", async () => {
    const { marketplace, mallory } = await loadFixture(deployEcosystem);
    const fake = await (await ethers.getContractFactory("MockERC20")).deploy();
    await fake.mint(mallory.address, ethers.parseEther("1000"));
    await fake.connect(mallory).approve(await marketplace.getAddress(), ethers.parseEther("1000"));
    await expect(marketplace.connect(mallory).createERC20Listing(await fake.getAddress(), ethers.parseEther("1000"), 1, ethers.ZeroAddress))
      .to.be.revertedWithCustomError(marketplace, "TokenNotAllowed").withArgs(await fake.getAddress(), ERC20);
  });

  it("type confusion: GameToken as ERC-721 and an NFT collection as ERC-20 are both refused", async () => {
    const { marketplace, gameToken, nftPredefined, alice } = await loadFixture(deployEcosystem);
    await expect(marketplace.connect(alice).createERC721Listing(await gameToken.getAddress(), 0, 1, ethers.ZeroAddress))
      .to.be.revertedWithCustomError(marketplace, "TokenNotAllowed");
    await expect(marketplace.connect(alice).createERC20Listing(await nftPredefined.getAddress(), 1, 1, ethers.ZeroAddress))
      .to.be.revertedWithCustomError(marketplace, "TokenNotAllowed");
  });

  it("real flow: a real Predefined NFT lists, sells and pays the seller", async () => {
    const { marketplace, nftPredefined, alice, bob } = await loadFixture(deployEcosystem);
    await mintPredefined(nftPredefined, alice); // token 0
    const mAddr = await marketplace.getAddress();
    await nftPredefined.connect(alice).approve(mAddr, 0);
    const price = ethers.parseEther("0.5");
    await marketplace.connect(alice).createERC721Listing(await nftPredefined.getAddress(), 0, price, ethers.ZeroAddress);
    expect(await nftPredefined.ownerOf(0)).to.equal(mAddr);
    await expect(marketplace.connect(bob).purchaseListing(1, { value: price }))
      .to.changeEtherBalances([alice, bob], [price, -price]);
    expect(await nftPredefined.ownerOf(0)).to.equal(bob.address);
  });

  it("real flow: real GAME tokens list and sell", async () => {
    const { marketplace, gameToken, alice, bob } = await loadFixture(deployEcosystem);
    await buyGame(gameToken, alice, 2);
    const amount = ethers.parseEther("2");
    await gameToken.connect(alice).approve(await marketplace.getAddress(), amount);
    await marketplace.connect(alice).createERC20Listing(await gameToken.getAddress(), amount, ethers.parseEther("0.1"), ethers.ZeroAddress);
    await marketplace.connect(bob).purchaseListing(1, { value: ethers.parseEther("0.1") });
    expect(await gameToken.balanceOf(bob.address)).to.equal(amount);
  });

  it("only the owner manages the allowlist; bad entries are refused", async () => {
    const { marketplace, gameToken, nftCustom, owner, mallory, alice } = await loadFixture(deployEcosystem);
    const fake = await (await ethers.getContractFactory("MockERC721")).deploy();
    await expect(marketplace.connect(mallory).setAllowedToken(await fake.getAddress(), ERC721, true))
      .to.be.revertedWithCustomError(marketplace, "OwnableUnauthorizedAccount");
    await expect(marketplace.connect(owner).setAllowedToken(ethers.ZeroAddress, ERC721, true))
      .to.be.revertedWithCustomError(marketplace, "ZeroAddress");
    await expect(marketplace.connect(owner).setAllowedToken(alice.address, ERC721, true))
      .to.be.revertedWithCustomError(marketplace, "NotAContract");
    await expect(marketplace.connect(owner).setAllowedToken(await gameToken.getAddress(), ERC721, true))
      .to.be.revertedWithCustomError(marketplace, "TokenTypeConflict");
    await expect(marketplace.connect(owner).setAllowedToken(await nftCustom.getAddress(), ERC20, true))
      .to.be.revertedWithCustomError(marketplace, "TokenTypeConflict");
    await expect(marketplace.connect(owner).setAllowedToken(await fake.getAddress(), ERC721, true))
      .to.emit(marketplace, "AllowedTokenSet").withArgs(await fake.getAddress(), ERC721, true);
    expect(await marketplace.isAllowedERC721(await fake.getAddress())).to.equal(true);
  });

  it("disallowing a token stops new listings and purchases; the seller can still cancel and gets it back", async () => {
    const { marketplace, nftPredefined, owner, alice, bob } = await loadFixture(deployEcosystem);
    const nAddr = await nftPredefined.getAddress();
    const mAddr = await marketplace.getAddress();
    await mintPredefined(nftPredefined, alice); // 0
    await mintPredefined(nftPredefined, alice); // 1
    await nftPredefined.connect(alice).setApprovalForAll(mAddr, true);
    await marketplace.connect(alice).createERC721Listing(nAddr, 0, 1000, ethers.ZeroAddress); // #1
    await marketplace.connect(alice).createERC721Listing(nAddr, 1, 1000, ethers.ZeroAddress); // #2

    await expect(marketplace.connect(owner).setAllowedToken(nAddr, ERC721, false))
      .to.emit(marketplace, "AllowedTokenSet").withArgs(nAddr, ERC721, false);
    await expect(marketplace.connect(bob).purchaseListing(1, { value: 1000 }))
      .to.be.revertedWithCustomError(marketplace, "TokenNotAllowed");
    await mintPredefined(nftPredefined, alice); // 2
    await expect(marketplace.connect(alice).createERC721Listing(nAddr, 2, 1000, ethers.ZeroAddress))
      .to.be.revertedWithCustomError(marketplace, "TokenNotAllowed");

    await marketplace.connect(alice).cancelListing(1);            // seller recovers the asset
    expect(await nftPredefined.ownerOf(0)).to.equal(alice.address);
    await marketplace.connect(owner).emergencyCancelListing(2);   // owner can also return it
    expect(await nftPredefined.ownerOf(1)).to.equal(alice.address);

    await marketplace.connect(owner).setAllowedToken(nAddr, ERC721, true); // re-allow → trading resumes
    await marketplace.connect(alice).createERC721Listing(nAddr, 2, 1000, ethers.ZeroAddress);
    await marketplace.connect(bob).purchaseListing(3, { value: 1000 });
    expect(await nftPredefined.ownerOf(2)).to.equal(bob.address);
  });
});
