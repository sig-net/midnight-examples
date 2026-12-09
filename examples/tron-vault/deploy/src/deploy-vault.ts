// The vault's split deploy: a base deploy carrying one circuit, then one maintenance update per
// remaining circuit, since verifier keys are large. The MPC response key derives from the new
// contract's own address, so `initialise` pins it after the deploy (see initialise-vault.ts).

import { randomBytes } from "node:crypto";

import {
  type IndexerPublicDataProvider,
  indexerPublicDataProvider,
} from "@midnight-ntwrk/midnight-js-indexer-public-data-provider";
import * as ledger from "@midnightntwrk/ledger-v9";
import { contractAddressFromHex } from "@sig-net/midnight";
import {
  ensureFeeReady,
  envOrUndefined,
  estimateUnprovenTransactionFee,
  formatDust,
  getDeployConfig,
  getFaucetUrl,
  isLocalStandaloneNetwork,
  type MidnightNodeConfig,
  type NetworkId,
  parseIdentitySecretKey,
  type RegisteredWallet,
  resolveSignerContractAddress,
  submitUnprovenTransaction,
  type TransactionIdentifier,
  WalletRegistry,
} from "@sig-net/midnight-contract-deploy";
import {
  buildDeployTransactionDeferring,
  buildMaintenanceInsertTransaction,
  type DeferredCircuit,
  SplitDeployAfterBaseSubmitError,
  type SplitDeployTransaction,
} from "@sig-net/midnight-examples-lib";
import {
  createVaultPrivateState,
  pureCircuits,
} from "@sig-net/midnight-examples-tron-vault-contract";

import { announceDeployerRun, logDeployerBalance } from "./deployer-run-report.ts";
import { assertVaultKeysPresent, vaultCompiledContract } from "./vault-contract-binding.ts";

/**
 * Deploy the vault contract: read config from `env`, derive the deployer identity, build and
 * prove the base deploy transaction, submit it through a synced wallet, then install every
 * deferred circuit by a maintenance update. Progress is logged to the console.
 *
 * The deployer identity comes from `VAULT_DEPLOYER_SECRET_KEY` (falling back to the
 * `DEPLOYER_SEED` bytes): its commitment is sealed into the contract as `deployer`, and the same
 * secret must answer the `callerSecretKey` witness to pass the gate of `initialise` and
 * `addAllowedToken`.
 *
 * @param env - Environment providing `DEPLOYER_SEED`, `VAULT_DEPLOYER_SECRET_KEY`,
 *   `MAINTENANCE_SIGNING_KEY` and the deploy SDK's Midnight node configuration, plus
 *   `MIDNIGHT_SIGNER_CONTRACT_ADDRESS` where the SDK publishes no signet signer for the network
 *   (see `resolveSignerContractAddress`). Defaults to `process.env`.
 * @param wallets - A registry to take the deployer wallet from, when the caller keeps wallets
 *   open across steps. Without one, a private registry is opened for this deploy and closed
 *   after it.
 * @returns The deployed contract address and base deploy transaction id.
 * @throws {WalletUnfundedError} If the deployer wallet holds neither NIGHT nor DUST: the error
 *   carries the wallet's NIGHT receive address to fund.
 * @throws {Error} If the vault's zk keys are missing (see {@link assertVaultKeysPresent}), no
 *   signet signer resolves, `MAINTENANCE_SIGNING_KEY` is missing on a deployed network, the fee
 *   of the base deploy plus one add per deferred circuit does not generate in spendable DUST
 *   after registering the wallet's NIGHT, or the base deploy submission fails.
 * @throws {SplitDeployAfterBaseSubmitError} If installing the deferred circuits fails after the
 *   base deploy was submitted: a rerun would deploy a second contract, so callers must not
 *   retry on it.
 */
