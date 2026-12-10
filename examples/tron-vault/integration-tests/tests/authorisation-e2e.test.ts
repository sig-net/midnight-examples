// Authorisation e2e on the vault the happy-day spec leaves: only a request's own identity can
// complete it, both for an attested deposit and for a withdraw attested unviable, and a deposit
// completed to a recipient that is not the caller mints to the recipient's wallet. Tests run in
// source order and feed each other through module-scoped state.
import {
  OutputKind,
  requestIdBytes,
  type RequestIdHex,
  tronAddressFromEvm,
  TronExecutionResult,
  tronReceiptExecutionResult,
} from "@sig-net/midnight";
import { waitForFacadeState } from "@sig-net/midnight-examples-lib";
import { injectE2eEnv, installFlowHooks } from "@sig-net/midnight-examples-test-harness/flow-hooks";
import {
  readVaultLedger,
  VAULT_DEPOSIT_REQUESTS_PATH,
  VAULT_WITHDRAW_REQUESTS_PATH,
  vaultTokenConfig,
} from "@sig-net/midnight-examples-tron-vault-contract";
import { afterAll, describe, expect, it } from "vitest";

import { broadcastTron } from "../src/flows/broadcast-tron.ts";
import { completeDeposit } from "../src/flows/complete-deposit.ts";
import { completeWithdraw } from "../src/flows/complete-withdraw.ts";
import { depositRoundTrip } from "../src/flows/deposit-round-trip.ts";
import {
  ExpectedOutput,
  pollAttestation,
  type RespondOutcome,
} from "../src/flows/poll-attestation.ts";
import { pollSignedTransaction } from "../src/flows/poll-signed-transaction.ts";
import { queueAndFlushAttestation } from "../src/flows/queue-attestation.ts";
import { startDeposit } from "../src/flows/start-deposit.ts";
import { startWithdraw } from "../src/flows/start-withdraw.ts";
import { POLL_TIMEOUT_MS } from "../src/poll-timeout.ts";
import { withTronBlockPusher } from "../src/tron-block-pusher.ts";
import { createTronContext, type TronContext } from "../src/tron-context.ts";
import type { VaultContext } from "../src/vault-context.ts";
import { createVaultSession } from "../src/vault-session.ts";
import { vaultTokenType } from "../src/vault-token.ts";

const MINUTE = 60_000;

const env = injectE2eEnv();
const session = createVaultSession(env, "user");

const SECOND_IDENTITY_SEED = "0000000000000000000000000000000000000000000000000000000000000046";
const secondSession = createVaultSession(
  { ...env, USER_SEED: SECOND_IDENTITY_SEED, VAULT_USER_SECRET_KEY: SECOND_IDENTITY_SEED },
  "second identity",
);

// USDT-like coin units: the first deposit also pays for the withdraw and its fee.
const DEPOSIT_AMOUNT = 1_000_000n;
const WITHDRAW_AMOUNT = 400_000n;
const RECIPIENT_DEPOSIT_AMOUNT = 300_000n;

// USDT-like coin units deposited to the caller after the recipient's deposit, whose mint the
// caller's wallet sees only in a state that also holds the recipient's completion.
const CALLER_LATER_DEPOSIT_AMOUNT = 1n;

// The withdraw is left unbroadcast until this window passes and the MPC attests it unviable.
const EXPIRY_WINDOW_MS = 600_000n;

let tronContext: TronContext | undefined;
const tron = async (): Promise<TronContext> => (tronContext ??= await createTronContext(env));

