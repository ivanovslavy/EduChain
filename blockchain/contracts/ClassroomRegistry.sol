// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {EnumerableSet} from "@openzeppelin/contracts/utils/structs/EnumerableSet.sol";

/// @dev The two read-only questions this contract asks the existing Whitelist. Nothing else.
interface IWhitelistRoles {
    function isAdmin(address account) external view returns (bool);
    function isBlacklisted(address user) external view returns (bool);
    function checkWhitelist(address user) external view returns (bool);
}

/**
 * @title ClassroomRegistry
 * @notice EduChain classrooms: a teacher groups learners' wallets into a numbered classroom, and the
 *         classroom gets its own ranking next to the global leaderboard.
 *
 * ──────────────────────────────────────────────────────────────────────────────────────────────────
 * WHAT THIS CONTRACT DOES — AND WHAT IT DELIBERATELY DOES NOT
 *
 * It stores only WHO is in WHICH classroom. It does not compute points: the ranking is read from the
 * existing TrackingContract with `getEntriesBatch(members)`, so a classroom ranking uses exactly the
 * same formula as the global leaderboard and none of the eight existing contracts had to change.
 *
 * A classroom is a NUMBER. It has no name, no subject, no school, no free text of any kind — so
 * nothing a teacher types can ever put personal data on a public, permanent blockchain. On-chain
 * there are only addresses, the managing teacher's address, a timestamp and an archived flag.
 *
 * The number is chosen BY THE CONTRACT: six digits (100000–999999), pseudo-random, never reused.
 * It is an identifier, not a secret — membership is public on-chain anyway and joining is done by
 * the teacher, never by knowing the number — so on-chain pseudo-randomness is sufficient here.
 *
 * ──────────────────────────────────────────────────────────────────────────────────────────────────
 * ROLES
 *
 *   owner    — the cold deployer key (two-step transfer, cannot be renounced). Moderates: may manage
 *              any classroom and hand a classroom over to another teacher.
 *   teacher  — any address that is an admin in the EduChain Whitelist AND is not blacklisted there
 *              (the same rule the Whitelist applies to its own admins, audit item A4). The role is
 *              read live on every call, so revoking a teacher in the Whitelist revokes it here too.
 *              A teacher manages only the classrooms they created or were handed.
 *   learner  — may be added only while currently whitelisted, and may always leave a classroom on
 *              their own.
 *
 * ──────────────────────────────────────────────────────────────────────────────────────────────────
 * SAFETY PROPERTIES
 *
 *   - No payable function, no receive/fallback: the contract never holds value.
 *   - The only external calls are VIEW calls to the immutable Whitelist address set at deployment.
 *     No state is written after an external call that could re-enter (views cannot), so there is no
 *     reentrancy surface.
 *   - Every loop is bounded: batches by MAX_BATCH, classroom size by MAX_MEMBERS, pages by MAX_PAGE.
 *   - Not upgradeable; no selfdestruct; no delegatecall.
 */
