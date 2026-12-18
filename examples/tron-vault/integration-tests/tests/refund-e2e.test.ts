// The refund e2e flow of the vault-signed requests, on the vault the happy-day spec leaves: a
// deposit and a completed supply give the user the coins and share coins it spends, then a
// withdraw, a supply and a redeem start under a 10-minute window, are signed and left unbroadcast.
// While that window runs out, a swap whose maximum input the pool cannot fill reverts on the
// router and re-mints the whole maximum (R4). Then each of the three is attested unviable and
// refunded with its fee kept (R1 to R3, one wait between them). The deposit refunds, R5 and R6,
// are deposit-refund-e2e.test.ts. Tests run in source order and feed each other through
// module-scoped state.
import {
  OutputKind,
  requestIdBytes,
  type RequestIdHex,
  tronAddressFromEvm,
  TronExecutionResult,
} from "@sig-net/midnight";
import { waitForFacadeState } from "@sig-net/midnight-examples-lib";
import { banner } from "@sig-net/midnight-examples-test-harness";
import { injectE2eEnv, installFlowHooks } from "@sig-net/midnight-examples-test-harness/flow-hooks";
import {
  readVaultLedger,
  VAULT_REDEEM_REQUESTS_PATH,
  VAULT_SUPPLY_REQUESTS_PATH,
  VAULT_SWAP_REQUESTS_PATH,
  VAULT_WITHDRAW_REQUESTS_PATH,
  vaultTokenConfig,
} from "@sig-net/midnight-examples-tron-vault-contract";
import { afterAll, describe, expect, it } from "vitest";

import { broadcastTron } from "../src/flows/broadcast-tron.ts";
import { completeRedeem } from "../src/flows/complete-redeem.ts";
import { completeSupply } from "../src/flows/complete-supply.ts";
import { completeSwap } from "../src/flows/complete-swap.ts";
import { completeWithdraw } from "../src/flows/complete-withdraw.ts";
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
import { startRedeem } from "../src/flows/start-redeem.ts";
import { startSupply } from "../src/flows/start-supply.ts";
import { startSwap } from "../src/flows/start-swap.ts";
import { startWithdraw } from "../src/flows/start-withdraw.ts";
import { attestedUnits } from "../src/flows/vault-request.ts";
import { vaultSignedRoundTrip } from "../src/flows/vault-signed-round-trip.ts";
import { POLL_TIMEOUT_MS } from "../src/poll-timeout.ts";
import { withTronBlockPusher } from "../src/tron-block-pusher.ts";
import { createTronContext, type TronContext } from "../src/tron-context.ts";
import { getTrc20Balance } from "../src/tron-http.ts";
import { SWAP_POOL_FEE } from "../src/tron-sunswap.ts";
import type { VaultContext } from "../src/vault-context.ts";
import { createVaultSession } from "../src/vault-session.ts";
import { vaultTokenType } from "../src/vault-token.ts";

const MINUTE = 60_000;

const env = injectE2eEnv();
const session = createVaultSession(env, "user");

// The window R1 to R3 start under: the MPC attests each unviable only once it has passed.
const EXPIRY_WINDOW_MS = 600_000n;

// USDT-like coin units each supply moves: two coins, above the setup's minimum supply of one.
const SUPPLY_AMOUNT = 2_000_000n;

const WITHDRAW_AMOUNT = 400_000n;

// Plain token coin units R4 asks for, and the USDT-like maximum it may spend: the 1:1 pool at fee
// tier 500 takes about 1,000,503 base units for 1,000,000 out, twice this maximum.
const SWAP_AMOUNT_OUT = 1000n;
const SWAP_AMOUNT_IN_MAXIMUM = 500_000n;

let tronContext: TronContext | undefined;
const tron = async (): Promise<TronContext> => (tronContext ??= await createTronContext(env));

