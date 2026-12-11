import {
  type RequestIdHex,
  signBidirectionalEventToUnsignedTronTransaction,
} from "@sig-net/midnight";

import { PollProgress } from "../poll-progress.ts";
import { sleepUnlessAborted } from "../sleep-unless-aborted.ts";
import { createResponseReader, type VaultContext } from "../vault-context.ts";

/**
 * Polls the responder until a signature that recovers to the request's derived signer is
 * posted, and assembles the signed transaction. The signer and the transaction id come from
 * the request record itself: a deposit's owner is the depositor's derived Tron account.
 *
 * @param context - The flow context
 * @param options - What to poll for and how patiently
 * @returns The signed transaction and its id
 * @throws {Error} When the request is not a Tron record in the named map, or on timeout
 */
export async function pollSignedTransaction(
  context: VaultContext,
  options: PollSignedTransactionOptions,
): Promise<SignedTransaction> {
  console.log(`request id:         ${options.requestId}`);
  const reader = createResponseReader(context, options.requestsPath);
  const request = await reader.getTronTriggerSmartContractSignatureRequest(options.requestId);
  const unsigned = signBidirectionalEventToUnsignedTronTransaction(
    request,
    options.mpcRootPublicKey,
  );
  console.log(`expected owner:     ${unsigned.owner.base58}`);
  const progress = new PollProgress(`Tron signature ${options.requestId}`, options.timeoutMs);
  const giveUp = new AbortController();
  const timer = setTimeout(() => {
    giveUp.abort();
  }, options.timeoutMs);
  try {
    while (!giveUp.signal.aborted) {
      const signedTransaction = await reader.getSignedTronTransaction(
        options.requestId,
        options.mpcRootPublicKey,
      );
      if (signedTransaction !== undefined) {
        console.log("valid Tron signature found");
        return { signedTransaction, txid: unsigned.txId };
      }
      progress.update("no verified signature posted yet");
      await sleepUnlessAborted(options.intervalMs, giveUp.signal);
    }
    throw new Error(`timed out: ${progress.summary()}`);
  } finally {
    clearTimeout(timer);
  }
}

/** What {@link pollSignedTransaction} polls for and how patiently. */
export interface PollSignedTransactionOptions {
  /** The request whose transaction the MPC signs. */
  readonly requestId: RequestIdHex;
  /** The ledger path of the vault map holding the request. */
  readonly requestsPath: readonly number[];
  /** Milliseconds between polls. */
  readonly intervalMs: number;
  /** Milliseconds before the poll gives up. */
  readonly timeoutMs: number;
  /** The MPC's secp256k1 root public key the request's signer derives from. */
  readonly mpcRootPublicKey: string;
}

/** A request's Tron transaction, signed by the MPC and ready to broadcast. */
export interface SignedTransaction {
  /** The signed transaction's bytes. */
  readonly signedTransaction: Uint8Array;
  /** The transaction's 32-byte id. */
  readonly txid: Uint8Array;
}
