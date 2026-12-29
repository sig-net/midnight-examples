import { encodeCoinPublicKey } from "@midnightntwrk/compact-runtime-v1";
import { createCallTxOptions, submitCallTx } from "@midnightntwrk/midnight-js/contracts";
import { OutputKind, requestIdHex } from "@sig-net/midnight";
import type { AccountKeys } from "@sig-net/midnight-contract-deploy";
import {
  pureCircuits,
  VAULT_PRIVATE_STATE_ID,
} from "@sig-net/midnight-examples-tron-vault-contract";
import { vaultCompiledContract } from "@sig-net/midnight-examples-tron-vault-deploy";

import type { VaultContext } from "../vault-context.ts";
import { completeOutput, type RespondOutcome } from "./poll-attestation.ts";
import { recordAttestation } from "./record-attestation.ts";

// The value slot of an empty `Maybe` recipient, which `completeDeposit` reads as the caller.
const NO_RECIPIENT = {
  is_left: true,
  left: { bytes: new Uint8Array(32) },
  right: { bytes: new Uint8Array(32) },
};

/**
 * Settle a deposit's attested outcome: record its attestation, then call
 * `completeDeposit` as the depositor, which closes the request and, when the vault recorded the
 * transfer executed and `outcome.succeeded`, mints the vault coin to `recipient`, or to the
 * caller's wallet when none is given.
 *
 * @param context - The flow context, holding the depositor's identity.
 * @param outcome - The attested outcome from `pollAttestation`.
 * @param recipient - The wallet the minted coin goes to, when it is not the caller's.
 * @throws {Error} If a circuit rejects the call.
 */
export async function completeDeposit(
  context: VaultContext,
  outcome: RespondOutcome,
  recipient?: DepositRecipient,
): Promise<void> {
  console.log(`request id:      ${requestIdHex(outcome.event.requestId)}`);
  if (recipient !== undefined) {
    console.log(`recipient:       ${recipient.coinPublicKey}`);
  }
  const recordedKind = await recordAttestation(context, outcome);
  if (recordedKind !== OutputKind.executed || !outcome.succeeded) {
    console.log(
      "the vault recorded the Tron transfer " +
        `${recordedKind === OutputKind.executed ? "executed, returning false from a token other than usdtAddress" : OutputKind[recordedKind]}: ` +
        "completeDeposit closes the request and mints nothing",
    );
  }
  const result = await submitCallTx(context.providers, {
    ...createCallTxOptions(
      vaultCompiledContract,
      "completeDeposit",
      context.vaultContractAddress,
      VAULT_PRIVATE_STATE_ID,
      recipient === undefined
        ? undefined
        : new Map([[recipient.coinPublicKey, recipient.encryptionPublicKey]]),
      [
        outcome.event.requestId,
        completeOutput(outcome, recordedKind, pureCircuits.vaultOutputSchema()),
        crypto.getRandomValues(new Uint8Array(32)),
        recipient === undefined
          ? { is_some: false, value: NO_RECIPIENT }
          : {
              is_some: true,
              value: {
                is_left: true,
                left: { bytes: encodeCoinPublicKey(recipient.coinPublicKey) },
                right: { bytes: new Uint8Array(32) },
              },
            },
      ],
    ),
    privateStateId: VAULT_PRIVATE_STATE_ID,
  });
  console.log(`completeDeposit settled in tx ${result.public.txId}`);
}

/** The shielded public keys of the wallet a deposit's coin is minted to. */
export type DepositRecipient = Pick<
  AccountKeys["shieldedSecretKeys"],
  "coinPublicKey" | "encryptionPublicKey"
>;
