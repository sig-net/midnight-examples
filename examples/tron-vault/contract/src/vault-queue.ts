import {
  createCallTxOptions,
  createUnprovenCallTx,
  submitTx,
  TxFailedError,
} from "@midnight-ntwrk/midnight-js/contracts";
import {
  encodeContractKeyLocation,
  FailFallible,
  hashVerifierKey,
  LedgerTransaction,
  SucceedEntirely,
} from "@midnight-ntwrk/midnight-js/types";
import {
  communicationCommitmentRandomness,
  ContractCallPrototype,
  ContractState,
  Intent,
  Transaction,
} from "@midnight-ntwrk/midnight-js-protocol/v9";
import { bytesToHex } from "@sig-net/midnight";

import {
  VAULT_PRIVATE_STATE_ID,
  type VaultCompiledContract,
  type VaultProviders,
} from "./contract-surface.ts";
import { FlushChannel, type FlushSlot } from "./managed/tron-vault/contract/index.js";
import { readVaultLedger, type VaultLedgerState } from "./vault-ledger.ts";

// The asserts flushQueue trips on a slot whose item another flush has moved. The text must
// match the contract's assert messages.
const FLUSH_RACE_ASSERT = /^failed assert: (?:Request not queued|Attestation not queued)$/;

/**
 * Flushes, carrying `priority` ahead of every other waiting item, until `flushed` holds for
 * the ledger. A flush that loses a race to another flush is retried, whether it landed
 * as `FailFallible` or failed to build on one of `flushQueue`'s own asserts.
 *
 * @param providers - The vault's provider set, whose wallet pays for the flushes.
 * @param compiledContract - The vault's compiled contract.
 * @param vaultContractAddress - The vault's contract address.
 * @param flushed - Whether the ledger shows what the caller waits for.
 * @param priority - The items the caller waits for.
 * @param attempts - How many flushes to try.
 * @returns The ledger state that satisfied `flushed`.
 * @throws {Error} When no waiting item would move while `flushed` fails, on a failure
 *   other than a lost race, or when `flushed` still fails after the attempts.
 */
export async function flushUntil(
  providers: VaultProviders,
  compiledContract: VaultCompiledContract,
  vaultContractAddress: string,
  flushed: (state: VaultLedgerState) => boolean,
  priority: FlushItems,
  attempts = 5,
): Promise<VaultLedgerState> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const state = await readVaultLedger(providers.publicDataProvider, vaultContractAddress);
    if (flushed(state)) return state;
    let carried: number;
    try {
      carried = await flushPending(providers, compiledContract, vaultContractAddress, priority);
    } catch (error) {
      const lostRace =
        error instanceof TxFailedError
          ? error.record.status === FailFallible
          : error instanceof Error && FLUSH_RACE_ASSERT.test(error.message);
      if (!lostRace) throw error;
      console.log(`flush attempt ${String(attempt + 1)} lost a race to another flush`);
      continue;
    }
    if (carried === 0) {
      throw new Error("nothing to flush: the awaited items are not queued");
    }
  }
  const state = await readVaultLedger(providers.publicDataProvider, vaultContractAddress);
  if (flushed(state)) return state;
  throw new Error(`still not flushed after ${String(attempts)} flush attempts`);
}

/** Slots one `flushQueue` call carries. */
export const FLUSH_WIDTH = 10;

/** Queued items a flush carries, each named by its request id. */
export interface FlushItems {
  /** Request ids of queued requests. */
  readonly requestIds: readonly Uint8Array[];
  /** Request ids of queued attestations. */
  readonly attestationIds: readonly Uint8Array[];
}

/**
 * The slot vector `flushQueue` takes: attestation slots first, so the request slots
 * behind them record those heights as their `lastSeen`, then empty slots to the width.
 *
 * @param items - The queued requests and attestations to flush.
 * @returns The padded slot vector.
 * @throws {Error} When more items than the flush width are given.
 */
export function flushSlots(items: FlushItems): FlushSlot[] {
  const { requestIds, attestationIds } = items;
  const count = requestIds.length + attestationIds.length;
  if (count > FLUSH_WIDTH) {
    throw new Error(`a flush takes at most ${String(FLUSH_WIDTH)} items; got ${String(count)}`);
  }
  return [
    ...attestationIds.map((requestId) => ({ channel: FlushChannel.attestation, requestId })),
    ...requestIds.map((requestId) => ({ channel: FlushChannel.request, requestId })),
    ...Array.from({ length: FLUSH_WIDTH - count }, () => ({
      channel: FlushChannel.empty,
      requestId: new Uint8Array(32),
    })),
  ];
}

