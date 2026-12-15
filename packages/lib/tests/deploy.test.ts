// The split deploy's maintenance batching: which deferred circuits one update carries. Pure: no
// network, no compiled contract (the erc20-vault deploy tests build updates from real keys).

import * as ledger from "@midnightntwrk/ledger-v9";
import { describe, expect, it } from "vitest";

import {
  batchDeferredCircuits,
  buildMaintenanceInsertTransaction,
  type DeferredCircuit,
} from "../src/deploy.ts";

/**
 * A deferred circuit whose verifier key is `keyBytes` zero bytes long.
 *
 * @param circuitId - The circuit id.
 * @param keyBytes - The verifier key's length.
 * @returns The deferred circuit.
 */
function sized(circuitId: string, keyBytes: number): DeferredCircuit {
  return { circuitId, verifierKey: new Uint8Array(keyBytes) };
}

describe("batchDeferredCircuits", () => {
  interface Case {
    name: string;
    deferred: readonly DeferredCircuit[];
    maxKeyBytes: number;
    expected: readonly (readonly string[])[];
  }

  const CASES: Case[] = [
    {
      name: "fills a batch up to the limit and starts the next one past it",
      deferred: [sized("a", 4), sized("b", 4), sized("c", 4)],
      maxKeyBytes: 8,
      expected: [["a", "b"], ["c"]],
    },
    {
      name: "keeps the given order across batches",
      deferred: [sized("c", 5), sized("a", 5), sized("b", 5)],
      maxKeyBytes: 10,
      expected: [["c", "a"], ["b"]],
    },
    {
      name: "sends a key larger than the limit alone",
      deferred: [sized("a", 2), sized("big", 20), sized("b", 2)],
      maxKeyBytes: 8,
      expected: [["a"], ["big"], ["b"]],
    },
    {
      name: "puts everything in one batch when it fits",
      deferred: [sized("a", 1), sized("b", 1)],
      maxKeyBytes: 8,
      expected: [["a", "b"]],
    },
    { name: "returns no batch for no circuit", deferred: [], maxKeyBytes: 8, expected: [] },
  ];

  it.each(CASES)("$name", ({ deferred, maxKeyBytes, expected }) => {
    expect(
      batchDeferredCircuits(deferred, maxKeyBytes).map((batch) =>
        batch.map((circuit) => circuit.circuitId),
      ),
    ).toEqual(expected);
  });

  it("splits the default budget into batches of a third of a block", () => {
    const deferred = Array.from({ length: 28 }, (_, index) => sized(`c${String(index)}`, 2121));
    expect(batchDeferredCircuits(deferred).map((batch) => batch.length)).toEqual([7, 7, 7, 7]);
  });
});

describe("buildMaintenanceInsertTransaction", () => {
  const ENV = { MAINTENANCE_SIGNING_KEY: "11".repeat(32) };

  it("refuses an empty batch", () => {
    const state = new ledger.ContractState();
    expect(() =>
      buildMaintenanceInsertTransaction(
        "preview",
        ENV,
        new ledger.ContractDeploy(state).address,
        [],
        state.serialize(),
      ),
    ).toThrow("a maintenance update must install at least one circuit");
  });
});
