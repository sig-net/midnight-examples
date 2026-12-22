import { OutputKind, respondBidirectionalEventToCircuitInput } from "@sig-net/midnight";
import {
  type AttestationRecord,
  readVaultLedger,
} from "@sig-net/midnight-examples-erc20-vault-contract";

import { readWithinIndexerLag } from "../read-within-indexer-lag.ts";
import type { VaultContext } from "../vault-context.ts";
import type { RespondOutcome } from "./respond-output.ts";

/**
 * Record a resolved outcome's attestation on the vault with `recordAttestation`, which anyone
 * may call and the caller's wallet pays for, and return the verdict the vault holds. An
 * attestation the vault already holds under the request id is left as it is, so a rerun
 * carries on to the complete, and a call the circuit rejects because another recorder landed
 * first carries on in the same way once the indexer shows that recorder's attestation.
 *
 * A settle decides from this verdict: the vault records a stale attestation as unviable
 * whatever kind the MPC signed.
 *
 * @param context - The flow context.
 * @param outcome - The attested outcome from `pollRespondBidirectional`.
 * @returns The output kind the vault recorded for the request.
 * @throws {Error} If the circuit rejects the call and the vault holds no attestation for the
 *   request within the indexer's lag, the vault holds none after the call, or it holds a kind the SDK does not know.
 */
export async function recordAttestation(
  context: VaultContext,
  outcome: RespondOutcome,
): Promise<OutputKind> {
  const held = await heldAttestation(context, outcome);
  if (held !== undefined) {
    console.log("the vault already holds the attestation");
    return recordedKind(held);
  }
  try {
    const recorded = await context.vault.callTx.recordAttestation(
      respondBidirectionalEventToCircuitInput(outcome.event),
    );
    console.log(`attestation recorded in tx ${recorded.public.txId}`);
  } catch (error) {
    const landed = await readWithinIndexerLag(() => heldAttestation(context, outcome));
    if (landed === undefined) {
      throw error;
    }
    console.log("another recorder landed the attestation first");
    return recordedKind(landed);
  }
  const record = await heldAttestation(context, outcome);
  if (record === undefined) {
    throw new Error("the vault holds no attestation after recordAttestation");
  }
  return recordedKind(record);
}

/**
 * The attestation record the vault holds for the outcome's request, if any.
 *
 * @param context - The flow context.
 * @param outcome - The attested outcome whose request is looked up.
 * @returns The record, or undefined when the vault holds none.
 */
async function heldAttestation(
  context: VaultContext,
  outcome: RespondOutcome,
): Promise<AttestationRecord | undefined> {
  const ledger = await readVaultLedger(
    context.providers.publicDataProvider,
    context.vaultContractAddress,
  );
  const requestId = outcome.event.requestId;
  return ledger.attestations.member(requestId) ? ledger.attestations.lookup(requestId) : undefined;
}

/**
 * The record's output kind as the SDK's enum.
 *
 * @param record - The attestation record the vault holds.
 * @returns The kind the vault recorded.
 * @throws {Error} If the record holds a kind the SDK does not know.
 */
function recordedKind(record: AttestationRecord): OutputKind {
  const kind = [OutputKind.executed, OutputKind.failed, OutputKind.unviable].find(
    (member) => member.valueOf() === record.outputKind,
  );
  if (kind === undefined) {
    throw new Error(`the vault recorded an unknown output kind ${String(record.outputKind)}`);
  }
  return kind;
}
