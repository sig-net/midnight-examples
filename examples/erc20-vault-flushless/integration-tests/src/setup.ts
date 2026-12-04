// The flushless example's setup pipeline: compose the ordered steps
// (environment check -> wallet seeds + root funding -> EVM chain + output
// source + trace RPC check + test token -> MPC key derivation -> signet deploy ->
// signet responder deploy -> fakenet responder hand-off -> vault zk compile +
// deploy -> MPC response key -> derived EVM addresses -> fork dealing -> MPC
// hand-off printout) from the harness's generic steps plus the vault-specific
// steps below. The vitest globalSetup `setup` runs it via `runSetupPipeline`
// in vitest's main process. The signet signer and the signet responder need
// no zk-compile step: their proving keys ship inside the published
// @sig-net/midnight-signer and @sig-net/midnight-responder packages the
// deploys read them from. The MPC response key step runs AFTER the vault
// deploy: the key derives from the vault's own contract address, and the
// initialise flow pins it on-chain.

import { bytesToHex, deriveEvmAddress, getMpcOutputCacheUrl } from "@sig-net/midnight";
import {
  deployedNetwork,
  findSignerContractAddress,
  generateHexSeed,
  getMidnightNodeConfig,
  isLocalStandaloneNetwork,
  type WalletRegistry,
} from "@sig-net/midnight-contract-deploy";
import { deriveVaultEvmAddress } from "@sig-net/midnight-examples-erc20-vault-flushless-contract";
import { deployVault } from "@sig-net/midnight-examples-erc20-vault-flushless-deploy";
import {
  appendRepoDotEnv,
  assertEnvironment,
  compileContractZk,
  deploySignetResponderStep,
  deploySignetSignerStep,
  ensureMpcResponseKey,
  ensureMpcRootKey,
  ensureMpcSecp256k1Pubkey,
  ensureWalletSeeds,
  ensureWalletsFunded,
  explainDustSpendRejection,
  logSkip,
  optionalEnv,
  persistFakenetHandoffToDotEnv,
  printMpcServerConfig,
  requireEnv,
  resolveEvmChain,
  runSetupPipeline,
  type SetupStep,
  startFakenetResponder,
} from "@sig-net/midnight-examples-test-harness";
import type { TestProject } from "vitest/node";

import { dealForkEvmAccounts, SEPOLIA_USDC } from "./fork-funding.ts";
import { assertDebugTraceAvailable } from "./observed-execution.ts";
import { OutputSource, parseOutputSource } from "./output-source.ts";
import { bearerEnv, resolveUserIdentity } from "./vault-identity.ts";

/**
 * The env keys the setup steps populate beyond the wallet seeds, in
 * derivation order, so the printout reads like the flow that produced it.
 */
export const VAULT_PIPELINE_KEYS = [
  "EVM_CHAIN_ID",
  "ERC20_ADDRESS",
  "MPC_ROOT_KEY",
  "MPC_SECP256K1_PUBKEY",
  "MIDNIGHT_SIGNER_CONTRACT_ADDRESS",
  "MIDNIGHT_RESPONDER_CONTRACT_ADDRESS",
  "VAULT_DEPLOYER_SECRET_KEY",
  "MAINTENANCE_SIGNING_KEY",
  "MIDNIGHT_VAULT_CONTRACT_ADDRESS",
  "MPC_RESPONSE_KEY",
  "EVM_VAULT_ADDRESS",
  "EVM_USER_ADDRESS",
  "EVM_BEARER_ADDRESS",
] as const;

/**
 * Deploy the vault contract by calling the deploy package's `deployVault`
 * in-process: the same function the `deploy-initialise` entrypoint runs. The
 * address is appended to `.env` the moment the base deploy is submitted, and a
 * run with `MIDNIGHT_VAULT_CONTRACT_ADDRESS` set skips the deploy.
 *
 * @param env - The suite's env accumulator (the deploy reads `DEPLOYER_SEED`,
 *   `MIDNIGHT_SIGNER_CONTRACT_ADDRESS`, `MAINTENANCE_SIGNING_KEY` and node
 *   config from it).
 * @param wallets - The pipeline's registry, holding the deployer wallet the funding step synced.
 * @throws {Error} If the deploy fails.
 */
