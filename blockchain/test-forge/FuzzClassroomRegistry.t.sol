// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import "forge-std/Test.sol";
import {Whitelist} from "../contracts/Whitelist.sol";
import {ClassroomRegistry} from "../contracts/ClassroomRegistry.sol";

/**
 * Property fuzzing for ClassroomRegistry: random callers, random members, random classroom numbers.
 *
 * The properties, stated as sentences:
 *   1. nobody but a live teacher can create a classroom, whoever asks;
 *   2. every classroom number is six digits, whatever the block, caller and timestamp;
 *   3. nobody but the classroom's teacher or the owner can add or remove members;
 *   4. an address that is not currently whitelisted can never be added;
 *   5. an unknown classroom number is refused everywhere;
 *   6. a member can always leave, and leaving removes them from both indexes.
 */
contract FuzzClassroomRegistry is Test {
    Whitelist wl;
    ClassroomRegistry reg;
    address owner = address(0xA11CE);
    address teacher = address(0x7EAC4E2);
    address learner = address(0x1EA2);

    function setUp() public {
        wl = new Whitelist(owner);
        reg = new ClassroomRegistry(address(wl), owner);
        vm.startPrank(owner);
        wl.addAdmin(teacher);
        wl.addToWhitelist(learner);
        vm.stopPrank();
    }

    function _create() internal returns (uint256 id) {
        vm.prank(teacher);
        id = reg.createClassroom();
    }

    // 1 · only a live teacher creates
    function testFuzz_onlyTeacherCreates(address caller) public {
        vm.assume(caller != teacher);
        vm.prank(caller);
        vm.expectRevert(abi.encodeWithSelector(ClassroomRegistry.NotTeacher.selector, caller));
        reg.createClassroom();
        assertEq(reg.classroomCount(), 0);
    }

    // 2 · the number is always six digits
    function testFuzz_numberIsSixDigits(uint256 prevrandao, uint64 ts, uint32 blockNo, address t) public {
        vm.assume(t != address(0) && t != owner);
        vm.prank(owner);
        try wl.addAdmin(t) {} catch {}
        vm.prevrandao(bytes32(prevrandao));
        vm.warp(ts);
        vm.roll(uint256(blockNo) + 1);
        vm.prank(t);
        uint256 id = reg.createClassroom();
        assertGe(id, 100_000);
        assertLe(id, 999_999);
        assertTrue(reg.classroomExists(id));
    }

    // 3 · only the manager adds/removes
    function testFuzz_onlyManagerManages(address caller) public {
        vm.assume(caller != teacher && caller != owner);
        uint256 id = _create();
        address[] memory one = new address[](1);
        one[0] = learner;
        vm.startPrank(caller);
        vm.expectRevert(abi.encodeWithSelector(ClassroomRegistry.NotAuthorized.selector, id, caller));
        reg.addMembers(id, one);
        vm.expectRevert(abi.encodeWithSelector(ClassroomRegistry.NotAuthorized.selector, id, caller));
        reg.removeMembers(id, one);
        vm.stopPrank();
        assertEq(reg.memberCount(id), 0);
    }

    // 4 · not whitelisted → never a member
    function testFuzz_notWhitelistedNeverAdded(address who) public {
        vm.assume(!wl.checkWhitelist(who));
        uint256 id = _create();
        address[] memory one = new address[](1);
        one[0] = who;
        vm.prank(teacher);
        uint256 added = reg.addMembers(id, one);
        assertEq(added, 0);
        assertFalse(reg.isMember(id, who));
    }

    // 5 · unknown numbers refused
    function testFuzz_unknownNumberRefused(uint256 bad) public {
        uint256 id = _create();
        vm.assume(bad != id);
        assertFalse(reg.classroomExists(bad));
        assertFalse(reg.canManage(bad, owner));
        address[] memory one = new address[](1);
        one[0] = learner;
        vm.prank(teacher);
        vm.expectRevert(abi.encodeWithSelector(ClassroomRegistry.UnknownClassroom.selector, bad));
        reg.addMembers(bad, one);
        vm.prank(learner);
        vm.expectRevert(abi.encodeWithSelector(ClassroomRegistry.UnknownClassroom.selector, bad));
        reg.leaveClassroom(bad);
    }

    // 6 · leaving always works and cleans both indexes
    function testFuzz_memberCanAlwaysLeave(address m, bool archive, bool unwhitelist) public {
        vm.assume(m != address(0) && m != owner);
        vm.prank(owner);
        try wl.addToWhitelist(m) {} catch {}
        vm.assume(wl.checkWhitelist(m));
        uint256 id = _create();
        address[] memory one = new address[](1);
        one[0] = m;
        vm.prank(teacher);
        reg.addMembers(id, one);
        if (archive) { vm.prank(teacher); reg.archiveClassroom(id); }
        if (unwhitelist) { vm.prank(owner); wl.removeFromWhitelist(m); }
        vm.prank(m);
        reg.leaveClassroom(id);
        assertFalse(reg.isMember(id, m));
        (, uint256 total) = reg.classroomsOf(m, 0, 10);
        assertEq(total, 0);
    }
}
