import { expect } from "chai";
import hre from "hardhat";

describe("Flow B2: AssetFactory, TokenDeployer, RemzikAssetToken & TreasuryVault", function () {
  async function deployB2Fixture() {
    const connection = await hre.network.create();
    const { ethers } = connection;

    const [deployer, recoveryMgr, marketplace, investorA, investorB, outsider] =
      await ethers.getSigners();

    // 1. MockUSDC (6 decimals)
    const MockUSDC = await ethers.getContractFactory("MockUSDC", deployer);
    const usdc = await MockUSDC.deploy();
    await usdc.waitForDeployment();

    // 2. RemzikIdentityRegistry behind ProxyHarness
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

    // 3. TokenDeployer & GovDeployer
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

    // 4. TreasuryVault implementation
    const TreasuryVault = await ethers.getContractFactory(
      "TreasuryVault",
      deployer,
    );
    const vaultImpl = await TreasuryVault.deploy();
    await vaultImpl.waitForDeployment();

    // 5. AssetFactoryUpgradeable behind ProxyHarness
    const Factory = await ethers.getContractFactory(
      "AssetFactoryUpgradeable",
      deployer,
    );
    const factoryImpl = await Factory.deploy();
    await factoryImpl.waitForDeployment();

    const factoryInitData = Factory.interface.encodeFunctionData("initialize", [
      await registry.getAddress(),
      recoveryMgr.address,
      await tokenDeployer.getAddress(),
      await govDeployer.getAddress(),
      deployer.address,
    ]);
    const factoryProxy = await ProxyHarness.deploy(
      await factoryImpl.getAddress(),
      factoryInitData,
    );
    await factoryProxy.waitForDeployment();
    const factory = Factory.attach(await factoryProxy.getAddress());

    // 6. Wire roles & factory configuration (matching scripts/deploy.ts)
    await registry
      .connect(deployer)
      .grantRole(
        await registry.ASSET_FACTORY_ROLE(),
        await factory.getAddress(),
      );
    await factory
      .connect(deployer)
      .setTreasuryVaultImplementation(await vaultImpl.getAddress());
    await factory
      .connect(deployer)
      .setDefaultStablecoin(await usdc.getAddress());
    await factory.connect(deployer).setMarketplace(marketplace.address);

    // Verify investorA
    await registry.connect(deployer).registerIdentity(investorA.address, true);

    return {
      ethers,
      usdc,
      registry,
      factory,
      deployer,
      recoveryMgr,
      marketplace,
      investorA,
      investorB,
      outsider,
    };
  }

  async function deploySamplePod(
    ethers: any,
    factory: any,
    deployer: any,
    name: string,
    symbol: string,
    totalShares: bigint,
    propertyTag: string,
  ) {
    const TokenFactory = await ethers.getContractFactory(
      "RemzikAssetToken",
      deployer,
    );
    const MockGovFactory = await ethers.getContractFactory(
      "MockGovernanceHarness",
      deployer,
    );

    const tokenArgs = ethers.AbiCoder.defaultAbiCoder().encode(
      ["string", "string", "string", "address", "address", "address"],
      [
        name,
        symbol,
        `ipfs://${propertyTag.toLowerCase()}`,
        await factory.registry(),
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
        name,
        totalShares,
        ethers.id(propertyTag),
        deployer.address,
      );
    const receipt = await tx.wait();

    let tokenAddress = "";
    let treasuryAddress = "";
    let governanceAddress = "";

    for (const log of receipt!.logs) {
      try {
        const parsed = factory.interface.parseLog(log);
        if (parsed?.name === "AssetPodDeployed") {
          tokenAddress = parsed.args.tokenAddress;
          treasuryAddress = parsed.args.treasuryAddress;
          governanceAddress = parsed.args.governanceAddress;
        }
      } catch {
        // skip unrelated logs
      }
    }

    const token = TokenFactory.attach(tokenAddress);
    const vault = (
      await ethers.getContractFactory("TreasuryVault", deployer)
    ).attach(treasuryAddress);
    const gov = MockGovFactory.attach(governanceAddress);

    return {
      token,
      vault,
      gov,
      tokenAddress,
      treasuryAddress,
      governanceAddress,
    };
  }

  it("1. Deploys an asset pod and wires vault, roles, and governance link", async function () {
    const {
      ethers,
      factory,
      registry,
      usdc,
      deployer,
      recoveryMgr,
      marketplace,
    } = await deployB2Fixture();

    const totalShares = ethers.parseUnits("100000", 6);
    const {
      token,
      vault,
      gov,
      tokenAddress,
      treasuryAddress,
      governanceAddress,
    } = await deploySamplePod(
      ethers,
      factory,
      deployer,
      "Remzik Jeddah Pod 1",
      "RMZ-J1",
      totalShares,
      "JEDDAH-POD-1",
    );

    expect(tokenAddress).to.properAddress;
    expect(treasuryAddress).to.properAddress;
    expect(governanceAddress).to.properAddress;

    // Total shares minted into TreasuryVault
    expect(await token.balanceOf(treasuryAddress)).to.equal(totalShares);

    // Factory MINTER_ROLE revoked after minting
    expect(
      await token.hasRole(
        await token.MINTER_ROLE(),
        await factory.getAddress(),
      ),
    ).to.equal(false);

    // Bonded roles & references
    expect(
      await token.hasRole(await token.GOVERNANCE_ROLE(), governanceAddress),
    ).to.equal(true);
    expect(
      await token.hasRole(await token.RECOVERY_ROLE(), recoveryMgr.address),
    ).to.equal(true);
    expect(
      await token.hasRole(
        await token.COMPLIANCE_BYPASS_ROLE(),
        marketplace.address,
      ),
    ).to.equal(true);
    expect(await gov.token()).to.equal(tokenAddress);
    expect(await vault.acceptedStablecoins(await usdc.getAddress())).to.equal(
      true,
    );
    expect(await registry.isClearToTrade(treasuryAddress)).to.equal(true);
  });

  it("2. Lets a KYC-verified investor deposit USDC for fractional tokens and blocks unverified users", async function () {
    const { ethers, factory, usdc, deployer, investorA, investorB } =
      await deployB2Fixture();

    const totalShares = ethers.parseUnits("50000", 6);
    const { token, vault, treasuryAddress } = await deploySamplePod(
      ethers,
      factory,
      deployer,
      "Remzik Jeddah Pod 2",
      "RMZ-J2",
      totalShares,
      "JEDDAH-POD-2",
    );

    const depositAmt = ethers.parseUnits("2500", 6);
    await usdc.mint(investorA.address, depositAmt);
    await usdc.connect(investorA).approve(treasuryAddress, depositAmt);

    await expect(
      vault.connect(investorA).deposit(await usdc.getAddress(), depositAmt),
    ).to.emit(vault, "StablecoinDeposited");

    expect(await usdc.balanceOf(treasuryAddress)).to.equal(depositAmt);
    expect(await token.balanceOf(investorA.address)).to.equal(depositAmt);
    expect(await vault.totalVaultDeposits()).to.equal(depositAmt);

    // Unverified investorB cannot deposit
    const badAmt = ethers.parseUnits("100", 6);
    await usdc.mint(investorB.address, badAmt);
    await usdc.connect(investorB).approve(treasuryAddress, badAmt);

    await expect(
      vault.connect(investorB).deposit(await usdc.getAddress(), badAmt),
    ).to.revert(ethers);
  });

  it("3. Enforces transfer compliance between investors and allows operator token release", async function () {
    const {
      ethers,
      factory,
      registry,
      usdc,
      deployer,
      investorA,
      investorB,
      outsider,
    } = await deployB2Fixture();

    const totalShares = ethers.parseUnits("50000", 6);
    const { token, vault, treasuryAddress } = await deploySamplePod(
      ethers,
      factory,
      deployer,
      "Remzik Jeddah Pod 3",
      "RMZ-J3",
      totalShares,
      "JEDDAH-POD-3",
    );

    const depositAmt = ethers.parseUnits("1000", 6);
    await usdc.mint(investorA.address, depositAmt);
    await usdc.connect(investorA).approve(treasuryAddress, depositAmt);
    await vault.connect(investorA).deposit(await usdc.getAddress(), depositAmt);

    // Transfer to unverified investorB reverts
    await expect(
      token
        .connect(investorA)
        .transfer(investorB.address, ethers.parseUnits("200", 6)),
    ).to.revert(ethers);

    // Verify investorB via deployer (KYC_MANAGER_ROLE) and transfer succeeds
    await registry.connect(deployer).registerIdentity(investorB.address, true);
    await token
      .connect(investorA)
      .transfer(investorB.address, ethers.parseUnits("200", 6));
    expect(await token.balanceOf(investorB.address)).to.equal(
      ethers.parseUnits("200", 6),
    );

    // Operator (deployer) can release fractional tokens from vault to verified outsider
    await registry.connect(deployer).registerIdentity(outsider.address, true);
    const releaseAmt = ethers.parseUnits("500", 6);
    await expect(
      vault
        .connect(deployer)
        .releaseTokens(await token.getAddress(), outsider.address, releaseAmt),
    ).to.emit(vault, "TokensReleased");
    expect(await token.balanceOf(outsider.address)).to.equal(releaseAmt);
  });
});
