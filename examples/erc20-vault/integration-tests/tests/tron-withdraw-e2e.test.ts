import { OutputKind, requestIdBytes, tronAddressFromEvm } from "@sig-net/midnight";
import {
  readVaultLedger,
  VAULT_TRON_WITHDRAW_REQUESTS_PATH,
  vaultTronTokenConfig,
} from "@sig-net/midnight-examples-erc20-vault-contract";
import { waitForFacadeState } from "@sig-net/midnight-examples-lib";
import { injectE2eEnv, installFlowHooks } from "@sig-net/midnight-examples-test-harness/flow-hooks";
import { afterAll, describe, expect, it } from "vitest";

import { broadcastTron } from "../src/flows/broadcast-tron.ts";
import { settleTronWithdraw } from "../src/flows/complete-tron-withdraw.ts";
import {
  pollTronRespondBidirectional,
  TronExpectedOutput,
} from "../src/flows/poll-tron-respond-bidirectional.ts";
import { pollTronSignedTransaction } from "../src/flows/poll-tron-signature-response.ts";
import { startTronWithdraw } from "../src/flows/start-tron-withdraw.ts";
import { runTronDepositRoundTrip } from "../src/flows/tron-deposit-round-trip.ts";
import { runTronWithdrawRoundTrip } from "../src/flows/tron-withdraw-round-trip.ts";
import { POLL_TIMEOUT_MS } from "../src/poll-timeout.ts";
import { withTronBlockPusher } from "../src/tron-block-pusher.ts";
import { createTronContext, type TronContext } from "../src/tron-context.ts";
import { getTrc20Balance, getTrxBalance } from "../src/tron-http.ts";
import { createVaultSession } from "../src/vault-session.ts";
import { vaultTronTokenType } from "../src/vault-token.ts";

const MINUTE = 60_000;

const env = injectE2eEnv();
const session = createVaultSession(env, "user");

const WITHDRAW_AMOUNT = 400_000n;
// The expiry spec waits out the whole window before the MPC attests it unviable.
const EXPIRY_WINDOW_MS = 600_000n;

let tronContext: TronContext | undefined;
const tron = async (): Promise<TronContext> => (tronContext ??= await createTronContext(env));

