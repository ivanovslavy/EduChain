// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";

interface IWhitelist {
    function checkWhitelist(address user) external view returns (bool);
}

/**
 * @title   ETHFaucet
 * @author  GEMBA IT — https://gembait.com
 * @notice  Rate-limited ETH dispenser for the EduChain ecosystem. Whitelisted
 *          users receive a fixed amount of ETH once per cooldown window. The
 *          faucet is funded by anyone (`fundFaucet` or direct send) and only
 *          the owner can withdraw.
 *
 *          v3 (2026-11-30): claims go ONLY through the EduChain backend relayer
 *          (`claimFor`). The student signs a free message, the backend checks it
 *          plus Cloudflare Turnstile, and the relayer sends the tx and PAYS THE GAS —
 *          so a brand-new wallet with 0 GMB can get its first GMB. The contract still
 *          enforces whitelist + per-user cooldown on the RECIPIENT, plus a global
 *          rolling-24h cap (`dailyCap`) that bounds a stolen relayer key. Pausable.
 *
 * @dev     Design decisions:
 *           - Immutable whitelist via minimal interface keeps the contract tiny.
 *           - Per-user state is packed into one storage slot (lastClaim,
 *             totalClaimed, claimCount) for a cheap hot path.
 *           - Cooldown is configurable in seconds (not hours) for precision.
 *           - Grab amount is capped at 1 ETH at the contract level; owner
 *             cannot misconfigure a giveaway that drains the pool instantly.
 *           - `receive()` and `fallback()` accept funding from any address
 *             but emit an event so it's always traceable. No silent accrual.
 *           - `.call{value:}` everywhere (no `.transfer()`); survives gas
 *             repricing and smart-contract wallets.
 *           - CEI pattern + ReentrancyGuard on every state-changing action.
 */