export async function deployVault(
  env: Record<string, string | undefined> = process.env,
  wallets?: WalletRegistry,
): Promise<VaultDeployment> {
  assertVaultKeysPresent();
  const deployConfig = getDeployConfig(env);
  const { networkId } = deployConfig.midnightNodeConfig;
  const deployEnv = resolveMaintenanceEnv(env, networkId);
  const registry = wallets ?? new WalletRegistry(deployConfig.midnightNodeConfig, env);
  try {
    const secretKey = parseIdentitySecretKey(
      "VAULT_DEPLOYER_SECRET_KEY",
      env,
      deployConfig.deployerSeed,
    );
    const deployerCommitment = pureCircuits.userCommitment(secretKey);
    const signet = resolveSignerContractAddress(env);
    const signetSigner = contractAddressFromHex(signet.value);

    announceDeployerRun(
      `deploying tron-vault to ${networkId}`,
      env,
      deployConfig,
      { MIDNIGHT_SIGNER_CONTRACT_ADDRESS: signet.value },
      wallets === undefined,
    );
    const deployer = await registry.wallet(deployConfig.deployerSeed, "deployer");
    logDeployerBalance(await deployer.facade.waitForSyncedState(), deployer.keys, networkId);

    const deployTransaction = await buildDeployTransactionDeferring(
      vaultCompiledContract,
      networkId,
      deployer.keys.shieldedSecretKeys.coinPublicKey,
      deployEnv,
      createVaultPrivateState(secretKey),
      BASE_DEPLOY_CIRCUITS,
      deployerCommitment,
      signetSigner,
    );
    const { contractAddress, deferred } = deployTransaction;
    console.log(`contract address (pre-submit): ${contractAddress}`);
    console.log(
      `base deploy registers ${String(BASE_DEPLOY_CIRCUITS.length)} circuit(s); ` +
        `deferring ${String(deferred.length)} for maintenance adds`,
    );

    const transactionCount: number = 1 + deferred.length;
    const feeBudget: bigint = await estimateVaultDeploymentFee(
      deployTransaction,
      networkId,
      deployEnv,
      (transaction: Uint8Array): Promise<bigint> =>
        estimateUnprovenTransactionFee(deployer.facade, transaction),
    );
    console.log(
      `estimated fee budget: ${formatDust(feeBudget)} DUST for ${String(transactionCount)} individually priced transactions (balancing fees additional)`,
    );
    const state = await deployer.facade.waitForSyncedState();
    await ensureFeeReady(
      deployer.facade,
      deployer.keys,
      state,
      networkId,
      getFaucetUrl(env, networkId),
      feeBudget,
      DEPLOY_FUNDING_TIMEOUT_MS,
    );
    const txId = await submitUnprovenTransaction(
      deployer.facade,
      deployer.keys,
      deployTransaction.serializedTransaction,
    );
    console.log(`submitted base deploy tx ${txId}`);
    console.log(`deployed tron-vault base at ${contractAddress}`);

    try {
      await addDeferredCircuits(
        deployConfig.midnightNodeConfig,
        deployEnv,
        deployer,
        networkId,
        contractAddress,
        deferred,
      );
    } catch (error) {
      throw new SplitDeployAfterBaseSubmitError(
        `installing the deferred circuits on ${contractAddress} failed after its base deploy ` +
          "was submitted",
        { cause: error },
      );
    }
    console.log(
      `deployed tron-vault at ${contractAddress} ` +
        `(all ${String(deferred.length + BASE_DEPLOY_CIRCUITS.length)} circuits installed)`,
    );

    return { contractAddress, txId };
  } finally {
    if (wallets === undefined) await registry.close();
  }
}

/** The outcome of a successful vault deployment. */
export interface VaultDeployment {
  /** Address of the deployed vault contract on Midnight. */
  readonly contractAddress: string;
  /** Identifier of the submitted base deploy transaction. */
  readonly txId: TransactionIdentifier;
}

const BASE_DEPLOY_CIRCUITS: readonly string[] = ["initialise"];

