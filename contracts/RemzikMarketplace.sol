// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts-upgradeable/access/OwnableUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";

interface IIdentityRegistry {
    function isClearToTrade(address account) external view returns (bool);
}

interface IPriceOracle {
    function getPriceBand(address token) external view returns (uint256, uint256);
}

/**
 * @title RemzikMarketplace
 * @notice UUPS Upgradeable secondary marketplace with escrowed 18-decimal tranche tokens,
 *         6-decimal payment token pricing, atomic on-chain settlement, and owner-controlled
 *         off-chain escrow release.
 */
contract RemzikMarketplace is Initializable, UUPSUpgradeable, OwnableUpgradeable {
    using SafeERC20 for IERC20;

    uint256 private constant TOKEN_SCALE = 1e18;
    uint256 private constant PAYMENT_TO_TOKEN_SCALE = 1e12; // 6-dec payment -> 18-dec price

    IIdentityRegistry public registry;
    IPriceOracle public priceOracle;

    struct Listing {
        address seller;
        address token;          // 18-decimal RemzikAssetToken address
        address paymentToken;   // 6-decimal payment token (e.g., MockUSDC)
        uint256 amount;         // 18-decimal token amount escrowed in marketplace
        uint256 pricePerUnit;   // Price per 1 full token unit in paymentToken decimals (6)
        bool active;
    }

    mapping(string => Listing) public listings;
    mapping(address => bool) public acceptedPaymentTokens;

    uint256 private _status;
    uint256 private constant _NOT_ENTERED = 1;
    uint256 private constant _ENTERED = 2;

    event ListingCreated(
        string indexed listingId,
        address indexed seller,
        address token,
        address paymentToken,
        uint256 amount,
        uint256 pricePerUnit
    );
    event ListingCancelled(string indexed listingId, address indexed seller);
    event TradeExecuted(
        string indexed listingId,
        address indexed seller,
        address indexed buyer,
        address paymentToken,
        uint256 paymentAmount,
        uint256 tokenAmount
    );

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    function initialize(
        address _registry,
        address _priceOracle,
        address initialOwner
    ) external initializer {
        require(_registry != address(0), "Registry cannot be zero address");
        require(_priceOracle != address(0), "Oracle cannot be zero address");
        require(initialOwner != address(0), "Owner cannot be zero address");

        __Ownable_init(initialOwner);
        _status = _NOT_ENTERED;

        registry = IIdentityRegistry(_registry);
        priceOracle = IPriceOracle(_priceOracle);
    }

    modifier nonReentrant() {
        require(_status != _ENTERED, "ReentrancyGuard: reentrant call");
        _status = _ENTERED;
        _;
        _status = _NOT_ENTERED;
    }

    function setPaymentTokenStatus(address token, bool status) external onlyOwner {
        require(token != address(0), "Invalid token address");
        acceptedPaymentTokens[token] = status;
    }

    function _checkPriceBand(
        address token,
        uint256 totalPayment6Dec,
        uint256 amount18Dec
    ) internal view {
        require(amount18Dec > 0, "Invalid amount");
        (uint256 minPerToken, uint256 maxPerToken) = priceOracle.getPriceBand(token);
        if (minPerToken == 0 && maxPerToken == 0) {
            return;
        }

        uint256 pricePerToken18 = (totalPayment6Dec * TOKEN_SCALE * PAYMENT_TO_TOKEN_SCALE) / amount18Dec;

        uint256 buffer = minPerToken / 100;
        uint256 effectiveMin = (minPerToken > buffer) ? (minPerToken - buffer) : 0;
        uint256 effectiveMax = maxPerToken + buffer;

        require(
            pricePerToken18 >= effectiveMin && pricePerToken18 <= effectiveMax,
            "Price outside permitted band"
        );
    }

    function createListing(
        string calldata listingId,
        address token,
        address paymentToken,
        uint256 amount,
        uint256 pricePerUnit
    ) external nonReentrant {
        require(bytes(listingId).length > 0, "Empty listingId");
        require(listings[listingId].seller == address(0), "Listing already exists");
        require(registry.isClearToTrade(msg.sender), "Seller not verified");
        require(acceptedPaymentTokens[paymentToken], "Payment token not accepted");
        require(amount > 0, "Amount must be greater than zero");
        require(pricePerUnit > 0, "Price must be greater than zero");

        IERC20(token).safeTransferFrom(msg.sender, address(this), amount);

        listings[listingId] = Listing({
            seller: msg.sender,
            token: token,
            paymentToken: paymentToken,
            amount: amount,
            pricePerUnit: pricePerUnit,
            active: true
        });

        emit ListingCreated(listingId, msg.sender, token, paymentToken, amount, pricePerUnit);
    }

    function cancelListing(string calldata listingId) external nonReentrant {
        Listing storage listing = listings[listingId];
        require(listing.active, "Listing inactive");
        require(msg.sender == listing.seller || msg.sender == owner(), "Unauthorized");

        listing.active = false;
        IERC20(listing.token).safeTransfer(listing.seller, listing.amount);

        emit ListingCancelled(listingId, listing.seller);
    }

    function executeOnChainTrade(
        string calldata listingId,
        uint256 purchaseAmount
    ) external nonReentrant {
        Listing storage listing = listings[listingId];

        require(listing.active, "Listing inactive");
        require(msg.sender != listing.seller, "Seller cannot buy own listing");
        require(purchaseAmount > 0 && purchaseAmount <= listing.amount, "Invalid purchase amount");
        require(registry.isClearToTrade(msg.sender), "Buyer not verified");
        require(registry.isClearToTrade(listing.seller), "Seller not verified");

        (bool success, bytes memory data) = listing.token.staticcall(abi.encodeWithSignature("paused()"));
        require(success, "Marketplace: Failed to check token pause status");
        bool isPaused = abi.decode(data, (bool));
        require(!isPaused, "Marketplace: Token is paused due to emergency liquidation");

        uint256 totalPayment = (purchaseAmount * listing.pricePerUnit) / TOKEN_SCALE;
        require(totalPayment > 0, "Payment too small");

        _checkPriceBand(listing.token, totalPayment, purchaseAmount);

        if (purchaseAmount == listing.amount) {
            listing.active = false;
        } else {
            listing.amount -= purchaseAmount;
        }

        IERC20(listing.paymentToken).safeTransferFrom(msg.sender, listing.seller, totalPayment);
        IERC20(listing.token).safeTransfer(msg.sender, purchaseAmount);

        emit TradeExecuted(
            listingId,
            listing.seller,
            msg.sender,
            listing.paymentToken,
            totalPayment,
            purchaseAmount
        );
    }

    function releaseOffChainEscrowTrade(
        string calldata listingId,
        address buyer,
        uint256 tokenAmount
    ) external onlyOwner nonReentrant {
        require(buyer != address(0), "Invalid buyer address");
        Listing storage listing = listings[listingId];
        require(listing.active, "Listing inactive");
        require(tokenAmount > 0 && tokenAmount <= listing.amount, "Invalid token amount");
        require(registry.isClearToTrade(buyer), "Buyer not verified");
        require(registry.isClearToTrade(listing.seller), "Seller not verified");

        if (tokenAmount == listing.amount) {
            listing.active = false;
        } else {
            listing.amount -= tokenAmount;
        }

        IERC20(listing.token).safeTransfer(buyer, tokenAmount);

        emit TradeExecuted(
            listingId,
            listing.seller,
            buyer,
            address(0),
            0,
            tokenAmount
        );
    }

    function getListing(string calldata listingId) external view returns (Listing memory) {
        return listings[listingId];
    }

    function updatePriceOracle(address _newOracle) external onlyOwner {
        require(_newOracle != address(0), "Invalid address");
        priceOracle = IPriceOracle(_newOracle);
    }

    function _authorizeUpgrade(address newImplementation) internal override onlyOwner {}

    uint256[47] private __gap;
}