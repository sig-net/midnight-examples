import { OutputKind, serializeRespondOutput } from "@sig-net/midnight";
import { describe, expect, it } from "vitest";

import {
  ApproveSpender,
  type Contract,
  pureCircuits,
  type VaultPrivateState,
} from "../src/index.ts";
import {
  Action,
  AMOUNT,
  attest,
  BASE_WINDOW,
  CALLER_RECIPIENT,
  CHANGE_NONCE,
  deployPairVault,
  DEPOSIT,
  ledgerOf,
  MINT_NONCE,
  OUTPUT_EMPTY,
  OUTPUT_IGNORED_AMOUNT,
  OUTPUT_IGNORED_BOOL,
  OUTPUT_TRUE,
  PAIR_REDEEM,
  PAIR_REDEEM_COIN,
  PAIR_SUPPLY,
  PAIR_SUPPLY_COIN,
  PAIR_UNDERLYING,
  respond,
  SWAP,
  SWAP_COIN,
  SWAP_ROUTER,
  TRON_ATTESTED_HEIGHT,
  TRON_START_HEIGHT,
  TRON_TX,
  type VaultContext,
  WITHDRAW,
  WITHDRAW_COIN,
} from "./vault-simulator.ts";

describe("a complete leaves no key of its request", () => {
  it.each(CLEAN_UP_CASES)(
    "$action, $verdict: the attestation is recorded with its kind, the complete empties every set and map, and the counter keeps $counterAfter",
    async ({
      action,
      signedKind,
      recordedKind,
      blockHeight,
      signedOutput,
      presentedOutput,
      counterAfter,
    }) => {
      const { contract, ctx } = await deployPairVault();
      const routed = (await contract.circuits.setSwapRouter(ctx, SWAP_ROUTER)).context;
      const { requestId, context: started } = await start(contract, routed, action);
      const attested = await attest(
        contract,
        started,
        respond(requestId, signedKind, signedOutput, blockHeight),
      );
      expect(ledgerOf(attested).attestations.lookup(requestId).outputKind).toBe(recordedKind);

      const completed = ledgerOf(
        await complete(contract, attested, action, requestId, presentedOutput),
      );

      expect({
        requests: completed.requests.size(),
        attestations: completed.attestations.size(),
        lastSeen: completed.lastSeen.size(),
        bidirectionalDepositMap: completed.bidirectionalDepositMap.size(),
        depositSettleViews: completed.depositSettleViews.size(),
        bidirectionalWithdrawMap: completed.bidirectionalWithdrawMap.size(),
        withdrawSettleViews: completed.withdrawSettleViews.size(),
        bidirectionalSwapMap: completed.bidirectionalSwapMap.size(),
        swapSettleViews: completed.swapSettleViews.size(),
        bidirectionalApproveMap: completed.bidirectionalApproveMap.size(),
        bidirectionalSupplyMap: completed.bidirectionalSupplyMap.size(),
        supplySettleViews: completed.supplySettleViews.size(),
        bidirectionalRedeemMap: completed.bidirectionalRedeemMap.size(),
        redeemSettleViews: completed.redeemSettleViews.size(),
      }).toEqual({
        requests: 0n,
        attestations: 0n,
        lastSeen: 0n,
        bidirectionalDepositMap: 0n,
        depositSettleViews: 0n,
        bidirectionalWithdrawMap: 0n,
        withdrawSettleViews: 0n,
        bidirectionalSwapMap: 0n,
        swapSettleViews: 0n,
        bidirectionalApproveMap: 0n,
        bidirectionalSupplyMap: 0n,
        supplySettleViews: 0n,
        bidirectionalRedeemMap: 0n,
        redeemSettleViews: 0n,
      });
      expect(completed.lastSeen.read()).toBe(counterAfter);
    },
  );
});

/** How the MPC answered, a stale answer being one at or below the request's number. */
enum Verdict {
  Executed = "executed",
  Failed = "failed",
  Unviable = "unviable",
  Stale = "stale",
}

interface CleanUpCase {
  action: Action;
  verdict: Verdict;
  signedKind: OutputKind;
  recordedKind: OutputKind;
  blockHeight: bigint;
  signedOutput: Uint8Array;
  presentedOutput: Uint8Array;
  counterAfter: bigint;
}

// The output an executed request of each action returns, which its complete accepts.
const EXECUTED_OUTPUTS: Record<Action, Uint8Array> = {
  [Action.Deposit]: OUTPUT_TRUE,
  [Action.Withdraw]: OUTPUT_TRUE,
  [Action.Swap]: serializeRespondOutput(pureCircuits.swapOutputSchema(), { amountIn: AMOUNT }),
  [Action.Approve]: OUTPUT_TRUE,
  [Action.Supply]: serializeRespondOutput(pureCircuits.supplyOutputSchema(), { shares: AMOUNT }),
  [Action.Redeem]: serializeRespondOutput(pureCircuits.redeemOutputSchema(), { assets: AMOUNT }),
};

