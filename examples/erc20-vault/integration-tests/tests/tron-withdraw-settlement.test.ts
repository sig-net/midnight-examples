// What the Tron withdraw settle logs for each attested outcome, against the request's
// lastSeen. Offline: the outcome is built by hand, no stack.

import { OutputKind, parseRequestIdHex, requestIdBytes } from "@sig-net/midnight";
import { attestRespondBidirectional } from "@sig-net/midnight/testing";
import { describe, expect, it } from "vitest";

import { describeTronWithdrawSettlement } from "../src/flows/complete-tron-withdraw.ts";
import type { RespondOutcome } from "../src/flows/respond-output.ts";

const REQUEST_ID = requestIdBytes(parseRequestIdHex("ab".repeat(32)));
const MPC_RESPONSE_SECRET = new Uint8Array(32).fill(7);
const LAST_SEEN = 100n;
const TRANSFER_TRUE = new Uint8Array([0x01]);
const TRANSFER_FALSE = new Uint8Array([0x00]);
const EMPTY = new Uint8Array(0);
const REFUND =
  "completeTronWithdraw re-mints the surrendered amount to this wallet (the withdrawer)";

describe("describeTronWithdrawSettlement", () => {
  /** An attested outcome at a height and the line the settle logs for it. */
  interface SettlementCase {
    readonly name: string;
    readonly blockHeight: bigint;
    readonly outputKind: OutputKind;
    readonly serializedOutput: Uint8Array;
    readonly succeeded: boolean;
    readonly expected: string;
  }

  it.each<SettlementCase>([
    {
      name: "a transfer that succeeded above lastSeen closes the request",
      blockHeight: 101n,
      outputKind: OutputKind.executed,
      serializedOutput: TRANSFER_TRUE,
      succeeded: true,
      expected: "Tron transfer succeeded: completeTronWithdraw closes the request",
    },
    {
      name: "a transfer that succeeded at lastSeen is stale and refunds",
      blockHeight: 100n,
      outputKind: OutputKind.executed,
      serializedOutput: TRANSFER_TRUE,
      succeeded: true,
      expected:
        "the MPC attested at block 100, at or below the 100 the vault saw when it flushed " +
        `the request, so the vault takes it as unviable: ${REFUND}`,
    },
    {
      name: "a transfer that succeeded below lastSeen is stale and refunds",
      blockHeight: 99n,
      outputKind: OutputKind.executed,
      serializedOutput: TRANSFER_TRUE,
      succeeded: true,
      expected:
        "the MPC attested at block 99, at or below the 100 the vault saw when it flushed " +
        `the request, so the vault takes it as unviable: ${REFUND}`,
    },
    {
      name: "a transfer that returned false refunds",
      blockHeight: 101n,
      outputKind: OutputKind.executed,
      serializedOutput: TRANSFER_FALSE,
      succeeded: false,
      expected: `the MPC attested the Tron transfer as not transferring: ${REFUND}`,
    },
    {
      name: "a failed transfer refunds",
      blockHeight: 101n,
      outputKind: OutputKind.failed,
      serializedOutput: EMPTY,
      succeeded: false,
      expected: `the MPC attested the Tron transfer as failed: ${REFUND}`,
    },
    {
      name: "an unviable transfer refunds",
      blockHeight: 101n,
      outputKind: OutputKind.unviable,
      serializedOutput: EMPTY,
      succeeded: false,
      expected: `the MPC attested the Tron transfer as unviable: ${REFUND}`,
    },
  ])("$name", ({ blockHeight, outputKind, serializedOutput, succeeded, expected }) => {
    const outcome: RespondOutcome = {
      event: attestRespondBidirectional(
        { requestId: REQUEST_ID, blockHeight, outputKind, serializedOutput },
        MPC_RESPONSE_SECRET,
      ),
      serializedOutput,
      succeeded,
    };
    expect(describeTronWithdrawSettlement(outcome, LAST_SEEN)).toBe(expected);
  });
});
