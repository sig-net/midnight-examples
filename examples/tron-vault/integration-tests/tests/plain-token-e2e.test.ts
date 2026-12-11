// The plain test TRC-20 (factor 1000, its `transfer` returning true) on the vault the happy-day
// spec leaves: a deposit, the router's approval, a swap selling it and a withdraw. Tests run in
// source order and spend the coins the deposit mints.
import {
  assembleCalldata,
  bytesToBigint,
  bytesToBigintBE,
  bytesToHex,
  hexToBytes,
  OutputKind,
  requestIdBytes,
  signBidirectionalEventToUnsignedTronTransaction,
  tronAddressFromEvm,
  TronExecutionResult,
} from "@sig-net/midnight";
import { waitForFacadeState } from "@sig-net/midnight-examples-lib";
import { injectE2eEnv, installFlowHooks } from "@sig-net/midnight-examples-test-harness/flow-hooks";
import {
  ApproveSpender,
  pureCircuits,
  readVaultLedger,
  VAULT_APPROVE_REQUESTS_PATH,
  VAULT_SWAP_REQUESTS_PATH,
  VAULT_WITHDRAW_REQUESTS_PATH,
  vaultTokenConfig,
} from "@sig-net/midnight-examples-tron-vault-contract";
import { afterAll, describe, expect, it } from "vitest";

import { completeApprove } from "../src/flows/complete-approve.ts";
import { completeSwap } from "../src/flows/complete-swap.ts";
import { completeWithdraw } from "../src/flows/complete-withdraw.ts";
import { depositRoundTrip } from "../src/flows/deposit-round-trip.ts";
import { ExpectedOutput } from "../src/flows/poll-attestation.ts";
import { startApprove } from "../src/flows/start-approve.ts";
import { startSwap } from "../src/flows/start-swap.ts";
import { startWithdraw } from "../src/flows/start-withdraw.ts";
import { swapChangeUnits } from "../src/flows/vault-request.ts";
import { vaultSignedRoundTrip } from "../src/flows/vault-signed-round-trip.ts";
import { POLL_TIMEOUT_MS } from "../src/poll-timeout.ts";
import { createTronContext, type TronContext } from "../src/tron-context.ts";
import { getTrc20Balance } from "../src/tron-http.ts";
import { SWAP_POOL_FEE } from "../src/tron-sunswap.ts";
import { createVaultSession } from "../src/vault-session.ts";
import { vaultTokenType } from "../src/vault-token.ts";

const MINUTE = 60_000;

const env = injectE2eEnv();
const session = createVaultSession(env, "user");

const PLAIN_FACTOR = 1000n;

let tronContext: TronContext | undefined;
const tron = async (): Promise<TronContext> => (tronContext ??= await createTronContext(env));

// The wallet's coins of the plain token.
async function plainCoins(): Promise<bigint> {
  const context = await session.vaultContext();
  const state = await readVaultLedger(
    context.providers.publicDataProvider,
    context.vaultContractAddress,
  );
  const colour = vaultTokenType(
    vaultTokenConfig(state, (await tron()).trc20Address),
    context.vaultContractAddress,
  );
  const wallet = await session.wallet();
  return (await wallet.facade.waitForSyncedState()).shielded.balances[colour] ?? 0n;
}

