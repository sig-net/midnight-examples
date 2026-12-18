// Offline unit test of how a flow reads an attested call's success.

import { OutputKind } from "@sig-net/midnight";
import { describe, expect, it } from "vitest";

import { attestedCallSucceeded, ExpectedOutput } from "../src/flows/poll-attestation.ts";

const USDT = new Uint8Array(20).fill(0xaa);
const OTHER_TOKEN = new Uint8Array(20).fill(0xbb);
const RETURNED_TRUE = Uint8Array.of(0, 0, 1);
const RETURNED_FALSE = Uint8Array.of(0, 0, 0);
const EMPTY = new Uint8Array(0);

interface Case {
  readonly name: string;
  readonly expected: ExpectedOutput;
  readonly outputKind: OutputKind;
  readonly serializedOutput: Uint8Array;
  readonly token: Uint8Array;
  readonly succeeded: boolean;
}

const CASES: readonly Case[] = [
  {
    name: "a USDT transfer that returned true",
    expected: ExpectedOutput.TransferResult,
    outputKind: OutputKind.executed,
    serializedOutput: RETURNED_TRUE,
    token: USDT,
    succeeded: true,
  },
  {
    name: "a USDT transfer that returned false",
    expected: ExpectedOutput.TransferResult,
    outputKind: OutputKind.executed,
    serializedOutput: RETURNED_FALSE,
    token: USDT,
    succeeded: true,
  },
  {
    name: "another token's transfer that returned true",
    expected: ExpectedOutput.TransferResult,
    outputKind: OutputKind.executed,
    serializedOutput: RETURNED_TRUE,
    token: OTHER_TOKEN,
    succeeded: true,
  },
  {
    name: "another token's transfer that returned false",
    expected: ExpectedOutput.TransferResult,
    outputKind: OutputKind.executed,
    serializedOutput: RETURNED_FALSE,
    token: OTHER_TOKEN,
    succeeded: false,
  },
  {
    name: "a USDT transfer attested failed",
    expected: ExpectedOutput.TransferResult,
    outputKind: OutputKind.failed,
    serializedOutput: EMPTY,
    token: USDT,
    succeeded: false,
  },
  {
    name: "an approve that returned true",
    expected: ExpectedOutput.ApproveResult,
    outputKind: OutputKind.executed,
    serializedOutput: RETURNED_TRUE,
    token: USDT,
    succeeded: true,
  },
  {
    name: "an approve that returned false",
    expected: ExpectedOutput.ApproveResult,
    outputKind: OutputKind.executed,
    serializedOutput: RETURNED_FALSE,
    token: USDT,
    succeeded: false,
  },
  {
    name: "an executed uint256",
    expected: ExpectedOutput.Uint256,
    outputKind: OutputKind.executed,
    serializedOutput: Uint8Array.of(0, 0, ...new Uint8Array(32).fill(1)),
    token: OTHER_TOKEN,
    succeeded: true,
  },
  {
    name: "a uint256 attested failed",
    expected: ExpectedOutput.Uint256,
    outputKind: OutputKind.failed,
    serializedOutput: EMPTY,
    token: OTHER_TOKEN,
    succeeded: false,
  },
];

describe("attestedCallSucceeded", () => {
  it.each(CASES)(
    "$name: succeeded $succeeded",
    ({ expected, outputKind, serializedOutput, token, succeeded }) => {
      expect(attestedCallSucceeded(expected, outputKind, serializedOutput, token, USDT)).toBe(
        succeeded,
      );
    },
  );
});