contract ETHFaucet is Ownable, ReentrancyGuard, Pausable {

    // ─────────────────────────────────────────────────────────────
    // Constants & immutables
    // ─────────────────────────────────────────────────────────────

    string public constant VERSION = "3.0.0";

    /// @notice Hard ceiling on per-claim amount; protects against owner misconfiguration.
    uint256 public constant MAX_CLAIM_AMOUNT = 1 ether;

    /// @notice Hard ceiling on cooldown — one week. Prevents indefinite lockout.
    uint256 public constant MAX_COOLDOWN = 7 days;

    /// @notice Canonical whitelist contract.
    IWhitelist public immutable whitelist;

    // ─────────────────────────────────────────────────────────────
    // Configurable parameters (owner-controlled)
    // ─────────────────────────────────────────────────────────────

    /// @notice ETH dispensed per claim (wei). Default 0.05 ETH.
    uint256 public claimAmount;

    /// @notice Minimum seconds between claims per user. Default 24 hours.
    uint256 public cooldown;

    /// @notice Max ETH dispensed to ALL users within a rolling 24h window. Owner-adjustable.
    uint256 public dailyCap;
    uint256 private _windowStart;
    uint256 private _windowDispensed;

    /// @notice Backend relayers allowed to call `claimFor`.
    mapping(address => bool) public relayers;

    // ─────────────────────────────────────────────────────────────
    // Per-user state (packed into one storage slot)
    // ─────────────────────────────────────────────────────────────

    struct UserInfo {
        uint64  lastClaim;      // Unix timestamp of last claim.
        uint64  claimCount;     // Total claims ever by this user.
        uint128 totalClaimed;   // Cumulative ETH claimed (wei).
    }
    mapping(address => UserInfo) private _userInfo;

    // ─────────────────────────────────────────────────────────────
    // Global statistics
    // ─────────────────────────────────────────────────────────────

    uint256 public totalDispensed;
    uint256 public totalClaims;
    uint256 public uniqueClaimers;

    // ─────────────────────────────────────────────────────────────
    // Events
    // ─────────────────────────────────────────────────────────────

    event Claimed(address indexed user, uint256 amount);
    event Funded(address indexed funder, uint256 amount);
    event ClaimAmountChanged(uint256 oldValue, uint256 newValue);
    event CooldownChanged(uint256 oldValue, uint256 newValue);
    event Withdrawn(address indexed to, uint256 amount);
    event RelayerSet(address indexed relayer, bool allowed);
    event DailyCapChanged(uint256 oldValue, uint256 newValue);

    // ─────────────────────────────────────────────────────────────
    // Custom errors
    // ─────────────────────────────────────────────────────────────

    error ZeroAddress();
    error ZeroAmount();
    error NotWhitelisted(address user);
    error InsufficientFaucetBalance(uint256 requested, uint256 available);
    error CooldownActive(uint256 secondsRemaining);
    error ClaimAmountTooHigh(uint256 requested, uint256 max);
    error CooldownOutOfRange(uint256 requested, uint256 max);
    error TransferFailed();
    error NothingToWithdraw();
    error OwnershipNotRenounceable();
    error NotRelayer();
    error DailyCapReached(uint256 remaining);
    error DailyCapTooLow(uint256 cap, uint256 claimAmount);

    // ─────────────────────────────────────────────────────────────
    // Construction
    // ─────────────────────────────────────────────────────────────

    /**
     * @param whitelist_            Whitelist contract address.
     * @param initialOwner          Initial contract owner.
     * @param initialClaimAmount    ETH per claim (wei). Must be <= MAX_CLAIM_AMOUNT.
     * @param initialCooldown       Seconds between claims. Must be 1 <= x <= MAX_COOLDOWN.
     * @param initialDailyCap       Max ETH for all users per rolling 24h. Must be >= claim amount.
     */
    constructor(
        address whitelist_,
        address initialOwner,
        uint256 initialClaimAmount,
        uint256 initialCooldown,
        uint256 initialDailyCap
    ) Ownable(initialOwner) {
        if (whitelist_ == address(0))   revert ZeroAddress();
        if (initialOwner == address(0)) revert ZeroAddress();
        if (initialClaimAmount == 0 || initialClaimAmount > MAX_CLAIM_AMOUNT) {
            revert ClaimAmountTooHigh(initialClaimAmount, MAX_CLAIM_AMOUNT);
        }
        if (initialCooldown == 0 || initialCooldown > MAX_COOLDOWN) {
            revert CooldownOutOfRange(initialCooldown, MAX_COOLDOWN);
        }

        if (initialDailyCap < initialClaimAmount) revert DailyCapTooLow(initialDailyCap, initialClaimAmount);

        whitelist   = IWhitelist(whitelist_);
        claimAmount = initialClaimAmount;
        cooldown    = initialCooldown;
        dailyCap    = initialDailyCap;
        _windowStart = block.timestamp;
    }

    modifier onlyRelayer() {
        if (!relayers[msg.sender]) revert NotRelayer();
        _;
    }

    // ═════════════════════════════════════════════════════════════
    //                          CLAIM
    // ═════════════════════════════════════════════════════════════

    /**
     * @notice Send `claimAmount` to `user`. RELAYER ONLY — the backend has verified the
     *         user's wallet signature and Turnstile; the relayer pays the gas.
     *         `user` must be whitelisted and past their cooldown; the global daily
     *         cap must have room. There is no self-claim path.
     */
    function claimFor(address user) external onlyRelayer nonReentrant whenNotPaused {
        if (user == address(0)) revert ZeroAddress();
        if (!whitelist.checkWhitelist(user)) revert NotWhitelisted(user);

        UserInfo memory info = _userInfo[user];
        uint256 nextAllowed = uint256(info.lastClaim) + cooldown;
        if (info.claimCount != 0 && block.timestamp < nextAllowed) {
            revert CooldownActive(nextAllowed - block.timestamp);
        }

        uint256 amount = claimAmount;
        uint256 bal = address(this).balance;
        if (bal < amount) revert InsufficientFaucetBalance(amount, bal);

        // Global rolling-24h budget.
        if (block.timestamp >= _windowStart + 1 days) {
            _windowStart = block.timestamp;
            _windowDispensed = 0;
        }
        if (_windowDispensed + amount > dailyCap) revert DailyCapReached(_remainingToday());

        // Effects.
        bool firstEver = info.claimCount == 0;
        info.lastClaim     = uint64(block.timestamp);
        info.claimCount   += 1;
        info.totalClaimed  = uint128(uint256(info.totalClaimed) + amount);
        _userInfo[user] = info;

        _windowDispensed += amount;
        totalDispensed += amount;
        totalClaims    += 1;
        if (firstEver) uniqueClaimers += 1;

        // Interaction.
        (bool ok, ) = user.call{value: amount}("");
        if (!ok) revert TransferFailed();

        emit Claimed(user, amount);
    }

    /// @notice ETH still dispensable in the current 24h window.
    function remainingToday() external view returns (uint256) {
        return _remainingToday();
    }

    function _remainingToday() internal view returns (uint256) {
        if (block.timestamp >= _windowStart + 1 days) return dailyCap;
        return _windowDispensed >= dailyCap ? 0 : dailyCap - _windowDispensed;
    }

    // ═════════════════════════════════════════════════════════════
    //                        FUNDING
    // ═════════════════════════════════════════════════════════════

    /**
     * @notice Fund the faucet explicitly. Anyone may call.
     */
    function fundFaucet() external payable {
        if (msg.value == 0) revert ZeroAmount();
        emit Funded(msg.sender, msg.value);
    }

    /**
     * @notice Accept direct ETH transfers. Emits Funded for traceability.
     */
    receive() external payable {
        emit Funded(msg.sender, msg.value);
    }

    // A6: no `fallback()`. A call with non-matching calldata (a mistyped function
    // or wrong ABI) now REVERTS instead of silently swallowing the attached ETH as
    // a donation. Plain ETH sends (empty calldata) still hit `receive()`.

    // ═════════════════════════════════════════════════════════════
    //                      VIEW QUERIES
    // ═════════════════════════════════════════════════════════════

    struct UserClaimStats {
        uint256 lastClaim;
        uint256 claimCount;
        uint256 totalClaimed;
        bool    canClaimNow;
        uint256 secondsUntilNextClaim;
        uint256 nextClaimAmount;
    }

    /**
     * @notice Full per-user claim telemetry in one call.
     */
    function getUserClaimStats(address user) external view returns (UserClaimStats memory) {
        UserInfo memory info = _userInfo[user];
        uint256 nextAllowed = uint256(info.lastClaim) + cooldown;
        bool eligible =
            !paused() &&
            whitelist.checkWhitelist(user) &&
            (info.claimCount == 0 || block.timestamp >= nextAllowed) &&
            address(this).balance >= claimAmount &&
            _remainingToday() >= claimAmount;

        return UserClaimStats({
            lastClaim:              info.lastClaim,
            claimCount:             info.claimCount,
            totalClaimed:           info.totalClaimed,
            canClaimNow:            eligible,
            secondsUntilNextClaim:  block.timestamp >= nextAllowed ? 0 : nextAllowed - block.timestamp,
            nextClaimAmount:        claimAmount
        });
    }

    /**
     * @notice Can the user claim right now? Returns a reason code for UI routing.
     * @return ok    True if a claim would succeed.
     * @return code  0 ok | 1 not whitelisted | 2 cooldown active | 3 insufficient faucet balance | 4 daily cap reached | 5 paused.
     */
    function canUserClaim(address user) external view returns (bool ok, uint256 code) {
        if (paused()) return (false, 5);
        if (!whitelist.checkWhitelist(user)) return (false, 1);
        UserInfo memory info = _userInfo[user];
        if (info.claimCount != 0 && block.timestamp < uint256(info.lastClaim) + cooldown) return (false, 2);
        if (address(this).balance < claimAmount) return (false, 3);
        if (_remainingToday() < claimAmount) return (false, 4);
        return (true, 0);
    }

    struct FaucetStats {
        uint256 balance;
        uint256 claimAmount;
        uint256 cooldown;
        uint256 totalDispensed;
        uint256 totalClaims;
        uint256 uniqueClaimers;
        uint256 maxPossibleClaims;  // balance / claimAmount
    }

    /// @notice Aggregate faucet telemetry.
    function getFaucetStats() external view returns (FaucetStats memory) {
        uint256 bal = address(this).balance;
        return FaucetStats({
            balance:           bal,
            claimAmount:       claimAmount,
            cooldown:          cooldown,
            totalDispensed:    totalDispensed,
            totalClaims:       totalClaims,
            uniqueClaimers:    uniqueClaimers,
            maxPossibleClaims: claimAmount == 0 ? 0 : bal / claimAmount
        });
    }

    /// @notice Current ETH balance of the faucet.
    function balance() external view returns (uint256) {
        return address(this).balance;
    }

    /**
     * @notice Batch eligibility check for multiple addresses.
     * @dev    Useful for teacher dashboards that monitor a whole classroom at once.
     */
    function batchCanClaim(address[] calldata users)
        external
        view
        returns (bool[] memory eligibilities, uint256[] memory secondsUntilNext)
    {
        uint256 len = users.length;
        eligibilities = new bool[](len);
        secondsUntilNext = new uint256[](len);

        uint256 currentBalance = address(this).balance;
        uint256 required = claimAmount;

        for (uint256 i = 0; i < len; ++i) {
            if (!whitelist.checkWhitelist(users[i])) {
                continue; // false, 0
            }
            UserInfo memory u = _userInfo[users[i]];
            uint256 nextAllowed = uint256(u.lastClaim) + cooldown;
            if (u.claimCount != 0 && block.timestamp < nextAllowed) {
                secondsUntilNext[i] = nextAllowed - block.timestamp;
                continue;
            }
            if (currentBalance < required) {
                continue;
            }
            eligibilities[i] = true;
        }
    }

    // ═════════════════════════════════════════════════════════════
    //                    OWNER: configuration
    // ═════════════════════════════════════════════════════════════

    function setClaimAmount(uint256 newAmount) external onlyOwner {
        if (newAmount == 0 || newAmount > MAX_CLAIM_AMOUNT) {
            revert ClaimAmountTooHigh(newAmount, MAX_CLAIM_AMOUNT);
        }
        if (dailyCap < newAmount) revert DailyCapTooLow(dailyCap, newAmount);
        emit ClaimAmountChanged(claimAmount, newAmount);
        claimAmount = newAmount;
    }

    function setCooldown(uint256 newCooldown) external onlyOwner {
        if (newCooldown == 0 || newCooldown > MAX_COOLDOWN) {
            revert CooldownOutOfRange(newCooldown, MAX_COOLDOWN);
        }
        emit CooldownChanged(cooldown, newCooldown);
        cooldown = newCooldown;
    }

    /// @notice Global budget per rolling 24h (all users). Must stay >= claimAmount.
    function setDailyCap(uint256 newCap) external onlyOwner {
        if (newCap < claimAmount) revert DailyCapTooLow(newCap, claimAmount);
        emit DailyCapChanged(dailyCap, newCap);
        dailyCap = newCap;
    }

    function setRelayer(address relayer, bool allowed) external onlyOwner {
        if (relayer == address(0)) revert ZeroAddress();
        relayers[relayer] = allowed;
        emit RelayerSet(relayer, allowed);
    }

    function pause() external onlyOwner { _pause(); }
    function unpause() external onlyOwner { _unpause(); }

    // ═════════════════════════════════════════════════════════════
    //                       OWNER: funds
    // ═════════════════════════════════════════════════════════════

    /// @notice Withdraw a specific amount of ETH to an arbitrary address.
    function withdraw(address to, uint256 amount) external onlyOwner nonReentrant {
        if (to == address(0)) revert ZeroAddress();
        if (amount == 0) revert ZeroAmount();
        uint256 bal = address(this).balance;
        if (amount > bal) revert InsufficientFaucetBalance(amount, bal);

        (bool ok, ) = to.call{value: amount}("");
        if (!ok) revert TransferFailed();

        emit Withdrawn(to, amount);
    }

    /// @notice Drain the entire faucet to the owner. Emergency exit.
    function emergencyWithdrawAll() external onlyOwner nonReentrant {
        uint256 bal = address(this).balance;
        if (bal == 0) revert NothingToWithdraw();

        (bool ok, ) = owner().call{value: bal}("");
        if (!ok) revert TransferFailed();

        emit Withdrawn(owner(), bal);
    }

    // ═════════════════════════════════════════════════════════════
    //              DISABLED — renounceOwnership
    // ═════════════════════════════════════════════════════════════

    /**
     * @notice Prevent accidental ownership renunciation.
     * @dev    An ownerless faucet would strand ETH proceeds forever and lock
     *         out claim amount / cooldown adjustments.
     */
    function renounceOwnership() public pure override {
        revert OwnershipNotRenounceable();
    }
}