describe.skipIf(!process.env.RUN_INTEGRATION_TESTS)("tron-vault plain token e2e", () => {
  installFlowHooks();

  afterAll(async () => {
    await session.stop();
  });

  // Plain coin units, which cover the swap, the withdraw and their fees at the local default of
  // 1000 units each.
  const DEPOSIT_AMOUNT = 10_000n;

  it(
    "a deposit of the plain token, whose transfer returns true, mints its coin units",
    async () => {
      const context = await session.vaultContext();
      const t = await tron();
      const plain = tronAddressFromEvm(t.trc20Address);
      const coinsBefore = await plainCoins();
      const vaultBefore = await getTrc20Balance(t.tronRpcUrl, plain, t.tronVaultAddress.bytes);

      const deposited = await depositRoundTrip(session, t, {
        tokenAddress: t.trc20Address,
        amount: DEPOSIT_AMOUNT,
      });
      expect(deposited.succeeded).toBe(true);
      expect(deposited.serializedOutput).toEqual(Uint8Array.of(1));
      expect(await getTrc20Balance(t.tronRpcUrl, plain, t.tronVaultAddress.bytes)).toBe(
        vaultBefore + DEPOSIT_AMOUNT * PLAIN_FACTOR,
      );
      expect(await plainCoins()).toBe(coinsBefore + DEPOSIT_AMOUNT);
      const after = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      expect(after.bidirectionalDepositMap.member(deposited.event.requestId)).toBe(false);
    },
    2 * POLL_TIMEOUT_MS + 15 * MINUTE,
  );

  it(
    "startApprove ... completeApprove: the vault's Tron account approves the swap router for the plain token",
    async () => {
      const context = await session.vaultContext();
      const t = await tron();
      const approveId = await startApprove(context, t, {
        tokenAddress: t.trc20Address,
        spender: ApproveSpender.swapRouter,
      });
      const approved = await vaultSignedRoundTrip(context, t, {
        requestId: approveId,
        requestsPath: VAULT_APPROVE_REQUESTS_PATH,
        expectedOutput: ExpectedOutput.ApproveResult,
        expectedExecution: TronExecutionResult.Succeeded,
      });
      expect(approved.succeeded).toBe(true);
      expect(approved.serializedOutput).toEqual(Uint8Array.of(1));

      await completeApprove(context, approved);

      const after = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      expect(after.bidirectionalApproveMap.member(requestIdBytes(approveId))).toBe(false);
    },
    2 * POLL_TIMEOUT_MS + 15 * MINUTE,
  );

  // USDT-like coin units the swap buys, and the plain coin units it may spend: a maximum 1% above
  // the 1:1 pool's price, so that the unspent base units fall between multiples of 1000.
  const SWAP_AMOUNT_OUT = 1_000_000n;
  const SWAP_AMOUNT_IN_MAXIMUM = 1010n;

  // Calldata word 6 of exactOutputSingle: amountInMaximum, in tokenIn base units.
  const AMOUNT_IN_MAXIMUM_WORD = 6;

  it(
    "a swap selling the plain token signs its maximum times 1000 and mints the change floored to coin units",
    async () => {
      const context = await session.vaultContext();
      const t = await tron();
      const state = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      const tokenIn = vaultTokenConfig(state, t.trc20Address);
      const tokenOut = vaultTokenConfig(state, t.usdtAddress);
      expect(tokenIn.factor).toBe(PLAIN_FACTOR);
      const inColour = vaultTokenType(tokenIn, context.vaultContractAddress);
      const outColour = vaultTokenType(tokenOut, context.vaultContractAddress);
      const wallet = await session.wallet();
      const before = (await wallet.facade.waitForSyncedState()).shielded.balances;
      const inBefore = before[inColour] ?? 0n;
      const outBefore = before[outColour] ?? 0n;
      expect(inBefore, "the deposit covers the swap and its fee").toBeGreaterThanOrEqual(
        SWAP_AMOUNT_IN_MAXIMUM + tokenIn.fees.swap,
      );
      const plain = tronAddressFromEvm(t.trc20Address);
      const usdt = tronAddressFromEvm(t.usdtAddress);
      const vaultPlainBefore = await getTrc20Balance(t.tronRpcUrl, plain, t.tronVaultAddress.bytes);
      const vaultUsdtBefore = await getTrc20Balance(t.tronRpcUrl, usdt, t.tronVaultAddress.bytes);

      const swapId = await startSwap(context, t, {
        request: {
          tokenIn: t.trc20Address,
          tokenOut: t.usdtAddress,
          poolFee: SWAP_POOL_FEE,
          amountOut: SWAP_AMOUNT_OUT,
          amountInMaximum: SWAP_AMOUNT_IN_MAXIMUM,
        },
      });

      const record = await session
        .responseReader(VAULT_SWAP_REQUESTS_PATH)
        .getTronTriggerSmartContractSignatureRequest(swapId);
      expect(record.txParams.contractAddress).toEqual(tronAddressFromEvm(state.swapRouter));
      const calldata = record.txParams.calldata;
      expect(calldata.is_some).toBe(true);
      expect(calldata.value.selector).toEqual(pureCircuits.exactOutputSingleSelector());
      const unsigned = signBidirectionalEventToUnsignedTronTransaction(record, t.mpcRootPublicKey);
      expect(
        bytesToHex(unsigned.raw).includes(bytesToHex(hexToBytes(assembleCalldata(calldata)))),
        "the transaction the MPC signs carries the calldata",
      ).toBe(true);
      const maximumWord = calldata.value.words[AMOUNT_IN_MAXIMUM_WORD];
      expect(maximumWord).toBeDefined();
      if (maximumWord === undefined) return;
      const signedMaximum = bytesToBigintBE(maximumWord);
      expect(signedMaximum).toBe(SWAP_AMOUNT_IN_MAXIMUM * PLAIN_FACTOR);

      const swapped = await vaultSignedRoundTrip(context, t, {
        requestId: swapId,
        requestsPath: VAULT_SWAP_REQUESTS_PATH,
        expectedOutput: ExpectedOutput.Uint256,
        expectedExecution: TronExecutionResult.Succeeded,
      });
      expect(swapped.event.outputKind).toBe(OutputKind.executed);
      const spent = bytesToBigint(swapped.serializedOutput);
      expect(spent).toBeGreaterThan(0n);
      expect(spent).toBeLessThanOrEqual(signedMaximum);
      expect(await getTrc20Balance(t.tronRpcUrl, plain, t.tronVaultAddress.bytes)).toBe(
        vaultPlainBefore - spent,
      );
      expect(await getTrc20Balance(t.tronRpcUrl, usdt, t.tronVaultAddress.bytes)).toBe(
        vaultUsdtBefore + SWAP_AMOUNT_OUT * tokenOut.factor,
      );
      const unspent = signedMaximum - spent;
      expect(unspent % PLAIN_FACTOR, "the unspent base units need flooring").not.toBe(0n);
      const change = swapChangeUnits(
        swapped.serializedOutput,
        SWAP_AMOUNT_IN_MAXIMUM,
        PLAIN_FACTOR,
      );
      expect(change).toBe(unspent / PLAIN_FACTOR);

      await completeSwap(context, swapped);

      const after = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      expect(after.bidirectionalSwapMap.member(requestIdBytes(swapId))).toBe(false);
      expect(after.swapSettleViews.member(requestIdBytes(swapId))).toBe(false);
      await waitForFacadeState(
        wallet.facade,
        (synced) =>
          (synced.shielded.balances[outColour] ?? 0n) === outBefore + SWAP_AMOUNT_OUT &&
          (synced.shielded.balances[inColour] ?? 0n) ===
            inBefore - SWAP_AMOUNT_IN_MAXIMUM - tokenIn.fees.swap + change,
      );
    },
    2 * POLL_TIMEOUT_MS + 15 * MINUTE,
  );

  const WITHDRAW_AMOUNT = 400n;
  // Plain coin units deposited after the withdrawal's completion, whose mint the wallet sees only
  // in a state that also holds the completion.
  const LATER_DEPOSIT_AMOUNT = 1n;

  it(
    "a withdraw of the plain token delivers its units times 1000 to a fresh Tron address",
    async () => {
      const context = await session.vaultContext();
      const t = await tron();
      const state = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      const config = vaultTokenConfig(state, t.trc20Address);
      expect(config.factor).toBe(PLAIN_FACTOR);
      const coinsBefore = await plainCoins();
      expect(coinsBefore, "the deposit covers the withdraw and its fee").toBeGreaterThanOrEqual(
        WITHDRAW_AMOUNT + config.fees.withdraw,
      );
      const plain = tronAddressFromEvm(t.trc20Address);
      const recipient = tronAddressFromEvm(crypto.getRandomValues(new Uint8Array(20)));
      const vaultBefore = await getTrc20Balance(t.tronRpcUrl, plain, t.tronVaultAddress.bytes);

      const withdrawId = await startWithdraw(context, t, {
        tokenAddress: t.trc20Address,
        amount: WITHDRAW_AMOUNT,
        destTronAddress: recipient,
      });
      const withdrawn = await vaultSignedRoundTrip(context, t, {
        requestId: withdrawId,
        requestsPath: VAULT_WITHDRAW_REQUESTS_PATH,
        expectedOutput: ExpectedOutput.TransferResult,
        expectedExecution: TronExecutionResult.Succeeded,
      });
      expect(withdrawn.succeeded).toBe(true);
      expect(withdrawn.serializedOutput).toEqual(Uint8Array.of(1));
      expect(await getTrc20Balance(t.tronRpcUrl, plain, recipient)).toBe(
        WITHDRAW_AMOUNT * PLAIN_FACTOR,
      );
      expect(await getTrc20Balance(t.tronRpcUrl, plain, t.tronVaultAddress.bytes)).toBe(
        vaultBefore - WITHDRAW_AMOUNT * PLAIN_FACTOR,
      );

      await completeWithdraw(context, withdrawn);

      const after = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      expect(after.bidirectionalWithdrawMap.member(requestIdBytes(withdrawId))).toBe(false);
      const wallet = await session.wallet();
      const colour = vaultTokenType(config, context.vaultContractAddress);
      const afterBurn = coinsBefore - WITHDRAW_AMOUNT - config.fees.withdraw;
      await depositRoundTrip(session, t, {
        tokenAddress: t.trc20Address,
        amount: LATER_DEPOSIT_AMOUNT,
        coinsBefore: afterBurn,
      });
      expect(
        (await wallet.facade.waitForSyncedState()).shielded.balances[colour] ?? 0n,
        "the completion keeps the burn",
      ).toBe(afterBurn + LATER_DEPOSIT_AMOUNT);
    },
    5 * POLL_TIMEOUT_MS + 30 * MINUTE,
  );
});