/**
 * Flushes up to FLUSH_WIDTH waiting items, whoever queued them: `priority` ahead of the
 * rest, then queued attestations, then queued requests, in ledger order. Nothing is
 * submitted when no item is waiting. The items are chosen from one ledger read and the
 * flush is built on a second, so another flush landing between them fails the build with
 * one of `flushQueue`'s own asserts. The flush's ledger work runs in the transaction's
 * fallible section, so a flush that loses a race to another flush after it is built lands
 * as a {@link TxFailedError} with status `FailFallible` and still pays its fee.
 *
 * @param providers - The vault's provider set, whose wallet pays for the flush.
 * @param compiledContract - The vault's compiled contract.
 * @param vaultContractAddress - The vault's contract address.
 * @param priority - Items to carry ahead of every other waiting item.
 * @returns How many slots the flush filled, 0 when it submitted nothing.
 * @throws {TxFailedError} When the flush lands but does not succeed entirely.
 * @throws {Error} With `flushQueue`'s assert message when another flush moved an
 *   item after it was chosen.
 */
export async function flushPending(
  providers: VaultProviders,
  compiledContract: VaultCompiledContract,
  vaultContractAddress: string,
  priority: FlushItems = { requestIds: [], attestationIds: [] },
): Promise<number> {
  const state = await readVaultLedger(providers.publicDataProvider, vaultContractAddress);
  const items = waitingItems(state, priority);
  const count = items.requestIds.length + items.attestationIds.length;
  if (count === 0) return 0;
  await submitFlush(providers, compiledContract, vaultContractAddress, flushSlots(items));
  return count;
}

// Up to FLUSH_WIDTH queued items: `priority` ahead of the rest, attestations ahead of requests.
function waitingItems(state: VaultLedgerState, priority: FlushItems): FlushItems {
  const requestIds: Uint8Array[] = [];
  const attestationIds: Uint8Array[] = [];
  const taken = { requests: new Set<string>(), attestations: new Set<string>() };
  const full = (): boolean => requestIds.length + attestationIds.length === FLUSH_WIDTH;
  const addAttestation = (requestId: Uint8Array): void => {
    const hex = bytesToHex(requestId);
    if (full() || taken.attestations.has(hex)) return;
    if (!state.inputAttestationBuffer.member(requestId)) return;
    taken.attestations.add(hex);
    attestationIds.push(requestId);
  };
  const addRequest = (requestId: Uint8Array): void => {
    const hex = bytesToHex(requestId);
    if (full() || taken.requests.has(hex)) return;
    if (!state.inputRequestBuffer.member(requestId)) return;
    taken.requests.add(hex);
    requestIds.push(requestId);
  };
  priority.attestationIds.forEach(addAttestation);
  priority.requestIds.forEach(addRequest);
  for (const [requestId] of state.inputAttestationBuffer) addAttestation(requestId);
  for (const [requestId] of state.inputRequestBuffer) addRequest(requestId);
  return { requestIds, attestationIds };
}

const FLUSH_TTL_MS = 5 * 60_000;

// midnight-js sections a call's transcript before the wallet adds its fee payment, so a
// flush carrying one item stays in the guaranteed section and the payment then pushes it
// past the node's time-to-dismiss cap (error 231). With the whole transcript fallible, only
// the proof check and the payment count toward that cap.
async function submitFlush(
  providers: VaultProviders,
  compiledContract: VaultCompiledContract,
  vaultContractAddress: string,
  slots: FlushSlot[],
): Promise<void> {
  const call = await createUnprovenCallTx(providers, {
    ...createCallTxOptions(
      compiledContract,
      "flushQueue",
      vaultContractAddress,
      VAULT_PRIVATE_STATE_ID,
      undefined,
      [slots],
    ),
    privateStateId: VAULT_PRIVATE_STATE_ID,
  });
  const [guaranteed, fallible] = call.public.partitionedTranscript;
  const read = await providers.publicDataProvider.queryContractState(vaultContractAddress);
  // ContractCallPrototype accepts only the ledger's own ContractOperation.
  const state = read?.contractState.deserialize({ v9: ContractState });
  const operation = state?.operation("flushQueue");
  if (!operation?.verifierKey) {
    throw new Error(`flushQueue has no verifier key on chain at ${vaultContractAddress}`);
  }
  const prototype = new ContractCallPrototype(
    vaultContractAddress,
    "flushQueue",
    operation,
    undefined,
    guaranteed ?? fallible,
    call.private.privateTranscriptOutputs,
    call.private.input,
    call.private.output,
    communicationCommitmentRandomness(),
    encodeContractKeyLocation({
      contractAddress: vaultContractAddress,
      circuitId: "flushQueue",
      verifierKeyHash: hashVerifierKey(operation.verifierKey),
    }),
  );
  const intent = Intent.new(new Date(Date.now() + FLUSH_TTL_MS)).addCall(prototype);
  const unprovenTx = Transaction.fromPartsRandomized(
    providers.config.networkId,
    undefined,
    undefined,
    intent,
  );
  const finalized = await submitTx(providers, {
    unprovenTx: LedgerTransaction.seal("v9", "Unproven", unprovenTx),
    circuitId: "flushQueue",
  });
  if (finalized.status !== SucceedEntirely) {
    throw new TxFailedError("call", finalized, {
      circuitId: "flushQueue",
      contractAddress: vaultContractAddress,
    });
  }
}
