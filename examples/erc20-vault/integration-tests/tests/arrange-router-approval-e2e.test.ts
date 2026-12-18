// Arrange-only spec: the vault account grants the Uniswap router's allowance on the suite's
// ERC20, through src/flows/approve-round-trip.ts, which calls the flow functions approve-e2e runs
// long-hand. A CI shard that runs swap-e2e or swap-refund-e2e without approve-e2e runs this for
// the one allowance they need; approve-e2e runs in full in its own shard. An allowance already at
// unlimitedAllowance() (a full-suite run, after approve-e2e) skips the round trip.
//
// Run AFTER tests/happy-day-e2e.test.ts or tests/arrange-initialise-e2e.test.ts (FILE_ORDER): the
// starts are refused on an uninitialised vault. The suite's user identity is the deployer, who
// alone may start an approval. Recovery from a run that died mid-flow: rerun this file with
// APPROVE_ROUTER_REQUEST_ID set to the id the failed run printed.
//
// Tests drive the vault THROUGH the example's typed flow functions (src/flows/), in-process, never
// a subprocess.
import type { RequestIdHex } from "@sig-net/midnight";
import { pureCircuits, readVaultLedger } from "@sig-net/midnight-examples-erc20-vault-contract";
import { logSkip, requireEnv as requireEnvOf } from "@sig-net/midnight-examples-test-harness";
import { injectE2eEnv, installFlowHooks } from "@sig-net/midnight-examples-test-harness/flow-hooks";
import { afterAll, describe, expect, it } from "vitest";

import { runApproveRoundTrip } from "../src/flows/approve-round-trip.ts";
import { POLL_TIMEOUT_MS } from "../src/poll-timeout.ts";
import { erc20Allowance, ROUTER_APPROVAL } from "../src/vault-approvals.ts";
import { createVaultSession } from "../src/vault-session.ts";

const MINUTE = 60_000;

/**
 * The setup-populated env accumulator: repo-root `.env` overlaid with the real environment (which
 * wins), plus every value the globalSetup pipeline derived or deployed. Empty when
 * RUN_INTEGRATION_TESTS is unset: the suite below skips before reading it.
 */
const env = injectE2eEnv();

/** Assert a setup step populated `name`, failing with a pointed message. */
const requireEnv = (name: string): string => requireEnvOf(env, name);

// The deployer's session (the setup defaults VAULT_DEPLOYER_SECRET_KEY to it), stopped in afterAll.
const session = createVaultSession(env, "user");

describe.skipIf(!process.env.RUN_INTEGRATION_TESTS)("erc20-vault arrange: router approval", () => {
  installFlowHooks();

  afterAll(async () => {
    await session.stop();
  });

  it(
    "the vault account grants the router approval's spender unlimitedAllowance()",
    async () => {
      const context = await session.vaultContext();
      const granted = ROUTER_APPROVAL.allowance(
        context,
        await readVaultLedger(context.providers.publicDataProvider, context.vaultContractAddress),
      );
      const allowance = () =>
        erc20Allowance(requireEnv("EVM_RPC_URL"), requireEnv("EVM_VAULT_ADDRESS"), granted);

      if ((await allowance()) === pureCircuits.unlimitedAllowance()) {
        logSkip(ROUTER_APPROVAL.name, "the vault account already grants unlimitedAllowance()");
      } else {
        // A run that died mid-round-trip resumes from the id it printed.
        const resumeId = env[ROUTER_APPROVAL.resumeVariable] as RequestIdHex | undefined;
        const requestId = await runApproveRoundTrip(session, ROUTER_APPROVAL, resumeId);
        console.log(`${ROUTER_APPROVAL.name} ${requestId} settled`);
      }

      expect(await allowance()).toBe(pureCircuits.unlimitedAllowance());
    },
    // The start and settle proofs, and the two MPC polls.
    2 * POLL_TIMEOUT_MS + 15 * MINUTE,
  );
});