describe.skipIf(!process.env.RUN_INTEGRATION_TESTS)("tron-vault refund e2e", () => {
  installFlowHooks();

  afterAll(async () => {
    await session.stop();
  });

  // The share coins the completed supply minted, which R3 surrenders.
  let mintedShareUnits = 0n;

  it(
    "a deposit and a completed supply give the wallet the coins and share coins the refunds surrender",
    async () => {
      const context = await session.vaultContext();
      const t = await tron();
      const state = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      expect(SUPPLY_AMOUNT, "the supplies meet the vault's minimum").toBeGreaterThanOrEqual(
        state.lendMinSupply,
      );
      const usdt = vaultTokenConfig(state, t.usdtAddress);
      const share = vaultTokenConfig(state, t.shareTokenAddress);
      await depositRoundTrip(session, t, {
        tokenAddress: t.usdtAddress,
        amount:
          2n * (SUPPLY_AMOUNT + usdt.fees.supply) +
          WITHDRAW_AMOUNT +
          usdt.fees.withdraw +
          SWAP_AMOUNT_IN_MAXIMUM +
          usdt.fees.swap,
      });

      const shareColour = vaultTokenType(share, context.vaultContractAddress);
      const wallet = await session.wallet();
      const sharesBefore = await coinBalance(shareColour);
      const supplyId = await startSupply(context, t, { amount: SUPPLY_AMOUNT });
      const supplied = await vaultSignedRoundTrip(context, t, {
        requestId: supplyId,
        requestsPath: VAULT_SUPPLY_REQUESTS_PATH,
        expectedOutput: ExpectedOutput.Uint256,
        expectedExecution: TronExecutionResult.Succeeded,
      });
      expect(supplied.event.outputKind).toBe(OutputKind.executed);
      mintedShareUnits = attestedUnits(supplied.serializedOutput, share.factor);
      expect(mintedShareUnits, "the share coins cover the redeem fee").toBeGreaterThan(
        share.fees.redeem,
      );

      await completeSupply(context, supplied);

      await waitForFacadeState(
        wallet.facade,
        (synced) =>
          (synced.shielded.balances[shareColour] ?? 0n) === sharesBefore + mintedShareUnits,
      );
    },
    3 * POLL_TIMEOUT_MS + 30 * MINUTE,
  );

  let withdrawRequest: UnbroadcastRequest;
  let supplyRequest: UnbroadcastRequest;
  let redeemRequest: UnbroadcastRequest;

  it(
    "a withdraw, a supply and a redeem start under a 10-minute window, burn their coins and fees, and the MPC signs each",
    async () => {
      const context = await session.vaultContext();
      const t = await tron();
      const state = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      const usdt = vaultTokenConfig(state, t.usdtAddress);
      const share = vaultTokenConfig(state, t.shareTokenAddress);
      const usdtColour = vaultTokenType(usdt, context.vaultContractAddress);
      const shareColour = vaultTokenType(share, context.vaultContractAddress);
      const wallet = await session.wallet();
      const usdtBefore = await coinBalance(usdtColour);
      const sharesBefore = await coinBalance(shareColour);
      expect(mintedShareUnits, "run the supply test first").toBeGreaterThan(share.fees.redeem);
      expect(sharesBefore, "the wallet holds the minted share coins").toBeGreaterThanOrEqual(
        mintedShareUnits,
      );

      // Each start waits for its burn to settle in the wallet, so the next draws on the change.
      const withdrawId = await startWithdraw(context, t, {
        tokenAddress: t.usdtAddress,
        amount: WITHDRAW_AMOUNT,
        destTronAddress: tronAddressFromEvm(crypto.getRandomValues(new Uint8Array(20))),
        windowMs: EXPIRY_WINDOW_MS,
      });
      const afterWithdraw = usdtBefore - WITHDRAW_AMOUNT - usdt.fees.withdraw;
      await waitForFacadeState(
        wallet.facade,
        (synced) => (synced.shielded.balances[usdtColour] ?? 0n) === afterWithdraw,
      );
      const supplyId = await startSupply(context, t, {
        amount: SUPPLY_AMOUNT,
        windowMs: EXPIRY_WINDOW_MS,
      });
      await waitForFacadeState(
        wallet.facade,
        (synced) =>
          (synced.shielded.balances[usdtColour] ?? 0n) ===
          afterWithdraw - SUPPLY_AMOUNT - usdt.fees.supply,
      );
      const redeemId = await startRedeem(context, t, {
        shares: mintedShareUnits - share.fees.redeem,
        windowMs: EXPIRY_WINDOW_MS,
      });
      await waitForFacadeState(
        wallet.facade,
        (synced) =>
          (synced.shielded.balances[shareColour] ?? 0n) === sharesBefore - mintedShareUnits,
      );
      banner([
        `withdraw ${withdrawId}, supply ${supplyId} and redeem ${redeemId} left unbroadcast.`,
      ]);

      const signedFor = (
        requestId: RequestIdHex,
        requestsPath: readonly number[],
      ): Promise<SignedTransaction> =>
        pollSignedTransaction(context, {
          requestId,
          requestsPath,
          intervalMs: 1000,
          timeoutMs: POLL_TIMEOUT_MS,
          mpcRootPublicKey: t.mpcRootPublicKey,
        });
      const [withdrawSigned, supplySigned, redeemSigned] = await withTronBlockPusher(
        t.tronRpcUrl,
        t.funder,
        () =>
          Promise.all([
            signedFor(withdrawId, VAULT_WITHDRAW_REQUESTS_PATH),
            signedFor(supplyId, VAULT_SUPPLY_REQUESTS_PATH),
            signedFor(redeemId, VAULT_REDEEM_REQUESTS_PATH),
          ]),
      );
      withdrawRequest = { requestId: withdrawId, signed: withdrawSigned };
      supplyRequest = { requestId: supplyId, signed: supplySigned };
      redeemRequest = { requestId: redeemId, signed: redeemSigned };
    },
    POLL_TIMEOUT_MS + 30 * MINUTE,
  );

  it(
    "R4: a swap whose maximum input the pool cannot fill reverts on the router, is attested failed and re-mints the whole maximum, fee kept",
    async () => {
      const context = await session.vaultContext();
      const t = await tron();
      const state = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      const tokenIn = vaultTokenConfig(state, t.usdtAddress);
      const inColour = vaultTokenType(tokenIn, context.vaultContractAddress);
      const outColour = vaultTokenType(
        vaultTokenConfig(state, t.trc20Address),
        context.vaultContractAddress,
      );
      const inBefore = await coinBalance(inColour);
      const outBefore = await coinBalance(outColour);
      expect(inBefore, "the deposit covers the swap and its fee").toBeGreaterThanOrEqual(
        SWAP_AMOUNT_IN_MAXIMUM + tokenIn.fees.swap,
      );
      const usdt = tronAddressFromEvm(t.usdtAddress);
      const vaultUsdtBefore = await getTrc20Balance(t.tronRpcUrl, usdt, t.tronVaultAddress.bytes);

      const swapId = await startSwap(context, t, {
        request: {
          tokenIn: t.usdtAddress,
          tokenOut: t.trc20Address,
          poolFee: SWAP_POOL_FEE,
          amountOut: SWAP_AMOUNT_OUT,
          amountInMaximum: SWAP_AMOUNT_IN_MAXIMUM,
        },
      });
      const swapped = await vaultSignedRoundTrip(context, t, {
        requestId: swapId,
        requestsPath: VAULT_SWAP_REQUESTS_PATH,
        expectedOutput: ExpectedOutput.Uint256,
        expectedExecution: TronExecutionResult.Failed,
      });
      expect(OutputKind[swapped.event.outputKind]).toBe(OutputKind[OutputKind.failed]);
      expect(swapped.succeeded).toBe(false);
      expect(
        await getTrc20Balance(t.tronRpcUrl, usdt, t.tronVaultAddress.bytes),
        "the reverted swap moves nothing",
      ).toBe(vaultUsdtBefore);

      await completeSwap(context, swapped);

      const after = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      expect(after.bidirectionalSwapMap.member(requestIdBytes(swapId))).toBe(false);
      expect(after.swapSettleViews.member(requestIdBytes(swapId))).toBe(false);
      await waitForCoinBalance(inColour, inBefore - tokenIn.fees.swap);
      expect(await coinBalance(outColour), "a refunded swap mints no tokenOut").toBe(outBefore);
    },
    2 * POLL_TIMEOUT_MS + 15 * MINUTE,
  );

  it(
    "R1: the withdraw left unbroadcast past its window is attested unviable and re-mints the amount, fee kept",
    async () => {
      const context = await session.vaultContext();
      const t = await tron();
      const outcome = await attestedPastWindow(
        context,
        t,
        withdrawRequest,
        VAULT_WITHDRAW_REQUESTS_PATH,
        ExpectedOutput.TransferResult,
      );
      expect(OutputKind[outcome.event.outputKind]).toBe(OutputKind[OutputKind.unviable]);
      await expect(
        broadcastTron(t, { ...withdrawRequest.signed, timeoutMs: MINUTE }),
        "the node refuses an expired transaction",
      ).rejects.toThrow(/Tron node refused the transaction: TRANSACTION_EXPIRATION_ERROR/);

      const state = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      const colour = vaultTokenType(
        vaultTokenConfig(state, t.usdtAddress),
        context.vaultContractAddress,
      );
      const coinsBefore = await coinBalance(colour);

      await completeWithdraw(context, outcome);

      const after = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      expect(after.bidirectionalWithdrawMap.member(requestIdBytes(withdrawRequest.requestId))).toBe(
        false,
      );
      await waitForCoinBalance(colour, coinsBefore + WITHDRAW_AMOUNT);
    },
    2 * POLL_TIMEOUT_MS + Number(EXPIRY_WINDOW_MS) + 15 * MINUTE,
  );

  it(
    "R2: the supply left unbroadcast past its window is attested unviable and re-mints the underlying, fee kept",
    async () => {
      const context = await session.vaultContext();
      const t = await tron();
      const outcome = await attestedPastWindow(
        context,
        t,
        supplyRequest,
        VAULT_SUPPLY_REQUESTS_PATH,
        ExpectedOutput.Uint256,
      );
      expect(OutputKind[outcome.event.outputKind]).toBe(OutputKind[OutputKind.unviable]);
      await expect(
        broadcastTron(t, { ...supplyRequest.signed, timeoutMs: MINUTE }),
        "the node refuses an expired transaction",
      ).rejects.toThrow(/Tron node refused the transaction: TRANSACTION_EXPIRATION_ERROR/);

      const state = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      const usdtColour = vaultTokenType(
        vaultTokenConfig(state, t.usdtAddress),
        context.vaultContractAddress,
      );
      const shareColour = vaultTokenType(
        vaultTokenConfig(state, t.shareTokenAddress),
        context.vaultContractAddress,
      );
      const usdtBefore = await coinBalance(usdtColour);
      const sharesBefore = await coinBalance(shareColour);

      await completeSupply(context, outcome);

      const after = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      expect(after.bidirectionalSupplyMap.member(requestIdBytes(supplyRequest.requestId))).toBe(
        false,
      );
      await waitForCoinBalance(usdtColour, usdtBefore + SUPPLY_AMOUNT);
      expect(await coinBalance(shareColour), "a refunded supply mints no shares").toBe(
        sharesBefore,
      );
    },
    2 * POLL_TIMEOUT_MS + Number(EXPIRY_WINDOW_MS) + 15 * MINUTE,
  );

  it(
    "R3: the redeem left unbroadcast past its window is attested unviable and re-mints the shares, fee kept",
    async () => {
      const context = await session.vaultContext();
      const t = await tron();
      const outcome = await attestedPastWindow(
        context,
        t,
        redeemRequest,
        VAULT_REDEEM_REQUESTS_PATH,
        ExpectedOutput.Uint256,
      );
      expect(OutputKind[outcome.event.outputKind]).toBe(OutputKind[OutputKind.unviable]);
      await expect(
        broadcastTron(t, { ...redeemRequest.signed, timeoutMs: MINUTE }),
        "the node refuses an expired transaction",
      ).rejects.toThrow(/Tron node refused the transaction: TRANSACTION_EXPIRATION_ERROR/);

      const state = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      const share = vaultTokenConfig(state, t.shareTokenAddress);
      const usdtColour = vaultTokenType(
        vaultTokenConfig(state, t.usdtAddress),
        context.vaultContractAddress,
      );
      const shareColour = vaultTokenType(share, context.vaultContractAddress);
      const usdtBefore = await coinBalance(usdtColour);
      const sharesBefore = await coinBalance(shareColour);

      await completeRedeem(context, outcome);

      const after = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      expect(after.bidirectionalRedeemMap.member(requestIdBytes(redeemRequest.requestId))).toBe(
        false,
      );
      await waitForCoinBalance(shareColour, sharesBefore + mintedShareUnits - share.fees.redeem);
      expect(await coinBalance(usdtColour), "a refunded redeem mints no underlying").toBe(
        usdtBefore,
      );
    },
    2 * POLL_TIMEOUT_MS + Number(EXPIRY_WINDOW_MS) + 15 * MINUTE,
  );

  it(
    "R4: a swap whose maximum input the pool cannot fill reverts on the router, is attested failed and re-mints the whole maximum, fee kept",
    async () => {
      const context = await session.vaultContext();
      const t = await tron();
      const state = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      const tokenIn = vaultTokenConfig(state, t.usdtAddress);
      const inColour = vaultTokenType(tokenIn, context.vaultContractAddress);
      const outColour = vaultTokenType(
        vaultTokenConfig(state, t.trc20Address),
        context.vaultContractAddress,
      );
      const inBefore = await coinBalance(inColour);
      const outBefore = await coinBalance(outColour);
      expect(inBefore, "the deposit covers the swap and its fee").toBeGreaterThanOrEqual(
        SWAP_AMOUNT_IN_MAXIMUM + tokenIn.fees.swap,
      );
      const usdt = tronAddressFromEvm(t.usdtAddress);
      const vaultUsdtBefore = await getTrc20Balance(t.tronRpcUrl, usdt, t.tronVaultAddress.bytes);

      const swapId = await startSwap(context, t, {
        request: {
          tokenIn: t.usdtAddress,
          tokenOut: t.trc20Address,
          poolFee: SWAP_POOL_FEE,
          amountOut: SWAP_AMOUNT_OUT,
          amountInMaximum: SWAP_AMOUNT_IN_MAXIMUM,
        },
      });
      const swapped = await vaultSignedRoundTrip(context, t, {
        requestId: swapId,
        requestsPath: VAULT_SWAP_REQUESTS_PATH,
        expectedOutput: ExpectedOutput.Uint256,
        expectedExecution: TronExecutionResult.Failed,
      });
      expect(OutputKind[swapped.event.outputKind]).toBe(OutputKind[OutputKind.failed]);
      expect(swapped.succeeded).toBe(false);
      expect(
        await getTrc20Balance(t.tronRpcUrl, usdt, t.tronVaultAddress.bytes),
        "the reverted swap moves nothing",
      ).toBe(vaultUsdtBefore);

      await completeSwap(context, swapped);

      const after = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      expect(after.bidirectionalSwapMap.member(requestIdBytes(swapId))).toBe(false);
      expect(after.swapSettleViews.member(requestIdBytes(swapId))).toBe(false);
      await waitForCoinBalance(inColour, inBefore - tokenIn.fees.swap);
      expect(await coinBalance(outColour), "a refunded swap mints no tokenOut").toBe(outBefore);
    },
    2 * POLL_TIMEOUT_MS + 15 * MINUTE,
  );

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

async function waitForCoinBalance(colour: string, expected: bigint): Promise<void> {
  const wallet = await session.wallet();
  await waitForFacadeState(
    wallet.facade,
    (synced) => (synced.shielded.balances[colour] ?? 0n) === expected,
  );
}
