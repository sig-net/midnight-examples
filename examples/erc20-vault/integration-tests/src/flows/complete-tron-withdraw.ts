// Settle side of the Tron withdraw flow: queue the MPC's attestation of the vault's
// transfer, flush it, then settle through `completeTronWithdraw` with the request id, the
// output bytes the attestation commits to, and a fresh RANDOM mint nonce so a re-minted
// coin cannot be linked back to the request.
import { OutputKind, requestIdHex } from "@sig-net/midnight";
import { readVaultLedger } from "@sig-net/midnight-examples-erc20-vault-contract";

import type { VaultContext } from "../vault-context.ts";
import { queueAndFlushAttestation } from "./queue-attestation.ts";
import type { RespondOutcome } from "./respond-output.ts";

/**
 * What `completeTronWithdraw` does with `outcome`, as the line {@link settleTronWithdraw}
 * logs. An answer at or below the `lastSeen` the vault recorded when it flushed the request
 * is stale: `queueAttestation` records it unviable whatever the MPC signed, so it re-mints
 * even when the transfer succeeded.
 *
 * @param outcome - The attested outcome from `pollTronRespondBidirectional`
 * @param lastSeen - The Tron height the vault recorded when it flushed the request
 * @returns The line to log
 */
export function describeTronWithdrawSettlement(outcome: RespondOutcome, lastSeen: bigint): string {
  const refund =
    "completeTronWithdraw re-mints the surrendered amount to this wallet (the withdrawer)";
  if (outcome.event.blockHeight <= lastSeen) {
    return (
      `the MPC attested at block ${String(outcome.event.blockHeight)}, at or below the ` +
      `${String(lastSeen)} the vault saw when it flushed the request, so the vault takes it ` +
      `as unviable: ${refund}`
    );
  }
  if (outcome.succeeded) {
    return "Tron transfer succeeded: completeTronWithdraw closes the request";
  }
  const verdict =
    outcome.event.outputKind === OutputKind.executed
      ? "not transferring"
      : OutputKind[outcome.event.outputKind];
  return `the MPC attested the Tron transfer as ${verdict}: ${refund}`;
}

/**
 * Settle a resolved Tron withdraw outcome: {@link queueAndFlushAttestation}, then
 * `completeTronWithdraw` with the request id, the output bytes (one zero byte for a failed
 * or unviable transfer, whose output the circuit ignores) and a random mint nonce. A
 * transfer that succeeded (true, or false for the vault's USDT) only closes the request,
 * unless its attestation is stale (see {@link describeTronWithdrawSettlement}). Any other
 * verdict re-mints the surrendered amount to this wallet, which must be the withdrawer's.
 *
 * @param context - The flow context
 * @param outcome - The attested outcome from `pollTronRespondBidirectional`
 * @throws {Error} If the request is not open on the vault ledger
 */
export async function settleTronWithdraw(
  context: VaultContext,
  outcome: RespondOutcome,
): Promise<void> {
  const requestId = outcome.event.requestId;
  console.log(`request id:      ${requestIdHex(requestId)}`);
  const ledger = await readVaultLedger(
    context.providers.publicDataProvider,
    context.vaultContractAddress,
  );
  if (!ledger.evictionMap.member(requestId)) {
    throw new Error(`Tron withdraw ${requestIdHex(requestId)} is not open on the vault ledger`);
  }
  const { lastSeen } = ledger.outputRequestBuffer.lookup(ledger.evictionMap.lookup(requestId));
  console.log(describeTronWithdrawSettlement(outcome, lastSeen));
  await queueAndFlushAttestation(context, outcome);
  const serializedOutput =
    outcome.event.outputKind === OutputKind.executed ? outcome.serializedOutput : new Uint8Array(1);
  const mintNonce = crypto.getRandomValues(new Uint8Array(32));
  const result = await context.vault.callTx.completeTronWithdraw(
    requestId,
    serializedOutput,
    mintNonce,
  );
  console.log(`completeTronWithdraw settled in tx ${result.public.txId}`);
}