contract ClassroomRegistry is Ownable2Step {
    using EnumerableSet for EnumerableSet.AddressSet;
    using EnumerableSet for EnumerableSet.UintSet;

    // ─── Constants ────────────────────────────────────────────────────────────────────────────────

    /// @notice Human-readable contract version.
    string public constant VERSION = "1.0.0";

    /// @notice Largest number of addresses accepted by one add/remove call. Prevents gas-limit DoS.
    uint256 public constant MAX_BATCH = 100;

    /// @notice Largest classroom. Two TrackingContract batches (100 each) read a full classroom.
    uint256 public constant MAX_MEMBERS = 200;

    /// @notice Largest page returned by the paginated views.
    uint256 public constant MAX_PAGE = 200;

    /// @notice Classroom numbers are six digits: ID_MIN..ID_MIN+ID_SPAN-1 = 100000..999999.
    uint256 public constant ID_MIN = 100_000;
    uint256 public constant ID_SPAN = 900_000;

    /// @notice How many fresh draws createClassroom makes before giving up on a collision run.
    uint256 public constant MAX_DRAWS = 32;

    // ─── Types ────────────────────────────────────────────────────────────────────────────────────

    struct Classroom {
        address teacher;    // who manages it
        uint64 createdAt;   // block timestamp of creation
        bool archived;      // archived = read-only (no additions) until unarchived
    }

    struct ClassroomView {
        uint256 id;
        address teacher;
        uint64 createdAt;
        bool archived;
        uint256 memberCount;
    }

    // ─── Storage ──────────────────────────────────────────────────────────────────────────────────

    /// @notice The EduChain Whitelist this registry takes the teacher role and eligibility from.
    IWhitelistRoles public immutable whitelist;

    /// @notice Every classroom number ever issued (archived ones included). Numbers are never reused.
    EnumerableSet.UintSet private _allIds;

    /// @dev Mixed into every draw so two creations in the same block by the same teacher differ.
    uint256 private _nonce;

    mapping(uint256 => Classroom) private _classrooms;
    mapping(uint256 => EnumerableSet.AddressSet) private _members;
    mapping(address => EnumerableSet.UintSet) private _classroomsOfMember;
    mapping(address => EnumerableSet.UintSet) private _classroomsOfTeacher;

    // ─── Events ───────────────────────────────────────────────────────────────────────────────────

    event ClassroomCreated(uint256 indexed id, address indexed teacher);
    event ClassroomArchived(uint256 indexed id, address indexed actor);
    event ClassroomUnarchived(uint256 indexed id, address indexed actor);
    event ClassroomTransferred(uint256 indexed id, address indexed previousTeacher, address indexed newTeacher);
    event MemberAdded(uint256 indexed id, address indexed member, address indexed actor);
    event MemberRemoved(uint256 indexed id, address indexed member, address indexed actor);
    event MembersBatchAdded(uint256 indexed id, uint256 added, uint256 skipped, address indexed actor);
    event MembersBatchRemoved(uint256 indexed id, uint256 removed, address indexed actor);

    // ─── Errors ───────────────────────────────────────────────────────────────────────────────────

    error ZeroAddress();
    error NotTeacher(address account);
    error NotAuthorized(uint256 id, address account);
    error UnknownClassroom(uint256 id);
    error ClassroomIsArchived(uint256 id);
    error ClassroomNotArchived(uint256 id);
    error ClassroomFull(uint256 id, uint256 max);
    error EmptyBatch();
    error BatchTooLarge(uint256 size, uint256 max);
    error NotMember(uint256 id, address member);
    error SameTeacher();
    error RenounceDisabled();
    error NoFreeNumber();

    // ─── Construction ─────────────────────────────────────────────────────────────────────────────

    /**
     * @param whitelist_ the EduChain Whitelist (teacher role + learner eligibility)
     * @param initialOwner the cold key that moderates the registry
     */
    constructor(address whitelist_, address initialOwner) Ownable(initialOwner) {
        if (whitelist_ == address(0)) revert ZeroAddress();
        whitelist = IWhitelistRoles(whitelist_);
    }

    // ─── Modifiers ────────────────────────────────────────────────────────────────────────────────

    modifier exists(uint256 id) {
        if (!_allIds.contains(id)) revert UnknownClassroom(id);
        _;
    }

    modifier onlyManager(uint256 id) {
        if (!_canManage(id, msg.sender)) revert NotAuthorized(id, msg.sender);
        _;
    }

    // ═════════════════════════════════════════════════════════════════════════════════════════════
    //                                       TEACHER ACTIONS
    // ═════════════════════════════════════════════════════════════════════════════════════════════

    /**
     * @notice Create a new, empty classroom managed by the caller. The contract picks the number.
     * @return id the classroom number — six digits, pseudo-random, unique for ever
     */
    function createClassroom() external returns (uint256 id) {
        if (!isTeacher(msg.sender)) revert NotTeacher(msg.sender);
        id = _drawNumber();
        _allIds.add(id);
        _classrooms[id] = Classroom({teacher: msg.sender, createdAt: uint64(block.timestamp), archived: false});
        _classroomsOfTeacher[msg.sender].add(id);
        emit ClassroomCreated(id, msg.sender);
    }

    /**
     * @notice Add learners to a classroom.
     * @dev    Skips (does not revert on) the zero address, addresses that are not currently
     *         whitelisted, and addresses already in the classroom — the same convention as the
     *         Whitelist's own batch add. Reverts if the classroom would exceed MAX_MEMBERS.
     * @return added how many addresses were actually added
     */
    function addMembers(uint256 id, address[] calldata members)
        external
        exists(id)
        onlyManager(id)
        returns (uint256 added)
    {
        if (_classrooms[id].archived) revert ClassroomIsArchived(id);
        uint256 len = _checkBatch(members.length);

        EnumerableSet.AddressSet storage set = _members[id];
        for (uint256 i = 0; i < len; ++i) {
            address m = members[i];
            if (m == address(0) || set.contains(m) || !whitelist.checkWhitelist(m)) continue;
            if (set.length() >= MAX_MEMBERS) revert ClassroomFull(id, MAX_MEMBERS);
            set.add(m);
            _classroomsOfMember[m].add(id);
            ++added;
            emit MemberAdded(id, m, msg.sender);
        }
        emit MembersBatchAdded(id, added, len - added, msg.sender);
    }

    /**
     * @notice Remove learners from a classroom. Allowed on archived classrooms too.
     * @dev    Addresses that are not members are skipped.
     * @return removed how many addresses were actually removed
     */
    function removeMembers(uint256 id, address[] calldata members)
        external
        exists(id)
        onlyManager(id)
        returns (uint256 removed)
    {
        uint256 len = _checkBatch(members.length);
        for (uint256 i = 0; i < len; ++i) {
            if (_removeOne(id, members[i], msg.sender)) ++removed;
        }
        emit MembersBatchRemoved(id, removed, msg.sender);
    }

    /// @notice Archive a classroom: it stays readable, but nobody can be added until unarchived.
    function archiveClassroom(uint256 id) external exists(id) onlyManager(id) {
        if (_classrooms[id].archived) revert ClassroomIsArchived(id);
        _classrooms[id].archived = true;
        emit ClassroomArchived(id, msg.sender);
    }

    /// @notice Reopen an archived classroom.
    function unarchiveClassroom(uint256 id) external exists(id) onlyManager(id) {
        if (!_classrooms[id].archived) revert ClassroomNotArchived(id);
        _classrooms[id].archived = false;
        emit ClassroomUnarchived(id, msg.sender);
    }

    /**
     * @notice Hand a classroom over to another teacher (e.g. when a teacher leaves).
     * @dev    The managing teacher or the owner may do it; the recipient must be an active teacher.
     */
    function transferClassroom(uint256 id, address newTeacher) external exists(id) onlyManager(id) {
        if (newTeacher == address(0)) revert ZeroAddress();
        if (!isTeacher(newTeacher)) revert NotTeacher(newTeacher);
        address previous = _classrooms[id].teacher;
        if (newTeacher == previous) revert SameTeacher();

        _classrooms[id].teacher = newTeacher;
        _classroomsOfTeacher[previous].remove(id);
        _classroomsOfTeacher[newTeacher].add(id);
        emit ClassroomTransferred(id, previous, newTeacher);
    }

    // ═════════════════════════════════════════════════════════════════════════════════════════════
    //                                       LEARNER ACTIONS
    // ═════════════════════════════════════════════════════════════════════════════════════════════

    /// @notice A learner leaves a classroom on their own. Always allowed, archived or not.
    function leaveClassroom(uint256 id) external exists(id) {
        if (!_removeOne(id, msg.sender, msg.sender)) revert NotMember(id, msg.sender);
    }

    // ═════════════════════════════════════════════════════════════════════════════════════════════
    //                                        OWNERSHIP
    // ═════════════════════════════════════════════════════════════════════════════════════════════

    /// @notice Disabled: the owner is the moderator of last resort and must always exist.
    function renounceOwnership() public pure override {
        revert RenounceDisabled();
    }

    // ═════════════════════════════════════════════════════════════════════════════════════════════
    //                                          VIEWS
    // ═════════════════════════════════════════════════════════════════════════════════════════════

    /// @notice True iff `account` is an EduChain teacher: Whitelist admin and not blacklisted.
    function isTeacher(address account) public view returns (bool) {
        return whitelist.isAdmin(account) && !whitelist.isBlacklisted(account);
    }

    /// @notice True iff `account` may manage classroom `id` right now.
    function canManage(uint256 id, address account) external view returns (bool) {
        if (!_allIds.contains(id)) return false;
        return _canManage(id, account);
    }

    /// @notice Number of classrooms ever created (archived ones included).
    function classroomCount() external view returns (uint256) {
        return _allIds.length();
    }

    /// @notice True iff `id` is an issued classroom number.
    function classroomExists(uint256 id) external view returns (bool) {
        return _allIds.contains(id);
    }

    /// @notice A page of all classroom numbers, in creation order.
    function allClassrooms(uint256 start, uint256 limit)
        external
        view
        returns (ClassroomView[] memory page, uint256 total)
    {
        return _viewPage(_allIds, start, limit);
    }

    /// @notice One classroom's summary.
    function getClassroom(uint256 id) external view exists(id) returns (ClassroomView memory) {
        return _view(id);
    }

    /// @notice True iff `account` is in classroom `id`.
    function isMember(uint256 id, address account) external view returns (bool) {
        return _members[id].contains(account);
    }

    /// @notice Number of learners in classroom `id`.
    function memberCount(uint256 id) external view exists(id) returns (uint256) {
        return _members[id].length();
    }

    /**
     * @notice A page of classroom `id`'s members, in insertion order (removals may reorder).
     * @return page the addresses
     * @return total the classroom's size
     */
    function getMembers(uint256 id, uint256 start, uint256 limit)
        external
        view
        exists(id)
        returns (address[] memory page, uint256 total)
    {
        EnumerableSet.AddressSet storage set = _members[id];
        total = set.length();
        uint256 n = _pageLen(start, limit, total);
        page = new address[](n);
        for (uint256 i = 0; i < n; ++i) page[i] = set.at(start + i);
    }

    /// @notice A page of the classrooms `member` belongs to.
    function classroomsOf(address member, uint256 start, uint256 limit)
        external
        view
        returns (ClassroomView[] memory page, uint256 total)
    {
        return _viewPage(_classroomsOfMember[member], start, limit);
    }

    /// @notice A page of the classrooms `teacher` manages.
    function classroomsOfTeacher(address teacher, uint256 start, uint256 limit)
        external
        view
        returns (ClassroomView[] memory page, uint256 total)
    {
        return _viewPage(_classroomsOfTeacher[teacher], start, limit);
    }

    // ─── Internals ────────────────────────────────────────────────────────────────────────────────

    /**
     * @dev Six-digit pseudo-random number not used before. Each draw hashes prevrandao, the previous
     *      block hash, the caller, a contract-wide nonce and the attempt index, so every draw differs
     *      even within one block. On a collision it draws again; after MAX_DRAWS collisions in a row
     *      (only plausible when the space is nearly full) it reverts instead of looping unbounded.
     */
    function _drawNumber() internal returns (uint256) {
        uint256 nonce = ++_nonce;
        for (uint256 i = 0; i < MAX_DRAWS; ++i) {
            uint256 candidate = ID_MIN + (_entropy(nonce, i) % ID_SPAN);
            if (!_allIds.contains(candidate)) return candidate;
        }
        revert NoFreeNumber();
    }

    /// @dev The raw draw. Virtual ONLY so the test harness can force collisions; production uses this.
    function _entropy(uint256 nonce, uint256 attempt) internal view virtual returns (uint256) {
        return uint256(keccak256(abi.encode(block.prevrandao, blockhash(block.number - 1), msg.sender, nonce, attempt)));
    }

    function _canManage(uint256 id, address account) internal view returns (bool) {
        if (account == owner()) return true;
        return account == _classrooms[id].teacher && isTeacher(account);
    }

    function _removeOne(uint256 id, address m, address actor) internal returns (bool) {
        if (!_members[id].remove(m)) return false;
        _classroomsOfMember[m].remove(id);
        emit MemberRemoved(id, m, actor);
        return true;
    }

    function _checkBatch(uint256 len) internal pure returns (uint256) {
        if (len == 0) revert EmptyBatch();
        if (len > MAX_BATCH) revert BatchTooLarge(len, MAX_BATCH);
        return len;
    }

    function _pageLen(uint256 start, uint256 limit, uint256 total) internal pure returns (uint256) {
        if (limit > MAX_PAGE) revert BatchTooLarge(limit, MAX_PAGE);
        if (start >= total) return 0;
        uint256 rest = total - start;
        return limit < rest ? limit : rest;
    }

    function _view(uint256 id) internal view returns (ClassroomView memory v) {
        Classroom storage c = _classrooms[id];
        v = ClassroomView({
            id: id,
            teacher: c.teacher,
            createdAt: c.createdAt,
            archived: c.archived,
            memberCount: _members[id].length()
        });
    }

    function _viewPage(EnumerableSet.UintSet storage ids, uint256 start, uint256 limit)
        internal
        view
        returns (ClassroomView[] memory page, uint256 total)
    {
        total = ids.length();
        uint256 n = _pageLen(start, limit, total);
        page = new ClassroomView[](n);
        for (uint256 i = 0; i < n; ++i) page[i] = _view(ids.at(start + i));
    }
}
