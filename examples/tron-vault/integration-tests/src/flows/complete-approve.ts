import { OutputKind, requestIdHex } from "@sig-net/midnight";
import { pureCircuits } from "@sig-net/midnight-examples-tron-vault-contract";

import type { VaultContext } from "../vault-context.ts";
import { completeOutput, type RespondOutcome } from "./poll-attestation.ts";
import { queueAndFlushAttestation } from "./queue-attestation.ts";

/**
 * Settle an approval's attested outcome: queue and flush its attestation, then call
 * `completeApprove` as the deployer who started it, which closes the request on any verdict.
 *
 * @param context - The flow context, holding the deployer's identity.
 * @param outcome - The attested outcome from `pollAttestation`.
 * @throws {Error} If the attestation does not reach the vault, or the circuit rejects the call.
 */
export async function completeApprove(
  context: VaultContext,
  outcome: RespondOutcome,
): Promise<void> {
  console.log(`request id:      ${requestIdHex(outcome.event.requestId)}`);
  if (!outcome.succeeded) {
    console.log(
      "the MPC attested the Tron approval " +
        `${outcome.event.outputKind === OutputKind.executed ? "returned an unexpected result" : OutputKind[outcome.event.outputKind]}: ` +
        "completeApprove closes the request, and the deployer starts another",
    );
  }
  await queueAndFlushAttestation(context, outcome);
  const result = await context.vault.callTx.completeApprove(
    outcome.event.requestId,
    completeOutput(outcome, pureCircuits.vaultOutputSchema()),
  );
  console.log(`completeApprove settled in tx ${result.public.txId}`);
}
