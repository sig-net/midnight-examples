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
  console.log(describeWithdrawSettlement(outcome, ledger.lastSeen.lookup(requestId)));
  await recordAttestation(context, outcome);
  const result = await context.vault.callTx.completeWithdraw(
    requestId,
    completeOutput(outcome, pureCircuits.vaultOutputSchema()),
    crypto.getRandomValues(new Uint8Array(32)),
  );
  console.log(`completeWithdraw settled in tx ${result.public.txId}`);
}

/**
 * The line {@link completeWithdraw} logs for `outcome`: an attestation at or below `lastSeen`
 * is stale, and `recordAttestation` records it unviable whatever the MPC signed.
 *
 * @param outcome - The attested outcome from `pollAttestation`.
 * @param lastSeen - The number `lastSeen` holds for the request: the highest attested Tron height
 *   when its start landed.
 * @returns The line to log.
 */
export function describeWithdrawSettlement(outcome: RespondOutcome, lastSeen: bigint): string {
  const refund = "completeWithdraw refunds the surrendered amount to this wallet";
  if (outcome.event.blockHeight <= lastSeen) {
    return (
      `the MPC attested at block ${String(outcome.event.blockHeight)}, at or below the ` +
      `${String(lastSeen)} the vault saw when the request started, so the vault takes it ` +
      `as unviable: ${refund}`
    );
  }
  if (outcome.succeeded) {
    return "the Tron transfer succeeded: completeWithdraw closes the request";
  }
  const verdict =
    outcome.event.outputKind === OutputKind.executed
      ? "returned false from a token other than usdtAddress"
      : OutputKind[outcome.event.outputKind];
  return `the MPC attested the Tron transfer ${verdict}: ${refund}`;
}
