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
import { flushSlots, movableFlushItems, type SignetFlushItems } from "@sig-net/midnight";

import {
  VAULT_PRIVATE_STATE_ID,
  type VaultCompiledContract,
  type VaultProviders,
} from "./contract-surface.ts";
import {
  FlushChannel,
  type FlushSlot,
  pureCircuits,
} from "./managed/erc20-vault/contract/index.js";
import { readVaultLedger, type VaultLedgerState } from "./vault-ledger.ts";

/** Slots one `flushQueue` call carries. */
export const FLUSH_WIDTH = 10;

const FLUSH_TTL_MS = 5 * 60_000;

// midnight-js sections a call's transcript before the wallet adds its fee payment, so
// a flush carrying one item stays in the guaranteed section and the payment then
// pushes it past the node's time-to-dismiss cap (error 231). With the whole
// transcript fallible, only the proof check and the payment count toward that cap.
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

/**
 * Flushes the waiting items {@link movableFlushItems} picks for FLUSH_WIDTH slots,
 * whoever queued them, and submits nothing when no item would move. The items are
 * chosen from one ledger read and the flush is built on a second, so another flush
 * landing between them fails the build with one of `flushQueue`'s own asserts. The
 * flush's ledger work runs in the transaction's fallible section, so a flush that loses
 * a race to another flush after it is built lands as a {@link TxFailedError} with
 * status `FailFallible` and still pays its fee.
 *
 * @param providers - The vault's provider set, whose wallet pays for the flush.
 * @param compiledContract - The vault's compiled contract.
 * @param vaultContractAddress - The vault's contract address.
 * @param first - Items to carry ahead of every other waiting item.
 * @returns How many slots the flush filled, 0 when it submitted nothing.
 * @throws {TxFailedError} When the flush lands but does not succeed entirely.
 * @throws {Error} With `flushQueue`'s assert message when another flush moved an
 *   item after it was chosen.
 */
export async function flushPending(
  providers: VaultProviders,
  compiledContract: VaultCompiledContract,
  vaultContractAddress: string,
  first: SignetFlushItems = { inIndexes: [], requestIds: [] },
): Promise<number> {
  const state = await readVaultLedger(providers.publicDataProvider, vaultContractAddress);
  const items = movableFlushItems(state, FLUSH_WIDTH, pureCircuits, first);
  const carried = items.inIndexes.length + items.requestIds.length;
  if (carried === 0) return 0;
  await submitFlush(
    providers,
    compiledContract,
    vaultContractAddress,
    flushSlots(FLUSH_WIDTH, FlushChannel, items),
  );
  return carried;
}

// The asserts flushQueue trips on a slot whose item another flush has moved, or whose
// twin another flush has opened. The text must match the contract's assert messages.
const FLUSH_RACE_ASSERT =
  /^failed assert: (?:Request not queued|Identical request open|Attestation not queued)$/;

/**
 * Flushes, carrying `first` ahead of every other waiting item, until `flushed` holds for
 * the ledger. A flush that loses a race to another flush is retried, whether it landed
 * as `FailFallible` or failed to build on one of `flushQueue`'s own asserts.
 *
 * @param providers - The vault's provider set, whose wallet pays for the flushes.
 * @param compiledContract - The vault's compiled contract.
 * @param vaultContractAddress - The vault's contract address.
 * @param flushed - Whether the ledger shows what the caller waits for.
 * @param first - The items the caller waits for.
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
  first: SignetFlushItems,
  attempts = 5,
): Promise<VaultLedgerState> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const state = await readVaultLedger(providers.publicDataProvider, vaultContractAddress);
    if (flushed(state)) return state;
    let carried: number;
    try {
      carried = await flushPending(providers, compiledContract, vaultContractAddress, first);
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
      throw new Error(
        "nothing to flush: the awaited items are not queued, or each waits for an identical open request to settle",
      );
    }
  }
  const state = await readVaultLedger(providers.publicDataProvider, vaultContractAddress);
  if (flushed(state)) return state;
  throw new Error(`still not flushed after ${String(attempts)} flush attempts`);
}
