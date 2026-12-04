// `completeWithdraw`: settle a withdrawal whose attestation is queued. A transfer that moved
// the tokens leaves the burn standing. Any other verdict re-mints the surrendered amount to
// the withdrawer's wallet. Withdrawer-gated: only the wallet holding the withdrawer's
// identity secret can call it.
import { createCallTxOptions } from "@midnight-ntwrk/midnight-js/contracts";
import { OutputKind } from "@sig-net/midnight";
import { VAULT_PRIVATE_STATE_ID } from "@sig-net/midnight-examples-erc20-vault-flushless-contract";
import { vaultCompiledContract } from "@sig-net/midnight-examples-erc20-vault-flushless-deploy";

import type { VaultContext } from "../vault-context.ts";
import type { RespondOutcome } from "./respond-output.ts";
import type { VaultCall } from "./vault-call.ts";

/**
 * Build the `completeWithdraw` call for an attested withdrawal. The serialised output
 * travels only for an executed transfer: any other verdict sends a zero byte the circuit
 * ignores.
 *
 * @param context - The withdrawer's vault context.
 * @param outcome - The withdrawal's attested outcome.
 * @returns The call.
 */
export function completeWithdrawCall(context: VaultContext, outcome: RespondOutcome): VaultCall {
  const serializedOutput =
    outcome.event.outputKind === OutputKind.executed ? outcome.serializedOutput : new Uint8Array(1);
  return {
    context,
    options: createCallTxOptions(
      vaultCompiledContract,
      "completeWithdraw",
      context.vaultContractAddress,
      VAULT_PRIVATE_STATE_ID,
      undefined,
      [outcome.event.requestId, serializedOutput, crypto.getRandomValues(new Uint8Array(32))],
    ),
  };
}
