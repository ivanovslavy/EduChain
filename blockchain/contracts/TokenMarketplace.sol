// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC721} from "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import {IERC721Receiver} from "@openzeppelin/contracts/token/ERC721/IERC721Receiver.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {EnumerableSet} from "@openzeppelin/contracts/utils/structs/EnumerableSet.sol";

interface IWhitelist {
    function checkWhitelist(address user) external view returns (bool);
}

/**
 * @title   TokenMarketplace
 * @author  GEMBA IT — https://gembait.com
 * @notice  Escrow-based peer-to-peer marketplace for the EduChain ecosystem.
 *          Supports two token types: ERC-20 (fungible amounts) and ERC-721
 *          (non-fungible individual tokens). All listings are fixed-price in
 *          ETH. Optional `allowedBuyer` creates a private offer to one address.
 *
 * @dev     Design decisions:
 *           - Escrow model: the seller's assets are transferred to the
 *             marketplace at listing time. A buyer interacting with an active
 *             listing always receives the asset. No approval race conditions.
 *           - EnumerableSet tracks currently-active listing IDs, giving O(1)
 *             add/remove and gap-free pagination — no wasted iteration over
 *             cancelled/sold entries.
 *           - Per-user rate limits pack all four counters (listings window +
 *             purchases window) into a single 256-bit slot.
 *           - CEI pattern throughout: effects completed before transfers; ETH
 *             sent via `.call{value:}` to survive gas repricing and support
 *             smart-contract wallets.
 *           - SafeERC20 for all ERC-20 movements (USDT-style non-reverting
 *             returns handled cleanly).
 *           - No protocol fee. Educational platform.
 *           - ERC-1155 support removed compared to v1 (no ERC-1155 contracts
 *             exist in this ecosystem; removing dead code shrinks the surface).
 *           - Token allowlist (v2.1, audit 26.11.2026 F1): ONLY the ecosystem's own
 *             contracts can be listed — GameToken as ERC-20, GameNFTPredefined /
 *             GameNFTCustom as ERC-721. Each address is allowed for exactly one
 *             TokenType. A look-alike or lying contract cannot be listed at all,
 *             so the escrow checks below are a second line, not the only one.
 *             Removing a token from the allowlist stops new listings AND purchases
 *             of it; its sellers can still cancel and get the asset back.
 *           - Metadata is not snapshotted on-chain: the UI fetches
 *             `tokenURI(tokenId)` live. The NFT contracts' owner can change the
 *             base URI, so metadata is only as stable as that owner.
 */