async function deployVaultContractStep(
  env: NodeJS.ProcessEnv,
  wallets: WalletRegistry,
): Promise<void> {
  const presetAddress = env.MIDNIGHT_VAULT_CONTRACT_ADDRESS;
  if (presetAddress) {
    logSkip("deploy vault contract", `MIDNIGHT_VAULT_CONTRACT_ADDRESS is set (${presetAddress})`);
    return;
  }
  // `initialise` is deployer-gated while the flows drive the vault AS THE USER, so seal
  // the user's identity as the deployer's unless the operator pinned one.
  if (!env.VAULT_DEPLOYER_SECRET_KEY) {
    env.VAULT_DEPLOYER_SECRET_KEY = bytesToHex(resolveUserIdentity(env).secretKey);
    console.log(
      "defaulted VAULT_DEPLOYER_SECRET_KEY to the user identity secret (initialise is deployer-gated)",
    );
  }
  if (
    !env.MAINTENANCE_SIGNING_KEY &&
    isLocalStandaloneNetwork(getMidnightNodeConfig(env).networkId)
  ) {
    env.MAINTENANCE_SIGNING_KEY = generateHexSeed();
    console.log("generated a MAINTENANCE_SIGNING_KEY for the local split deploy");
  }
  const { contractAddress } = await explainDustSpendRejection("deploy vault contract", () =>
    deployVault(env, wallets, (baseAddress) => {
      env.MIDNIGHT_VAULT_CONTRACT_ADDRESS = baseAddress;
      appendRepoDotEnv(
        { MIDNIGHT_VAULT_CONTRACT_ADDRESS: baseAddress },
        `appended by the erc20-vault-flushless setup (${new Date().toISOString()}): base deploy submitted`,
      );
      console.log(`appended MIDNIGHT_VAULT_CONTRACT_ADDRESS=${baseAddress} to .env`);
    }),
  );
  console.log(`deployed a fresh MIDNIGHT_VAULT_CONTRACT_ADDRESS=${contractAddress}`);
}

/**
 * Ensure `EVM_VAULT_ADDRESS` matches the vault's derived EVM account, deriving
 * it when absent. The derivation is the contract package's
 * {@link deriveVaultEvmAddress}, the same one the deploy package's
 * `resolveInitialiseConfig` seals on-chain, so this step and the initialise
 * agree by construction.
 *
 * @param env - The suite's env accumulator.
 * @throws {Error} If a preset `EVM_VAULT_ADDRESS` mismatches the derivation.
 */
function ensureVaultEvmAddress(env: NodeJS.ProcessEnv): void {
  const expectedAddress = deriveVaultEvmAddress(
    requireEnv(env, "MPC_SECP256K1_PUBKEY"),
    requireEnv(env, "MIDNIGHT_VAULT_CONTRACT_ADDRESS"),
  );
  if (env.EVM_VAULT_ADDRESS) {
    console.log(`Found EVM_VAULT_ADDRESS in the environment as ${env.EVM_VAULT_ADDRESS}`);
    // Case-insensitive: an EVM address is EIP-55 checksummed, so the same
    // account differs only in case between one speller and another.
    if (env.EVM_VAULT_ADDRESS.toLowerCase() !== expectedAddress.toLowerCase()) {
      throw new Error(
        `EVM_VAULT_ADDRESS should be derived from MPC_SECP256K1_PUBKEY + vault contract address: expected ${expectedAddress}, found ${env.EVM_VAULT_ADDRESS}`,
      );
    }
    logSkip("check/derive vault EVM address", `EVM_VAULT_ADDRESS is set correctly`);
    return;
  }
  env.EVM_VAULT_ADDRESS = expectedAddress;
  console.log(`derived a fresh EVM_VAULT_ADDRESS=${expectedAddress}`);
  console.log(` ➜ the vault's own EVM account (path "vault")`);
  console.log(
    ` ➜ fund it with ETH for gas before running withdrawals (automatic on the local dev chain)`,
  );
  console.log(
    ` ➜ 💡 Set as EVM_VAULT_ADDRESS in the environment to skip this step on the next run`,
  );
}

