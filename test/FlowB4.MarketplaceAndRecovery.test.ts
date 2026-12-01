import { expect } from "chai";
import hre from "hardhat";

describe("Flow B4: RemzikMarketplace & RecoveryManager", function () {
  async function deployB4Fixture() {
    const connection = await hre.network.create();
    const { ethers } = connection;

    const [deployer, seller, buyer, newRecoveryWallet, outsider] =
      await ethers.getSigners();

    // 1. MockUSDC (6 decimals)
    const MockUSDC = await ethers.getContractFactory("MockUSDC", deployer);
    const usdc = await MockUSDC.deploy();
    await usdc.waitForDeployment();

    // 2. PriceOracle
    const PriceOracle = await ethers.getContractFactory(
      "PriceOracle",
      deployer,
    );
    const oracle = await PriceOracle.deploy();
    await oracle.waitForDeployment();

    // 3. RemzikIdentityRegistry behind ProxyHarness
    const ProxyHarness = await ethers.getContractFactory(
      "ProxyHarness",
      deployer,
    );
    const Registry = await ethers.getContractFactory(
      "RemzikIdentityRegistry",
      deployer,
    );
    const registryImpl = await Registry.deploy();
    await registryImpl.waitForDeployment();
    const registryProxy = await ProxyHarness.deploy(
      await registryImpl.getAddress(),
      Registry.interface.encodeFunctionData("initialize", []),
    );
    await registryProxy.waitForDeployment();
    const registry = Registry.attach(await registryProxy.getAddress());

    // 4. RecoveryManager behind ProxyHarness
    const RecoveryManager = await ethers.getContractFactory(
      "RecoveryManager",
      deployer,
    );
    const recImpl = await RecoveryManager.deploy();
    await recImpl.waitForDeployment();
    const recProxy = await ProxyHarness.deploy(
      await recImpl.getAddress(),
      RecoveryManager.interface.encodeFunctionData("initialize", [
        await registry.getAddress(),
        deployer.address,
      ]),
    );
    await recProxy.waitForDeployment();
    const recoveryManager = RecoveryManager.attach(await recProxy.getAddress());

    // 5. RemzikMarketplace behind ProxyHarness
    const Marketplace = await ethers.getContractFactory(
      "RemzikMarketplace",
      deployer,
    );
    const mktImpl = await Marketplace.deploy();
    await mktImpl.waitForDeployment();
    const mktProxy = await ProxyHarness.deploy(
      await mktImpl.getAddress(),
      Marketplace.interface.encodeFunctionData("initialize", [
        await registry.getAddress(),
        await oracle.getAddress(),
        deployer.address,
      ]),
    );
    await mktProxy.waitForDeployment();
    const marketplace = Marketplace.attach(await mktProxy.getAddress());

    // 6. Deployers + AssetFactory + TreasuryVault
    const TokenDeployer = await ethers.getContractFactory(
      "TokenDeployer",
      deployer,
    );
    const tokenDeployer = await TokenDeployer.deploy();
    await tokenDeployer.waitForDeployment();

    const GovDeployer = await ethers.getContractFactory(
      "GovDeployer",
      deployer,
    );
    const govDeployer = await GovDeployer.deploy();
    await govDeployer.waitForDeployment();

    const TreasuryVault = await ethers.getContractFactory(
      "TreasuryVault",
      deployer,
    );
    const vaultImpl = await TreasuryVault.deploy();
    await vaultImpl.waitForDeployment();

    const Factory = await ethers.getContractFactory(
      "AssetFactoryUpgradeable",
      deployer,
    );
    const factoryImpl = await Factory.deploy();
    await factoryImpl.waitForDeployment();
    const factoryProxy = await ProxyHarness.deploy(
      await factoryImpl.getAddress(),
      Factory.interface.encodeFunctionData("initialize", [
        await registry.getAddress(),
        await recoveryManager.getAddress(),
        await tokenDeployer.getAddress(),
        await govDeployer.getAddress(),
        deployer.address,
      ]),
    );
    await factoryProxy.waitForDeployment();
    const factory = Factory.attach(await factoryProxy.getAddress());

    // Wire roles & addresses
    await registry
      .connect(deployer)
      .grantRole(
        await registry.ASSET_FACTORY_ROLE(),
        await factory.getAddress(),
      );
    await registry
      .connect(deployer)
      .setRecoveryManager(await recoveryManager.getAddress());

    await factory
      .connect(deployer)
      .setTreasuryVaultImplementation(await vaultImpl.getAddress());
    await factory
      .connect(deployer)
      .setDefaultStablecoin(await usdc.getAddress());
    await factory
      .connect(deployer)
      .setMarketplace(await marketplace.getAddress());

    await marketplace
      .connect(deployer)
      .setPaymentTokenStatus(await usdc.getAddress(), true);

    // Register seller & buyer in registry
    await registry.connect(deployer).registerIdentity(seller.address, true);
    await registry.connect(deployer).registerIdentity(buyer.address, true);

    // Deploy an asset pod
    const TokenFactory = await ethers.getContractFactory(
      "RemzikAssetToken",
      deployer,
    );
    const MockGovFactory = await ethers.getContractFactory(
      "MockGovernanceHarness",
      deployer,
    );

    const totalShares = ethers.parseUnits("50000", 6);
    const tokenArgs = ethers.AbiCoder.defaultAbiCoder().encode(
      ["string", "string", "string", "address", "address", "address"],
      [
        "Remzik Marketplace Pod",
        "RMZ-MP",
        "ipfs://mp-pod",
        await registry.getAddress(),
        deployer.address,
        await factory.getAddress(),
      ],
    );
    const govArgs = ethers.AbiCoder.defaultAbiCoder().encode(
      ["address"],
      [deployer.address],
    );

    const tx = await factory
      .connect(deployer)
      .deployAssetWithBytecode(
        TokenFactory.bytecode,
        tokenArgs,
        MockGovFactory.bytecode,
        govArgs,
        "Marketplace Pod",
        totalShares,
        ethers.id("JEDDAH-MP-POD"),
        deployer.address,
      );
    const receipt = await tx.wait();
    const parsed = factory.interface.parseLog(
      receipt!.logs.find((l: any) => {
        try {
          return factory.interface.parseLog(l)?.name === "AssetPodDeployed";
        } catch {
          return false;
        }
      })!,
    );

    const token = TokenFactory.attach(parsed!.args.tokenAddress);
    const vault = TreasuryVault.attach(parsed!.args.treasuryAddress);

    // Give seller 1,000 asset tokens via vault deposit
    const seedAmt = ethers.parseUnits("1000", 6);
    await usdc.mint(seller.address, seedAmt);
    await usdc.connect(seller).approve(await vault.getAddress(), seedAmt);
    await vault.connect(seller).deposit(await usdc.getAddress(), seedAmt);

    // Set oracle price band around 1e18 (1.0 USDC per token in 18-decimal oracle scale)
    await oracle
      .connect(deployer)
      .setPriceBand(
        await token.getAddress(),
        ethers.parseEther("0.9"),
        ethers.parseEther("1.1"),
      );

    return {
      ethers,
      usdc,
      oracle,
      registry,
      recoveryManager,
      marketplace,
      token,
      vault,
      deployer,
      seller,
      buyer,
      newRecoveryWallet,
      outsider,
    };
  }

  it("1. Creates listing in escrow, executes on-chain trade, and supports listing cancellation", async function () {
    const { ethers, usdc, marketplace, token, seller, buyer } =
      await deployB4Fixture();

    const mktAddr = await marketplace.getAddress();
    const tokenAddr = await token.getAddress();
    const usdcAddr = await usdc.getAddress();

    const listAmt = ethers.parseUnits("400", 6);
    const pricePerUnit = ethers.parseUnits("1", 6); // 1 USDC per token

    // Seller approves & creates listing
    await token.connect(seller).approve(mktAddr, listAmt);
    await expect(
      marketplace
        .connect(seller)
        .createListing("LIST-1", tokenAddr, usdcAddr, listAmt, pricePerUnit),
    ).to.emit(marketplace, "ListingCreated");

    expect(await token.balanceOf(mktAddr)).to.equal(listAmt);

    // Buyer buys 250 tokens -> pays 250 USDC
    const buyAmt = ethers.parseUnits("250", 6);
    const expectedCost = buyAmt * pricePerUnit; // 250 * 1e6
    await usdc.mint(buyer.address, expectedCost);
    await usdc.connect(buyer).approve(mktAddr, expectedCost);

    await expect(
      marketplace.connect(buyer).executeOnChainTrade("LIST-1", buyAmt),
    ).to.emit(marketplace, "TradeExecuted");

    expect(await token.balanceOf(buyer.address)).to.equal(buyAmt);
    expect(await usdc.balanceOf(seller.address)).to.equal(expectedCost);

    // Seller cancels remaining 150 tokens -> returned to seller (1000 - 250 = 750)
    await expect(marketplace.connect(seller).cancelListing("LIST-1")).to.emit(
      marketplace,
      "ListingCancelled",
    );
    expect(await token.balanceOf(seller.address)).to.equal(
      ethers.parseUnits("750", 6),
    );
  });

  it("2. Recovers tokens from oldWallet to newWallet and updates KYC verification statuses", async function () {
    const {
      ethers,
      registry,
      recoveryManager,
      token,
      deployer,
      seller,
      newRecoveryWallet,
      outsider,
    } = await deployB4Fixture();

    const tokenAddr = await token.getAddress();
    const recoverAmt = ethers.parseUnits("300", 6);

    // Outsider cannot call recoverWallet
    await expect(
      recoveryManager
        .connect(outsider)
        .recoverWallet(
          tokenAddr,
          seller.address,
          newRecoveryWallet.address,
          recoverAmt,
        ),
    ).to.revert(ethers);

    // Deployer (AGENT_ROLE) executes recovery
    await expect(
      recoveryManager
        .connect(deployer)
        .recoverWallet(
          tokenAddr,
          seller.address,
          newRecoveryWallet.address,
          recoverAmt,
        ),
    ).to.emit(recoveryManager, "WalletRecovered");

    // Tokens moved from seller to newRecoveryWallet
    expect(await token.balanceOf(newRecoveryWallet.address)).to.equal(
      recoverAmt,
    );
    expect(await token.balanceOf(seller.address)).to.equal(
      ethers.parseUnits("700", 6),
    );

    // oldWallet unverified, newRecoveryWallet verified
    const [oldVerified] = await registry.getIdentityState(seller.address);
    const [newVerified] = await registry.getIdentityState(
      newRecoveryWallet.address,
    );
    expect(oldVerified).to.equal(false);
    expect(newVerified).to.equal(true);
  });
});
