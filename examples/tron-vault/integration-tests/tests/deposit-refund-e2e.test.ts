// The deposit refunds of the refund cases, on the vault the happy-day spec leaves: a deposit of
// more than the Tron account holds reverts and mints nothing (R5), and a deposit signed under a
// 10-minute window and left unbroadcast is attested unviable and mints nothing (R6). The
// vault-signed refunds, R1 to R4, are refund-e2e.test.ts. Each test deposits the plain test
// TRC-20 from the user's Tron account and needs nothing an earlier test leaves.
import {
  OutputKind,
  requestIdBytes,
  type RequestIdHex,
  tronAddressFromEvm,
  TronExecutionResult,
  tronReceiptExecutionResult,
} from "@sig-net/midnight";
import { banner } from "@sig-net/midnight-examples-test-harness";
import { injectE2eEnv, installFlowHooks } from "@sig-net/midnight-examples-test-harness/flow-hooks";
import {
  readVaultLedger,
  VAULT_DEPOSIT_REQUESTS_PATH,
  vaultTokenConfig,
} from "@sig-net/midnight-examples-tron-vault-contract";
import { afterAll, describe, expect, it } from "vitest";

import { broadcastTron } from "../src/flows/broadcast-tron.ts";
import { completeDeposit } from "../src/flows/complete-deposit.ts";
import { depositRoundTrip } from "../src/flows/deposit-round-trip.ts";
import {
  ExpectedOutput,
  pollAttestation,
  type RespondOutcome,
} from "../src/flows/poll-attestation.ts";
import {
  pollSignedTransaction,
  type SignedTransaction,
} from "../src/flows/poll-signed-transaction.ts";
import { startDeposit } from "../src/flows/start-deposit.ts";
import { POLL_TIMEOUT_MS } from "../src/poll-timeout.ts";
import { withTronBlockPusher } from "../src/tron-block-pusher.ts";
import { createTronContext, type TronContext } from "../src/tron-context.ts";
import { getTrc20Balance } from "../src/tron-http.ts";
import type { VaultContext } from "../src/vault-context.ts";
import { createVaultSession } from "../src/vault-session.ts";
import { vaultTokenType } from "../src/vault-token.ts";

const MINUTE = 60_000;

const env = injectE2eEnv();
const session = createVaultSession(env, "user");

// The window R6 starts under: the MPC attests it unviable only once it has passed.
const EXPIRY_WINDOW_MS = 600_000n;

// Plain token coin units deposited after R5's completion, whose mint the wallet sees only in a state
// that also holds the completion.
const R5_LATER_DEPOSIT_AMOUNT = 1n;

// Plain token coin units R6 deposits, and those deposited after its completion, whose mint the
// wallet sees only in a state that also holds the completion.
const R6_DEPOSIT_AMOUNT = 10n;
const R6_LATER_DEPOSIT_AMOUNT = 1n;

let tronContext: TronContext | undefined;
const tron = async (): Promise<TronContext> => (tronContext ??= await createTronContext(env));