/**
 * Ensure a depositor's derived EVM account (`MPC_SECP256K1_PUBKEY` + vault contract
 * address, path = the hex rendering of the depositor's identity commitment) is in
 * `addressEnvVar`, deriving it when absent.
 *
 * @param env - The suite's env accumulator.
 * @param identityEnv - The environment the depositor's identity resolves from.
 * @param addressEnvVar - The variable holding the depositor's EVM address.
 * @throws {Error} If a preset address mismatches the derivation.
 */
function ensureDepositorEvmAddress(
  env: NodeJS.ProcessEnv,
  identityEnv: NodeJS.ProcessEnv,
  addressEnvVar: string,
): void {
  const expectedAddress = deriveEvmAddress(
    requireEnv(env, "MPC_SECP256K1_PUBKEY"),
    requireEnv(env, "MIDNIGHT_VAULT_CONTRACT_ADDRESS"),
    resolveUserIdentity(identityEnv).commitmentHex,
  );
  const preset = env[addressEnvVar];
  if (preset) {
    if (preset.toLowerCase() !== expectedAddress.toLowerCase()) {
      throw new Error(
        `${addressEnvVar} should be derived from MPC_SECP256K1_PUBKEY + vault contract + identity: expected ${expectedAddress}, found ${preset}`,
      );
    }
    logSkip(`check/derive ${addressEnvVar}`, `${addressEnvVar} is set correctly`);
    return;
  }
  env[addressEnvVar] = expectedAddress;
  console.log(`derived a fresh ${addressEnvVar}=${expectedAddress}`);
}

/**
 * Default `EVM_RPC_URL` to the local docker compose `evm` service when unset
 * — the same local-stack defaulting lib gives the Midnight endpoints, so a
 * fresh clone runs green with an empty environment. Any real chain must be
 * set explicitly.
 *
 * @param env - The suite's env accumulator.
 */
function defaultEvmRpcUrl(env: NodeJS.ProcessEnv): void {
  if (!env.EVM_RPC_URL) {
    env.EVM_RPC_URL = "http://127.0.0.1:8545";
    console.log(`defaulted EVM_RPC_URL=${env.EVM_RPC_URL} (the local docker compose evm service)`);
  }
}

/**
 * The output cache the SDK publishes for the run's network: what
 * `RESPOND_OUTPUT_SOURCE=mpc-cache` reads when `MPC_OUTPUT_CACHE_URL` is
 * unset.
 *
 * @param env - The suite's env accumulator (`NETWORK_ID` and its overrides).
 * @returns The published cache URL.
 * @throws {Error} On the local stack, which has no published cache, or on a
 *   deployed network the SDK publishes none for yet.
 */
function publishedMpcOutputCacheUrl(env: NodeJS.ProcessEnv): string {
  const deployed = deployedNetwork(getMidnightNodeConfig(env).networkId);
  if (deployed === undefined) {
    throw new Error(
      `RESPOND_OUTPUT_SOURCE=${OutputSource.MPCCache} on the local stack needs MPC_OUTPUT_CACHE_URL: ` +
        "no cache is published for it (the compose fakenet serves one at http://127.0.0.1:3040/v1/fakenet)",
    );
  }
  return getMpcOutputCacheUrl(deployed);
}

/**
 * Default `RESPOND_OUTPUT_SOURCE` to the EVM node's trace when unset: the
 * attestation polls then recompute each attested output from the mined
 * transaction. A run against an MPC with an output cache sets `mpc-cache`,
 * reading the cache the SDK publishes for the network unless
 * `MPC_OUTPUT_CACHE_URL` names one (the local fakenet's simulation, say), and
 * a set value is validated here so a misconfiguration fails before anything
 * is deployed.
 *
 * @param env - The suite's env accumulator.
 * @throws {Error} If `RESPOND_OUTPUT_SOURCE` names no source, or names the
 *   cache on a network with neither `MPC_OUTPUT_CACHE_URL` nor a published
 *   cache.
 */
