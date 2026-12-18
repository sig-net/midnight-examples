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
 * Settle a supply's attested outcome: queue and flush its attestation, then call
 * `completeSupply` as the supplier, which mints the attested shares floored to share coin
 * units when the deposit executed, and re-mints the surrendered underlying otherwise.
 *
 * @param context - The flow context, holding the supplier's identity.
 * @param outcome - The attested outcome from `pollAttestation`.
 * @throws {Error} If the attestation does not reach the vault, or the circuit rejects the call.
 */
export async function completeSupply(
  context: VaultContext,
  outcome: RespondOutcome,
): Promise<void> {
  console.log(`request id:      ${requestIdHex(outcome.event.requestId)}`);
  if (outcome.event.outputKind === OutputKind.executed) {
    const state = await readVaultLedger(
      context.providers.publicDataProvider,
      context.vaultContractAddress,
    );
    const share = vaultTokenConfig(state, state.lendShareToken);
    console.log(
      "the Tron deposit executed: completeSupply mints " +
        `${String(attestedUnits(outcome.serializedOutput, share.factor))} share coin units ` +
        "to this wallet",
    );
  } else {
    console.log(
      `the MPC attested the Tron deposit ${OutputKind[outcome.event.outputKind]}: ` +
        "completeSupply re-mints the surrendered underlying to this wallet",
    );
  }
  await queueAndFlushAttestation(context, outcome);
  const result = await context.vault.callTx.completeSupply(
    outcome.event.requestId,
    completeOutput(outcome, pureCircuits.supplyOutputSchema()),
    crypto.getRandomValues(new Uint8Array(32)),
  );
  console.log(`completeSupply settled in tx ${result.public.txId}`);
}
