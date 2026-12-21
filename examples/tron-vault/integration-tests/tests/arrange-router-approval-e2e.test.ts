// Arrange-only spec: the vault's Tron account grants the swap router unlimitedAllowance() on the
// USDT-like test TRC-20, through src/flows/approve-round-trip.ts, which calls the flow functions
// happy-day-e2e runs long-hand. A CI shard that runs a spec swapping the USDT-like token without
// happy-day runs this for the one allowance it needs. A non-zero
// allowance (a full-suite run, after happy-day) skips the round trip.
//
// Run AFTER tests/happy-day-e2e.test.ts or tests/arrange-initialise-e2e.test.ts (FILE_ORDER): the
// start is refused on an uninitialised vault and names the pinned router. The suite's user
// identity is the deployer, who alone may start an approval.
import { tronAddressFromEvm } from "@sig-net/midnight";
import { logSkip } from "@sig-net/midnight-examples-test-harness";
import { injectE2eEnv, installFlowHooks } from "@sig-net/midnight-examples-test-harness/flow-hooks";
import {
  ApproveSpender,
  pureCircuits,
  readVaultLedger,
} from "@sig-net/midnight-examples-tron-vault-contract";
import { afterAll, describe, expect, it } from "vitest";

import { approveRoundTrip } from "../src/flows/approve-round-trip.ts";
import { POLL_TIMEOUT_MS } from "../src/poll-timeout.ts";
import { createTronContext } from "../src/tron-context.ts";
import { getTrc20Allowance } from "../src/tron-http.ts";
import { createVaultSession } from "../src/vault-session.ts";

const MINUTE = 60_000;

const env = injectE2eEnv();

// The deployer's session (the setup defaults VAULT_DEPLOYER_SECRET_KEY to it), stopped in afterAll.
const session = createVaultSession(env, "user");

describe.skipIf(!process.env.RUN_INTEGRATION_TESTS)("tron-vault arrange: router approval", () => {
  installFlowHooks();

  afterAll(async () => {
    await session.stop();
  });

  it(
    "the vault's Tron account grants the swap router unlimitedAllowance() on the USDT-like token",
    async () => {
      const context = await session.vaultContext();
      const t = await createTronContext(env);
      const { swapRouter } = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      const allowance = (): Promise<bigint> =>
        getTrc20Allowance(
          t.tronRpcUrl,
          tronAddressFromEvm(t.usdtAddress),
          t.tronVaultAddress.bytes,
          tronAddressFromEvm(swapRouter),
        );

      // Only an approval makes the vault account's allowance non-zero, and every transferFrom
      // lowers it from unlimitedAllowance(): after happy-day's swap it sits just below.
      const granted = await allowance();
      if (granted > 0n) {
        logSkip(
          "router approval",
          `the vault's Tron account already granted it (${String(granted)} left)`,
        );
      } else {
        const requestId = await approveRoundTrip(context, t, {
          tokenAddress: t.usdtAddress,
          spender: ApproveSpender.swapRouter,
        });
        console.log(`router approval ${requestId} settled`);
      }

      // A skip leaves the allowance as it was; a round trip sets it to unlimitedAllowance().
      expect(await allowance()).toBe(granted > 0n ? granted : pureCircuits.unlimitedAllowance());
    },
    // The start and settle proofs, and the two MPC polls.
    2 * POLL_TIMEOUT_MS + 15 * MINUTE,
  );
});
