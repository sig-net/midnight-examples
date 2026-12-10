import { OutputKind, requestIdHex } from "@sig-net/midnight";

import type { VaultContext } from "../vault-context.ts";
import { completeOutput, type RespondOutcome } from "./poll-attestation.ts";
import { queueAndFlushAttestation } from "./queue-attestation.ts";

/**
 * Settle a withdrawal's attested outcome: queue and flush its attestation, then call
 * `completeWithdraw` as the withdrawer, which closes the request and, unless
 * `outcome.succeeded`, re-mints the surrendered amount to the caller's wallet.
 *
 * @param context - The flow context, holding the withdrawer's identity.
 * @param outcome - The attested outcome from `pollAttestation`.
 * @throws {Error} If the attestation does not reach the vault, or the circuit rejects the call.
 */
export async function completeWithdraw(
  context: VaultContext,
  outcome: RespondOutcome,
): Promise<void> {
  console.log(`request id:      ${requestIdHex(outcome.event.requestId)}`);
  console.log(
    outcome.succeeded
      ? "the Tron transfer succeeded: completeWithdraw closes the request"
      : "the MPC attested the Tron transfer " +
          `${outcome.event.outputKind === OutputKind.executed ? "returned false from a token other than usdtAddress" : OutputKind[outcome.event.outputKind]}: ` +
          "completeWithdraw re-mints the surrendered amount to this wallet",
  );
  await queueAndFlushAttestation(context, outcome);
  const result = await context.vault.callTx.completeWithdraw(
    outcome.event.requestId,
    completeOutput(outcome, 1),
    crypto.getRandomValues(new Uint8Array(32)),
  );
  console.log(`completeWithdraw settled in tx ${result.public.txId}`);
}