describe.skipIf(!process.env.RUN_INTEGRATION_TESTS)("tron-vault authorisation e2e", () => {
  installFlowHooks();

  afterAll(async () => {
    await session.stop();
    await secondSession.stop();
  });

  it(
    "a second identity's completeDeposit of another's attested deposit is refused, and the depositor completes it",
    async () => {
      const context = await session.vaultContext();
      const t = await tron();
      const wallet = await session.wallet();
      const colour = vaultTokenType(
        vaultTokenConfig(
          await readVaultLedger(context.providers.publicDataProvider, context.vaultContractAddress),
          t.usdtAddress,
        ),
        context.vaultContractAddress,
      );
      const coinsBefore =
        (await wallet.facade.waitForSyncedState()).shielded.balances[colour] ?? 0n;

      const outcome = await attestedDeposit(context, t, DEPOSIT_AMOUNT);
      expect(outcome.succeeded).toBe(true);
      await queueAndFlushAttestation(context, outcome);
      const requestId = outcome.event.requestId;
      const flushed = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      expect(flushed.outputAttestationBuffer.member(requestId)).toBe(true);

      await expect(
        completeDeposit(await secondSession.vaultContext(), outcome),
        "the vault checks the requester only once the attestation is flushed",
      ).rejects.toThrow(/Not the requester/);
      const refused = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      expect(refused.bidirectionalDepositMap.member(requestId)).toBe(true);
      expect(refused.outputAttestationBuffer.member(requestId)).toBe(true);

      await completeDeposit(context, outcome);
      await waitForFacadeState(
        wallet.facade,
        (synced) => (synced.shielded.balances[colour] ?? 0n) >= coinsBefore + DEPOSIT_AMOUNT,
      );
      const completed = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      expect(completed.bidirectionalDepositMap.member(requestId)).toBe(false);
    },
    3 * POLL_TIMEOUT_MS + 15 * MINUTE,
  );

  it(
    "a second identity's completeWithdraw of another's withdraw attested unviable is refused, and the withdrawer is refunded",
    async () => {
      const context = await session.vaultContext();
      const t = await tron();
      const wallet = await session.wallet();
      const config = vaultTokenConfig(
        await readVaultLedger(context.providers.publicDataProvider, context.vaultContractAddress),
        t.usdtAddress,
      );
      const colour = vaultTokenType(config, context.vaultContractAddress);
      const coinsBefore =
        (await wallet.facade.waitForSyncedState()).shielded.balances[colour] ?? 0n;

      const withdrawId: RequestIdHex = await startWithdraw(context, t, {
        tokenAddress: t.usdtAddress,
        amount: WITHDRAW_AMOUNT,
        destTronAddress: tronAddressFromEvm(crypto.getRandomValues(new Uint8Array(20))),
        windowMs: EXPIRY_WINDOW_MS,
      });
      const outcome = await withTronBlockPusher(t.tronRpcUrl, t.funder, () =>
        pollAttestation(context, t, {
          requestId: withdrawId,
          requestsPath: VAULT_WITHDRAW_REQUESTS_PATH,
          expectedOutput: ExpectedOutput.TransferResult,
          intervalMs: 1000,
          timeoutMs: POLL_TIMEOUT_MS + Number(EXPIRY_WINDOW_MS),
        }),
      );
      expect(OutputKind[outcome.event.outputKind]).toBe(OutputKind[OutputKind.unviable]);
      await queueAndFlushAttestation(context, outcome);
      const requestId = requestIdBytes(withdrawId);

      await expect(
        completeWithdraw(await secondSession.vaultContext(), outcome),
        "a refund goes to the withdrawer alone",
      ).rejects.toThrow(/Not the requester/);
      const refused = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      expect(refused.bidirectionalWithdrawMap.member(requestId)).toBe(true);
      expect(refused.outputAttestationBuffer.member(requestId)).toBe(true);

      await completeWithdraw(context, outcome);
      await waitForFacadeState(
        wallet.facade,
        (synced) => (synced.shielded.balances[colour] ?? 0n) === coinsBefore - config.fees.withdraw,
      );
      const completed = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      expect(completed.bidirectionalWithdrawMap.member(requestId)).toBe(false);
    },
    2 * POLL_TIMEOUT_MS + Number(EXPIRY_WINDOW_MS) + 15 * MINUTE,
  );

  it(
    "a deposit completed to a recipient that is not the caller mints to the recipient's wallet",
    async () => {
      const context = await session.vaultContext();
      const t = await tron();
      const wallet = await session.wallet();
      const recipientWallet = await secondSession.wallet();
      const colour = vaultTokenType(
        vaultTokenConfig(
          await readVaultLedger(context.providers.publicDataProvider, context.vaultContractAddress),
          t.usdtAddress,
        ),
        context.vaultContractAddress,
      );
      const callerBefore =
        (await wallet.facade.waitForSyncedState()).shielded.balances[colour] ?? 0n;
      const recipientBefore =
        (await recipientWallet.facade.waitForSyncedState()).shielded.balances[colour] ?? 0n;

      const outcome = await attestedDeposit(context, t, RECIPIENT_DEPOSIT_AMOUNT);
      expect(outcome.succeeded).toBe(true);
      await completeDeposit(context, outcome, recipientWallet.keys.shieldedSecretKeys);

      await waitForFacadeState(
        recipientWallet.facade,
        (synced) =>
          (synced.shielded.balances[colour] ?? 0n) === recipientBefore + RECIPIENT_DEPOSIT_AMOUNT,
      );
      await depositRoundTrip(session, t, {
        tokenAddress: t.usdtAddress,
        amount: CALLER_LATER_DEPOSIT_AMOUNT,
        coinsBefore: callerBefore,
      });
      expect(
        (await wallet.facade.waitForSyncedState()).shielded.balances[colour] ?? 0n,
        "the deposit to the recipient mints nothing to the caller",
      ).toBe(callerBefore + CALLER_LATER_DEPOSIT_AMOUNT);
      const completed = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      expect(completed.bidirectionalDepositMap.member(outcome.event.requestId)).toBe(false);
    },
    6 * POLL_TIMEOUT_MS + 30 * MINUTE,
  );
});

// Carries a USDT-like deposit through its broadcast to the MPC's attestation, stopping short of
// completeDeposit so the test chooses who completes it and to which wallet.
async function attestedDeposit(
  context: VaultContext,
  t: TronContext,
  amount: bigint,
): Promise<RespondOutcome> {
  const requestId = await startDeposit(context, t, { tokenAddress: t.usdtAddress, amount });
  return withTronBlockPusher(t.tronRpcUrl, t.funder, async () => {
    const signed = await pollSignedTransaction(context, {
      requestId,
      requestsPath: VAULT_DEPOSIT_REQUESTS_PATH,
      intervalMs: 1000,
      timeoutMs: POLL_TIMEOUT_MS,
      mpcRootPublicKey: t.mpcRootPublicKey,
    });
    const receipt = await broadcastTron(t, { ...signed, timeoutMs: POLL_TIMEOUT_MS });
    expect(TronExecutionResult[tronReceiptExecutionResult(receipt)]).toBe(
      TronExecutionResult[TronExecutionResult.Succeeded],
    );
    return pollAttestation(context, t, {
      requestId,
      requestsPath: VAULT_DEPOSIT_REQUESTS_PATH,
      expectedOutput: ExpectedOutput.TransferResult,
      intervalMs: 1000,
      timeoutMs: POLL_TIMEOUT_MS,
    });
  });
}
