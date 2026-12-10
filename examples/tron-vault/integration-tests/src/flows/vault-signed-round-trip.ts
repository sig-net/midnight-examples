import {
  bytesToHex,
  type RequestIdHex,
  signBidirectionalEventToUnsignedTronTransaction,
  TronExecutionResult,
  tronReceiptExecutionResult,
} from "@sig-net/midnight";
import { VAULT_PATH_HEX } from "@sig-net/midnight-examples-tron-vault-contract";

import { POLL_TIMEOUT_MS } from "../poll-timeout.ts";
import { withTronBlockPusher } from "../tron-block-pusher.ts";
import type { TronContext } from "../tron-context.ts";
import { createResponseReader, type VaultContext } from "../vault-context.ts";
import { broadcastTron } from "./broadcast-tron.ts";
import { type ExpectedOutput, pollAttestation, type RespondOutcome } from "./poll-attestation.ts";
import { pollSignedTransaction } from "./poll-signed-transaction.ts";

/**
 * Carry a started vault-signed request to its attestation: check that the vault's own Tron
 * account owns the transaction, poll the MPC's signature, broadcast it, check its final receipt
 * against `options.expectedExecution` and poll the attestation, with Tron blocks pushed
 * throughout.
 *
 * @param context - The flow context whose wallet started the request.
 * @param tron - The Tron context.
 * @param options - The request, what its call returns and how its receipt ends.
 * @returns The attested outcome, for the action's complete flow.
 * @throws {Error} If the request is not on the vault's derivation path, the receipt ends other
 *   than `options.expectedExecution`, or a poll or the broadcast times out.
 */
export async function vaultSignedRoundTrip(
  context: VaultContext,
  tron: TronContext,
  options: VaultSignedRoundTripOptions,
): Promise<RespondOutcome> {
  const record = await createResponseReader(
    context,
    options.requestsPath,
  ).getTronTriggerSmartContractSignatureRequest(options.requestId);
  if (bytesToHex(record.path) !== VAULT_PATH_HEX) {
    throw new Error(`request ${options.requestId} is not on the vault's derivation path`);
  }
  const owner = signBidirectionalEventToUnsignedTronTransaction(
    record,
    tron.mpcRootPublicKey,
  ).owner;
  if (owner.base58 !== tron.tronVaultAddress.base58) {
    throw new Error(
      `request ${options.requestId} is owned by ${owner.base58}, not the vault's ` +
        tron.tronVaultAddress.base58,
    );
  }
  return withTronBlockPusher(tron.tronRpcUrl, tron.funder, async () => {
    const signed = await pollSignedTransaction(context, {
      requestId: options.requestId,
      requestsPath: options.requestsPath,
      intervalMs: 1000,
      timeoutMs: POLL_TIMEOUT_MS,
      mpcRootPublicKey: tron.mpcRootPublicKey,
    });
    const receipt = await broadcastTron(tron, { ...signed, timeoutMs: POLL_TIMEOUT_MS });
    const execution = tronReceiptExecutionResult(receipt);
    if (execution !== options.expectedExecution) {
      throw new Error(
        `request ${options.requestId} ran ${TronExecutionResult[execution]} on Tron, expected ` +
          TronExecutionResult[options.expectedExecution],
      );
    }
    return pollAttestation(context, tron, {
      requestId: options.requestId,
      requestsPath: options.requestsPath,
      expectedOutput: options.expectedOutput,
      intervalMs: 1000,
      timeoutMs: POLL_TIMEOUT_MS,
    });
  });
}

/** Which vault-signed request {@link vaultSignedRoundTrip} carries and how it ends on Tron. */
export interface VaultSignedRoundTripOptions {
  readonly requestId: RequestIdHex;
  /** The ledger path of the vault map holding the request. */
  readonly requestsPath: readonly number[];
  /** What the request's call returns when it did what the vault asked. */
  readonly expectedOutput: ExpectedOutput;
  /** How the broadcast transaction's final receipt ends: a request meant to revert names `Failed`. */
  readonly expectedExecution: TronExecutionResult;
}
