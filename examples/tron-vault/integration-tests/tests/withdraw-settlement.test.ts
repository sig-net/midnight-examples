// Offline unit test of the line completeWithdraw logs for each attested outcome against the
// request's lastSeen.

import { OutputKind, parseRequestIdHex, requestIdBytes } from "@sig-net/midnight";
import { attestRespondBidirectional } from "@sig-net/midnight/testing";
import { describe, expect, it } from "vitest";

import { describeWithdrawSettlement } from "../src/flows/complete-withdraw.ts";
import type { RespondOutcome } from "../src/flows/poll-attestation.ts";

const REQUEST_ID = requestIdBytes(parseRequestIdHex("ab".repeat(32)));
const MPC_RESPONSE_SECRET = new Uint8Array(32).fill(7);
const LAST_SEEN = 100n;
const RETURNED_TRUE = Uint8Array.of(1);
const RETURNED_FALSE = Uint8Array.of(0);
const EMPTY = new Uint8Array(0);
const REFUND = "completeWithdraw refunds the surrendered amount to this wallet";

interface Case {
  readonly name: string;
  readonly blockHeight: bigint;
  readonly outputKind: OutputKind;
  readonly serializedOutput: Uint8Array;
  readonly succeeded: boolean;
  readonly line: string;
}

const CASES: readonly Case[] = [
  {
    name: "a transfer that succeeded above lastSeen closes the request",
    blockHeight: 101n,
    outputKind: OutputKind.executed,
    serializedOutput: RETURNED_TRUE,
    succeeded: true,
    line: "the Tron transfer succeeded: completeWithdraw closes the request",
  },
  {
    name: "a transfer that succeeded at lastSeen is stale and refunds",
    blockHeight: 100n,
    outputKind: OutputKind.executed,
    serializedOutput: RETURNED_TRUE,
    succeeded: true,
    line:
      "the MPC attested at block 100, at or below the 100 the vault saw when it flushed " +
      `the request, so the vault takes it as unviable: ${REFUND}`,
  },
  {
    name: "a transfer that succeeded below lastSeen is stale and refunds",
    blockHeight: 99n,
    outputKind: OutputKind.executed,
    serializedOutput: RETURNED_TRUE,
    succeeded: true,
    line:
      "the MPC attested at block 99, at or below the 100 the vault saw when it flushed " +
      `the request, so the vault takes it as unviable: ${REFUND}`,
  },
  {
    name: "a transfer that returned false refunds",
    blockHeight: 101n,
    outputKind: OutputKind.executed,
    serializedOutput: RETURNED_FALSE,
    succeeded: false,
    line:
      "the MPC attested the Tron transfer returned false from a token other than " +
      `usdtAddress: ${REFUND}`,
  },
  {
    name: "a failed transfer refunds",
    blockHeight: 101n,
    outputKind: OutputKind.failed,
    serializedOutput: EMPTY,
    succeeded: false,
    line: `the MPC attested the Tron transfer failed: ${REFUND}`,
  },
  {
    name: "an unviable transfer refunds",
    blockHeight: 101n,
    outputKind: OutputKind.unviable,
    serializedOutput: EMPTY,
    succeeded: false,
    line: `the MPC attested the Tron transfer unviable: ${REFUND}`,
  },
];

describe("describeWithdrawSettlement", () => {
  it.each(CASES)("$name", ({ blockHeight, outputKind, serializedOutput, succeeded, line }) => {
    const outcome: RespondOutcome = {
      event: attestRespondBidirectional(
        { requestId: REQUEST_ID, blockHeight, outputKind, serializedOutput },
        MPC_RESPONSE_SECRET,
      ),
      serializedOutput,
      succeeded,
    };
    expect(describeWithdrawSettlement(outcome, LAST_SEEN)).toBe(line);
  });
});
