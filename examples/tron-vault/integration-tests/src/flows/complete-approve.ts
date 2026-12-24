import { OutputKind, requestIdHex } from "@sig-net/midnight";
import { pureCircuits } from "@sig-net/midnight-examples-tron-vault-contract";

import type { VaultContext } from "../vault-context.ts";
import { completeOutput, type RespondOutcome } from "./poll-attestation.ts";
import { recordAttestation } from "./record-attestation.ts";

/**
 * Settle an approval's attested outcome: record its attestation, then call
 * `completeApprove` as the deployer who started it, which closes the request on any verdict.
 *
 * @param context - The flow context, holding the deployer's identity.
 * @param outcome - The attested outcome from `pollAttestation`.
 * @throws {Error} If a circuit rejects the call.
 */
export async function completeApprove(
  context: VaultContext,
  outcome: RespondOutcome,
): Promise<void> {
  console.log(`request id:      ${requestIdHex(outcome.event.requestId)}`);
  const recordedKind = await recordAttestation(context, outcome);
  if (recordedKind !== OutputKind.executed || !outcome.succeeded) {
    console.log(
      "the vault recorded the Tron approval " +
        `${recordedKind === OutputKind.executed ? "executed, returning an unexpected result" : OutputKind[recordedKind]}: ` +
        "completeApprove closes the request, and the deployer starts another",
    );
  }
  const result = await context.vault.callTx.completeApprove(
    outcome.event.requestId,
    completeOutput(outcome, recordedKind, pureCircuits.vaultOutputSchema()),
  );
  console.log(`completeApprove settled in tx ${result.public.txId}`);
}
