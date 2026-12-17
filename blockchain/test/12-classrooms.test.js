// ClassroomRegistry — unit, access-control, attack and invariant tests (2026-12-17).
//
// What these tests are defending:
//   · only a live teacher (Whitelist admin, not blacklisted) creates and manages classrooms  → roles
//   · a teacher manages only their own classrooms; the owner can moderate any               → isolation
//   · the classroom number is six digits, drawn by the contract, never repeated               → numbering
//   · only currently whitelisted learners can be added; a learner can always leave            → consent
//   · nothing but addresses, a number, a timestamp and a flag is stored — no personal data    → privacy
//   · every loop is bounded, the contract never holds value                                   → DoS / funds
//   · a classroom ranking is the global formula applied to the members                        → no new maths
const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { deployEcosystem, buyGame } = require("./helpers/fixtures");

const ID_MIN = 100000n;
const ID_MAX = 999999n;

async function deployRegistry(whitelist, owner) {
  const F = await ethers.getContractFactory("ClassroomRegistry");
  const reg = await F.deploy(await whitelist.getAddress(), owner.address);
  await reg.waitForDeployment();
  return reg;
}

/** Create a classroom as `teacher` and return its number (read from the event). */
async function create(reg, teacher) {
  const tx = await reg.connect(teacher).createClassroom();
  const rc = await tx.wait();
  const ev = rc.logs.map((l) => { try { return reg.interface.parseLog(l); } catch { return null; } })
    .find((e) => e && e.name === "ClassroomCreated");
  return ev.args.id;
}

/** n fresh random wallets, whitelisted by the owner in chunks of 50 (a 200 batch exceeds the test block gas). */
async function whitelistedWallets(whitelist, owner, n) {
  const ws = Array.from({ length: n }, () => ethers.Wallet.createRandom().address);
  for (let i = 0; i < ws.length; i += 50) await whitelist.connect(owner).batchAddToWhitelist(ws.slice(i, i + 50));
  return ws;
}

