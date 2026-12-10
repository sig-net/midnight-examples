import { OutputKind } from "@sig-net/midnight";
import { describe, expect, it } from "vitest";

import type { Contract, VaultPrivateState } from "../src/index.ts";
import {
  Action,
  attest,
  CALLER_RECIPIENT,
  CHANGE_NONCE,
  flushedRequestOfEveryAction,
  ledgerOf,
  MINT_NONCE,
  OUTPUT_EMPTY,
  OUTPUT_IGNORED_AMOUNT,
  OUTPUT_IGNORED_BOOL,
  respond,
  TRON_ATTESTED_HEIGHT,
  type VaultContext,
} from "./vault-simulator.ts";

describe("complete circuits", () => {
  it.each(COMPLETE_ACTION_CASES)(
    "complete$complete refuses an attested $other request, which complete$other then completes",
    async ({ complete: action, other }) => {
      const { contract, ctx, requestIds } = await attestedRequestOfEveryAction();
      const requestId = requestIds[other];

      await expect(complete(contract, ctx, action, requestId)).rejects.toThrow(/Wrong action/);
      expect(ledgerOf(ctx).outputRequestBuffer.member(requestId)).toBe(true);
      expect(ledgerOf(ctx).outputAttestationBuffer.member(requestId)).toBe(true);

      const completed = await complete(contract, ctx, other, requestId);
      expect(ledgerOf(completed).outputRequestBuffer.member(requestId)).toBe(false);
      expect(ledgerOf(completed).outputAttestationBuffer.member(requestId)).toBe(false);
    },
  );
});

interface CompleteActionCase {
  complete: Action;
  other: Action;
}

/**
 * Calls the complete circuit of `action` on a failed verdict, with the arguments that action
 * takes.
 *
 * @returns The context the complete left.
 */
async function complete(
  contract: Contract<VaultPrivateState>,
  ctx: VaultContext,
  action: Action,
  requestId: Uint8Array,
): Promise<VaultContext> {
  const circuits = contract.circuits;
  switch (action) {
    case Action.Deposit:
      return (
        await circuits.completeDeposit(
          ctx,
          requestId,
          OUTPUT_IGNORED_BOOL,
          MINT_NONCE,
          CALLER_RECIPIENT,
        )
      ).context;
    case Action.Withdraw:
      return (await circuits.completeWithdraw(ctx, requestId, OUTPUT_IGNORED_BOOL, MINT_NONCE))
        .context;
    case Action.Swap:
      return (
        await circuits.completeSwap(
          ctx,
          requestId,
          OUTPUT_IGNORED_AMOUNT,
          MINT_NONCE,
          CHANGE_NONCE,
        )
      ).context;
    case Action.Approve:
      return (await circuits.completeApprove(ctx, requestId, OUTPUT_IGNORED_BOOL)).context;
    case Action.Supply:
      return (await circuits.completeSupply(ctx, requestId, OUTPUT_IGNORED_AMOUNT, MINT_NONCE))
        .context;
    case Action.Redeem:
      return (await circuits.completeRedeem(ctx, requestId, OUTPUT_IGNORED_AMOUNT, MINT_NONCE))
        .context;
  }
}

/**
 * {@link flushedRequestOfEveryAction}'s vault with every request sent and its failed
 * attestation flushed.
 */
async function attestedRequestOfEveryAction(): Promise<{
  contract: Contract<VaultPrivateState>;
  ctx: VaultContext;
  requestIds: Record<Action, Uint8Array>;
}> {
  const { contract, ctx, requestIds } = await flushedRequestOfEveryAction();
  let next = ctx;
  for (const action of Object.values(Action)) {
    next = (await contract.circuits[`send${action}`](next, requestIds[action])).context;
    next = await attest(
      contract,
      next,
      respond(requestIds[action], OutputKind.failed, OUTPUT_EMPTY, TRON_ATTESTED_HEIGHT),
    );
  }
  return { contract, ctx: next, requestIds };
}

// Each complete is handed the request of the next action round the cycle.
const COMPLETE_ACTION_CASES: CompleteActionCase[] = [
  { complete: Action.Deposit, other: Action.Withdraw },
  { complete: Action.Withdraw, other: Action.Swap },
  { complete: Action.Swap, other: Action.Approve },
  { complete: Action.Approve, other: Action.Supply },
  { complete: Action.Supply, other: Action.Redeem },
  { complete: Action.Redeem, other: Action.Deposit },
];
