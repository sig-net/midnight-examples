import { OutputKind, requestIdHex } from "@sig-net/midnight";
import {
  pureCircuits,
  readVaultLedger,
  vaultTokenConfig,
} from "@sig-net/midnight-examples-tron-vault-contract";

import type { VaultContext } from "../vault-context.ts";
import { completeOutput, type RespondOutcome } from "./poll-attestation.ts";
import { recordAttestation } from "./record-attestation.ts";
import { attestedUnits } from "./vault-request.ts";

/**
 * Settle a redeem's attested outcome: record its attestation, then call
 * `completeRedeem` as the redeemer, which mints the attested assets floored to underlying coin
 * units when the redeem executed, and re-mints the surrendered shares otherwise.
 *
 * @param context - The flow context, holding the redeemer's identity.
 * @param outcome - The attested outcome from `pollAttestation`.
 * @throws {Error} If a circuit rejects the call.
 */
export async function completeRedeem(
  context: VaultContext,
  outcome: RespondOutcome,
): Promise<void> {
  console.log(`request id:      ${requestIdHex(outcome.event.requestId)}`);
  const recordedKind = await recordAttestation(context, outcome);
  if (recordedKind === OutputKind.executed) {
    const state = await readVaultLedger(
      context.providers.publicDataProvider,
      context.vaultContractAddress,
    );
    const underlying = vaultTokenConfig(state, state.lendUnderlying);
    console.log(
      "the Tron redeem executed: completeRedeem mints " +
        `${String(attestedUnits(outcome.serializedOutput, underlying.factor))} underlying coin units ` +
        "to this wallet",
    );
  } else {
    console.log(
      `the vault recorded the Tron redeem ${OutputKind[recordedKind]}: ` +
        "completeRedeem re-mints the surrendered shares to this wallet",
    );
  }
  const result = await context.vault.callTx.completeRedeem(
    outcome.event.requestId,
    completeOutput(outcome, recordedKind, pureCircuits.redeemOutputSchema()),
    crypto.getRandomValues(new Uint8Array(32)),
  );
  console.log(`completeRedeem settled in tx ${result.public.txId}`);
}
