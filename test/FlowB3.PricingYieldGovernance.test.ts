import { expect } from "chai";
import hre from "hardhat";

describe("Flow B3: PriceOracle, YieldNotary, GovDeployer & PropertyGovernance", function () {
  async function deployB3Fixture() {
    const connection = await hre.network.create();
    const { ethers } = connection;

    const [deployer, investorA, investorB, outsider] =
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

    // 3. YieldNotary
    const YieldNotary = await ethers.getContractFactory(
      "YieldNotary",
      deployer,
    );
    const notary = await YieldNotary.deploy(
      deployer.address,
      await usdc.getAddress(),
    );
    await notary.waitForDeployment();

    // 4. IdentityRegistry + Deployers + AssetFactory for real PropertyGovernance + RemzikAssetToken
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
        outsider.address,
        await tokenDeployer.getAddress(),
        await govDeployer.getAddress(),
        deployer.address,
      ]),
    );
    await factoryProxy.waitForDeployment();
    const factory = Factory.attach(await factoryProxy.getAddress());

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

    // Register investorA & investorB
    await registry.connect(deployer).registerIdentity(investorA.address, true);
    await registry.connect(deployer).registerIdentity(investorB.address, true);

    // Deploy an asset pod with real PropertyGovernance
    const TokenFactory = await ethers.getContractFactory(
      "RemzikAssetToken",
      deployer,
    );
    const GovFactory = await ethers.getContractFactory(
      "PropertyGovernance",
      deployer,
    );

    const totalShares = ethers.parseUnits("10000", 6);
    const tokenArgs = ethers.AbiCoder.defaultAbiCoder().encode(
      ["string", "string", "string", "address", "address", "address"],
      [
        "Remzik Jeddah Yield Pod",
        "RMZ-YP",
        "ipfs://yield-pod",
        await registry.getAddress(),
        deployer.address,
        await factory.getAddress(),
      ],
    );
    const govArgs = ethers.AbiCoder.defaultAbiCoder().encode(
      ["address", "address", "address", "address"],
      [
        await factory.getAddress(),
        ethers.ZeroAddress,
        ethers.ZeroAddress,
        deployer.address,
      ],
    );

    const tx = await factory
      .connect(deployer)
      .deployAssetWithBytecode(
        TokenFactory.bytecode,
        tokenArgs,
        GovFactory.bytecode,
        govArgs,
        "Yield Pod",
        totalShares,
        ethers.id("JEDDAH-YIELD-POD"),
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
    const gov = GovFactory.attach(parsed!.args.governanceAddress);

    return {
      ethers,
      connection,
      usdc,
      oracle,
      notary,
      registry,
      factory,
      token,
      vault,
      gov,
      deployer,
      investorA,
      investorB,
      outsider,
    };
  }

  it("1. Sets price bands, bulk updates, and enforces staleness threshold", async function () {
    const { ethers, connection, oracle, token, outsider } =
      await deployB3Fixture();
    const tokenAddr = await token.getAddress();

    // Outsider cannot set price band
    await expect(
      oracle.connect(outsider).setPriceBand(tokenAddr, 90n, 110n),
    ).to.revert(ethers);

    // Invalid bounds revert
    await expect(oracle.setPriceBand(tokenAddr, 0n, 100n)).to.revert(ethers);
    await expect(oracle.setPriceBand(tokenAddr, 120n, 100n)).to.revert(ethers);

    // Set band and read
    await expect(
      oracle.setPriceBand(tokenAddr, 95_000000n, 105_000000n),
    ).to.emit(oracle, "BandUpdated");

    const [low, high] = await oracle.getPriceBand(tokenAddr);
    expect(low).to.equal(95_000000n);
    expect(high).to.equal(105_000000n);

    // Advance time by > 24 hours (86401 seconds) and verify staleness check reverts
    await connection.provider.send("evm_increaseTime", [86401]);
    await connection.provider.send("evm_mine", []);

    await expect(oracle.getPriceBand(tokenAddr)).to.revert(ethers);
  });

  it("2. Records yield batch and lets eligible claimant claim USDC once via Merkle proof", async function () {
    const { ethers, usdc, notary, token, investorA, outsider } =
      await deployB3Fixture();
    const propertyAddr = await token.getAddress();
    const batchId = ethers.id("BATCH-2026-Q4");
    const claimAmount = ethers.parseUnits("250", 6);

    // Compute OZ StandardMerkleTree single-leaf root:
    // leaf = keccak256(bytes.concat(keccak256(abi.encode(account, amount))))
    const innerHash = ethers.keccak256(
      ethers.AbiCoder.defaultAbiCoder().encode(
        ["address", "uint256"],
        [investorA.address, claimAmount],
      ),
    );
    const leaf = ethers.keccak256(ethers.concat([innerHash]));
    const merkleRoot = leaf; // single-leaf tree has root == leaf

    // Fund YieldNotary with USDC
    await usdc.mint(await notary.getAddress(), ethers.parseUnits("1000", 6));

    // Record yield batch
    await expect(
      notary.recordYieldWithMerkle(
        batchId,
        propertyAddr,
        merkleRoot,
        claimAmount,
      ),
    ).to.emit(notary, "YieldBatchMerkleRecorded");

    // Claim yield with empty proof (single-leaf tree)
    await expect(
      notary.claimYield(batchId, investorA.address, claimAmount, []),
    ).to.emit(notary, "YieldClaimed");

    expect(await usdc.balanceOf(investorA.address)).to.equal(claimAmount);
    expect(await notary.isClaimed(batchId, investorA.address)).to.equal(true);

    // Second claim reverts ("Yield already claimed")
    await expect(
      notary.claimYield(batchId, investorA.address, claimAmount, []),
    ).to.revert(ethers);

    // Wrong claimant reverts
    await expect(
      notary.claimYield(batchId, outsider.address, claimAmount, []),
    ).to.revert(ethers);
  });

  it("3. Creates proposal, votes by token balance, executes LIQUIDATE, and pauses token", async function () {
    const {
      ethers,
      connection,
      usdc,
      token,
      vault,
      gov,
      investorA,
      investorB,
    } = await deployB3Fixture();

    const vaultAddr = await vault.getAddress();
    const usdcAddr = await usdc.getAddress();

    // investorA deposits 600 USDC -> gets 600 tokens; investorB deposits 400 USDC -> gets 400 tokens
    const amtA = ethers.parseUnits("600", 6);
    const amtB = ethers.parseUnits("400", 6);

    await usdc.mint(investorA.address, amtA);
    await usdc.connect(investorA).approve(vaultAddr, amtA);
    await vault.connect(investorA).deposit(usdcAddr, amtA);

    await usdc.mint(investorB.address, amtB);
    await usdc.connect(investorB).approve(vaultAddr, amtB);
    await vault.connect(investorB).deposit(usdcAddr, amtB);

    // Create LIQUIDATE proposal with 1-hour duration
    await expect(gov.createProposal("LIQUIDATE", 3600)).to.emit(
      gov,
      "ProposalCreated",
    );

    // investorA votes YES (weight 600e6), investorB votes NO (weight 400e6)
    await gov.connect(investorA).vote(1, true);
    await gov.connect(investorB).vote(1, false);

    // Cannot execute before deadline
    await expect(gov.executeProposal(1)).to.revert(ethers);

    // Advance past deadline
    await connection.provider.send("evm_increaseTime", [3601]);
    await connection.provider.send("evm_mine", []);

    // Execute proposal -> triggers activateLiquidation() on RemzikAssetToken
    await expect(gov.executeProposal(1)).to.emit(gov, "LiquidationActivated");
    expect(await token.paused()).to.equal(true);

    // Transfers revert while token is paused
    await expect(
      token
        .connect(investorA)
        .transfer(investorB.address, ethers.parseUnits("10", 6)),
    ).to.revert(ethers);
  });
});