function ensureRespondOutputSource(env: NodeJS.ProcessEnv): void {
  if (!env.RESPOND_OUTPUT_SOURCE) {
    env.RESPOND_OUTPUT_SOURCE = OutputSource.EVMNode;
    console.log(
      `defaulted RESPOND_OUTPUT_SOURCE=${env.RESPOND_OUTPUT_SOURCE} (attested outputs recomputed from the EVM node's trace)`,
    );
    return;
  }
  const source = parseOutputSource(env.RESPOND_OUTPUT_SOURCE);
  if (source === OutputSource.MPCCache) {
    const cacheUrl = optionalEnv(env, "MPC_OUTPUT_CACHE_URL") ?? publishedMpcOutputCacheUrl(env);
    logSkip(
      "default RESPOND_OUTPUT_SOURCE",
      `RESPOND_OUTPUT_SOURCE is set (${source}): attested outputs read from ${cacheUrl}`,
    );
    return;
  }
  logSkip("default RESPOND_OUTPUT_SOURCE", `RESPOND_OUTPUT_SOURCE is set (${source})`);
}

/**
 * Refuse an `EVM_RPC_URL` without `debug_traceTransaction` when the attestation
 * polls recompute attested outputs from the trace. Under `mpc-cache` every poll
 * reads the MPC's output cache, so a non-tracing endpoint is accepted.
 *
 * @param env - The suite's env accumulator (reads `RESPOND_OUTPUT_SOURCE` and `EVM_RPC_URL`).
 * @throws {Error} If the source is the EVM node and the endpoint refuses the method.
 */
async function verifyTraceRpc(env: NodeJS.ProcessEnv): Promise<void> {
  if (parseOutputSource(requireEnv(env, "RESPOND_OUTPUT_SOURCE")) === OutputSource.MPCCache) {
    logSkip(
      "verify EVM_RPC_URL serves debug_traceTransaction",
      `RESPOND_OUTPUT_SOURCE=${OutputSource.MPCCache}: every attestation poll reads the MPC's output cache`,
    );
    return;
  }
  await assertDebugTraceAvailable(requireEnv(env, "EVM_RPC_URL"));
}

/**
 * Default `ERC20_ADDRESS` to real Sepolia USDC — the suite runs against a Sepolia fork, so the
 * token is the real (unmintable) USDC rather than a locally deployed test token. Any other
 * ERC20 with a standard balance mapping (dealable by storage write) can be pinned explicitly.
 *
 * @param env - The suite's env accumulator.
 */
function ensureErc20Address(env: NodeJS.ProcessEnv): void {
  if (env.ERC20_ADDRESS) {
    logSkip("default ERC20_ADDRESS", `ERC20_ADDRESS is set (${env.ERC20_ADDRESS})`);
    return;
  }
  env.ERC20_ADDRESS = SEPOLIA_USDC;
  console.log(
    `defaulted ERC20_ADDRESS=${SEPOLIA_USDC} (real Sepolia USDC, the suite forks Sepolia)`,
  );
}

/**
 * Refuse a kept vault that no signet signer is named for. A vault seals its
 * signer at deploy, so a signer deployed beside a kept vault is one the vault
 * never notifies, and every signature poll would time out.
 *
 * @param env - The suite's env accumulator.
 * @throws {Error} If `MIDNIGHT_VAULT_CONTRACT_ADDRESS` is set while neither
 *   `MIDNIGHT_SIGNER_CONTRACT_ADDRESS` nor the SDK names a signet signer.
 */
