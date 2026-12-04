// Deploy-and-initialise entrypoint (`yarn deploy-initialise:erc20-vault-flushless`):
// the split deploy, then the deployer-gated initialise, in one run.

import { getDeployConfig, WalletRegistry } from "@sig-net/midnight-contract-deploy";

import { deployVault } from "../src/deploy-vault.ts";
import { logDeployerFundingAddress } from "../src/deployer-run-report.ts";
import { buildEntrypointEnv } from "../src/entrypoint-env.ts";
import {
  assertInitialiseInputsPresent,
  assertNoVaultBoundPresets,
  initialiseVault,
} from "../src/initialise-vault.ts";

const env = buildEntrypointEnv();

await assertInitialiseInputsPresent(env);
assertNoVaultBoundPresets(env);

const deployConfig = getDeployConfig(env);
logDeployerFundingAddress(deployConfig);
const wallets = new WalletRegistry(deployConfig.midnightNodeConfig, env);
let contractAddress: string;
try {
  ({ contractAddress } = await deployVault(env, wallets));
  await initialiseVault(env, contractAddress, wallets);
} finally {
  await wallets.close();
}

console.log(`deployed and initialised erc20-vault-flushless at ${contractAddress}`);
