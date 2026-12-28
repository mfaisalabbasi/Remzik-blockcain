// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/access/AccessControlUpgradeable.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

interface IRemzikIdentityRegistry {
    function isClearToTrade(address investor) external view returns (bool);
}

contract TreasuryVault is
    Initializable,
    UUPSUpgradeable,
    AccessControlUpgradeable,
    ReentrancyGuard
{
    using SafeERC20 for IERC20;

    bytes32 public constant UPGRADER_ROLE = keccak256("UPGRADER_ROLE");
    bytes32 public constant OPERATOR_ROLE = keccak256("OPERATOR_ROLE");

    IRemzikIdentityRegistry public identityRegistry;

    // The specific property ID this vault belongs to
    bytes32 public propertyId;

    // Address of the fractional property token (`RemzikAssetToken`)
    address public assetToken;

    mapping(address => bool) public acceptedStablecoins;
    uint256 public totalVaultDeposits;

    // --- Appended UUPS storage (must stay below existing variables) ---
    // Price of 1 whole assetToken expressed in `stableDecimals` units.
    // Example: 10 SAR/token with 6-decimal stablecoin => 10_000_000.
    // 0 = legacy 1:1 decimal-scaled mode (backwards-compatible fallback).
    uint256 public tokenPriceInStableUnits;
    mapping(address => uint256) public stablecoinPriceInUnits;

    event StablecoinDeposited(
        address indexed investor,
        bytes32 indexed propertyId,
        address indexed stablecoin,
        uint256 amount,
        uint256 tokensTransferred,
        uint256 timestamp
    );
    event StablecoinUpdated(address indexed stablecoin, bool status);
    event TokenPriceUpdated(uint256 newPriceInStableUnits);
    event StablecoinPriceUpdated(address indexed stablecoin, uint256 priceInUnits);
    event FundsWithdrawn(address indexed token, address indexed recipient, uint256 amount);
    event AssetTokenUpdated(address indexed newToken);
    event TokensReleased(address indexed token, address indexed to, uint256 amount);

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    function initialize(
        address _registry,
        address _admin,
        bytes32 _propertyId,
        address _assetToken,
        address _defaultStablecoin
    ) public initializer {
        __AccessControl_init();

        _grantRole(DEFAULT_ADMIN_ROLE, _admin);
        _grantRole(UPGRADER_ROLE, _admin);
        _grantRole(OPERATOR_ROLE, _admin);

        require(_registry != address(0), "Invalid registry");
        require(_assetToken != address(0), "Invalid asset token address");

        identityRegistry = IRemzikIdentityRegistry(_registry);
        propertyId = _propertyId;
        assetToken = _assetToken;

        if (_defaultStablecoin != address(0)) {
            acceptedStablecoins[_defaultStablecoin] = true;
            emit StablecoinUpdated(_defaultStablecoin, true);
        }

        emit AssetTokenUpdated(_assetToken);
    }

    function setAssetToken(address _assetToken) external onlyRole(DEFAULT_ADMIN_ROLE) {
        require(_assetToken != address(0), "Invalid token address");
        assetToken = _assetToken;
        emit AssetTokenUpdated(_assetToken);
    }

    function setTokenPriceInStableUnits(uint256 _priceInStableUnits) external onlyRole(DEFAULT_ADMIN_ROLE) {
        tokenPriceInStableUnits = _priceInStableUnits;
        emit TokenPriceUpdated(_priceInStableUnits);
    }

    function setStablecoinPriceInUnits(address stablecoin, uint256 _priceInUnits)
        external
        onlyRole(DEFAULT_ADMIN_ROLE)
    {
        require(stablecoin != address(0), "Invalid stablecoin");
        stablecoinPriceInUnits[stablecoin] = _priceInUnits;
        emit StablecoinPriceUpdated(stablecoin, _priceInUnits);
    }

    function scaleDecimals(uint256 amount, uint8 fromDecimals, uint8 toDecimals) public pure returns (uint256) {
        if (fromDecimals == toDecimals) {
            return amount;
        }
        if (fromDecimals < toDecimals) {
            return amount * (10 ** (toDecimals - fromDecimals));
        }
        return amount / (10 ** (fromDecimals - toDecimals));
    }

    function previewDeposit(address stablecoin, uint256 amount) public view returns (uint256 tokensOut) {
        if (amount == 0 || assetToken == address(0)) {
            return 0;
        }

        uint8 stableDecimals = IERC20Metadata(stablecoin).decimals();
        uint8 tokenDecimals = IERC20Metadata(assetToken).decimals();

        uint256 unitPrice = stablecoinPriceInUnits[stablecoin];
        if (unitPrice == 0) {
            unitPrice = tokenPriceInStableUnits;
        }

        if (unitPrice == 0) {
            return scaleDecimals(amount, stableDecimals, tokenDecimals);
        }

        // tokensOut = (amount * 10^tokenDecimals) / unitPrice
        // where `amount` and `unitPrice` are both in `stableDecimals` units.
        return (amount * (10 ** tokenDecimals)) / unitPrice;
    }

    function deposit(address stablecoin, uint256 amount) external nonReentrant {
        require(acceptedStablecoins[stablecoin], "Stablecoin not accepted");
        require(amount > 0, "Amount must be greater than zero");
        require(assetToken != address(0), "Asset token not configured");

        require(
            identityRegistry.isClearToTrade(msg.sender),
            "TreasuryVault: Investor not KYC verified"
        );

        uint256 tokensToTransfer = previewDeposit(stablecoin, amount);
        require(tokensToTransfer > 0, "Scaled token amount is zero");

        uint256 vaultTokenBalance = IERC20(assetToken).balanceOf(address(this));
        require(vaultTokenBalance >= tokensToTransfer, "TreasuryVault: Insufficient asset token balance");

        IERC20(stablecoin).safeTransferFrom(msg.sender, address(this), amount);

        totalVaultDeposits += amount;

        IERC20(assetToken).safeTransfer(msg.sender, tokensToTransfer);

        emit StablecoinDeposited(
            msg.sender,
            propertyId,
            stablecoin,
            amount,
            tokensToTransfer,
            block.timestamp
        );
    }

    function setStablecoinStatus(address stablecoin, bool status) external onlyRole(DEFAULT_ADMIN_ROLE) {
        acceptedStablecoins[stablecoin] = status;
        emit StablecoinUpdated(stablecoin, status);
    }

    function withdrawFunds(address token, address recipient, uint256 amount) external onlyRole(DEFAULT_ADMIN_ROLE) {
        IERC20(token).safeTransfer(recipient, amount);
        emit FundsWithdrawn(token, recipient, amount);
    }

    function releaseTokens(address token, address to, uint256 amount) external onlyRole(OPERATOR_ROLE) {
        require(token == assetToken, "Invalid asset token");
        require(amount > 0, "Amount must be greater than zero");
        IERC20(token).safeTransfer(to, amount);
        emit TokensReleased(token, to, amount);
    }

    function _authorizeUpgrade(address newImplementation) internal override onlyRole(UPGRADER_ROLE) {}
}