const MINUTE_MS = 60_000;
// Funding must finish within the base intent's 30-minute lifetime.
const DEPLOY_FUNDING_TIMEOUT_MS: number = 20 * MINUTE_MS;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Price the base deployment and every deferred verifier-key insertion individually, each
 * insertion bound to the maintenance counter it will run at. Balancing inputs and later price
 * changes can increase the submitted fees.
 *
 * @param deployment - The base transaction and deferred verifier keys, in install order.
 * @param networkId - The deployment network.
 * @param env - The maintenance signing key for the deferred insertions.
 * @param estimateFee - Price one serialized unproven transaction in SPECKs.
 * @returns The combined estimated fee in SPECKs.
 * @throws {Error} If the base transaction contains no deployment or an estimate fails.
 */
export async function estimateVaultDeploymentFee(
  deployment: SplitDeployTransaction,
  networkId: NetworkId,
  env: Record<string, string | undefined>,
  estimateFee: (transaction: Uint8Array) => Promise<bigint>,
): Promise<bigint> {
  const transaction: ledger.UnprovenTransaction = ledger.Transaction.deserialize(
    "signature",
    "pre-proof",
    "pre-binding",
    deployment.serializedTransaction,
  );
  const base = [...(transaction.intents?.values() ?? [])]
    .flatMap((intent) => intent.actions)
    .find((action): action is ledger.ContractDeploy => action instanceof ledger.ContractDeploy);
  if (!base) throw new Error("fee estimation requires a base contract deployment");
  const state: ledger.ContractState = base.initialState;
  let total: bigint = await estimateFee(deployment.serializedTransaction);
  for (const { circuitId, verifierKey } of deployment.deferred) {
    const { serializedTransaction } = buildMaintenanceInsertTransaction(
      networkId,
      env,
      deployment.contractAddress,
      circuitId,
      verifierKey,
      state.serialize(),
    );
    total += await estimateFee(serializedTransaction);
    const authority: ledger.ContractMaintenanceAuthority = state.maintenanceAuthority;
    state.maintenanceAuthority = new ledger.ContractMaintenanceAuthority(
      authority.committee,
      authority.threshold,
      authority.counter + 1n,
    );
  }
  return total;
}

/**
 * Resolve the environment the deploy signs its maintenance updates with. On a deployed network
 * `MAINTENANCE_SIGNING_KEY` is required: it becomes the contract's sealed maintenance authority,
 * the only way to add or replace a circuit later. The local standalone chain is throwaway, so an
 * ephemeral key is generated into a COPY of `env`, never the caller's map.
 *
 * @param env - The caller's environment.
 * @param networkId - The network the deploy targets.
 * @returns `env` itself, or a copy carrying a generated ephemeral key.
 * @throws {Error} If a deployed network has no `MAINTENANCE_SIGNING_KEY`.
 */
function resolveMaintenanceEnv(
  env: Record<string, string | undefined>,
  networkId: NetworkId,
): Record<string, string | undefined> {
  if (envOrUndefined(env, "MAINTENANCE_SIGNING_KEY")) return env;
  if (!isLocalStandaloneNetwork(networkId)) {
    throw new Error(
      `MAINTENANCE_SIGNING_KEY is required on "${networkId}". The split deploy installs most ` +
        "circuits via maintenance updates, and the key signing them becomes the contract's sealed " +
        "maintenance authority, the only way to add or replace a circuit later. Set it to 32 " +
        "bytes of hex (0x optional) and KEEP it.",
    );
  }
  console.log("generated an ephemeral MAINTENANCE_SIGNING_KEY for the local split deploy");
  return { ...env, MAINTENANCE_SIGNING_KEY: randomBytes(32).toString("hex") };
}

/**
 * Install the circuits deferred from the base deploy via one maintenance update each, in the
 * order given, waiting for the authority counter to advance between them so every update binds
 * to the current counter. Each update waits for the deployer's facade to hold that update's
 * estimated fee, and is signed by the `MAINTENANCE_SIGNING_KEY` authority sealed at deploy.
 *
 * @param nodeConfig - The Midnight stack config (node and indexer endpoints, network id).
 * @param env - The environment carrying the `MAINTENANCE_SIGNING_KEY` that signs each update.
 * @param deployer - The deployer's started wallet, which pays the update fees.
 * @param networkId - The network the updates target.
 * @param contractAddress - The deployed base contract's address.
 * @param deferred - The circuits to add.
 * @throws {WalletUnfundedError} If the deployer wallet holds neither NIGHT nor DUST before an add.
 * @throws {Error} If the base deploy never indexes, an update's fee does not generate in
 *   spendable DUST after registering the wallet's NIGHT, or an add's counter never advances.
 */
