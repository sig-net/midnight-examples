// A request the vault already holds in flight is refused at start: a withdraw is started in a
// window, the same withdraw in the same window is refused with "Identical request in flight",
// and the same withdraw one millisecond later is accepted. Both accepted withdrawals are then
// carried to completion, so the spec leaves no request open. It relies only on what the
// happy-day spec leaves on the vault. Run with `yarn test:tron-vault:e2e` from the repo root,
// and without RUN_INTEGRATION_TESTS the suite skips so plain `yarn test` stays offline.
import {
  requestIdBytes,
  type RequestIdHex,
  tronAddressFromEvm,
  TronExecutionResult,
} from "@sig-net/midnight";
import { injectE2eEnv, installFlowHooks } from "@sig-net/midnight-examples-test-harness/flow-hooks";
import {
  readVaultLedger,
  VAULT_WITHDRAW_REQUESTS_PATH,
  vaultTokenConfig,
} from "@sig-net/midnight-examples-tron-vault-contract";
import { afterAll, describe, expect, it } from "vitest";

import { completeWithdraw } from "../src/flows/complete-withdraw.ts";
import { depositRoundTrip } from "../src/flows/deposit-round-trip.ts";
import { ExpectedOutput } from "../src/flows/poll-attestation.ts";
import { startWithdraw } from "../src/flows/start-withdraw.ts";
import { freshWindow, REQUEST_WINDOW_MS } from "../src/flows/vault-request.ts";
import { vaultSignedRoundTrip } from "../src/flows/vault-signed-round-trip.ts";
import { POLL_TIMEOUT_MS } from "../src/poll-timeout.ts";
import { createTronContext, type TronContext } from "../src/tron-context.ts";
import { getTrc20Balance } from "../src/tron-http.ts";
import { createVaultSession } from "../src/vault-session.ts";
import { vaultTokenType } from "../src/vault-token.ts";

const MINUTE = 60_000;

const env = injectE2eEnv();
const session = createVaultSession(env, "user");

// USDT-like coin units each of the two withdrawals moves.
const WITHDRAW_AMOUNT = 100_000n;
// USDT-like coin units deposited after both completions, whose mint the wallet sees only in a
// state that also holds them.
const LATER_DEPOSIT_AMOUNT = 1n;

let tronContext: TronContext | undefined;
const tron = async (): Promise<TronContext> => (tronContext ??= await createTronContext(env));

// A fresh Tron address both withdrawals pay, which holds nothing of the token before.
const recipient = tronAddressFromEvm(crypto.getRandomValues(new Uint8Array(20)));

describe.skipIf(!process.env.RUN_INTEGRATION_TESTS)("tron-vault in-flight e2e", () => {
  installFlowHooks();

  afterAll(async () => {
    await session.stop();
  });

  it(
    "a deposit of the USDT-like test TRC-20 covers two withdrawals and their fees",
    async () => {
      const context = await session.vaultContext();
      const t = await tron();
      const state = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      const { fees } = vaultTokenConfig(state, t.usdtAddress);
      const outcome = await depositRoundTrip(session, t, {
        tokenAddress: t.usdtAddress,
        amount: 2n * (WITHDRAW_AMOUNT + fees.withdraw),
      });
      expect(outcome.succeeded).toBe(true);
    },
    POLL_TIMEOUT_MS + 15 * MINUTE,
  );

  // The two accepted withdrawals, which the last test completes.
  const acceptedIds: RequestIdHex[] = [];
  // The wallet's USDT-like coins before the starts burnt any.
  let coinsBeforeStarts = 0n;

  it(
    "startWithdraw refuses the same request in the same window while it is in flight and accepts it one millisecond later",
    async () => {
      const context = await session.vaultContext();
      const t = await tron();
      const state = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      const colour = vaultTokenType(
        vaultTokenConfig(state, t.usdtAddress),
        context.vaultContractAddress,
      );
      const wallet = await session.wallet();
      coinsBeforeStarts =
        (await wallet.facade.waitForSyncedState()).shielded.balances[colour] ?? 0n;
      const request = {
        tokenAddress: t.usdtAddress,
        amount: WITHDRAW_AMOUNT,
        destTronAddress: recipient,
      };
      // The window the flows pick by default, held so that the second start can name it again.
      const window = await freshWindow(t, REQUEST_WINDOW_MS);

      const firstId = await startWithdraw(context, t, { ...request, window });
      const inFlight = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      expect(inFlight.bidirectionalWithdrawMap.member(requestIdBytes(firstId))).toBe(true);

      await expect(startWithdraw(context, t, { ...request, window })).rejects.toThrow(
        "Identical request in flight",
      );

      const secondId = await startWithdraw(context, t, {
        ...request,
        window: { ...window, timestamp: window.timestamp + 1n },
      });
      expect(secondId).not.toBe(firstId);
      acceptedIds.push(firstId, secondId);
    },
    15 * MINUTE,
  );

  it(
    "both accepted withdrawals execute, complete and pay the recipient twice",
    async () => {
      expect(acceptedIds, "the previous test accepted two withdrawals").toHaveLength(2);
      const context = await session.vaultContext();
      const t = await tron();
      const state = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      const config = vaultTokenConfig(state, t.usdtAddress);
      const colour = vaultTokenType(config, context.vaultContractAddress);
      const wallet = await session.wallet();

      for (const requestId of acceptedIds) {
        const withdrawn = await vaultSignedRoundTrip(context, t, {
          requestId,
          requestsPath: VAULT_WITHDRAW_REQUESTS_PATH,
          expectedOutput: ExpectedOutput.TransferResult,
          expectedExecution: TronExecutionResult.Succeeded,
        });
        expect(withdrawn.succeeded).toBe(true);
        await completeWithdraw(context, withdrawn);
      }

      const after = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      for (const requestId of acceptedIds) {
        expect(after.bidirectionalWithdrawMap.member(requestIdBytes(requestId))).toBe(false);
      }
      expect(
        await getTrc20Balance(t.tronRpcUrl, tronAddressFromEvm(t.usdtAddress), recipient),
      ).toBe(2n * WITHDRAW_AMOUNT * config.factor);
      const afterBurns = coinsBeforeStarts - 2n * (WITHDRAW_AMOUNT + config.fees.withdraw);
      await depositRoundTrip(session, t, {
        tokenAddress: t.usdtAddress,
        amount: LATER_DEPOSIT_AMOUNT,
        coinsBefore: afterBurns,
      });
      expect(
        (await wallet.facade.waitForSyncedState()).shielded.balances[colour] ?? 0n,
        "the completions keep the burns",
      ).toBe(afterBurns + LATER_DEPOSIT_AMOUNT);
    },
    7 * POLL_TIMEOUT_MS + 30 * MINUTE,
  );
});