describe.skipIf(!process.env.RUN_INTEGRATION_TESTS)("tron-vault deposit refund e2e", () => {
  installFlowHooks();

  afterAll(async () => {
    await session.stop();
  });

  it(
    "R5: a deposit of more than the Tron account holds reverts on Tron, is attested failed and mints nothing",
    async () => {
      const context = await session.vaultContext();
      const t = await tron();
      const state = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      const plain = vaultTokenConfig(state, t.trc20Address);
      const colour = vaultTokenType(plain, context.vaultContractAddress);
      const held = await getTrc20Balance(
        t.tronRpcUrl,
        tronAddressFromEvm(t.trc20Address),
        t.tronUserAddress.bytes,
      );

      const requestId = await startDeposit(context, t, {
        tokenAddress: t.trc20Address,
        amount: held / plain.factor + 1n,
        allowUnfunded: true,
      });
      banner([`over-balance deposit ${requestId} started.`]);
      const outcome = await withTronBlockPusher(t.tronRpcUrl, t.funder, async () => {
        const signed = await pollSignedTransaction(context, {
          requestId,
          requestsPath: VAULT_DEPOSIT_REQUESTS_PATH,
          intervalMs: 1000,
          timeoutMs: POLL_TIMEOUT_MS,
          mpcRootPublicKey: t.mpcRootPublicKey,
        });
        const receipt = await broadcastTron(t, { ...signed, timeoutMs: POLL_TIMEOUT_MS });
        expect(tronReceiptExecutionResult(receipt), "the over-balance transfer reverts").toBe(
          TronExecutionResult.Failed,
        );
        return pollAttestation(context, t, {
          requestId,
          requestsPath: VAULT_DEPOSIT_REQUESTS_PATH,
          expectedOutput: ExpectedOutput.TransferResult,
          intervalMs: 1000,
          timeoutMs: POLL_TIMEOUT_MS,
        });
      });
      expect(OutputKind[outcome.event.outputKind]).toBe(OutputKind[OutputKind.failed]);
      expect(outcome.succeeded).toBe(false);

      const coinsBefore = await coinBalance(colour);
      await completeDeposit(context, outcome);

      const after = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      expect(after.bidirectionalDepositMap.member(requestIdBytes(requestId))).toBe(false);
      await depositRoundTrip(session, t, {
        tokenAddress: t.trc20Address,
        amount: R5_LATER_DEPOSIT_AMOUNT,
        coinsBefore,
      });
      expect(await coinBalance(colour), "a failed deposit mints nothing").toBe(
        coinsBefore + R5_LATER_DEPOSIT_AMOUNT,
      );
    },
    6 * POLL_TIMEOUT_MS + 30 * MINUTE,
  );

  it(
    "R6: a deposit left unbroadcast past its window is attested unviable, its late broadcast is refused and nothing mints",
    async () => {
      const context = await session.vaultContext();
      const t = await tron();
      const state = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      const colour = vaultTokenType(
        vaultTokenConfig(state, t.trc20Address),
        context.vaultContractAddress,
      );
      const plain = tronAddressFromEvm(t.trc20Address);
      const heldBefore = await getTrc20Balance(t.tronRpcUrl, plain, t.tronUserAddress.bytes);

      const requestId = await startDeposit(context, t, {
        tokenAddress: t.trc20Address,
        amount: R6_DEPOSIT_AMOUNT,
        windowMs: EXPIRY_WINDOW_MS,
      });
      banner([`deposit ${requestId} left unbroadcast.`]);
      const signed = await withTronBlockPusher(t.tronRpcUrl, t.funder, () =>
        pollSignedTransaction(context, {
          requestId,
          requestsPath: VAULT_DEPOSIT_REQUESTS_PATH,
          intervalMs: 1000,
          timeoutMs: POLL_TIMEOUT_MS,
          mpcRootPublicKey: t.mpcRootPublicKey,
        }),
      );
      const outcome = await attestedPastWindow(
        context,
        t,
        { requestId, signed },
        VAULT_DEPOSIT_REQUESTS_PATH,
        ExpectedOutput.TransferResult,
      );
      expect(OutputKind[outcome.event.outputKind]).toBe(OutputKind[OutputKind.unviable]);
      expect(outcome.succeeded).toBe(false);
      await expect(
        broadcastTron(t, { ...signed, timeoutMs: MINUTE }),
        "the node refuses an expired transaction",
      ).rejects.toThrow(/Tron node refused the transaction: TRANSACTION_EXPIRATION_ERROR/);
      expect(
        await getTrc20Balance(t.tronRpcUrl, plain, t.tronUserAddress.bytes),
        "the unbroadcast transfer moves nothing",
      ).toBe(heldBefore);

      const coinsBefore = await coinBalance(colour);
      await completeDeposit(context, outcome);

      const after = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      expect(after.bidirectionalDepositMap.member(requestIdBytes(requestId))).toBe(false);
      await depositRoundTrip(session, t, {
        tokenAddress: t.trc20Address,
        amount: R6_LATER_DEPOSIT_AMOUNT,
        coinsBefore,
      });
      expect(await coinBalance(colour), "an unviable deposit mints nothing").toBe(
        coinsBefore + R6_LATER_DEPOSIT_AMOUNT,
      );
    },
    5 * POLL_TIMEOUT_MS + Number(EXPIRY_WINDOW_MS) + 30 * MINUTE,
  );
});

// A started request whose signed transaction is never broadcast inside its window.
interface UnbroadcastRequest {
  readonly requestId: RequestIdHex;
  readonly signed: SignedTransaction;
}

// The attestation of a request left unbroadcast, polled with Tron blocks pushed so that the chain
// passes its window.
async function attestedPastWindow(
  context: VaultContext,
  t: TronContext,
  request: UnbroadcastRequest,
  requestsPath: readonly number[],
  expectedOutput: ExpectedOutput,
): Promise<RespondOutcome> {
  return withTronBlockPusher(t.tronRpcUrl, t.funder, () =>
    pollAttestation(context, t, {
      requestId: request.requestId,
      requestsPath,
      expectedOutput,
      intervalMs: 1000,
      timeoutMs: POLL_TIMEOUT_MS + Number(EXPIRY_WINDOW_MS),
    }),
  );
}

async function coinBalance(colour: string): Promise<bigint> {
  const wallet = await session.wallet();
  return (await wallet.facade.waitForSyncedState()).shielded.balances[colour] ?? 0n;
}
