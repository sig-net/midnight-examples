// Offline unit test of which kind recordAttestation returns and when it throws, against a
// stubbed vault ledger and a stubbed recordAttestation call.

import { OutputKind, parseRequestIdHex, requestIdBytes } from "@sig-net/midnight";
import { attestRespondBidirectional } from "@sig-net/midnight/testing";
import {
  readVaultLedger,
  type VaultLedgerState,
} from "@sig-net/midnight-examples-tron-vault-contract";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { RespondOutcome } from "../src/flows/poll-attestation.ts";
import { recordAttestation } from "../src/flows/record-attestation.ts";
import { INDEXER_LAG_MS } from "../src/read-within-indexer-lag.ts";
import type { VaultContext } from "../src/vault-context.ts";

vi.mock(import("@sig-net/midnight-examples-tron-vault-contract"), async (importOriginal) => ({
  ...(await importOriginal()),
  readVaultLedger: vi.fn(),
}));

const REQUEST_ID = requestIdBytes(parseRequestIdHex("ab".repeat(32)));
const RETURNED_TRUE = Uint8Array.of(0, 0, 1);
const OUTCOME: RespondOutcome = {
  event: attestRespondBidirectional(
    {
      requestId: REQUEST_ID,
      blockHeight: 101n,
      outputKind: OutputKind.executed,
      serializedOutput: RETURNED_TRUE,
    },
    new Uint8Array(32).fill(7),
  ),
  serializedOutput: RETURNED_TRUE,
  succeeded: true,
};
const ALREADY_RECORDED = new Error("failed assert: Attestation already recorded");
const DECLARED_GAS = new Error("transaction refused: exceeds its declared gas");

interface Case {
  readonly name: string;
  /** The kind each successive ledger read finds under the request id, undefined for none. */
  readonly reads: readonly (OutputKind | undefined)[];
  /** The error the call rejects with, undefined when it lands. */
  readonly submitError: Error | undefined;
  readonly submits: number;
  readonly returned: OutputKind;
}

const CASES: readonly Case[] = [
  {
    name: "returns the kind the vault already holds without submitting",
    reads: [OutputKind.executed],
    submitError: undefined,
    submits: 0,
    returned: OutputKind.executed,
  },
  {
    name: "returns the kind the vault recorded once the call lands",
    reads: [undefined, OutputKind.executed],
    submitError: undefined,
    submits: 1,
    returned: OutputKind.executed,
  },
  {
    name: "returns unviable when the vault records a signed execution as stale",
    reads: [undefined, OutputKind.unviable],
    submitError: undefined,
    submits: 1,
    returned: OutputKind.unviable,
  },
  {
    name: "returns the kind another recorder landed while the call was built",
    reads: [undefined, OutputKind.executed],
    submitError: ALREADY_RECORDED,
    submits: 1,
    returned: OutputKind.executed,
  },
];

describe("recordAttestation", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(CASES)("$name", async ({ reads, submitError, submits, returned }) => {
    const { context, submit } = stubbedVault(reads, submitError);
    await expect(recordAttestation(context, OUTCOME)).resolves.toBe(returned);
    expect(submit).toHaveBeenCalledTimes(submits);
  });

  it("returns the kind another recorder landed that is seen late by the indexer", async () => {
    vi.useFakeTimers();
    const { context, submit } = stubbedVault(
      [undefined, undefined, undefined, OutputKind.executed],
      ALREADY_RECORDED,
    );

    const recorded = recordAttestation(context, OUTCOME);
    await vi.runAllTimersAsync();

    await expect(recorded).resolves.toBe(OutputKind.executed);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(readVaultLedger).toHaveBeenCalledTimes(4);
  });

  it("throws the refusal once the indexer's lag passes with no attestation on the ledger", async () => {
    vi.useFakeTimers();
    const startedAt = Date.now();
    const { context, submit } = stubbedVault([undefined], DECLARED_GAS);

    const recorded = recordAttestation(context, OUTCOME);
    const settled = Promise.allSettled([recorded]);
    await vi.runAllTimersAsync();
    await settled;

    await expect(recorded).rejects.toThrow(DECLARED_GAS);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(INDEXER_LAG_MS);
  });
});

/**
 * A vault whose ledger reads find `reads` in turn, the last of them from then on, and whose
 * call rejects with `submitError`.
 */
function stubbedVault(
  reads: readonly (OutputKind | undefined)[],
  submitError: Error | undefined,
): { context: VaultContext; submit: ReturnType<typeof vi.fn> } {
  vi.mocked(readVaultLedger).mockReset();
  for (const [position, kind] of reads.entries()) {
    const ledger = {
      attestations: {
        member: () => kind !== undefined,
        lookup: () => ({ outputKind: kind }),
      },
    } as unknown as VaultLedgerState;
    if (position === reads.length - 1) {
      vi.mocked(readVaultLedger).mockResolvedValue(ledger);
    } else {
      vi.mocked(readVaultLedger).mockResolvedValueOnce(ledger);
    }
  }
  vi.spyOn(console, "log").mockReturnValue(undefined);
  const submit = vi.fn(() =>
    submitError === undefined
      ? Promise.resolve({ public: { txId: "tx" } })
      : Promise.reject(submitError),
  );
  return {
    context: {
      providers: { publicDataProvider: {} },
      vaultContractAddress: "vault",
      vault: { callTx: { recordAttestation: submit } },
    } as unknown as VaultContext,
    submit,
  };
}
