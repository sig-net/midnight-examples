import { describe, expect, it } from "vitest";

import { Action, flushedRequestOfEveryAction, ledgerOf } from "./vault-simulator.ts";

describe("send circuits", () => {
  it.each(SEND_ACTION_CASES)(
    "send$send refuses a flushed $other request, which send$other then sends",
    async ({ send, other }) => {
      const { contract, ctx, requestIds } = await flushedRequestOfEveryAction();
      const requestId = requestIds[other];

      await expect(contract.circuits[`send${send}`](ctx, requestId)).rejects.toThrow(
        /Wrong action/,
      );
      expect(ledgerOf(ctx).outputRequestBuffer.lookup(requestId).sent).toBe(false);

      const sent = (await contract.circuits[`send${other}`](ctx, requestId)).context;
      expect(ledgerOf(sent).outputRequestBuffer.lookup(requestId).sent).toBe(true);
    },
  );
});

interface SendActionCase {
  send: Action;
  other: Action;
}

// Each send is handed the request of the next action round the cycle.
const SEND_ACTION_CASES: SendActionCase[] = [
  { send: Action.Deposit, other: Action.Withdraw },
  { send: Action.Withdraw, other: Action.Swap },
  { send: Action.Swap, other: Action.Approve },
  { send: Action.Approve, other: Action.Supply },
  { send: Action.Supply, other: Action.Redeem },
  { send: Action.Redeem, other: Action.Deposit },
];
