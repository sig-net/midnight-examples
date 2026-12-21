import { respondBidirectionalEventToCircuitInput } from "@sig-net/midnight";
import {
  type AttestationRecord,
  readVaultLedger,
} from "@sig-net/midnight-examples-erc20-vault-contract";

import type { VaultContext } from "../vault-context.ts";
import type { RespondOutcome } from "./respond-output.ts";

/**
 * Record a resolved outcome's attestation on the vault with `recordAttestation`, which anyone
 * may call and the caller's wallet pays for, and return the record the vault holds. An
 * attestation the vault already holds under the request id is left as it is, so a rerun
 * carries on to the complete, and a call the circuit rejects because another recorder landed
 * first carries on in the same way.
 *
 * The record's `outputKind` is the vault's verdict, which a settle decides from: the vault
 * records a stale attestation as unviable whatever kind the MPC signed.
 *
 * @param context - The flow context.
 * @param outcome - The attested outcome from `pollRespondBidirectional`.
 * @returns The attestation record the vault holds for the request.
 * @throws {Error} If the circuit rejects the call and the vault holds no attestation for the
 *   request, or the vault holds none after the call.
 */
export async function recordAttestation(
  context: VaultContext,
  outcome: RespondOutcome,
): Promise<AttestationRecord> {
  const held = await heldAttestation(context, outcome);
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
    const landed = await heldAttestation(context, outcome);
    if (landed === undefined) {
      throw error;
    }
    console.log("another recorder landed the attestation first");
    return landed;
  }
  const record = await heldAttestation(context, outcome);
  if (record === undefined) {
    throw new Error("the vault holds no attestation after recordAttestation");
  }
  return record;
}

/** The attestation record the vault holds for the outcome's request, if any. */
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
