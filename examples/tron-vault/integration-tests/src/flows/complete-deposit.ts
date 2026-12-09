import { OutputKind, requestIdHex } from "@sig-net/midnight";

import type { VaultContext } from "../vault-context.ts";
import type { RespondOutcome } from "./poll-attestation.ts";
import { queueAndFlushAttestation } from "./queue-attestation.ts";

/**
 * Settle a deposit's attested outcome: queue and flush its attestation, then call
 * `completeDeposit` as the depositor, which closes the request and mints the vault coin to the
 * caller's wallet when the transfer succeeded.
 *
 * @param context - The flow context, holding the depositor's identity.
 * @param outcome - The attested outcome from `pollAttestation`.
 * @throws {Error} If the attestation does not reach the vault, or the circuit rejects the call.
 */
export async function completeDeposit(
  context: VaultContext,
  outcome: RespondOutcome,
): Promise<void> {
  console.log(`request id:      ${requestIdHex(outcome.event.requestId)}`);
  if (!outcome.succeeded) {
    console.log(
      "the MPC attested the Tron transfer " +
        `${outcome.event.outputKind === OutputKind.executed ? "returned an unexpected result" : OutputKind[outcome.event.outputKind]}: ` +
        "completeDeposit closes the request and mints nothing",
    );
  }
  await queueAndFlushAttestation(context, outcome);
  // The circuit takes a one-byte output, which a failure kind leaves unread.
  const serializedOutput =
    outcome.event.outputKind === OutputKind.executed ? outcome.serializedOutput : new Uint8Array(1);
  const result = await context.vault.callTx.completeDeposit(
    outcome.event.requestId,
    serializedOutput,
    crypto.getRandomValues(new Uint8Array(32)),
    { is_some: false, value: NO_RECIPIENT },
  );
  console.log(`completeDeposit settled in tx ${result.public.txId}`);
}

// The value slot of an empty `Maybe` recipient, which `completeDeposit` reads as the caller.
const NO_RECIPIENT = {
  is_left: true,
  left: { bytes: new Uint8Array(32) },
  right: { bytes: new Uint8Array(32) },
};
