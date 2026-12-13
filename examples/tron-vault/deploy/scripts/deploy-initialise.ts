// Deploys a fresh tron-vault and configures it in one run, printing the address it deployed.

import { getDeployConfig, WalletRegistry } from "@sig-net/midnight-contract-deploy";

import {
  assertNoVaultBoundPresets,
  assertVaultConfigurationInputs,
  configureVault,
} from "../src/configure-vault.ts";
import { deployVault } from "../src/deploy-vault.ts";
import { logDeployerFundingAddress } from "../src/deployer-run-report.ts";
import { buildEntrypointEnv } from "../src/entrypoint-env.ts";

const env = buildEntrypointEnv();

const preflight = await assertVaultConfigurationInputs(env);
assertNoVaultBoundPresets(env);

const deployConfig = getDeployConfig(env);
logDeployerFundingAddress(deployConfig);
// One registry for the run, so the deployer wallet syncs once.
const wallets = new WalletRegistry(deployConfig.midnightNodeConfig, env);
let contractAddress: string;
try {
  ({ contractAddress } = await deployVault(env, wallets));
  await configureVault(env, contractAddress, wallets, preflight);
} finally {
  await wallets.close();
}

console.log("\n==================== DONE ====================");
console.log(`MIDNIGHT_VAULT_CONTRACT_ADDRESS=${contractAddress}`);
console.log("================================================");
