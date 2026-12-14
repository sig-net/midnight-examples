// Brings a configured tron-vault up on the local stack and appends every value the run generated
// to `.env` under the names the e2e suite reads, so a rerun on the same stack deploys nothing.

import { buildBaseEnv } from "@sig-net/midnight-examples-lib";
import {
  banner,
  persistToDotEnv,
  requireEnv,
  runSetupSteps,
  type SetupStep,
  testHeader,
} from "@sig-net/midnight-examples-test-harness";
import { configureVault } from "@sig-net/midnight-examples-tron-vault-deploy";

import { VAULT_PIPELINE_KEYS, vaultSetupSteps } from "../src/setup.ts";

// Configuring runs as a step so it shares the registry whose wallets the funding step synced.
const configureStep: SetupStep = [
  "configure: initialise, list tokens, fees, lend pair and swap router",
  async (env, wallets) => {
    const configuration = await configureVault(
      env,
      requireEnv(env, "MIDNIGHT_VAULT_CONTRACT_ADDRESS"),
      wallets,
    );
    console.log(`initialise outcome: ${configuration.initialised}`);
    console.log(`listed ${String(configuration.allowedTokens.length)} new TRC-20(s)`);
    console.log(`repriced ${String(configuration.repricedTokens.length)} TRC-20(s)`);
    console.log(`fee recipient: ${configuration.feeRecipient}`);
    console.log(`lend pair: ${configuration.lendPair}`);
    console.log(`swap router: ${configuration.swapRouter}`);
  },
];

const env = await runSetupSteps(buildBaseEnv(), [...vaultSetupSteps(), configureStep]);

testHeader(1, 1, "persist: append the generated values to .env");
const appended = persistToDotEnv(
  env,
  VAULT_PIPELINE_KEYS,
  `appended by the tron-vault local setup (${new Date().toISOString()})`,
);
banner([
  appended.length === 0
    ? "Every generated value was already in .env: nothing appended."
    : `Appended to .env: ${appended.join(", ")}`,
  "",
  "The local stack is ready. Next:",
  "  yarn test:tron-vault:e2e     # reuses this stack, every setup step skips",
]);
