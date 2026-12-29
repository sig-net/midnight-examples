// Offline unit tests of the retry every vault-signed start shares, of an attested uint256 and of
// a swap's change. No
// stack, no env gate: they run in every `yarn test`. The Tron node is a stubbed `fetch`
// answering the solidified head.

import { bigintToBytes32, serializeRespondOutput } from "@sig-net/midnight";
import { pureCircuits, type TxWindow } from "@sig-net/midnight-examples-tron-vault-contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  attestedUint256,
  REQUEST_WINDOW_MS,
  START_ATTEMPTS,
  startInWindow,
  swapChangeUnits,
} from "../src/flows/vault-request.ts";
import type { TronContext } from "../src/tron-context.ts";

const NOW_MS = 1_800_000_000_000;
// The solidified head trails the clock, so a window counted from the clock fails these cases.
const HEAD_TIMESTAMP_MS = NOW_MS - 57_000;
const TRON = { tronRpcUrl: "http://tron.invalid" } as TronContext;

// Block 0x1234, whose id carries 0x11 in bytes 8..16: the TaPoS reference of FRESH_WINDOW.
const SOLIDIFIED_HEAD = {
  blockID: `${"00".repeat(8)}${"11".repeat(8)}${"22".repeat(16)}`,
  block_header: { raw_data: { number: 0x1234, timestamp: HEAD_TIMESTAMP_MS } },
};

/** The window a start gets on SOLIDIFIED_HEAD. Never mutated: a case spreads it with its delta. */
const FRESH_WINDOW: TxWindow = {
  refBlockBytes: Uint8Array.of(0x12, 0x34),
  refBlockHash: new Uint8Array(8).fill(0x11),
  timestamp: BigInt(HEAD_TIMESTAMP_MS),
  expiration: BigInt(HEAD_TIMESTAMP_MS) + REQUEST_WINDOW_MS,
};

const NAMED_WINDOW: TxWindow = {
  refBlockBytes: Uint8Array.of(0xab, 0xcd),
  refBlockHash: new Uint8Array(8).fill(0xef),
  timestamp: 1_700_000_000_000n,
  expiration: 1_700_000_600_000n,
};

// What midnight-js throws when the circuit's assert fails as the start is built.
const IN_FLIGHT = new Error("failed assert: Identical request in flight");

const startMock = () => vi.fn<(window: TxWindow) => Promise<string>>();

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW_MS);
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.resolve(new Response(JSON.stringify(SOLIDIFIED_HEAD)))),
  );
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("startInWindow", () => {
  it("runs an accepted start once, in a fresh window on the solidified head", async () => {
    const start = startMock().mockResolvedValue("tx");

    await expect(startInWindow(TRON, {}, start)).resolves.toEqual({
      started: "tx",
      window: FRESH_WINDOW,
    });
    expect(start.mock.calls).toEqual([[FRESH_WINDOW]]);
  });

  it("counts the window from the timestamp when windowMs names one", async () => {
    const start = startMock().mockResolvedValue("tx");

    const { window } = await startInWindow(TRON, { windowMs: 30_000n }, start);

    expect(window).toEqual({ ...FRESH_WINDOW, expiration: FRESH_WINDOW.timestamp + 30_000n });
  });

  it.each([1, 2, START_ATTEMPTS - 1])(
    "retries a start refused %i time(s) as in flight, one millisecond later each time",
    async (refusals) => {
      const start = startMock().mockResolvedValue("tx");
      for (let refusal = 0; refusal < refusals; refusal++) start.mockRejectedValueOnce(IN_FLIGHT);

      const { started, window } = await startInWindow(TRON, {}, start);

      // Only the timestamp moves: the reference block and the expiration stay.
      expect(started).toBe("tx");
      expect(window).toEqual({
        ...FRESH_WINDOW,
        timestamp: FRESH_WINDOW.timestamp + BigInt(refusals),
      });
      expect(start.mock.calls.map(([tried]) => tried.timestamp)).toEqual(
        Array.from(
          { length: refusals + 1 },
          (_, attempt) => FRESH_WINDOW.timestamp + BigInt(attempt),
        ),
      );
      expect(start.mock.calls.at(-1)).toEqual([window]);
    },
  );

  it("throws the refusal once every attempt was refused as in flight", async () => {
    const start = startMock().mockRejectedValue(IN_FLIGHT);

    await expect(startInWindow(TRON, {}, start)).rejects.toBe(IN_FLIGHT);
    expect(start).toHaveBeenCalledTimes(START_ATTEMPTS);
  });

  it("runs a named window verbatim and once, throwing its in-flight refusal", async () => {
    const start = startMock().mockRejectedValue(IN_FLIGHT);

    await expect(startInWindow(TRON, { window: NAMED_WINDOW }, start)).rejects.toBe(IN_FLIGHT);
    expect(start.mock.calls).toEqual([[NAMED_WINDOW]]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("does not retry a start that failed for another reason", async () => {
    const wrongCoin = new Error("failed assert: Coin is not the vault token for this token");
    const start = startMock().mockRejectedValue(wrongCoin);

    await expect(startInWindow(TRON, {}, start)).rejects.toBe(wrongCoin);
    expect(start).toHaveBeenCalledTimes(1);
  });
});

describe("attestedUint256", () => {
  it("reads the word after the two version bytes", () => {
    expect(attestedUint256(swapOutput(0x0102n))).toBe(0x0102n);
  });

  it("refuses a bare 32-byte word", () => {
    expect(() => attestedUint256(bigintToBytes32(1n))).toThrow(
      "an attested uint256 is 34 bytes long, got 32 bytes",
    );
  });
});

describe("swapChangeUnits", () => {
  it.each([
    { spent: 5000n, amountInMaximum: 5n, factor: 1000n, change: 0n },
    { spent: 0n, amountInMaximum: 5n, factor: 1000n, change: 5n },
    { spent: 2000n, amountInMaximum: 5n, factor: 1000n, change: 3n },
    { spent: 2001n, amountInMaximum: 5n, factor: 1000n, change: 2n },
    { spent: 3n, amountInMaximum: 5n, factor: 1n, change: 2n },
    { spent: 1n, amountInMaximum: 2n ** 64n - 1n, factor: 10n ** 12n, change: 2n ** 64n - 2n },
  ])(
    "floors amountInMaximum $amountInMaximum at factor $factor less $spent spent to $change",
    ({ spent, amountInMaximum, factor, change }) => {
      expect(swapChangeUnits(swapOutput(spent), amountInMaximum, factor)).toBe(change);
    },
  );

  it("refuses an amount spent above amountInMaximum", () => {
    expect(() => swapChangeUnits(swapOutput(5001n), 5n, 1000n)).toThrow(
      "the swap spent 5001 base units, above its maximum of 5000",
    );
  });
});

/** The attested output of a swap that spent `amountIn` base units. */
function swapOutput(amountIn: bigint): Uint8Array {
  return serializeRespondOutput(pureCircuits.swapOutputSchema(), { amountIn });
}
