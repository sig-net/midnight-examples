import { respondBidirectionalEventToCircuitInput } from "@sig-net/midnight";
import { readVaultLedger } from "@sig-net/midnight-examples-tron-vault-contract";

import type { VaultContext } from "../vault-context.ts";
import type { RespondOutcome } from "./poll-attestation.ts";
import { flushUntil } from "./vault-queue.ts";

/**
 * Queue a resolved outcome's attestation with `queueAttestation` and flush until the vault holds
 * it in `outputAttestationBuffer` under the request id. Both steps are permissionless, and the
 * caller's wallet pays for them. A rerun finds the attestation already queued or flushed and
 * carries on from there.
 *
 * @param context - The flow context.
 * @param outcome - The attested outcome from `pollAttestation`.
 * @throws {Error} If the attestation does not reach `outputAttestationBuffer`.
 */
export async function queueAndFlushAttestation(
  context: VaultContext,
  outcome: RespondOutcome,
): Promise<void> {
  const requestId = outcome.event.requestId;
  const ledger = await readVaultLedger(
    context.providers.publicDataProvider,
    context.vaultContractAddress,
  );
  if (
    !ledger.inputAttestationBuffer.member(requestId) &&
    !ledger.outputAttestationBuffer.member(requestId)
  ) {
    const queued = await context.vault.callTx.queueAttestation(
      respondBidirectionalEventToCircuitInput(outcome.event),
    );
    console.log(`attestation queued in tx ${queued.public.txId}`);
  }
  await flushUntil(context, (state) => state.outputAttestationBuffer.member(requestId), {
    requestIds: [],
    attestationIds: [requestId],
  });
}