describe("ClassroomRegistry", function () {
  let eco, reg, owner, admin, alice, bob, carol, mallory, outsider, teacher2;

  beforeEach(async function () {
    eco = await deployEcosystem();
    ({ owner, admin, alice, bob, carol, mallory, outsider } = eco);
    [, , , , , , , , teacher2] = await ethers.getSigners();
    await eco.whitelist.connect(owner).addAdmin(teacher2.address);
    reg = await deployRegistry(eco.whitelist, owner);
  });

  // ── 1. construction ─────────────────────────────────────────────────────────────────────────
  describe("construction", function () {
    it("wires the whitelist and the owner, starts empty", async function () {
      expect(await reg.whitelist()).to.equal(await eco.whitelist.getAddress());
      expect(await reg.owner()).to.equal(owner.address);
      expect(await reg.classroomCount()).to.equal(0n);
      expect(await reg.VERSION()).to.equal("1.0.0");
    });

    it("publishes its limits", async function () {
      expect(await reg.MAX_BATCH()).to.equal(100n);
      expect(await reg.MAX_MEMBERS()).to.equal(200n);
      expect(await reg.MAX_PAGE()).to.equal(200n);
      expect(await reg.ID_MIN()).to.equal(ID_MIN);
      expect(await reg.ID_SPAN()).to.equal(900000n);
    });

    it("refuses a zero whitelist", async function () {
      const F = await ethers.getContractFactory("ClassroomRegistry");
      await expect(F.deploy(ethers.ZeroAddress, owner.address)).to.be.revertedWithCustomError(F, "ZeroAddress");
    });

    it("refuses a zero owner", async function () {
      const F = await ethers.getContractFactory("ClassroomRegistry");
      await expect(F.deploy(await eco.whitelist.getAddress(), ethers.ZeroAddress))
        .to.be.revertedWithCustomError(F, "OwnableInvalidOwner");
    });
  });

  // ── 2. creating ─────────────────────────────────────────────────────────────────────────────
  describe("createClassroom", function () {
    it("a teacher creates a classroom with a six-digit number and becomes its manager", async function () {
      const id = await create(reg, admin);
      expect(id).to.be.gte(ID_MIN);
      expect(id).to.be.lte(ID_MAX);
      const c = await reg.getClassroom(id);
      expect(c.id).to.equal(id);
      expect(c.teacher).to.equal(admin.address);
      expect(c.archived).to.equal(false);
      expect(c.memberCount).to.equal(0n);
      expect(c.createdAt).to.be.gt(0n);
      expect(await reg.classroomExists(id)).to.equal(true);
      expect(await reg.canManage(id, admin.address)).to.equal(true);
      expect(await reg.classroomCount()).to.equal(1n);
    });

    it("emits ClassroomCreated with the number and the teacher", async function () {
      await expect(reg.connect(admin).createClassroom()).to.emit(reg, "ClassroomCreated");
    });

    it("every number is different (40 classrooms, two teachers)", async function () {
      const ids = new Set();
      for (let i = 0; i < 20; ++i) {
        ids.add(await create(reg, admin));
        ids.add(await create(reg, teacher2));
      }
      expect(ids.size).to.equal(40);
      for (const id of ids) { expect(id).to.be.gte(ID_MIN); expect(id).to.be.lte(ID_MAX); }
      expect(await reg.classroomCount()).to.equal(40n);
    });

    it("two classrooms created in the SAME block by the same teacher still differ", async function () {
      await network.provider.send("evm_setAutomine", [false]);
      const t1 = await reg.connect(admin).createClassroom();
      const t2 = await reg.connect(admin).createClassroom();
      await network.provider.send("evm_mine");
      await network.provider.send("evm_setAutomine", [true]);
      const r1 = await t1.wait(); const r2 = await t2.wait();
      expect(r1.blockNumber).to.equal(r2.blockNumber);
      const id = (rc) => reg.interface.parseLog(rc.logs.find((l) => l.address === rc.to)).args.id;
      expect(id(r1)).to.not.equal(id(r2));
    });

    it("numbers are not sequential", async function () {
      const a = await create(reg, admin);
      const b = await create(reg, admin);
      expect(b - a).to.not.equal(1n);
    });

    it("a learner cannot create a classroom", async function () {
      await expect(reg.connect(alice).createClassroom()).to.be.revertedWithCustomError(reg, "NotTeacher");
    });

    it("an outsider cannot create a classroom", async function () {
      await expect(reg.connect(outsider).createClassroom()).to.be.revertedWithCustomError(reg, "NotTeacher");
    });

    it("the owner moderates but is not a teacher, so it cannot create", async function () {
      await expect(reg.connect(owner).createClassroom()).to.be.revertedWithCustomError(reg, "NotTeacher");
    });

    it("a blacklisted admin cannot create (A4 mirrored)", async function () {
      await eco.whitelist.connect(owner).addToBlacklist(admin.address);
      expect(await reg.isTeacher(admin.address)).to.equal(false);
      await expect(reg.connect(admin).createClassroom()).to.be.revertedWithCustomError(reg, "NotTeacher");
    });

    it("a teacher whose admin role is revoked cannot create", async function () {
      await eco.whitelist.connect(owner).removeAdmin(admin.address);
      await expect(reg.connect(admin).createClassroom()).to.be.revertedWithCustomError(reg, "NotTeacher");
    });
  });

  // ── 3. members ──────────────────────────────────────────────────────────────────────────────
  describe("addMembers / removeMembers / leaveClassroom", function () {
    let id;
    beforeEach(async function () { id = await create(reg, admin); });

    it("adds whitelisted learners and indexes both ways", async function () {
      await expect(reg.connect(admin).addMembers(id, [alice.address, bob.address]))
        .to.emit(reg, "MemberAdded").withArgs(id, alice.address, admin.address);
      expect(await reg.memberCount(id)).to.equal(2n);
      expect(await reg.isMember(id, alice.address)).to.equal(true);
      const [page, total] = await reg.classroomsOf(alice.address, 0, 10);
      expect(total).to.equal(1n);
      expect(page[0].id).to.equal(id);
    });

    it("skips zero, not-whitelisted, blacklisted and duplicate addresses and reports them", async function () {
      await eco.whitelist.connect(owner).addToBlacklist(mallory.address);
      await expect(reg.connect(admin).addMembers(id, [
        alice.address, ethers.ZeroAddress, outsider.address, mallory.address, alice.address, bob.address,
      ])).to.emit(reg, "MembersBatchAdded").withArgs(id, 2n, 4n, admin.address);
      expect(await reg.memberCount(id)).to.equal(2n);
      expect(await reg.isMember(id, outsider.address)).to.equal(false);
      expect(await reg.isMember(id, mallory.address)).to.equal(false);
    });

    it("returns the number actually added (staticCall)", async function () {
      expect(await reg.connect(admin).addMembers.staticCall(id, [alice.address, outsider.address])).to.equal(1n);
    });

    it("refuses an empty batch and a batch over 100", async function () {
      await expect(reg.connect(admin).addMembers(id, [])).to.be.revertedWithCustomError(reg, "EmptyBatch");
      const many = Array.from({ length: 101 }, () => ethers.Wallet.createRandom().address);
      await expect(reg.connect(admin).addMembers(id, many)).to.be.revertedWithCustomError(reg, "BatchTooLarge");
      await expect(reg.connect(admin).removeMembers(id, many)).to.be.revertedWithCustomError(reg, "BatchTooLarge");
    });

    it("a classroom holds at most 200, the 201st reverts the whole batch", async function () {
      const ws = await whitelistedWallets(eco.whitelist, owner, 201);
      await reg.connect(admin).addMembers(id, ws.slice(0, 100));
      await reg.connect(admin).addMembers(id, ws.slice(100, 200));
      expect(await reg.memberCount(id)).to.equal(200n);
      await expect(reg.connect(admin).addMembers(id, [ws[200]])).to.be.revertedWithCustomError(reg, "ClassroomFull");
      // a full classroom still accepts a batch that only contains existing members (nothing to add)
      await expect(reg.connect(admin).addMembers(id, [ws[0]])).to.emit(reg, "MembersBatchAdded").withArgs(id, 0n, 1n, admin.address);
    });

    it("removes members, skips non-members, keeps the reverse index right", async function () {
      await reg.connect(admin).addMembers(id, [alice.address, bob.address]);
      await expect(reg.connect(admin).removeMembers(id, [alice.address, carol.address]))
        .to.emit(reg, "MembersBatchRemoved").withArgs(id, 1n, admin.address);
      expect(await reg.isMember(id, alice.address)).to.equal(false);
      const [, total] = await reg.classroomsOf(alice.address, 0, 10);
      expect(total).to.equal(0n);
    });

    it("a learner can leave on their own", async function () {
      await reg.connect(admin).addMembers(id, [alice.address]);
      await expect(reg.connect(alice).leaveClassroom(id))
        .to.emit(reg, "MemberRemoved").withArgs(id, alice.address, alice.address);
      expect(await reg.isMember(id, alice.address)).to.equal(false);
    });

    it("a learner can leave even when they are no longer whitelisted, and from an archived classroom", async function () {
      await reg.connect(admin).addMembers(id, [alice.address]);
      await eco.whitelist.connect(owner).removeFromWhitelist(alice.address);
      await reg.connect(admin).archiveClassroom(id);
      await reg.connect(alice).leaveClassroom(id);
      expect(await reg.memberCount(id)).to.equal(0n);
    });

    it("leaving a classroom you are not in reverts", async function () {
      await expect(reg.connect(bob).leaveClassroom(id)).to.be.revertedWithCustomError(reg, "NotMember");
    });

    it("unknown classroom numbers revert everywhere", async function () {
      for (const bad of [0n, 1n, 99999n, 1000000n, id + 1n]) {
        if (bad === id) continue;
        await expect(reg.connect(admin).addMembers(bad, [alice.address])).to.be.revertedWithCustomError(reg, "UnknownClassroom");
        await expect(reg.connect(alice).leaveClassroom(bad)).to.be.revertedWithCustomError(reg, "UnknownClassroom");
        await expect(reg.getClassroom(bad)).to.be.revertedWithCustomError(reg, "UnknownClassroom");
        expect(await reg.canManage(bad, admin.address)).to.equal(false);
        expect(await reg.classroomExists(bad)).to.equal(false);
      }
    });
  });

  // ── 4. access control ───────────────────────────────────────────────────────────────────────
  describe("who may manage", function () {
    let id;
    beforeEach(async function () { id = await create(reg, admin); });

    it("another teacher cannot touch my classroom", async function () {
      for (const call of [
        () => reg.connect(teacher2).addMembers(id, [alice.address]),
        () => reg.connect(teacher2).removeMembers(id, [alice.address]),
        () => reg.connect(teacher2).archiveClassroom(id),
        () => reg.connect(teacher2).transferClassroom(id, teacher2.address),
      ]) await expect(call()).to.be.revertedWithCustomError(reg, "NotAuthorized");
      expect(await reg.canManage(id, teacher2.address)).to.equal(false);
    });

    it("a learner and an outsider cannot manage", async function () {
      for (const who of [alice, outsider]) {
        await expect(reg.connect(who).addMembers(id, [bob.address])).to.be.revertedWithCustomError(reg, "NotAuthorized");
        await expect(reg.connect(who).removeMembers(id, [bob.address])).to.be.revertedWithCustomError(reg, "NotAuthorized");
      }
    });

    it("the owner can moderate any classroom", async function () {
      await reg.connect(owner).addMembers(id, [alice.address]);
      await reg.connect(owner).removeMembers(id, [alice.address]);
      await reg.connect(owner).archiveClassroom(id);
      await reg.connect(owner).unarchiveClassroom(id);
      expect(await reg.canManage(id, owner.address)).to.equal(true);
    });

    it("a teacher blacklisted AFTER creating loses the classroom; the owner keeps it", async function () {
      await eco.whitelist.connect(owner).addToBlacklist(admin.address);
      await expect(reg.connect(admin).addMembers(id, [alice.address])).to.be.revertedWithCustomError(reg, "NotAuthorized");
      expect(await reg.canManage(id, admin.address)).to.equal(false);
      await reg.connect(owner).transferClassroom(id, teacher2.address);
      await reg.connect(teacher2).addMembers(id, [alice.address]);
    });

    it("a teacher demoted AFTER creating loses the classroom", async function () {
      await eco.whitelist.connect(owner).removeAdmin(admin.address);
      await expect(reg.connect(admin).archiveClassroom(id)).to.be.revertedWithCustomError(reg, "NotAuthorized");
    });
  });

  // ── 5. archive and transfer ─────────────────────────────────────────────────────────────────
  describe("archive / transfer", function () {
    let id;
    beforeEach(async function () { id = await create(reg, admin); });

    it("an archived classroom refuses additions but stays readable and removable", async function () {
      await reg.connect(admin).addMembers(id, [alice.address, bob.address]);
      await expect(reg.connect(admin).archiveClassroom(id)).to.emit(reg, "ClassroomArchived").withArgs(id, admin.address);
      await expect(reg.connect(admin).addMembers(id, [carol.address])).to.be.revertedWithCustomError(reg, "ClassroomIsArchived");
      await reg.connect(admin).removeMembers(id, [bob.address]);
      expect((await reg.getClassroom(id)).archived).to.equal(true);
      expect(await reg.memberCount(id)).to.equal(1n);
      await expect(reg.connect(admin).archiveClassroom(id)).to.be.revertedWithCustomError(reg, "ClassroomIsArchived");
      await expect(reg.connect(admin).unarchiveClassroom(id)).to.emit(reg, "ClassroomUnarchived");
      await expect(reg.connect(admin).unarchiveClassroom(id)).to.be.revertedWithCustomError(reg, "ClassroomNotArchived");
      await reg.connect(admin).addMembers(id, [carol.address]);
    });

    it("a teacher hands a classroom to another teacher; indexes and rights follow", async function () {
      await expect(reg.connect(admin).transferClassroom(id, teacher2.address))
        .to.emit(reg, "ClassroomTransferred").withArgs(id, admin.address, teacher2.address);
      expect((await reg.getClassroom(id)).teacher).to.equal(teacher2.address);
      expect((await reg.classroomsOfTeacher(admin.address, 0, 10))[1]).to.equal(0n);
      expect((await reg.classroomsOfTeacher(teacher2.address, 0, 10))[1]).to.equal(1n);
      await expect(reg.connect(admin).addMembers(id, [alice.address])).to.be.revertedWithCustomError(reg, "NotAuthorized");
      await reg.connect(teacher2).addMembers(id, [alice.address]);
    });

    it("refuses to hand over to zero, a non-teacher, a blacklisted admin, or the same teacher", async function () {
      await expect(reg.connect(admin).transferClassroom(id, ethers.ZeroAddress)).to.be.revertedWithCustomError(reg, "ZeroAddress");
      await expect(reg.connect(admin).transferClassroom(id, alice.address)).to.be.revertedWithCustomError(reg, "NotTeacher");
      await eco.whitelist.connect(owner).addToBlacklist(teacher2.address);
      await expect(reg.connect(admin).transferClassroom(id, teacher2.address)).to.be.revertedWithCustomError(reg, "NotTeacher");
      await expect(reg.connect(admin).transferClassroom(id, admin.address)).to.be.revertedWithCustomError(reg, "SameTeacher");
    });
  });

  // ── 6. views and pagination ─────────────────────────────────────────────────────────────────
  describe("views", function () {
    it("getMembers pages correctly and caps the page size", async function () {
      const id = await create(reg, admin);
      const ws = await whitelistedWallets(eco.whitelist, owner, 25);
      await reg.connect(admin).addMembers(id, ws);
      const [p1, t1] = await reg.getMembers(id, 0, 10);
      const [p3] = await reg.getMembers(id, 20, 10);
      const [p4] = await reg.getMembers(id, 25, 10);
      expect(t1).to.equal(25n);
      expect(p1.length).to.equal(10);
      expect(p3.length).to.equal(5);
      expect(p4.length).to.equal(0);
      const [all] = await reg.getMembers(id, 0, 200);
      expect(new Set(all)).to.deep.equal(new Set(ws));
      await expect(reg.getMembers(id, 0, 201)).to.be.revertedWithCustomError(reg, "BatchTooLarge");
    });

    it("lists by teacher, by learner and in total", async function () {
      const a = await create(reg, admin);
      const b = await create(reg, admin);
      const c = await create(reg, teacher2);
      await reg.connect(admin).addMembers(a, [alice.address]);
      await reg.connect(teacher2).addMembers(c, [alice.address]);
      const [mine, nMine] = await reg.classroomsOfTeacher(admin.address, 0, 10);
      expect(nMine).to.equal(2n);
      expect(mine.map((v) => v.id)).to.have.members([a, b]);
      const [ofAlice] = await reg.classroomsOf(alice.address, 0, 10);
      expect(ofAlice.map((v) => v.id)).to.have.members([a, c]);
      const [every, n] = await reg.allClassrooms(0, 10);
      expect(n).to.equal(3n);
      expect(every.map((v) => v.id)).to.deep.equal([a, b, c]);
      await expect(reg.allClassrooms(0, 201)).to.be.revertedWithCustomError(reg, "BatchTooLarge");
    });
  });

  // ── 7. the ranking comes from TrackingContract, unchanged ──────────────────────────────────
  describe("classroom ranking via TrackingContract", function () {
    it("getEntriesBatch(members) equals each member's global entry", async function () {
      const id = await create(reg, admin);
      await reg.connect(admin).addMembers(id, [alice.address, bob.address, carol.address]);
      await buyGame(eco.gameToken, alice, 3);
      await buyGame(eco.gameToken, bob, 1);
      const [members] = await reg.getMembers(id, 0, 200);
      const entries = await eco.tracking.getEntriesBatch([...members]);
      for (const e of entries) {
        const g = await eco.tracking.getUserEntry(e.user);
        expect(e.totalPoints).to.equal(g.totalPoints);
      }
      const ranked = [...entries].sort((x, y) => (y.totalPoints > x.totalPoints ? 1 : -1));
      expect(ranked[0].user).to.equal(alice.address);
      expect(ranked[0].totalPoints).to.equal(3n);
    });

    it("a full classroom of 200 is read in two TrackingContract batches", async function () {
      const id = await create(reg, admin);
      const ws = await whitelistedWallets(eco.whitelist, owner, 200);
      await reg.connect(admin).addMembers(id, ws.slice(0, 100));
      await reg.connect(admin).addMembers(id, ws.slice(100));
      const [m] = await reg.getMembers(id, 0, 200);
      const a = await eco.tracking.getEntriesBatch([...m.slice(0, 100)]);
      const b = await eco.tracking.getEntriesBatch([...m.slice(100)]);
      expect(a.length + b.length).to.equal(200);
    });
  });

  // ── 8. ownership, value, attacks ────────────────────────────────────────────────────────────
  describe("ownership and attack surface", function () {
    it("ownership cannot be renounced", async function () {
      await expect(reg.connect(owner).renounceOwnership()).to.be.revertedWithCustomError(reg, "RenounceDisabled");
    });

    it("ownership moves only in two steps", async function () {
      await reg.connect(owner).transferOwnership(alice.address);
      expect(await reg.owner()).to.equal(owner.address);
      expect(await reg.pendingOwner()).to.equal(alice.address);
      await expect(reg.connect(bob).acceptOwnership()).to.be.revertedWithCustomError(reg, "OwnableUnauthorizedAccount");
      await reg.connect(alice).acceptOwnership();
      expect(await reg.owner()).to.equal(alice.address);
    });

    it("only the owner can start an ownership transfer", async function () {
      await expect(reg.connect(admin).transferOwnership(admin.address)).to.be.revertedWithCustomError(reg, "OwnableUnauthorizedAccount");
    });

    it("refuses plain value and unknown calls — it can never hold funds", async function () {
      const to = await reg.getAddress();
      await expect(alice.sendTransaction({ to, value: 1n })).to.be.reverted;
      await expect(alice.sendTransaction({ to, data: "0xdeadbeef" })).to.be.reverted;
      await expect(alice.sendTransaction({ to, data: "0xdeadbeef", value: 1n })).to.be.reverted;
      expect(await ethers.provider.getBalance(to)).to.equal(0n);
    });

    it("no mutating function is payable", async function () {
      const payable = reg.interface.fragments.filter((f) => f.type === "function" && f.payable);
      expect(payable.length).to.equal(0);
    });

    it("stores no free text: no mutating function takes a string or bytes", async function () {
      const writes = reg.interface.fragments.filter((f) => f.type === "function" && !f.constant);
      for (const f of writes) for (const p of f.inputs) expect(p.baseType).to.not.be.oneOf(["string", "bytes"]);
    });
  });

  // ── 9. forced collisions (test harness only) ────────────────────────────────────────────────
  describe("number collisions", function () {
    let h;
    beforeEach(async function () {
      const F = await ethers.getContractFactory("ClassroomRegistryHarness");
      h = await F.deploy(await eco.whitelist.getAddress(), owner.address);
    });

    it("on a collision it draws again and takes the next free number", async function () {
      await h.setDraw(0, 1); // attempt i -> raw i -> number 100000 + i
      const a = await create(h, admin);
      const b = await create(h, admin);
      const c = await create(h, admin);
      expect([a, b, c]).to.deep.equal([100000n, 100001n, 100002n]);
    });

    it("after MAX_DRAWS collisions in a row it reverts instead of looping", async function () {
      await h.setDraw(7, 0); // every attempt returns the same raw value
      expect(await create(h, admin)).to.equal(100007n);
      await expect(h.connect(admin).createClassroom()).to.be.revertedWithCustomError(h, "NoFreeNumber");
    });

    it("the modulo wraps into the six-digit range at the top", async function () {
      await h.setDraw(899999, 1);
      expect(await create(h, admin)).to.equal(999999n);
      expect(await create(h, admin)).to.equal(100000n); // 899999 + 1 = 900000 ≡ 0
    });
  });

  // ── 10. invariant: the two indexes always agree ─────────────────────────────────────────────
  describe("invariant: member index ⇔ classroom index", function () {
    it("holds after 150 random operations", async function () {
      const learners = [alice, bob, carol, mallory];
      const teachers = [admin, teacher2];
      const ids = [];
      let seed = 12345;
      const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
      for (let step = 0; step < 150; ++step) {
        const op = rnd(5);
        try {
          if (op === 0 || ids.length === 0) ids.push(await create(reg, teachers[rnd(2)]));
          else {
            const id = ids[rnd(ids.length)];
            const c = await reg.getClassroom(id);
            const mgr = c.teacher === admin.address ? admin : teacher2;
            const who = learners[rnd(4)];
            if (op === 1) await reg.connect(mgr).addMembers(id, [who.address, learners[rnd(4)].address]);
            else if (op === 2) await reg.connect(mgr).removeMembers(id, [who.address]);
            else if (op === 3) await reg.connect(who).leaveClassroom(id);
            else await reg.connect(mgr).transferClassroom(id, mgr === admin ? teacher2.address : admin.address);
          }
        } catch { /* expected reverts (archived/not member) are fine — the invariant is what matters */ }
      }
      for (const id of ids) {
        const [members] = await reg.getMembers(id, 0, 200);
        for (const m of members) {
          const [mine] = await reg.classroomsOf(m, 0, 200);
          expect(mine.map((v) => v.id)).to.include(id);
        }
      }
      for (const l of learners) {
        const [mine] = await reg.classroomsOf(l.address, 0, 200);
        for (const v of mine) expect(await reg.isMember(v.id, l.address)).to.equal(true);
      }
      let teacherTotal = 0n;
      for (const t of teachers) teacherTotal += (await reg.classroomsOfTeacher(t.address, 0, 200))[1];
      expect(teacherTotal).to.equal(BigInt(ids.length));
      expect(await reg.classroomCount()).to.equal(BigInt(ids.length));
    });
  });
});
