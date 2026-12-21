import { bytesToHex, OutputKind, requestIdHex } from "@sig-net/midnight";
import {
  pureCircuits,
  readVaultLedger,
  vaultTokenConfig,
} from "@sig-net/midnight-examples-tron-vault-contract";

import type { VaultContext } from "../vault-context.ts";
import { completeOutput, type RespondOutcome } from "./poll-attestation.ts";
import { recordAttestation } from "./record-attestation.ts";
import { swapChangeUnits } from "./vault-request.ts";

/**
 * Settle a swap's attested outcome: record its attestation, then call `completeSwap`
 * as the swapper with a random mint nonce and a random change nonce. When the swap executed it
 * mints `amountOut` of `tokenOut` and the unspent input as change (see
 * {@link swapChangeUnits}), and otherwise it re-mints `amountInMaximum` of `tokenIn`.
 *
 * @param context - The flow context, holding the swapper's identity.
 * @param outcome - The attested outcome from `pollAttestation`.
 * @throws {Error} If the vault holds no pending swap under the request id, or a circuit rejects
 *   the call.
 */
export async function completeSwap(context: VaultContext, outcome: RespondOutcome): Promise<void> {
  const requestId = outcome.event.requestId;
  console.log(`request id:      ${requestIdHex(requestId)}`);
  const state = await readVaultLedger(
    context.providers.publicDataProvider,
    context.vaultContractAddress,
  );
  if (!state.swapSettleViews.member(requestId)) {
    throw new Error(`the vault holds no pending swap ${requestIdHex(requestId)}`);
  }
  const view = state.swapSettleViews.lookup(requestId);
  const recordedKind = await recordAttestation(context, outcome);
  if (recordedKind === OutputKind.executed) {
    const tokenIn = vaultTokenConfig(state, view.tokenIn);
    console.log(
      `the Tron swap executed: completeSwap mints ${String(view.amountOut)} coin units of ` +
        `0x${bytesToHex(view.tokenOut)} and ` +
        `${String(swapChangeUnits(outcome.serializedOutput, view.amountInMaximum, tokenIn.factor))} ` +
        `coin units of 0x${bytesToHex(view.tokenIn)} as change to this wallet`,
    );
  } else {
    console.log(
      `the vault recorded the Tron swap ${OutputKind[recordedKind]}: completeSwap ` +
        `re-mints ${String(view.amountInMaximum)} coin units of 0x${bytesToHex(view.tokenIn)} ` +
        "to this wallet",
    );
  }
  const result = await context.vault.callTx.completeSwap(
    requestId,
    completeOutput(outcome, recordedKind, pureCircuits.swapOutputSchema()),
    crypto.getRandomValues(new Uint8Array(32)),
    crypto.getRandomValues(new Uint8Array(32)),
  );
  console.log(`completeSwap settled in tx ${result.public.txId}`);
}
