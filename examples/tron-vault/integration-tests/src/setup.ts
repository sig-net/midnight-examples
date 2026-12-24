// The example's setup pipeline, composed from the harness's generic steps and
// the vault's own: environment check -> signet event scan bound -> wallet seeds
// + funding -> MPC keys ->
// signet signer + responder -> fakenet responder -> vault zk compile + deploy
// -> MPC response key -> USDT-like test TRC-20 + test ERC-4626 + plain test
// TRC-20 + lend defaults + allowed tokens + SunSwap V3 -> derived Tron accounts
// + funding -> MPC hand-off printout. The vitest globalSetup `setup`
// runs it via `runSetupPipeline` in vitest's main process. The MPC response
// key step runs AFTER the vault deploy: the key derives from the vault's own
// contract address, and the initialise flow pins it on-chain.

import { bytesToHex } from "@sig-net/midnight";
import { findSignerContractAddress, type WalletRegistry } from "@sig-net/midnight-contract-deploy";
import {
  appendRepoDotEnv,
  assertEnvironment,
  compileContractZk,
  deploySignetResponderStep,
  deploySignetSignerStep,
  ensureMpcResponseKey,
  ensureMpcRootKey,
  ensureMpcSecp256k1Pubkey,
  ensureSignetEventsFromBlock,
  ensureWalletSeeds,
  ensureWalletsFunded,
  explainDustSpendRejection,
  logSkip,
  optionalEnv,
  persistFakenetHandoffToDotEnv,
  printMpcServerConfig,
  runSetupPipeline,
  type SetupStep,
  startFakenetResponder,
} from "@sig-net/midnight-examples-test-harness";
import { deployVault } from "@sig-net/midnight-examples-tron-vault-deploy";
import type { TestProject } from "vitest/node";

import { ResumeVariable } from "./resume-variable.ts";
import {
  defaultTronRpcUrl,
  ensurePlainTestTrc20,
  ensureTestErc4626,
  ensureTronAddresses,
  ensureTronAllowedTokens,
  ensureTronLendDefaults,
  ensureUsdtLikeTestTrc20,
  fundTronAccounts,
} from "./tron-setup.ts";
import { ensureSunswapRouter } from "./tron-sunswap.ts";
import { resolveUserSecretKey } from "./vault-identity.ts";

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

/**
 * The vault's setup steps, in run order.
 *
 * @returns The steps the vitest globalSetup runs.
 */
export function vaultSetupSteps(): readonly SetupStep[] {
  return STEPS;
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
      "(with MPC_RESPONSE_KEY, TRON_VAULT_ADDRESS and TRON_USER_ADDRESS) to deploy a fresh pair.",
  );
}

/**
 * The env keys the setup steps populate beyond the wallet seeds, in derivation order, the order
 * they are printed and persisted in.
 */
export const VAULT_PIPELINE_KEYS = [
  "TRON_RPC_URL",
  "MPC_ROOT_KEY",
  "MPC_SECP256K1_PUBKEY",
  "MIDNIGHT_SIGNER_CONTRACT_ADDRESS",
  "MIDNIGHT_RESPONDER_CONTRACT_ADDRESS",
  "VAULT_DEPLOYER_SECRET_KEY",
  "MIDNIGHT_VAULT_CONTRACT_ADDRESS",
  "MPC_RESPONSE_KEY",
  "TRON_USDT_ADDRESS",
  "TRON_LEND_SHARE_TOKEN",
  "TRC20_ADDRESS",
  "TRON_LEND_UNDERLYING",
  "TRON_LEND_MIN_SUPPLY",
  "TRON_TOKEN_FACTORS",
  "TRON_ALLOWED_TOKENS",
  "TRON_SUNSWAP_ROUTER",
  "TRON_VAULT_ADDRESS",
  "TRON_USER_ADDRESS",
] as const;

