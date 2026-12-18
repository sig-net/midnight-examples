import { respondBidirectionalEventToCircuitInput } from "@sig-net/midnight";
import { readVaultLedger } from "@sig-net/midnight-examples-erc20-vault-contract";

import type { VaultContext } from "../vault-context.ts";
import type { RespondOutcome } from "./respond-output.ts";

/**
 * Record a resolved outcome's attestation on the vault with `recordAttestation`, which anyone
 * may call and the caller's wallet pays for. An attestation the vault already holds under the
 * request id is left as it is, so a rerun carries on to the complete.
 *
 * @param context - The flow context.
 * @param outcome - The attested outcome from `pollRespondBidirectional`.
 * @throws {Error} If the circuit rejects the call.
 */
export async function recordAttestation(
  context: VaultContext,
  outcome: RespondOutcome,
): Promise<void> {
  const ledger = await readVaultLedger(
    context.providers.publicDataProvider,
    context.vaultContractAddress,
  );
  if (ledger.attestations.member(outcome.event.requestId)) {
    console.log("the vault already holds the attestation");
    return;
  }
  const recorded = await context.vault.callTx.recordAttestation(
    respondBidirectionalEventToCircuitInput(outcome.event),
  );
  console.log(`attestation recorded in tx ${recorded.public.txId}`);
}
