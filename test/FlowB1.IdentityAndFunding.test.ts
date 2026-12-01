import { expect } from "chai";
import hre from "hardhat";

describe("Flow B1: RemzikIdentityRegistry & MockUSDC", function () {
  async function deployFixture() {
    const connection = await hre.network.create();
    const { ethers } = connection;

    const [
      deployer,
      kycManager,
      operator,
      factory,
      recoveryMgr,
      investorA,
      investorB,
      outsider,
    ] = await ethers.getSigners();

    // Deploy MockUSDC (6 decimals)
    const MockUSDC = await ethers.getContractFactory("MockUSDC", deployer);
    const usdc = await MockUSDC.deploy();
    await usdc.waitForDeployment();

    // Deploy RemzikIdentityRegistry implementation & ProxyHarness
    const Registry = await ethers.getContractFactory(
      "RemzikIdentityRegistry",
      deployer,
    );
    const impl = await Registry.deploy();
    await impl.waitForDeployment();

    const initData = Registry.interface.encodeFunctionData("initialize", []);
    const ProxyHarness = await ethers.getContractFactory(
      "ProxyHarness",
      deployer,
    );
    const proxy = await ProxyHarness.deploy(await impl.getAddress(), initData);
    await proxy.waitForDeployment();

    const registry = Registry.attach(await proxy.getAddress());

    return {
      ethers,
      registry,
      usdc,
      deployer,
      kycManager,
      operator,
      factory,
      recoveryMgr,
      investorA,
      investorB,
      outsider,
    };
  }

  it("1. Initializes roles and marks deployer as a system wallet", async function () {
    const { ethers, registry, usdc, deployer } = await deployFixture();

    expect(await usdc.decimals()).to.equal(6n);
    expect(
      await registry.hasRole(
        await registry.DEFAULT_ADMIN_ROLE(),
        deployer.address,
      ),
    ).to.equal(true);
    expect(
      await registry.hasRole(
        await registry.KYC_MANAGER_ROLE(),
        deployer.address,
      ),
    ).to.equal(true);
    expect(
      await registry.hasRole(await registry.OPERATOR_ROLE(), deployer.address),
    ).to.equal(true);
    expect(
      await registry.hasRole(
        await registry.ASSET_FACTORY_ROLE(),
        deployer.address,
      ),
    ).to.equal(true);
    expect(await registry.isSystemWallet(deployer.address)).to.equal(true);
    expect(await registry.isClearToTrade(deployer.address)).to.equal(true);

    // Re-initializing should revert
    await expect(registry.initialize()).to.revert(ethers);
  });

  it("2. Registers single and batch investors and blocks zero addresses", async function () {
    const { ethers, registry, kycManager, investorA, investorB, outsider } =
      await deployFixture();

    await registry.grantRole(
      await registry.KYC_MANAGER_ROLE(),
      kycManager.address,
    );

    // Outsider cannot register
    await expect(
      registry.connect(outsider).registerIdentity(investorA.address, true),
    ).to.revert(ethers);

    // Zero address reverts
    await expect(
      registry.connect(kycManager).registerIdentity(ethers.ZeroAddress, true),
    ).to.revert(ethers);

    // Single registration
    await expect(
      registry.connect(kycManager).registerIdentity(investorA.address, true),
    )
      .to.emit(registry, "IdentityUpdated")
      .withArgs(investorA.address, true, kycManager.address);

    expect(await registry.isClearToTrade(investorA.address)).to.equal(true);

    // Batch registration
    await registry
      .connect(kycManager)
      .batchRegisterIdentity([investorA.address, investorB.address], true);

    expect(await registry.isClearToTrade(investorB.address)).to.equal(true);
  });

  it("3. Freezes a verified investor and restores trading when unfrozen", async function () {
    const { registry, kycManager, investorA } = await deployFixture();
    await registry.grantRole(
      await registry.KYC_MANAGER_ROLE(),
      kycManager.address,
    );

    await registry
      .connect(kycManager)
      .registerIdentity(investorA.address, true);
    expect(await registry.isClearToTrade(investorA.address)).to.equal(true);

    // Freeze
    await expect(
      registry.connect(kycManager).toggleFreeze(investorA.address, true),
    )
      .to.emit(registry, "IdentityFreezeToggled")
      .withArgs(investorA.address, true, kycManager.address);

    expect(await registry.isClearToTrade(investorA.address)).to.equal(false);
    expect(await registry.getIdentityState(investorA.address)).to.deep.equal([
      true,
      true,
    ]);

    // Unfreeze
    await registry.connect(kycManager).toggleFreeze(investorA.address, false);
    expect(await registry.isClearToTrade(investorA.address)).to.equal(true);
  });

  it("4. Allows system wallets and factory/recovery roles properly", async function () {
    const {
      ethers,
      registry,
      operator,
      factory,
      recoveryMgr,
      investorA,
      outsider,
    } = await deployFixture();

    await registry.grantRole(await registry.OPERATOR_ROLE(), operator.address);
    await registry.grantRole(
      await registry.ASSET_FACTORY_ROLE(),
      factory.address,
    );

    // System wallet bypasses KYC
    await registry.connect(operator).setSystemWallet(investorA.address, true);
    expect(await registry.isClearToTrade(investorA.address)).to.equal(true);

    // Factory can whitelist treasury vault
    await registry.connect(factory).registerTreasuryByFactory(outsider.address);
    expect(await registry.isClearToTrade(outsider.address)).to.equal(true);

    // Recovery manager flow
    await expect(
      registry
        .connect(outsider)
        .setVerificationStatus(investorA.address, false),
    ).to.revert(ethers);

    await registry.connect(operator).setRecoveryManager(recoveryMgr.address);
    await registry
      .connect(recoveryMgr)
      .setVerificationStatus(investorA.address, false);
    expect(await registry.isClearToTrade(investorA.address)).to.equal(true);
  });

  it("5. Mints MockUSDC to an investor wallet", async function () {
    const { ethers, usdc, investorA } = await deployFixture();

    const amount = ethers.parseUnits("50000", 6);
    await usdc.mint(investorA.address, amount);

    expect(await usdc.balanceOf(investorA.address)).to.equal(amount);
  });
});
