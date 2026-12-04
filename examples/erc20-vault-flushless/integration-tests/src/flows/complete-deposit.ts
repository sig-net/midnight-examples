// `completeDeposit`: settle a deposit whose attestation is queued. On an executed transfer
// that returned true it mints the deposited amount to the depositor's wallet as the
// shielded vault token. Depositor-gated: only the wallet holding the depositor's identity
// secret can call it.
import { createCallTxOptions } from "@midnight-ntwrk/midnight-js/contracts";
import { OutputKind } from "@sig-net/midnight";
import { VAULT_PRIVATE_STATE_ID } from "@sig-net/midnight-examples-erc20-vault-flushless-contract";
import { vaultCompiledContract } from "@sig-net/midnight-examples-erc20-vault-flushless-deploy";

import type { VaultContext } from "../vault-context.ts";
import type { RespondOutcome } from "./respond-output.ts";
import type { VaultCall } from "./vault-call.ts";

/**
 * Build the `completeDeposit` call for an attested deposit. The serialised output travels
 * only for an executed transfer: any other verdict sends a zero byte the circuit ignores.
 *
 * @param context - The depositor's vault context.
 * @param outcome - The deposit's attested outcome.
 * @returns The call.
 */
export function completeDepositCall(context: VaultContext, outcome: RespondOutcome): VaultCall {
  const serializedOutput =
    outcome.event.outputKind === OutputKind.executed ? outcome.serializedOutput : new Uint8Array(1);
  return {
    context,
    options: createCallTxOptions(
      vaultCompiledContract,
      "completeDeposit",
      context.vaultContractAddress,
      VAULT_PRIVATE_STATE_ID,
      undefined,
      [outcome.event.requestId, serializedOutput, crypto.getRandomValues(new Uint8Array(32))],
    ),
  };
}
