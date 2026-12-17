// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {Whitelist} from "../contracts/Whitelist.sol";
import {ClassroomRegistry} from "../contracts/ClassroomRegistry.sol";

/// @notice Random create/add/remove/leave/archive/transfer/demote by teachers, learners and strangers.
contract ClassroomHandler is Test {
    Whitelist public wl;
    ClassroomRegistry public reg;
    address public owner;
    address[] public teachers;
    address[] public learners;
    uint256[] public ids;

    constructor(Whitelist wl_, ClassroomRegistry reg_, address owner_) {
        wl = wl_; reg = reg_; owner = owner_;
        for (uint160 i = 1; i <= 3; i++) teachers.push(address(0x3000 + i));
        for (uint160 i = 1; i <= 6; i++) learners.push(address(0x4000 + i));
    }

    function idsLength() external view returns (uint256) { return ids.length; }
    function learnersLength() external view returns (uint256) { return learners.length; }
    function teachersLength() external view returns (uint256) { return teachers.length; }

    function _id(uint256 s) internal view returns (uint256) { return ids[s % ids.length]; }

    function create(uint256 s) public {
        vm.prank(teachers[s % teachers.length]);
        try reg.createClassroom() returns (uint256 id) { ids.push(id); } catch {}
    }

    function add(uint256 s, uint256 who, uint256 caller) public {
        if (ids.length == 0) return;
        address[] memory a = new address[](2);
        a[0] = learners[who % learners.length];
        a[1] = learners[(who / 7) % learners.length];
        address c = caller % 4 == 3 ? learners[caller % learners.length] : teachers[caller % teachers.length];
        vm.prank(c);
        try reg.addMembers(_id(s), a) {} catch {}
    }

    function remove(uint256 s, uint256 who, uint256 caller) public {
        if (ids.length == 0) return;
        address[] memory a = new address[](1);
        a[0] = learners[who % learners.length];
        vm.prank(teachers[caller % teachers.length]);
        try reg.removeMembers(_id(s), a) {} catch {}
    }

    function leave(uint256 s, uint256 who) public {
        if (ids.length == 0) return;
        vm.prank(learners[who % learners.length]);
        try reg.leaveClassroom(_id(s)) {} catch {}
    }

    function archive(uint256 s, bool on) public {
        if (ids.length == 0) return;
        vm.prank(owner);
        if (on) { try reg.archiveClassroom(_id(s)) {} catch {} }
        else { try reg.unarchiveClassroom(_id(s)) {} catch {} }
    }

    function transfer(uint256 s, uint256 to) public {
        if (ids.length == 0) return;
        vm.prank(owner);
        try reg.transferClassroom(_id(s), teachers[to % teachers.length]) {} catch {}
    }

    function toggleWhitelist(uint256 who) public {
        address l = learners[who % learners.length];
        bool on = wl.isWhitelisted(l); // read BEFORE prank: a view call would consume the prank
        vm.prank(owner);
        if (on) wl.removeFromWhitelist(l); else wl.addToWhitelist(l);
    }
}

/**
 * Invariants:
 *   1. learner L is in classroom C  ⇔  C is in classroomsOf(L)            (the two indexes agree)
 *   2. every classroom appears in exactly one teacher's list, the one getClassroom names
 *   3. every number is six digits and numbers are unique
 *   4. no classroom ever exceeds MAX_MEMBERS; the contract never holds value
 */
contract InvariantClassroomRegistry is Test {
    Whitelist wl;
    ClassroomRegistry reg;
    ClassroomHandler h;
    address owner = address(0xA11CE);

    function setUp() public {
        wl = new Whitelist(owner);
        reg = new ClassroomRegistry(address(wl), owner);
        h = new ClassroomHandler(wl, reg, owner);
        vm.startPrank(owner);
        for (uint256 i = 0; i < h.teachersLength(); i++) wl.addAdmin(h.teachers(i));
        for (uint256 i = 0; i < h.learnersLength(); i++) wl.addToWhitelist(h.learners(i));
        vm.stopPrank();
        targetContract(address(h));
    }

    function invariant_indexesAgree() public view {
        for (uint256 i = 0; i < h.idsLength(); i++) {
            uint256 id = h.ids(i);
            for (uint256 j = 0; j < h.learnersLength(); j++) {
                address l = h.learners(j);
                bool inC = reg.isMember(id, l);
                (ClassroomRegistry.ClassroomView[] memory mine,) = reg.classroomsOf(l, 0, 200);
                bool listed;
                for (uint256 k = 0; k < mine.length; k++) if (mine[k].id == id) listed = true;
                assertEq(inC, listed);
            }
        }
    }

    function invariant_eachClassroomHasOneTeacherListing() public view {
        uint256 sum;
        for (uint256 t = 0; t < h.teachersLength(); t++) {
            (ClassroomRegistry.ClassroomView[] memory mine, uint256 total) = reg.classroomsOfTeacher(h.teachers(t), 0, 200);
            sum += total;
            for (uint256 k = 0; k < mine.length; k++) assertEq(mine[k].teacher, h.teachers(t));
        }
        assertEq(sum, reg.classroomCount());
        assertEq(reg.classroomCount(), h.idsLength());
    }

    function invariant_numbersSixDigitsUnique() public view {
        uint256 n = h.idsLength();
        for (uint256 i = 0; i < n; i++) {
            uint256 a = h.ids(i);
            assertGe(a, 100_000);
            assertLe(a, 999_999);
            for (uint256 j = i + 1; j < n; j++) assertTrue(a != h.ids(j));
        }
    }

    function invariant_boundedAndNoValue() public view {
        for (uint256 i = 0; i < h.idsLength(); i++) assertLe(reg.memberCount(h.ids(i)), reg.MAX_MEMBERS());
        assertEq(address(reg).balance, 0);
    }
}