describe.skipIf(!process.env.RUN_INTEGRATION_TESTS || !env.TRON_RPC_URL)(
  "erc20-vault Tron withdraw happy day e2e",
  () => {
    installFlowHooks();

    afterAll(async () => {
      await session.stop();
    });

    it(
      "preflight: the vault allows the test TRC-20 and its Tron account can pay the fee limit",
      async () => {
        const context = await session.vaultContext();
        const t = await tron();
        const state = await readVaultLedger(
          context.providers.publicDataProvider,
          context.vaultContractAddress,
        );
        expect(state.allowedTronTokens.member(t.trc20Address), "run tron-deposit-e2e first").toBe(
          true,
        );
        const trx = await getTrxBalance(t.tronRpcUrl, t.tronVaultAddress.bytes);
        expect(trx, `fund ${t.tronVaultAddress.base58} with TRX`).toBeGreaterThanOrEqual(
          state.vaultTronFeeLimits.withdraw,
        );
      },
      MINUTE,
    );

    it(
      "a Tron deposit gives the user the vault coins the two withdrawals surrender",
      async () => {
        const context = await session.vaultContext();
        const t = await tron();
        const state = await readVaultLedger(
          context.providers.publicDataProvider,
          context.vaultContractAddress,
        );
        const config = vaultTronTokenConfig(state, t.trc20Address);
        const needed = 2n * (WITHDRAW_AMOUNT + config.fees.withdraw);
        const wallet = await session.wallet();
        const color = vaultTronTokenType(config, context.vaultContractAddress);
        const held = (await wallet.facade.waitForSyncedState()).shielded.balances[color] ?? 0n;
        if (held < needed) {
          await runTronDepositRoundTrip(session, t, { amount: needed - held });
        }
        const synced = await waitForFacadeState(
          wallet.facade,
          (state) => (state.shielded.balances[color] ?? 0n) >= needed,
        );
        expect(synced.shielded.balances[color] ?? 0n).toBeGreaterThanOrEqual(needed);
      },
      POLL_TIMEOUT_MS + 15 * MINUTE,
    );

    it(
      "startTronWithdraw ... completeTronWithdraw pays the recipient on Tron and keeps the burn",
      async () => {
        const context = await session.vaultContext();
        const t = await tron();
        const token = tronAddressFromEvm(t.trc20Address);
        const recipient = tronAddressFromEvm(crypto.getRandomValues(new Uint8Array(20)));
        const wallet = await session.wallet();
        const before = await readVaultLedger(
          context.providers.publicDataProvider,
          context.vaultContractAddress,
        );
        const color = vaultTronTokenType(
          vaultTronTokenConfig(before, t.trc20Address),
          context.vaultContractAddress,
        );
        const coinsBefore =
          (await wallet.facade.waitForSyncedState()).shielded.balances[color] ?? 0n;
        const vaultBefore = await getTrc20Balance(t.tronRpcUrl, token, t.tronVaultAddress.bytes);

        const { requestId, outcome, settled } = await runTronWithdrawRoundTrip(session, t, {
          amount: WITHDRAW_AMOUNT,
          destTronAddress: recipient,
        });

        expect(settled).toBe(true);
        expect(outcome.succeeded).toBe(true);
        expect(outcome.serializedOutput).toEqual(Uint8Array.of(1));
        const record = await session
          .responseReader(VAULT_TRON_WITHDRAW_REQUESTS_PATH)
          .getTronTriggerSmartContractSignatureRequest(requestId)
          .catch(() => undefined);
        expect(record, "completeTronWithdraw removes the record").toBeUndefined();
        expect(await getTrc20Balance(t.tronRpcUrl, token, recipient)).toBe(WITHDRAW_AMOUNT);
        expect(await getTrc20Balance(t.tronRpcUrl, token, t.tronVaultAddress.bytes)).toBe(
          vaultBefore - WITHDRAW_AMOUNT,
        );
        const after = await readVaultLedger(
          context.providers.publicDataProvider,
          context.vaultContractAddress,
        );
        expect(after.bidirectionalTronWithdrawMap.member(requestIdBytes(requestId))).toBe(false);
        expect(after.tronLastSeen).toBeGreaterThanOrEqual(outcome.event.blockHeight);
        const fee = vaultTronTokenConfig(after, t.trc20Address).fees.withdraw;
        await waitForFacadeState(
          wallet.facade,
          (synced) =>
            (synced.shielded.balances[color] ?? 0n) === coinsBefore - WITHDRAW_AMOUNT - fee,
        );
      },
      2 * POLL_TIMEOUT_MS + 15 * MINUTE,
    );

    it(
      "a signed withdrawal left unbroadcast past its expiration is attested unviable and refunded, fee kept",
      async () => {
        const context = await session.vaultContext();
        const t = await tron();
        const wallet = await session.wallet();
        const before = await readVaultLedger(
          context.providers.publicDataProvider,
          context.vaultContractAddress,
        );
        const color = vaultTronTokenType(
          vaultTronTokenConfig(before, t.trc20Address),
          context.vaultContractAddress,
        );
        const coinsBefore =
          (await wallet.facade.waitForSyncedState()).shielded.balances[color] ?? 0n;

        const requestId = await startTronWithdraw(context, t, {
          amount: WITHDRAW_AMOUNT,
          destTronAddress: tronAddressFromEvm(crypto.getRandomValues(new Uint8Array(20))),
          windowMs: EXPIRY_WINDOW_MS,
        });

        const outcome = await withTronBlockPusher(t.tronRpcUrl, t.funder, async () => {
          const signed = await pollTronSignedTransaction(context, {
            requestId,
            requestsPath: VAULT_TRON_WITHDRAW_REQUESTS_PATH,
            intervalMs: 1000,
            timeoutMs: POLL_TIMEOUT_MS,
            mpcRootPublicKey: t.mpcRootPublicKey,
          });
          const attested = await pollTronRespondBidirectional(context, t, {
            requestId,
            requestsPath: VAULT_TRON_WITHDRAW_REQUESTS_PATH,
            expectedOutput: TronExpectedOutput.TransferResult,
            intervalMs: 1000,
            timeoutMs: POLL_TIMEOUT_MS + Number(EXPIRY_WINDOW_MS),
          });
          await expect(
            broadcastTron(t, { ...signed, timeoutMs: MINUTE }),
            "the node refuses an expired transaction",
          ).rejects.toThrow(/Tron node refused the transaction: TRANSACTION_EXPIRATION_ERROR/);
          return attested;
        });
        expect(OutputKind[outcome.event.outputKind]).toBe(OutputKind[OutputKind.unviable]);

        await settleTronWithdraw(context, outcome);
        const after = await readVaultLedger(
          context.providers.publicDataProvider,
          context.vaultContractAddress,
        );
        expect(after.bidirectionalTronWithdrawMap.member(requestIdBytes(requestId))).toBe(false);
        const fee = vaultTronTokenConfig(after, t.trc20Address).fees.withdraw;
        await waitForFacadeState(
          wallet.facade,
          (synced) => (synced.shielded.balances[color] ?? 0n) === coinsBefore - fee,
        );
      },
      3 * POLL_TIMEOUT_MS + Number(EXPIRY_WINDOW_MS) + 15 * MINUTE,
    );
  },
);
