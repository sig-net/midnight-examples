import { OutputKind, requestIdHex } from "@sig-net/midnight";
import {
  pureCircuits,
  readVaultLedger,
  vaultTokenConfig,
} from "@sig-net/midnight-examples-tron-vault-contract";

import type { VaultContext } from "../vault-context.ts";
import { completeOutput, type RespondOutcome } from "./poll-attestation.ts";
import { queueAndFlushAttestation } from "./queue-attestation.ts";
import { attestedUnits } from "./vault-request.ts";

/**
 * Settle a redeem's attested outcome: queue and flush its attestation, then call
 * `completeRedeem` as the redeemer, which mints the attested assets floored to underlying coin
 * units when the redeem executed, and re-mints the surrendered shares otherwise.
 *
 * @param context - The flow context, holding the redeemer's identity.
 * @param outcome - The attested outcome from `pollAttestation`.
 * @throws {Error} If the attestation does not reach the vault, or the circuit rejects the call.
 */
export async function completeRedeem(
  context: VaultContext,
  outcome: RespondOutcome,
): Promise<void> {
  console.log(`request id:      ${requestIdHex(outcome.event.requestId)}`);
  if (outcome.event.outputKind === OutputKind.executed) {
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
      `the MPC attested the Tron redeem ${OutputKind[outcome.event.outputKind]}: ` +
        "completeRedeem re-mints the surrendered shares to this wallet",
    );
  }
  await queueAndFlushAttestation(context, outcome);
  const result = await context.vault.callTx.completeRedeem(
    outcome.event.requestId,
    completeOutput(outcome, pureCircuits.redeemOutputSchema()),
    crypto.getRandomValues(new Uint8Array(32)),
  );
  console.log(`completeRedeem settled in tx ${result.public.txId}`);
}
