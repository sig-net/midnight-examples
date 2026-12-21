// Arrange-only spec: initialise the vault, list the tokens, set the lend pair and pin the swap
// router, through the same deploy-package functions and the same env-resolved arguments as
// happy-day-e2e's first four tests. A CI shard that runs a spec needing only the vault happy-day
// configures runs this instead of the whole happy-day file, which runs in full in its own shard.
// A no-op against a configured vault, so a full-suite run passes through it after happy-day.
//
// Tests drive the vault THROUGH the example's typed flow functions, in-process, never a
// subprocess.
import { bytesToHex } from "@sig-net/midnight";
import { logSkip } from "@sig-net/midnight-examples-test-harness";
import { injectE2eEnv, installFlowHooks } from "@sig-net/midnight-examples-test-harness/flow-hooks";
import { addressBytes, readVaultLedger } from "@sig-net/midnight-examples-tron-vault-contract";
import {
  addAllowedTokensToVaultContract,
  initialiseVaultContract,
  InitialiseVaultOutcome,
  resolveInitialiseConfig,
  resolveLendPair,
  resolveSwapRouter,
  resolveTokenListings,
  setLendPairOnVaultContract,
  SetLendPairOutcome,
  setSwapRouterOnVaultContract,
  SetSwapRouterOutcome,
} from "@sig-net/midnight-examples-tron-vault-deploy";
import { afterAll, describe, expect, it } from "vitest";

import { createVaultSession } from "../src/vault-session.ts";

const MINUTE = 60_000;

const env = injectE2eEnv();

// The deployer's session (the setup defaults VAULT_DEPLOYER_SECRET_KEY to it), stopped in afterAll.
const session = createVaultSession(env, "user");

describe.skipIf(!process.env.RUN_INTEGRATION_TESTS)("tron-vault arrange: initialise", () => {
  installFlowHooks();

  afterAll(async () => {
    await session.stop();
  });

  it(
    "initialise seals the vault, lists the tokens, pairs the lend tokens and pins the swap router",
    async () => {
      const context = await session.vaultContext();
      const { vault, vaultContractAddress } = context;
      const { publicDataProvider } = context.providers;

      const config = await resolveInitialiseConfig(env, vaultContractAddress);
      if (
        (await initialiseVaultContract(vault, publicDataProvider, vaultContractAddress, config)) ===
        InitialiseVaultOutcome.AlreadyInitialised
      ) {
        logSkip("initialise", "vault is already initialised");
      }
      const listings = resolveTokenListings(env);
      const added = await addAllowedTokensToVaultContract(
        vault,
        publicDataProvider,
        vaultContractAddress,
        listings,
      );
      console.log(`listed ${String(added.length)} new TRC-20(s)`);
      const pair = resolveLendPair(env);
      expect(pair, "the setup defaults TRON_LEND_*").toBeDefined();
      if (pair === undefined) return;
      expect([SetLendPairOutcome.Set, SetLendPairOutcome.AlreadySet]).toContain(
        await setLendPairOnVaultContract(vault, publicDataProvider, vaultContractAddress, pair),
      );
      expect(env.TRON_SUNSWAP_ROUTER, "the setup defaults TRON_SUNSWAP_ROUTER").toBeDefined();
      const router = resolveSwapRouter(env);
      expect([SetSwapRouterOutcome.Set, SetSwapRouterOutcome.AlreadySet]).toContain(
        await setSwapRouterOnVaultContract(vault, publicDataProvider, vaultContractAddress, router),
      );

      const state = await readVaultLedger(publicDataProvider, vaultContractAddress);
      expect(state.initialised).toBe(true);
      expect(listings.size, "the setup defaults TRON_ALLOWED_TOKENS").toBeGreaterThan(0);
      for (const [token, { factor }] of listings) {
        expect(state.allowedTokens.member(addressBytes(token)), `${token} listed`).toBe(true);
        expect(state.allowedTokens.lookup(addressBytes(token)).factor, `${token} factor`).toBe(
          factor,
        );
      }
      expect(`0x${bytesToHex(state.lendUnderlying)}`).toBe(pair.underlying);
      expect(`0x${bytesToHex(state.lendShareToken)}`).toBe(pair.shareToken);
      expect(state.lendMinSupply).toBe(pair.minSupply);
      expect(`0x${bytesToHex(state.swapRouter)}`).toBe(router);
    },
    15 * MINUTE,
  );
});
