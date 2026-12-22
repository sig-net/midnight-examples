import { type OutputKind, respondBidirectionalEventToCircuitInput } from "@sig-net/midnight";
import { readVaultLedger } from "@sig-net/midnight-examples-tron-vault-contract";

import { readWithinIndexerLag } from "../read-within-indexer-lag.ts";
import type { VaultContext } from "../vault-context.ts";
import type { RespondOutcome } from "./poll-attestation.ts";

/**
 * Record a resolved outcome's attestation on the vault with `recordAttestation`, which anyone
 * may call and the caller's wallet pays for. An attestation the vault already holds under the
 * request id, or one another recorder lands while this call is built and the indexer shows
 * within its lag, is left as it is, so a rerun or a race carries on to the complete.
 *
 * @param context - The flow context.
 * @param outcome - The attested outcome from `pollAttestation`.
 * @returns The kind the vault recorded, which is unviable for a stale attestation whatever the
 *   MPC signed.
 * @throws {Error} If the circuit rejects the call and the vault holds no attestation under the
 *   request id within the indexer's lag.
 */
export async function recordAttestation(
  context: VaultContext,
  outcome: RespondOutcome,
): Promise<OutputKind> {
  const held = await recordedKind(context, outcome.event.requestId);
  if (held !== undefined) {
    console.log("the vault already holds the attestation");
    return held;
  }
  try {
    const recorded = await context.vault.callTx.recordAttestation(
      respondBidirectionalEventToCircuitInput(outcome.event),
    );
    console.log(`attestation recorded in tx ${recorded.public.txId}`);
  } catch (error) {
    const landed = await readWithinIndexerLag(() => recordedKind(context, outcome.event.requestId));
    if (landed === undefined) {
      throw error;
    }
    console.log("another recorder landed the attestation first");
    return landed;
  }
  const kind = await recordedKind(context, outcome.event.requestId);
  if (kind === undefined) {
    throw new Error("the vault holds no attestation after recordAttestation landed");
  }
  return kind;
}

async function recordedKind(
  context: VaultContext,
  requestId: Uint8Array,
): Promise<OutputKind | undefined> {
  const ledger = await readVaultLedger(
    context.providers.publicDataProvider,
    context.vaultContractAddress,
  );
  return ledger.attestations.member(requestId)
    ? ledger.attestations.lookup(requestId).outputKind
    : undefined;
}
