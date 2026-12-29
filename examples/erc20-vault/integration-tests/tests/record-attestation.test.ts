// Offline unit tests of the shared record step: the vault's ledger reads are stubbed, and
// recordAttestation's call is a mock that lands, or rejects as the circuit does.

import { OutputKind, parseRequestIdHex, requestIdBytes, requestIdHex } from "@sig-net/midnight";
import { attestRespondBidirectional } from "@sig-net/midnight/testing";
import type {
  AttestationRecord,
  DeployedVaultContract,
  VaultLedgerState,
  VaultProviders,
} from "@sig-net/midnight-examples-erc20-vault-contract";
import * as vaultContract from "@sig-net/midnight-examples-erc20-vault-contract";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";

import { recordAttestation } from "../src/flows/record-attestation.ts";
import type { RespondOutcome } from "../src/flows/respond-output.ts";
import { INDEXER_LAG_MS } from "../src/read-within-indexer-lag.ts";
import type { VaultContext } from "../src/vault-context.ts";

const REQUEST_ID = parseRequestIdHex("ab".repeat(32));
const OUTCOME: RespondOutcome = {
  event: attestRespondBidirectional(
    {
      requestId: requestIdBytes(REQUEST_ID),
      blockHeight: 77n,
      outputKind: OutputKind.executed,
      serializedOutput: Uint8Array.of(0, 0, 1),
    },
    new Uint8Array(32).fill(7),
  ),
  serializedOutput: Uint8Array.of(0, 0, 1),
  succeeded: true,
};

// The record of a stale attestation: the vault's verdict differs from the MPC's.
const RECORD: AttestationRecord = {
  blockHeight: 77n,
  outputKind: OutputKind.unviable,
  serializedOutputLength: 0n,
  outputHash: new Uint8Array(32),
};

/** A vault ledger whose attestations map holds `record` for the request, or nothing. */
function ledgerHolding(record: AttestationRecord | undefined): VaultLedgerState {
  return {
    attestations: {
      member: (key: Uint8Array) => record !== undefined && requestIdHex(key) === REQUEST_ID,
      lookup: (key: Uint8Array) => {
        if (record === undefined || requestIdHex(key) !== REQUEST_ID) {
          throw new Error("no attestation under the key");
        }
        return record;
      },
    },
  } as VaultLedgerState;
}

/** What the flow reads of a finalised recordAttestation call: its transaction id. */
type RecordCall = () => Promise<{ readonly public: { readonly txId: string } }>;

/** A context whose recordAttestation call is `call`. */
function contextCalling(call: Mock<RecordCall>): VaultContext {
  return {
    vaultContractAddress: "ef".repeat(32),
    // The ledger read is stubbed, so the provider is never consulted.
    providers: { publicDataProvider: {} } as VaultProviders,
    vault: { callTx: { recordAttestation: call } } as unknown as DeployedVaultContract,
  } as VaultContext;
}

describe("recordAttestation", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("returns the kind the vault already holds, without a call", async () => {
    vi.spyOn(vaultContract, "readVaultLedger").mockResolvedValueOnce(ledgerHolding(RECORD));
    const call = vi.fn<RecordCall>();

    await expect(recordAttestation(contextCalling(call), OUTCOME)).resolves.toBe(
      OutputKind.unviable,
    );
    expect(call).not.toHaveBeenCalled();
  });

  it("records the attestation and returns the kind the vault recorded", async () => {
    vi.spyOn(vaultContract, "readVaultLedger")
      .mockResolvedValueOnce(ledgerHolding(undefined))
      .mockResolvedValueOnce(ledgerHolding(RECORD));
    const call = vi.fn<RecordCall>().mockResolvedValue({ public: { txId: "tx" } });

    await expect(recordAttestation(contextCalling(call), OUTCOME)).resolves.toBe(
      OutputKind.unviable,
    );
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("carries on with the recorded kind when another recorder landed first", async () => {
    vi.spyOn(vaultContract, "readVaultLedger")
      .mockResolvedValueOnce(ledgerHolding(undefined))
      .mockResolvedValueOnce(ledgerHolding(RECORD));
    const call = vi
      .fn<RecordCall>()
      .mockRejectedValue(new Error("failed assert: Attestation already recorded"));

    await expect(recordAttestation(contextCalling(call), OUTCOME)).resolves.toBe(
      OutputKind.unviable,
    );
  });

  it("carries on with the recorded kind when another recorder's attestation is seen late by the indexer", async () => {
    vi.useFakeTimers();
    vi.spyOn(vaultContract, "readVaultLedger")
      .mockResolvedValueOnce(ledgerHolding(undefined))
      .mockResolvedValueOnce(ledgerHolding(undefined))
      .mockResolvedValueOnce(ledgerHolding(undefined))
      .mockResolvedValueOnce(ledgerHolding(RECORD));
    const call = vi
      .fn<RecordCall>()
      .mockRejectedValue(new Error("failed assert: Attestation already recorded"));

    const recorded = recordAttestation(contextCalling(call), OUTCOME);
    await vi.runAllTimersAsync();

    await expect(recorded).resolves.toBe(OutputKind.unviable);
    expect(vaultContract.readVaultLedger).toHaveBeenCalledTimes(4);
  });

  it("throws the rejection once the indexer's lag passes with no attestation on the vault", async () => {
    vi.useFakeTimers();
    const startedAt = Date.now();
    vi.spyOn(vaultContract, "readVaultLedger").mockResolvedValue(ledgerHolding(undefined));
    const call = vi
      .fn<RecordCall>()
      .mockRejectedValue(new Error("transaction refused for its declared gas"));

    const recorded = recordAttestation(contextCalling(call), OUTCOME);
    const settled = Promise.allSettled([recorded]);
    await vi.runAllTimersAsync();
    await settled;

    await expect(recorded).rejects.toThrow(/transaction refused for its declared gas/);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(INDEXER_LAG_MS);
  });
});
