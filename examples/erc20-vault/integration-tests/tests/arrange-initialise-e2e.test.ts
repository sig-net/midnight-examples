// Arrange-only spec: initialise the vault and allow the suites' ERC20s, through the same flow
// functions and the same env-resolved arguments as happy-day-e2e's first test. A CI shard that
// runs a spec needing only an initialised vault runs this instead of the whole happy-day file,
// which runs in full in its own shard. A no-op against an initialised vault, so a full-suite run
// passes through it after happy-day.
//
// Tests drive the vault THROUGH the example's typed flow functions (src/flows/), in-process, never
// a subprocess.
import { evmAddressBytes, readVaultLedger } from "@sig-net/midnight-examples-erc20-vault-contract";
import {
  InitialiseVaultOutcome,
  resolveAllowedTokens,
  resolveInitialiseConfig,
  resolveTokenFeesFor,
} from "@sig-net/midnight-examples-erc20-vault-deploy";
import { logSkip } from "@sig-net/midnight-examples-test-harness";
import { injectE2eEnv, installFlowHooks } from "@sig-net/midnight-examples-test-harness/flow-hooks";
import { afterAll, describe, expect, it } from "vitest";

import { addAllowedTokens } from "../src/flows/add-allowed-tokens.ts";
import { initialise } from "../src/flows/initialise.ts";
import { createVaultSession } from "../src/vault-session.ts";

const MINUTE = 60_000;

/**
 * The setup-populated env accumulator: repo-root `.env` overlaid with the real environment (which
 * wins), plus every value the globalSetup pipeline derived or deployed. Empty when
 * RUN_INTEGRATION_TESTS is unset: the suite below skips before reading it.
 */
const env = injectE2eEnv();

// The deployer's session (the setup defaults VAULT_DEPLOYER_SECRET_KEY to it), stopped in afterAll.
const session = createVaultSession(env, "user");

describe.skipIf(!process.env.RUN_INTEGRATION_TESTS)("erc20-vault arrange: initialise", () => {
  installFlowHooks();

  afterAll(async () => {
    await session.stop();
  });

  it(
    "initialise seals the vault and allows the suites' ERC20s",
    async () => {
      const context = await session.vaultContext();

      const config = await resolveInitialiseConfig(env, context.vaultContractAddress);
      if ((await initialise(context, config)) === InitialiseVaultOutcome.AlreadyInitialised) {
        logSkip("initialise", "vault is already initialised");
      }
      const allowedTokens = resolveTokenFeesFor(env, resolveAllowedTokens(env));
      const added = await addAllowedTokens(context, allowedTokens);
      console.log(`allowed ${String(added.length)} new ERC20(s)`);

      const state = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      expect(state.initialised).toBe(true);
      expect(allowedTokens.size, "setup defaults EVM_ALLOWED_TOKENS").toBeGreaterThan(0);
      for (const token of allowedTokens.keys()) {
        expect(state.allowedTokens.member(evmAddressBytes(token)), `${token} allowed`).toBe(true);
      }
    },
    15 * MINUTE,
  );
});