contract TokenMarketplace is IERC721Receiver, Ownable, ReentrancyGuard {
    using SafeERC20 for IERC20;
    using EnumerableSet for EnumerableSet.UintSet;

    // ─────────────────────────────────────────────────────────────
    // Constants & immutables
    // ─────────────────────────────────────────────────────────────

    string public constant VERSION = "2.1.0";
    uint256 public constant INTERACTION_PERIOD = 1 days;
    uint256 public constant MAX_BATCH_VIEW = 500;

    /// @notice Canonical whitelist contract.
    IWhitelist public immutable whitelist;

    // ─────────────────────────────────────────────────────────────
    // Types
    // ─────────────────────────────────────────────────────────────

    enum TokenType { ERC20, ERC721 }

    struct Listing {
        address seller;
        address tokenContract;
        uint256 tokenId;       // ERC-721: token id. ERC-20: ignored (0).
        uint256 amount;        // ERC-20: token amount. ERC-721: always 1.
        uint256 price;         // Total price in wei for the whole listing.
        address allowedBuyer;  // 0x0 = public. Non-zero = private to that address.
        TokenType tokenType;
        bool    isActive;      // False after sale or cancel.
        uint64  createdAt;     // Listing timestamp.
    }

    // ─────────────────────────────────────────────────────────────
    // Configurable parameters (owner-controlled)
    // ─────────────────────────────────────────────────────────────

    uint256 public listingsPerDayLimit;
    uint256 public purchasesPerDayLimit;

    // ─────────────────────────────────────────────────────────────
    // Storage
    // ─────────────────────────────────────────────────────────────

    mapping(uint256 => Listing) public listings;
    uint256 public nextListingId = 1;

    /// @dev Currently-active listing IDs. Automatically pruned on cancel/sale.
    EnumerableSet.UintSet private _activeListings;

    /// @dev Append-only history of every listing ID created by each seller.
    mapping(address => uint256[]) private _sellerListings;

    /// @dev A3: (tokenContract,tokenId) currently backing an ACTIVE ERC-721 listing.
    ///      Guards rescue so escrowed assets can never be swept out.
    mapping(bytes32 => bool) private _escrowedNFT;

    /// @dev A2/A3: ERC-20 currently locked as escrow per token (actual received
    ///      amounts). Rescue may only take the surplus above this.
    mapping(address => uint256) private _escrowedERC20;

    /// @dev F1: tokens that may be listed, per type. An address is allowed for at most one type.
    mapping(address => bool) public isAllowedERC20;
    mapping(address => bool) public isAllowedERC721;

    /// @dev Packed per-user rate-limit state. One slot.
    struct UserMarketInfo {
        uint64 listingWindowStart;
        uint64 listingsThisWindow;
        uint64 purchaseWindowStart;
        uint64 purchasesThisWindow;
    }
    mapping(address => UserMarketInfo) private _userInfo;

    // ─────────────────────────────────────────────────────────────
    // Global statistics
    // ─────────────────────────────────────────────────────────────

    uint256 public totalSalesETH;
    uint256 public totalTransactions;
    uint256 public totalListingsEverCreated;
    uint256 public salesERC20;
    uint256 public salesERC721;
    uint256 public transactionsERC20;
    uint256 public transactionsERC721;

    // ─────────────────────────────────────────────────────────────
    // Events
    // ─────────────────────────────────────────────────────────────

    event ListingCreated(
        uint256 indexed listingId,
        address indexed seller,
        address indexed tokenContract,
        TokenType tokenType,
        uint256 tokenId,
        uint256 amount,
        uint256 price,
        address allowedBuyer
    );

    event ListingPurchased(
        uint256 indexed listingId,
        address indexed buyer,
        address indexed seller,
        address tokenContract,
        TokenType tokenType,
        uint256 tokenId,
        uint256 amount,
        uint256 price
    );

    event ListingCancelled(
        uint256 indexed listingId,
        address indexed seller,
        bool byOwner
    );

    event AllowedTokenSet(address indexed token, TokenType indexed tokenType, bool allowed);
    event ListingsPerDayLimitChanged(uint256 oldValue, uint256 newValue);
    event PurchasesPerDayLimitChanged(uint256 oldValue, uint256 newValue);

    // ─────────────────────────────────────────────────────────────
    // Custom errors
    // ─────────────────────────────────────────────────────────────

    error ZeroAddress();
    error ZeroAmount();
    error ZeroPrice();
    error NotWhitelisted(address user);
    error ListingInactive(uint256 listingId);
    error NotSeller(address caller, address seller);
    error CannotBuyOwnListing();
    error NotAllowedBuyer(address caller, address allowed);
    error InsufficientPayment(uint256 sent, uint256 required);
    error ExceedsListingsPerDay(uint256 current, uint256 max);
    error ExceedsPurchasesPerDay(uint256 current, uint256 max);
    error BatchTooLarge(uint256 size, uint256 max);
    error NotTokenOwner();
    error InsufficientTokenBalance(uint256 requested, uint256 available);
    error InsufficientAllowance(uint256 requested, uint256 available);
    error TransferFailed();
    error OwnershipNotRenounceable();
    error EscrowVerificationFailed();  // A1: asset did not actually enter/leave escrow
    error ZeroReceived();              // A2: fee-on-transfer left nothing in escrow
    error AssetInActiveListing();      // A3: rescue refused — asset backs a live listing
    error NoFreeBalance();             // A3: rescue amount exceeds un-escrowed surplus
    error UnsolicitedTransfer();       // A3: direct safeTransfer into the marketplace
    error TokenNotAllowed(address token, TokenType tokenType); // F1: not on the allowlist for this type
    error NotAContract(address token); // F1: allowlist entry has no code
    error TokenTypeConflict(address token); // F1: already allowed as the other type

    // ─────────────────────────────────────────────────────────────
    // Construction
    // ─────────────────────────────────────────────────────────────

    /**
     * @param whitelist_      Canonical whitelist contract.
     * @param initialOwner    Owner (configuration, allowlist, emergency cancel).
     * @param erc20Tokens     ERC-20 contracts allowed from the start (GameToken).
     * @param erc721Tokens    ERC-721 contracts allowed from the start (the two NFT collections).
     */
    constructor(
        address whitelist_,
        address initialOwner,
        address[] memory erc20Tokens,
        address[] memory erc721Tokens
    ) Ownable(initialOwner) {
        if (whitelist_ == address(0))   revert ZeroAddress();
        if (initialOwner == address(0)) revert ZeroAddress();

        whitelist            = IWhitelist(whitelist_);
        listingsPerDayLimit  = 3;
        purchasesPerDayLimit = 3;

        for (uint256 i = 0; i < erc20Tokens.length; ++i) {
            _setAllowedToken(erc20Tokens[i], TokenType.ERC20, true);
        }
        for (uint256 i = 0; i < erc721Tokens.length; ++i) {
            _setAllowedToken(erc721Tokens[i], TokenType.ERC721, true);
        }
    }

    // ═════════════════════════════════════════════════════════════
    //                    LISTING CREATION
    // ═════════════════════════════════════════════════════════════

    /**
     * @notice List an ERC-721 NFT for sale at a fixed ETH price.
     * @dev    Caller must have approved this marketplace for the specific
     *         tokenId (or via `setApprovalForAll`). The NFT is transferred
     *         into escrow immediately.
     * @param  tokenContract_  ERC-721 contract address.
     * @param  tokenId         Token ID to list.
     * @param  price           Sale price in wei.
     * @param  allowedBuyer    0x0 for public, else a specific buyer address.
     */
    function createERC721Listing(
        address tokenContract_,
        uint256 tokenId,
        uint256 price,
        address allowedBuyer
    ) external nonReentrant returns (uint256 listingId) {
        if (!whitelist.checkWhitelist(msg.sender)) revert NotWhitelisted(msg.sender);
        if (tokenContract_ == address(0)) revert ZeroAddress();
        if (!isAllowedERC721[tokenContract_]) revert TokenNotAllowed(tokenContract_, TokenType.ERC721);
        if (price == 0) revert ZeroPrice();

        IERC721 nft = IERC721(tokenContract_);
        if (nft.ownerOf(tokenId) != msg.sender) revert NotTokenOwner();

        _applyListingLimit();

        listingId = nextListingId++;
        listings[listingId] = Listing({
            seller:        msg.sender,
            tokenContract: tokenContract_,
            tokenId:       tokenId,
            amount:        1,
            price:         price,
            allowedBuyer:  allowedBuyer,
            tokenType:     TokenType.ERC721,
            isActive:      true,
            createdAt:     uint64(block.timestamp)
        });

        _activeListings.add(listingId);
        _sellerListings[msg.sender].push(listingId);
        unchecked { ++totalListingsEverCreated; }

        // Escrow the NFT. Caller must have approved this contract.
        nft.transferFrom(msg.sender, address(this), tokenId);

        // A1: verify the NFT ACTUALLY entered escrow. A malicious/lying ERC-721
        // whose transferFrom is a no-op (or whose ownerOf lies) fails here → revert.
        if (nft.ownerOf(tokenId) != address(this)) revert EscrowVerificationFailed();
        _escrowedNFT[_nftKey(tokenContract_, tokenId)] = true;

        emit ListingCreated(
            listingId,
            msg.sender,
            tokenContract_,
            TokenType.ERC721,
            tokenId,
            1,
            price,
            allowedBuyer
        );
    }

    /// @dev A3: escrow key for an (ERC-721 contract, tokenId) pair.
    function _nftKey(address token, uint256 tokenId) private pure returns (bytes32) {
        return keccak256(abi.encodePacked(token, tokenId));
    }

    /**
     * @notice List ERC-20 tokens for sale at a fixed ETH price.
     * @param  tokenContract_  ERC-20 contract address.
     * @param  amount          Amount of tokens to list (in wei-units of the ERC-20).
     * @param  price           Total sale price in wei for the whole amount.
     * @param  allowedBuyer    0x0 for public, else a specific buyer address.
     */
    function createERC20Listing(
        address tokenContract_,
        uint256 amount,
        uint256 price,
        address allowedBuyer
    ) external nonReentrant returns (uint256 listingId) {
        if (!whitelist.checkWhitelist(msg.sender)) revert NotWhitelisted(msg.sender);
        if (tokenContract_ == address(0)) revert ZeroAddress();
        if (!isAllowedERC20[tokenContract_]) revert TokenNotAllowed(tokenContract_, TokenType.ERC20);
        if (amount == 0) revert ZeroAmount();
        if (price == 0) revert ZeroPrice();

        IERC20 token = IERC20(tokenContract_);
        uint256 callerBalance = token.balanceOf(msg.sender);
        if (callerBalance < amount) revert InsufficientTokenBalance(amount, callerBalance);
        uint256 allowed = token.allowance(msg.sender, address(this));
        if (allowed < amount) revert InsufficientAllowance(amount, allowed);

        _applyListingLimit();

        listingId = nextListingId++;
        listings[listingId] = Listing({
            seller:        msg.sender,
            tokenContract: tokenContract_,
            tokenId:       0,
            amount:        amount,
            price:         price,
            allowedBuyer:  allowedBuyer,
            tokenType:     TokenType.ERC20,
            isActive:      true,
            createdAt:     uint64(block.timestamp)
        });

        _activeListings.add(listingId);
        _sellerListings[msg.sender].push(listingId);
        unchecked { ++totalListingsEverCreated; }

        // A2: escrow the tokens and record the ACTUALLY-RECEIVED amount, not the
        // requested one. A fee-on-transfer / deflationary token delivers less than
        // `amount`; storing the received figure keeps each listing's payout exact
        // and prevents draining the shared escrow pool.
        uint256 balBefore = token.balanceOf(address(this));
        token.safeTransferFrom(msg.sender, address(this), amount);
        uint256 received = token.balanceOf(address(this)) - balBefore;
        if (received == 0) revert ZeroReceived();
        listings[listingId].amount = received;
        _escrowedERC20[tokenContract_] += received;

        emit ListingCreated(
            listingId,
            msg.sender,
            tokenContract_,
            TokenType.ERC20,
            0,
            received,
            price,
            allowedBuyer
        );
    }

    function _applyListingLimit() private {
        UserMarketInfo memory info = _userInfo[msg.sender];
        if (block.timestamp >= uint256(info.listingWindowStart) + INTERACTION_PERIOD) {
            info.listingWindowStart   = uint64(block.timestamp);
            info.listingsThisWindow   = 0;
        }
        if (info.listingsThisWindow + 1 > listingsPerDayLimit) {
            revert ExceedsListingsPerDay(info.listingsThisWindow, listingsPerDayLimit);
        }
        info.listingsThisWindow += 1;
        _userInfo[msg.sender]    = info;
    }

    // ═════════════════════════════════════════════════════════════
    //                       PURCHASE
    // ═════════════════════════════════════════════════════════════

    /**
     * @notice Buy an active listing at its fixed price.
     * @dev    Msg.value must be >= listing.price. Overpayment is refunded.
     *         The asset is transferred to the buyer; ETH (minus overpay) is
     *         transferred to the seller.
     */
    function purchaseListing(uint256 listingId) external payable nonReentrant {
        if (!whitelist.checkWhitelist(msg.sender)) revert NotWhitelisted(msg.sender);

        Listing storage l = listings[listingId];
        if (!l.isActive) revert ListingInactive(listingId);
        if (l.seller == msg.sender) revert CannotBuyOwnListing();
        if (l.allowedBuyer != address(0) && l.allowedBuyer != msg.sender) {
            revert NotAllowedBuyer(msg.sender, l.allowedBuyer);
        }
        if (msg.value < l.price) revert InsufficientPayment(msg.value, l.price);
        // F1: a token taken off the allowlist can no longer be bought (sellers can still cancel).
        if (!_isAllowed(l.tokenContract, l.tokenType)) revert TokenNotAllowed(l.tokenContract, l.tokenType);

        _applyPurchaseLimit();

        // Snapshot values we'll need before effects modify storage.
        address seller        = l.seller;
        address tokenContract = l.tokenContract;
        uint256 tokenId       = l.tokenId;
        uint256 amount        = l.amount;
        uint256 price         = l.price;
        TokenType tType       = l.tokenType;

        // Effects.
        l.isActive = false;
        _activeListings.remove(listingId);
        if (tType == TokenType.ERC721) {
            _escrowedNFT[_nftKey(tokenContract, tokenId)] = false;
        } else {
            _escrowedERC20[tokenContract] -= amount;
        }

        totalSalesETH      += price;
        totalTransactions  += 1;
        if (tType == TokenType.ERC20) {
            salesERC20         += price;
            transactionsERC20  += 1;
        } else {
            salesERC721        += price;
            transactionsERC721 += 1;
        }

        // Interactions.
        // 1) Pay seller.
        (bool ok, ) = seller.call{value: price}("");
        if (!ok) revert TransferFailed();

        // 2) Deliver asset to buyer.
        if (tType == TokenType.ERC721) {
            IERC721(tokenContract).transferFrom(address(this), msg.sender, tokenId);
            // A1: confirm the buyer really received the NFT.
            if (IERC721(tokenContract).ownerOf(tokenId) != msg.sender) revert EscrowVerificationFailed();
        } else {
            IERC20(tokenContract).safeTransfer(msg.sender, amount);
        }

        // 3) Refund overpay.
        if (msg.value > price) {
            (bool okRefund, ) = msg.sender.call{value: msg.value - price}("");
            if (!okRefund) revert TransferFailed();
        }

        emit ListingPurchased(
            listingId,
            msg.sender,
            seller,
            tokenContract,
            tType,
            tokenId,
            amount,
            price
        );
    }

    function _applyPurchaseLimit() private {
        UserMarketInfo memory info = _userInfo[msg.sender];
        if (block.timestamp >= uint256(info.purchaseWindowStart) + INTERACTION_PERIOD) {
            info.purchaseWindowStart   = uint64(block.timestamp);
            info.purchasesThisWindow   = 0;
        }
        if (info.purchasesThisWindow + 1 > purchasesPerDayLimit) {
            revert ExceedsPurchasesPerDay(info.purchasesThisWindow, purchasesPerDayLimit);
        }
        info.purchasesThisWindow += 1;
        _userInfo[msg.sender]     = info;
    }

    // ═════════════════════════════════════════════════════════════
    //                        CANCEL
    // ═════════════════════════════════════════════════════════════

    /**
     * @notice Seller cancels their own active listing and reclaims the asset.
     */
    function cancelListing(uint256 listingId) external nonReentrant {
        Listing storage l = listings[listingId];
        if (!l.isActive) revert ListingInactive(listingId);
        if (l.seller != msg.sender) revert NotSeller(msg.sender, l.seller);
        _doCancel(listingId, false);
    }

    /**
     * @notice Owner-initiated emergency cancellation. Returns the asset to the
     *         original seller.
     */
    function emergencyCancelListing(uint256 listingId) external onlyOwner nonReentrant {
        Listing storage l = listings[listingId];
        if (!l.isActive) revert ListingInactive(listingId);
        _doCancel(listingId, true);
    }

    function _doCancel(uint256 listingId, bool byOwner) private {
        Listing storage l = listings[listingId];
        address seller        = l.seller;
        address tokenContract = l.tokenContract;
        uint256 tokenId       = l.tokenId;
        uint256 amount        = l.amount;
        TokenType tType       = l.tokenType;

        l.isActive = false;
        _activeListings.remove(listingId);

        if (tType == TokenType.ERC721) {
            _escrowedNFT[_nftKey(tokenContract, tokenId)] = false;
            IERC721(tokenContract).transferFrom(address(this), seller, tokenId);
        } else {
            _escrowedERC20[tokenContract] -= amount;
            IERC20(tokenContract).safeTransfer(seller, amount);
        }

        emit ListingCancelled(listingId, seller, byOwner);
    }

    // ═════════════════════════════════════════════════════════════
    //                          VIEWS
    // ═════════════════════════════════════════════════════════════

    /// @notice Number of currently-active listings across the whole marketplace.
    function activeListingsCount() external view returns (uint256) {
        return _activeListings.length();
    }

    /**
     * @notice Paginated list of active listing IDs (gap-free).
     * @dev    UI fetches IDs then calls `getListings` for full details.
     */
    function getActiveListingIds(uint256 start, uint256 limit)
        external
        view
        returns (uint256[] memory ids, uint256 total)
    {
        total = _activeListings.length();
        if (start >= total) return (new uint256[](0), total);
        if (limit > MAX_BATCH_VIEW) revert BatchTooLarge(limit, MAX_BATCH_VIEW);

        uint256 end = start + limit > total ? total : start + limit;
        uint256 n = end - start;
        ids = new uint256[](n);
        for (uint256 i = 0; i < n; ++i) {
            ids[i] = _activeListings.at(start + i);
        }
    }

    /**
     * @notice Paginated active listings with full details in one call.
     */
    function getActiveListingsPaginated(uint256 start, uint256 limit)
        external
        view
        returns (Listing[] memory result, uint256 total)
    {
        total = _activeListings.length();
        if (start >= total) return (new Listing[](0), total);
        if (limit > MAX_BATCH_VIEW) revert BatchTooLarge(limit, MAX_BATCH_VIEW);

        uint256 end = start + limit > total ? total : start + limit;
        uint256 n = end - start;
        result = new Listing[](n);
        for (uint256 i = 0; i < n; ++i) {
            result[i] = listings[_activeListings.at(start + i)];
        }
    }

    /// @notice Fetch multiple listings by their IDs in one call.
    function getListings(uint256[] calldata ids) external view returns (Listing[] memory out) {
        uint256 n = ids.length;
        if (n > MAX_BATCH_VIEW) revert BatchTooLarge(n, MAX_BATCH_VIEW);
        out = new Listing[](n);
        for (uint256 i = 0; i < n; ++i) {
            out[i] = listings[ids[i]];
        }
    }

    /**
     * @notice Full history of listing IDs created by a seller (active + cancelled + sold).
     * @dev    UI filters by `listings[id].isActive` or by comparing seller/state.
     */
    function getSellerListingIds(address seller) external view returns (uint256[] memory) {
        return _sellerListings[seller];
    }

    struct UserInteractionStats {
        uint256 listingsThisWindow;
        uint256 purchasesThisWindow;
        uint256 remainingListings;
        uint256 remainingPurchases;
        uint256 listingWindowResetAt;
        uint256 purchaseWindowResetAt;
    }

    /// @notice Per-user rate-limit telemetry.
    function getUserInteractionStats(address user) external view returns (UserInteractionStats memory) {
        UserMarketInfo memory info = _userInfo[user];
        bool lActive = block.timestamp < uint256(info.listingWindowStart) + INTERACTION_PERIOD;
        bool pActive = block.timestamp < uint256(info.purchaseWindowStart) + INTERACTION_PERIOD;
        uint256 listings_  = lActive ? info.listingsThisWindow  : 0;
        uint256 purchases_ = pActive ? info.purchasesThisWindow : 0;
        return UserInteractionStats({
            listingsThisWindow:    listings_,
            purchasesThisWindow:   purchases_,
            remainingListings:     listingsPerDayLimit  > listings_  ? listingsPerDayLimit  - listings_  : 0,
            remainingPurchases:    purchasesPerDayLimit > purchases_ ? purchasesPerDayLimit - purchases_ : 0,
            listingWindowResetAt:  lActive ? uint256(info.listingWindowStart)  + INTERACTION_PERIOD : 0,
            purchaseWindowResetAt: pActive ? uint256(info.purchaseWindowStart) + INTERACTION_PERIOD : 0
        });
    }

    /**
     * @notice Can the user list right now? Returns a reason code for UI routing.
     * @return ok   True if a new listing would succeed (assumes valid args).
     * @return code 0 ok | 1 not whitelisted | 2 daily listing limit.
     */
    function canUserList(address user) external view returns (bool ok, uint256 code) {
        if (!whitelist.checkWhitelist(user)) return (false, 1);
        UserMarketInfo memory info = _userInfo[user];
        bool active = block.timestamp < uint256(info.listingWindowStart) + INTERACTION_PERIOD;
        uint256 listings_ = active ? info.listingsThisWindow : 0;
        if (listings_ + 1 > listingsPerDayLimit) return (false, 2);
        return (true, 0);
    }

    /**
     * @notice Can the user purchase right now?
     * @return ok   True if a purchase would succeed (assumes listing valid + payment).
     * @return code 0 ok | 1 not whitelisted | 2 daily purchase limit.
     */
    function canUserPurchase(address user) external view returns (bool ok, uint256 code) {
        if (!whitelist.checkWhitelist(user)) return (false, 1);
        UserMarketInfo memory info = _userInfo[user];
        bool active = block.timestamp < uint256(info.purchaseWindowStart) + INTERACTION_PERIOD;
        uint256 purchases_ = active ? info.purchasesThisWindow : 0;
        if (purchases_ + 1 > purchasesPerDayLimit) return (false, 2);
        return (true, 0);
    }

    struct MarketplaceStats {
        uint256 activeListingsCount;
        uint256 totalListingsEverCreated;
        uint256 totalTransactions;
        uint256 totalSalesETH;
        uint256 salesERC20;
        uint256 salesERC721;
        uint256 transactionsERC20;
        uint256 transactionsERC721;
        uint256 listingsPerDayLimit;
        uint256 purchasesPerDayLimit;
    }

    /// @notice Aggregate marketplace telemetry in one call.
    function getMarketplaceStats() external view returns (MarketplaceStats memory) {
        return MarketplaceStats({
            activeListingsCount:      _activeListings.length(),
            totalListingsEverCreated: totalListingsEverCreated,
            totalTransactions:        totalTransactions,
            totalSalesETH:            totalSalesETH,
            salesERC20:               salesERC20,
            salesERC721:              salesERC721,
            transactionsERC20:        transactionsERC20,
            transactionsERC721:       transactionsERC721,
            listingsPerDayLimit:      listingsPerDayLimit,
            purchasesPerDayLimit:     purchasesPerDayLimit
        });
    }

    // ═════════════════════════════════════════════════════════════
    //                    OWNER: configuration
    // ═════════════════════════════════════════════════════════════

    function setListingsPerDayLimit(uint256 newLimit) external onlyOwner {
        if (newLimit == 0) revert ZeroAmount();
        emit ListingsPerDayLimitChanged(listingsPerDayLimit, newLimit);
        listingsPerDayLimit = newLimit;
    }

    function setPurchasesPerDayLimit(uint256 newLimit) external onlyOwner {
        if (newLimit == 0) revert ZeroAmount();
        emit PurchasesPerDayLimitChanged(purchasesPerDayLimit, newLimit);
        purchasesPerDayLimit = newLimit;
    }

    // ═════════════════════════════════════════════════════════════
    //                OWNER: token allowlist (F1)
    // ═════════════════════════════════════════════════════════════

    /**
     * @notice Allow or disallow a token contract for listing as `tokenType`.
     * @dev    Allowing needs a deployed contract and an address not already allowed
     *         as the other type. Disallowing never touches existing listings: their
     *         sellers can still cancel; only new listings and purchases stop.
     */
    function setAllowedToken(address token, TokenType tokenType, bool allowed) external onlyOwner {
        _setAllowedToken(token, tokenType, allowed);
    }

    /// @notice True if `token` may currently be listed/bought as `tokenType`.
    function isAllowedToken(address token, TokenType tokenType) external view returns (bool) {
        return _isAllowed(token, tokenType);
    }

    function _setAllowedToken(address token, TokenType tokenType, bool allowed) private {
        if (token == address(0)) revert ZeroAddress();
        if (allowed) {
            if (token.code.length == 0) revert NotAContract(token);
            bool other = tokenType == TokenType.ERC20 ? isAllowedERC721[token] : isAllowedERC20[token];
            if (other) revert TokenTypeConflict(token);
        }
        if (tokenType == TokenType.ERC20) isAllowedERC20[token] = allowed;
        else isAllowedERC721[token] = allowed;
        emit AllowedTokenSet(token, tokenType, allowed);
    }

    function _isAllowed(address token, TokenType tokenType) private view returns (bool) {
        return tokenType == TokenType.ERC20 ? isAllowedERC20[token] : isAllowedERC721[token];
    }

    // ═════════════════════════════════════════════════════════════
    //               ERC-721 RECEIVER COMPLIANCE
    // ═════════════════════════════════════════════════════════════

    /// @inheritdoc IERC721Receiver
    /// @dev A3: the marketplace escrows via plain `transferFrom` (no receiver hook),
    ///      so it never needs to accept a `safeTransferFrom`. Rejecting them stops
    ///      NFTs being parked here by an unsolicited safe-transfer. Assets that still
    ///      arrive via a plain `transferFrom` are recoverable with `rescueERC721`.
    function onERC721Received(address, address, uint256, bytes calldata)
        external
        pure
        override
        returns (bytes4)
    {
        revert UnsolicitedTransfer();
    }

    // ═════════════════════════════════════════════════════════════
    //                    OWNER: asset rescue (A3)
    // ═════════════════════════════════════════════════════════════

    /**
     * @notice Recover an ERC-721 that ended up in the contract WITHOUT backing an
     *         active listing (e.g. sent via a stray plain `transferFrom`).
     * @dev    Refuses to move any NFT that backs a live listing → escrow is safe.
     */
    function rescueERC721(address token, uint256 tokenId, address to)
        external
        onlyOwner
        nonReentrant
    {
        if (to == address(0)) revert ZeroAddress();
        if (_escrowedNFT[_nftKey(token, tokenId)]) revert AssetInActiveListing();
        IERC721(token).transferFrom(address(this), to, tokenId);
    }

    /**
     * @notice Recover ERC-20 surplus NOT locked as listing escrow.
     * @dev    Only the balance above `_escrowedERC20[token]` can be swept.
     */
    function rescueERC20(address token, uint256 amount, address to)
        external
        onlyOwner
        nonReentrant
    {
        if (to == address(0)) revert ZeroAddress();
        if (amount == 0) revert ZeroAmount();
        uint256 free = IERC20(token).balanceOf(address(this)) - _escrowedERC20[token];
        if (amount > free) revert NoFreeBalance();
        IERC20(token).safeTransfer(to, amount);
    }

    // ═════════════════════════════════════════════════════════════
    //              DISABLED — renounceOwnership
    // ═════════════════════════════════════════════════════════════

    /**
     * @notice Ownership renunciation is permanently disabled.
     * @dev    An ownerless marketplace would freeze rate-limit configuration
     *         and disable emergency listing cancellation.
     */
    function renounceOwnership() public pure override {
        revert OwnershipNotRenounceable();
    }
}