// The output a complete of each action is handed where it does not read one.
const IGNORED_OUTPUTS: Record<Action, Uint8Array> = {
  [Action.Deposit]: OUTPUT_IGNORED_BOOL,
  [Action.Withdraw]: OUTPUT_IGNORED_BOOL,
  [Action.Swap]: OUTPUT_IGNORED_AMOUNT,
  [Action.Approve]: OUTPUT_IGNORED_BOOL,
  [Action.Supply]: OUTPUT_IGNORED_AMOUNT,
  [Action.Redeem]: OUTPUT_IGNORED_AMOUNT,
};

// A stale attestation is signed executed at the height the request was numbered with, and the
// vault records it unviable.
const CLEAN_UP_CASES: CleanUpCase[] = Object.values(Action).flatMap((action) => [
  {
    action,
    verdict: Verdict.Executed,
    signedKind: OutputKind.executed,
    recordedKind: OutputKind.executed,
    blockHeight: TRON_ATTESTED_HEIGHT,
    signedOutput: EXECUTED_OUTPUTS[action],
    presentedOutput: EXECUTED_OUTPUTS[action],
    counterAfter: TRON_ATTESTED_HEIGHT,
  },
  {
    action,
    verdict: Verdict.Failed,
    signedKind: OutputKind.failed,
    recordedKind: OutputKind.failed,
    blockHeight: TRON_ATTESTED_HEIGHT,
    signedOutput: OUTPUT_EMPTY,
    presentedOutput: IGNORED_OUTPUTS[action],
    counterAfter: TRON_ATTESTED_HEIGHT,
  },
  {
    action,
    verdict: Verdict.Unviable,
    signedKind: OutputKind.unviable,
    recordedKind: OutputKind.unviable,
    blockHeight: TRON_ATTESTED_HEIGHT,
    signedOutput: OUTPUT_EMPTY,
    presentedOutput: IGNORED_OUTPUTS[action],
    counterAfter: TRON_ATTESTED_HEIGHT,
  },
  {
    action,
    verdict: Verdict.Stale,
    signedKind: OutputKind.executed,
    recordedKind: OutputKind.unviable,
    blockHeight: TRON_START_HEIGHT,
    signedOutput: EXECUTED_OUTPUTS[action],
    presentedOutput: EXECUTED_OUTPUTS[action],
    counterAfter: TRON_START_HEIGHT,
  },
]);

/**
 * Calls the start circuit of `action` with the fixtures the simulator shares.
 *
 * @returns The request id and the context the start left.
 */
async function start(
  contract: Contract<VaultPrivateState>,
  ctx: VaultContext,
  action: Action,
): Promise<{ requestId: Uint8Array; context: VaultContext }> {
  const circuits = contract.circuits;
  const run = await (() => {
    switch (action) {
      case Action.Deposit:
        return circuits.startDeposit(ctx, TRON_TX, DEPOSIT);
      case Action.Withdraw:
        return circuits.startWithdraw(ctx, WITHDRAW, BASE_WINDOW, WITHDRAW_COIN);
      case Action.Swap:
        return circuits.startSwap(ctx, SWAP, BASE_WINDOW, SWAP_COIN);
      case Action.Approve:
        return circuits.startApprove(
          ctx,
          BASE_WINDOW,
          PAIR_UNDERLYING,
          ApproveSpender.lendShareToken,
        );
      case Action.Supply:
        return circuits.startSupply(ctx, PAIR_SUPPLY, BASE_WINDOW, PAIR_SUPPLY_COIN);
      case Action.Redeem:
        return circuits.startRedeem(ctx, PAIR_REDEEM, BASE_WINDOW, PAIR_REDEEM_COIN);
    }
  })();
  return { requestId: run.result, context: run.context };
}

/**
 * Calls the complete circuit of `action` with `serializedOutput` and the simulator's nonces.
 *
 * @returns The context the complete left.
 */
async function complete(
  contract: Contract<VaultPrivateState>,
  ctx: VaultContext,
  action: Action,
  requestId: Uint8Array,
  serializedOutput: Uint8Array,
): Promise<VaultContext> {
  const circuits = contract.circuits;
  switch (action) {
    case Action.Deposit:
      return (
        await circuits.completeDeposit(
          ctx,
          requestId,
          serializedOutput,
          MINT_NONCE,
          CALLER_RECIPIENT,
        )
      ).context;
    case Action.Withdraw:
      return (await circuits.completeWithdraw(ctx, requestId, serializedOutput, MINT_NONCE))
        .context;
    case Action.Swap:
      return (
        await circuits.completeSwap(ctx, requestId, serializedOutput, MINT_NONCE, CHANGE_NONCE)
      ).context;
    case Action.Approve:
      return (await circuits.completeApprove(ctx, requestId, serializedOutput)).context;
    case Action.Supply:
      return (await circuits.completeSupply(ctx, requestId, serializedOutput, MINT_NONCE)).context;
    case Action.Redeem:
      return (await circuits.completeRedeem(ctx, requestId, serializedOutput, MINT_NONCE)).context;
  }
}