export function assertKeptVaultNamesItsSigner(env: NodeJS.ProcessEnv): void {
  const vaultContractAddress = optionalEnv(env, "MIDNIGHT_VAULT_CONTRACT_ADDRESS");
  if (vaultContractAddress === undefined || findSignerContractAddress(env) !== undefined) {
    return;
  }
  throw new Error(
    `MIDNIGHT_VAULT_CONTRACT_ADDRESS is set (${vaultContractAddress}) but MIDNIGHT_SIGNER_CONTRACT_ADDRESS is not: ` +
      "the vault notifies only the signet signer sealed into it at deploy. Set " +
      "MIDNIGHT_SIGNER_CONTRACT_ADDRESS to that signer, or unset MIDNIGHT_VAULT_CONTRACT_ADDRESS " +
      "(with MPC_RESPONSE_KEY, EVM_VAULT_ADDRESS and EVM_USER_ADDRESS) to deploy a fresh pair.",
  );
}

// Step names match what the operator greps for and what STEP_THROUGH prompts show.
const STEPS: readonly SetupStep[] = [
  [
    "environment: midnight stack reachable, compact on PATH, EVM_RPC_URL resolved",
    async (env) => {
      defaultEvmRpcUrl(env);
      await assertEnvironment(env);
    },
  ],
  [
    "setup: resolve/generate wallet seeds (root + deployer/user/mpc responder/bearer)",
    ensureWalletSeeds,
  ],
  ["setup: inspect role wallets and fund empty wallets", ensureWalletsFunded],
  ["setup: resolve EVM chain id from EVM_RPC_URL", resolveEvmChain],
  ["setup: default RESPOND_OUTPUT_SOURCE to the EVM node's trace", ensureRespondOutputSource],
  ["setup: verify EVM_RPC_URL serves debug_traceTransaction", verifyTraceRpc],
  ["setup: default ERC20_ADDRESS to real Sepolia USDC", ensureErc20Address],
  ["setup: check/derive MPC root key", ensureMpcRootKey],
  [
    "setup: check/derive MPC_SECP256K1_PUBKEY public key",
    (env) => {
      ensureMpcSecp256k1Pubkey(env);
    },
  ],
  [
    "setup: deploy signet signer",
    async (env, wallets) => {
      assertKeptVaultNamesItsSigner(env);
      await deploySignetSignerStep(env, wallets);
    },
  ],
  ["setup: deploy signet responder", deploySignetResponderStep],
  ["setup: persist fakenet hand-off values to .env (append-only)", persistFakenetHandoffToDotEnv],
  ["setup: start the fakenet responder (docker compose)", startFakenetResponder],
  [
    "setup: compile vault contract with proving keys",
    (env) =>
      compileContractZk(env, {
        addressEnvVar: "MIDNIGHT_VAULT_CONTRACT_ADDRESS",
        rootScript: "compile:erc20-vault-flushless:zk",
        keysDir: "examples/erc20-vault-flushless/contract/src/managed/erc20-vault-flushless/keys",
      }),
  ],
  ["setup: deploy vault contract", deployVaultContractStep],
  [
    "setup: check/derive MPC_RESPONSE_KEY for the vault contract",
    (env) => {
      ensureMpcResponseKey(env, "MIDNIGHT_VAULT_CONTRACT_ADDRESS");
    },
  ],
  ["setup: check/derive vault EVM address", ensureVaultEvmAddress],
  [
    "setup: check/derive the depositors' EVM addresses",
    (env) => {
      ensureDepositorEvmAddress(env, env, "EVM_USER_ADDRESS");
      ensureDepositorEvmAddress(env, bearerEnv(env), "EVM_BEARER_ADDRESS");
    },
  ],
  [
    "setup: deal derived EVM accounts (ETH + real USDC on an anvil fork, funding hints on a real chain)",
    dealForkEvmAccounts,
  ],
  [
    "setup: print MPC server configuration",
    (env) => {
      printMpcServerConfig(env, VAULT_PIPELINE_KEYS);
    },
  ],
];

/**
 * The vitest globalSetup entrypoint: run the example's setup pipeline and
 * provide the populated env accumulator to the flow-test workers.
 *
 * @param project - The vitest project handed to globalSetup.
 * @throws {Error} Whatever the first failing step throws (aborting the whole run).
 */
export async function setup(project: TestProject): Promise<void> {
  await runSetupPipeline(project, STEPS);
}
