// Offline unit test of the line completeWithdraw logs for each attested outcome and the kind the
// vault recorded for it.

import { OutputKind, parseRequestIdHex, requestIdBytes } from "@sig-net/midnight";
import { attestRespondBidirectional } from "@sig-net/midnight/testing";
import { describe, expect, it } from "vitest";

import { describeWithdrawSettlement } from "../src/flows/complete-withdraw.ts";
import type { RespondOutcome } from "../src/flows/poll-attestation.ts";

const REQUEST_ID = requestIdBytes(parseRequestIdHex("ab".repeat(32)));
const MPC_RESPONSE_SECRET = new Uint8Array(32).fill(7);
const LAST_SEEN = 100n;
const RETURNED_TRUE = Uint8Array.of(0, 0, 1);
const RETURNED_FALSE = Uint8Array.of(0, 0, 0);
const EMPTY = new Uint8Array(0);
const REFUND = "completeWithdraw refunds the surrendered amount to this wallet";

interface Case {
  readonly name: string;
  readonly blockHeight: bigint;
  readonly outputKind: OutputKind;
  readonly recordedKind: OutputKind;
  readonly serializedOutput: Uint8Array;
  readonly succeeded: boolean;
  readonly line: string;
}

const CASES: readonly Case[] = [
  {
    name: "a success above lastSeen closes",
    blockHeight: 101n,
    outputKind: OutputKind.executed,
    recordedKind: OutputKind.executed,
    serializedOutput: RETURNED_TRUE,
    succeeded: true,
    line: "the Tron transfer succeeded: completeWithdraw closes the request",
  },
  {
    name: "a success at lastSeen is stale",
    blockHeight: 100n,
    outputKind: OutputKind.executed,
    recordedKind: OutputKind.unviable,
    serializedOutput: RETURNED_TRUE,
    succeeded: true,
    line:
      "the MPC attested at block 100, at or below the 100 the vault saw when the " +
      `request started, so the vault recorded it unviable: ${REFUND}`,
  },
  {
    name: "a success below lastSeen is stale",
    blockHeight: 99n,
    outputKind: OutputKind.executed,
    recordedKind: OutputKind.unviable,
    serializedOutput: RETURNED_TRUE,
    succeeded: true,
    line:
      "the MPC attested at block 99, at or below the 100 the vault saw when the " +
      `request started, so the vault recorded it unviable: ${REFUND}`,
  },
  {
    name: "a failure at lastSeen is stale",
    blockHeight: 100n,
    outputKind: OutputKind.failed,
    recordedKind: OutputKind.unviable,
    serializedOutput: EMPTY,
    succeeded: false,
    line:
      "the MPC attested at block 100, at or below the 100 the vault saw when the " +
      `request started, so the vault recorded it unviable: ${REFUND}`,
  },
  {
    name: "a transfer that returned false refunds",
    blockHeight: 101n,
    outputKind: OutputKind.executed,
    recordedKind: OutputKind.executed,
    serializedOutput: RETURNED_FALSE,
    succeeded: false,
    line:
      "the vault recorded the Tron transfer executed, returning false from a token other than " +
      `usdtAddress: ${REFUND}`,
  },
  {
    name: "a failed transfer refunds",
    blockHeight: 101n,
    outputKind: OutputKind.failed,
    recordedKind: OutputKind.failed,
    serializedOutput: EMPTY,
    succeeded: false,
    line: `the vault recorded the Tron transfer failed: ${REFUND}`,
  },
  {
    name: "an unviable transfer refunds",
    blockHeight: 101n,
    outputKind: OutputKind.unviable,
    recordedKind: OutputKind.unviable,
    serializedOutput: EMPTY,
    succeeded: false,
    line: `the vault recorded the Tron transfer unviable: ${REFUND}`,
  },
];

describe("describeWithdrawSettlement", () => {
  it.each(CASES)(
    "$name",
    ({ blockHeight, outputKind, recordedKind, serializedOutput, succeeded, line }) => {
      const outcome: RespondOutcome = {
        event: attestRespondBidirectional(
          { requestId: REQUEST_ID, blockHeight, outputKind, serializedOutput },
          MPC_RESPONSE_SECRET,
        ),
        serializedOutput,
        succeeded,
      };
      expect(describeWithdrawSettlement(outcome, recordedKind, LAST_SEEN)).toBe(line);
    },
  );
});
