import { OutputKind, requestIdHex } from "@sig-net/midnight";
import { pureCircuits, readVaultLedger } from "@sig-net/midnight-examples-tron-vault-contract";

import type { VaultContext } from "../vault-context.ts";
import { completeOutput, type RespondOutcome } from "./poll-attestation.ts";
import { recordAttestation } from "./record-attestation.ts";

/**
 * Settle a withdrawal's attested outcome: record its attestation, then call
 * `completeWithdraw` as the withdrawer, which closes the request and refunds the surrendered
 * amount to the caller's wallet unless the transfer succeeded above the request's `lastSeen`.
 *
 * @param context - The flow context, holding the withdrawer's identity.
 * @param outcome - The attested outcome from `pollAttestation`.
 * @throws {Error} If the vault holds no open request under the id, or a circuit rejects the
 *   call.
 */
export async function completeWithdraw(
  context: VaultContext,
  outcome: RespondOutcome,
): Promise<void> {
  const requestId = outcome.event.requestId;
  console.log(`request id:      ${requestIdHex(requestId)}`);
  const ledger = await readVaultLedger(
    context.providers.publicDataProvider,
    context.vaultContractAddress,
  );
  if (!ledger.lastSeen.member(requestId)) {
    throw new Error(`the vault holds no open request ${requestIdHex(requestId)}`);
  }
  const recordedKind = await recordAttestation(context, outcome);
  console.log(describeWithdrawSettlement(outcome, recordedKind, ledger.lastSeen.lookup(requestId)));
  const result = await context.vault.callTx.completeWithdraw(
    requestId,
    completeOutput(outcome, recordedKind, pureCircuits.vaultOutputSchema()),
    crypto.getRandomValues(new Uint8Array(32)),
  );
  console.log(`completeWithdraw settled in tx ${result.public.txId}`);
}

/**
 * The line {@link completeWithdraw} logs for `outcome` once the vault recorded it as
 * `recordedKind`, which differs from the kind the MPC signed only for a stale attestation.
 *
 * @param outcome - The attested outcome from `pollAttestation`.
 * @param recordedKind - The kind the vault recorded for the attestation.
 * @param lastSeen - The number `lastSeen` holds for the request: the highest attested Tron height
 *   when its start landed.
 * @returns The line to log.
 */
export function describeWithdrawSettlement(
  outcome: RespondOutcome,
  recordedKind: OutputKind,
  lastSeen: bigint,
): string {
  const refund = "completeWithdraw refunds the surrendered amount to this wallet";
  if (recordedKind !== outcome.event.outputKind) {
    return (
      `the MPC attested at block ${String(outcome.event.blockHeight)}, at or below the ` +
      `${String(lastSeen)} the vault saw when the request started, so the vault recorded it ` +
      `${OutputKind[recordedKind]}: ${refund}`
    );
  }
  if (outcome.succeeded) {
    return "the Tron transfer succeeded: completeWithdraw closes the request";
  }
  const verdict =
    recordedKind === OutputKind.executed
      ? "executed, returning false from a token other than usdtAddress"
      : OutputKind[recordedKind];
  return `the vault recorded the Tron transfer ${verdict}: ${refund}`;
}
