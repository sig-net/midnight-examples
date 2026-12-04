// `queueAttestation`: hand the vault the MPC's signed attestation of a request's EVM
// outcome. The circuit verifies the signature, stores the attestation and raises the
// vault's highest attested EVM height. Permissionless: any wallet may submit it.
import { createCallTxOptions } from "@midnight-ntwrk/midnight-js/contracts";
import { respondBidirectionalEventToCircuitInput } from "@sig-net/midnight";
import { VAULT_PRIVATE_STATE_ID } from "@sig-net/midnight-examples-erc20-vault-flushless-contract";
import { vaultCompiledContract } from "@sig-net/midnight-examples-erc20-vault-flushless-deploy";

import type { VaultContext } from "../vault-context.ts";
import type { RespondOutcome } from "./respond-output.ts";
import type { VaultCall } from "./vault-call.ts";

/**
 * Build the `queueAttestation` call for an attested outcome.
 *
 * @param context - The context whose wallet submits the call.
 * @param outcome - The attested outcome the respond poll returned.
 * @returns The call.
 */
export function queueAttestationCall(context: VaultContext, outcome: RespondOutcome): VaultCall {
  return {
    context,
    options: createCallTxOptions(
      vaultCompiledContract,
      "queueAttestation",
      context.vaultContractAddress,
      VAULT_PRIVATE_STATE_ID,
      undefined,
      [respondBidirectionalEventToCircuitInput(outcome.event)],
    ),
  };
}