async function addDeferredCircuits(
  nodeConfig: MidnightNodeConfig,
  env: Record<string, string | undefined>,
  deployer: RegisteredWallet,
  networkId: NetworkId,
  contractAddress: string,
  deferred: readonly DeferredCircuit[],
): Promise<void> {
  if (deferred.length === 0) return;
  const pdp = indexerPublicDataProvider({
    queryURL: nodeConfig.indexerUrl,
    subscriptionURL: nodeConfig.indexerWsUrl,
  });
  try {
    await addDeferredCircuitsThrough(pdp, env, deployer, networkId, contractAddress, deferred);
  } finally {
    // The provider holds a WebSocket that would otherwise keep the entrypoint alive.
    await pdp.dispose();
  }
}

// The body of {@link addDeferredCircuits}, against a provider the caller disposes.
async function addDeferredCircuitsThrough(
  pdp: IndexerPublicDataProvider,
  env: Record<string, string | undefined>,
  deployer: RegisteredWallet,
  networkId: NetworkId,
  contractAddress: string,
  deferred: readonly DeferredCircuit[],
): Promise<void> {
  const indexDeadline = Date.now() + 5 * MINUTE_MS;
  while (!(await readContractState(pdp, contractAddress))) {
    if (Date.now() > indexDeadline) {
      throw new Error(`base deploy ${contractAddress} was not indexed within 5 minutes`);
    }
    await sleep(3000);
  }

  for (const { circuitId, verifierKey } of deferred) {
    const current = await readContractState(pdp, contractAddress);
    if (!current) throw new Error(`contract state for ${contractAddress} vanished mid-deploy`);
    console.log(`[${circuitId}] maintenance-add at counter ${current.counter.toString()}`);

    const { serializedTransaction } = buildMaintenanceInsertTransaction(
      networkId,
      env,
      contractAddress,
      circuitId,
      verifierKey,
      current.serialized,
    );
    const fee = await estimateUnprovenTransactionFee(deployer.facade, serializedTransaction);
    console.log(`[${circuitId}] estimated fee: ${formatDust(fee)} DUST`);
    const state = await deployer.facade.waitForSyncedState();
    await ensureFeeReady(
      deployer.facade,
      deployer.keys,
      state,
      networkId,
      getFaucetUrl(env, networkId),
      fee,
      DEPLOY_FUNDING_TIMEOUT_MS,
    );
    const txId = await submitUnprovenTransaction(
      deployer.facade,
      deployer.keys,
      serializedTransaction,
    );
    const target = current.counter + 1n;
    console.log(`[${circuitId}] maintenance tx ${txId}, waiting for counter ${target.toString()}`);

    const deadline = Date.now() + 5 * MINUTE_MS;
    for (;;) {
      await sleep(5000);
      const now = await readContractState(pdp, contractAddress);
      if (now && now.counter >= target) {
        console.log(`[${circuitId}] confirmed at counter ${now.counter.toString()}`);
        break;
      }
      if (Date.now() > deadline) {
        throw new Error(`[${circuitId}] timed out waiting for counter ${target.toString()}`);
      }
    }
  }
}

/**
 * Read the live contract state's serialized bytes and authority counter, or undefined if the
 * contract is not yet on the indexer.
 *
 * @param pdp - The indexer public-data provider.
 * @param contractAddress - The contract address to read.
 * @returns The serialized state and its maintenance-authority counter, or undefined.
 */
async function readContractState(
  pdp: IndexerPublicDataProvider,
  contractAddress: string,
): Promise<{ serialized: Uint8Array; counter: bigint } | undefined> {
  const read = await pdp.queryContractState(contractAddress);
  if (!read) return undefined;
  const serialized = read.contractState.serialize();
  const counter = ledger.ContractState.deserialize(serialized).maintenanceAuthority.counter;
  return { serialized, counter };
}