/**
 * Deploy the vault contract by calling the deploy package's `deployVault`
 * in-process, the split deploy the `deploy` entrypoint runs, unless
 * `MIDNIGHT_VAULT_CONTRACT_ADDRESS` is set. The address is appended to `.env`
 * only once every circuit is installed, so a set address always names a whole
 * vault.
 *
 * @param env - The suite's env accumulator (the deploy reads `DEPLOYER_SEED`,
 *   `VAULT_DEPLOYER_SECRET_KEY`, `MIDNIGHT_SIGNER_CONTRACT_ADDRESS` and node config from it).
 * @param wallets - The pipeline's registry, holding the deployer wallet the funding step synced.
 * @throws {SplitDeployAfterBaseSubmitError} If installing the deferred circuits failed after
 *   the base deploy was submitted: that contract is abandoned, and the next run deploys afresh.
 * @throws {Error} If the deploy fails otherwise.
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
  // `initialise` is gated on the deployer identity the deploy seals, while the
  // flows drive the vault as the user, so seal the user's identity unless the
  // operator pinned VAULT_DEPLOYER_SECRET_KEY.
  if (!env.VAULT_DEPLOYER_SECRET_KEY) {
    env.VAULT_DEPLOYER_SECRET_KEY = bytesToHex(resolveUserSecretKey(env));
    console.log(
      "defaulted VAULT_DEPLOYER_SECRET_KEY to the user identity secret (initialise is deployer-gated)",
    );
  }
  const { contractAddress } = await explainDustSpendRejection("deploy vault contract", () =>
    deployVault(env, wallets),
  );
  env.MIDNIGHT_VAULT_CONTRACT_ADDRESS = contractAddress;
  appendRepoDotEnv(
    { MIDNIGHT_VAULT_CONTRACT_ADDRESS: contractAddress },
    `appended by the tron-vault setup (${new Date().toISOString()}): every circuit installed`,
  );
  console.log(`deployed a fresh MIDNIGHT_VAULT_CONTRACT_ADDRESS=${contractAddress}`);
  console.log(" ➜ already in .env, so the next run skips compile + deploy");
}

// Step names match what the operator greps for and what STEP_THROUGH prompts show.
const STEPS: readonly SetupStep[] = [
  [
    "environment: midnight stack reachable, compact on PATH, TRON_RPC_URL resolved",
    async (env) => {
      defaultTronRpcUrl(env);
      await assertEnvironment(env);
    },
  ],
  [
    "setup: bound the signet event scans at the Midnight tip",
    (env) => ensureSignetEventsFromBlock(env, Object.values(ResumeVariable)),
  ],
  ["setup: resolve/generate wallet seeds (root + deployer/user/mpc responder)", ensureWalletSeeds],
  ["setup: inspect role wallets and fund empty wallets", ensureWalletsFunded],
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
        rootScript: "compile:tron-vault:zk",
        keysDir: "examples/tron-vault/contract/src/managed/tron-vault/keys",
      }),
  ],
  ["setup: deploy vault contract", deployVaultContractStep],
  [
    "setup: check/derive MPC_RESPONSE_KEY for the vault contract",
    (env) => {
      ensureMpcResponseKey(env, "MIDNIGHT_VAULT_CONTRACT_ADDRESS");
    },
  ],
  ["setup: deploy the USDT-like test TRC-20 on the Tron chain", ensureUsdtLikeTestTrc20],
  ["setup: deploy the test ERC-4626 over the USDT-like test TRC-20", ensureTestErc4626],
  ["setup: deploy the plain test TRC-20 on the Tron chain", ensurePlainTestTrc20],
  ["setup: default the lend pair and the share and plain tokens' factors", ensureTronLendDefaults],
  [
    "setup: default TRON_ALLOWED_TOKENS to the two test TRC-20s and the share token",
    ensureTronAllowedTokens,
  ],
  ["setup: deploy SunSwap V3 with a pool of the two test TRC-20s", ensureSunswapRouter],
  ["setup: check/derive vault and user Tron addresses", ensureTronAddresses],
  [
    "setup: fund the derived Tron accounts (user TRX + both test TRC-20s, vault TRX)",
    fundTronAccounts,
  ],
  [
    "setup: print MPC server configuration",
    (env) => {
      printMpcServerConfig(env, VAULT_PIPELINE_KEYS);
    },
  ],
];
