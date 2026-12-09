import {
  assembleCalldata,
  bytesToHex,
  evmTraceOutputFromTronReceipt,
  executedEvmRespondOutput,
  getSolidifiedTronTransactionInfo,
  isEvmContractCall,
  OutputKind,
  type RequestIdHex,
  type RespondBidirectionalEvent,
  signBidirectionalEventToUnsignedTronTransaction,
  TronExecutionResult,
  tronReceiptExecutionResult,
} from "@sig-net/midnight";
import { readVaultLedger } from "@sig-net/midnight-examples-tron-vault-contract";

import { EMPTY_OUTPUT } from "../empty-output.ts";
import { PollProgress } from "../poll-progress.ts";
import { sleepUnlessAborted } from "../sleep-unless-aborted.ts";
import type { TronContext } from "../tron-context.ts";
import { createResponseReader, type VaultContext } from "../vault-context.ts";

/**
 * Polls the responder for the MPC's attestation of a request's TRC-20 transfer. An executed
 * verdict is checked over the output rebuilt from the transaction's final receipt, read from
 * the solidity router the MPC reads.
 *
 * @param context - The flow context
 * @param tron - The Tron context: its node serves the receipt the executed output is rebuilt from
 * @param options - What to poll for and how patiently
 * @returns The verified outcome: `succeeded` when the transfer executed and returned what the
 *   vault mints on (false from the token at `usdtAddress`, true from any other)
 * @throws {Error} When the contract has no state on-chain, or on timeout
 */
export async function pollAttestation(
  context: VaultContext,
  tron: TronContext,
  options: PollAttestationOptions,
): Promise<RespondOutcome> {
  console.log(`request id:        ${options.requestId}`);
  const reader = createResponseReader(context, options.requestsPath);
  const { mpcResponseKey, usdtAddress } = await readVaultLedger(
    context.providers.publicDataProvider,
    context.vaultContractAddress,
  );
  const request = await reader.getTronTriggerSmartContractSignatureRequest(options.requestId);
  const { txId } = signBidirectionalEventToUnsignedTronTransaction(request, tron.mpcRootPublicKey);
  const isContractCall = isEvmContractCall(assembleCalldata(request.txParams.calldata));
  const expectedOutput = expectedTransferOutput(request.txParams.contractAddress, usdtAddress);

  const progress = new PollProgress(`Tron attestation ${options.requestId}`, options.timeoutMs);
  const giveUp = new AbortController();
  const timer = setTimeout(() => {
    giveUp.abort();
  }, options.timeoutMs);
  try {
    while (!giveUp.signal.aborted) {
      const failure = await reader.getVerifiedRespondBidirectionalEvent(
        options.requestId,
        EMPTY_OUTPUT,
        mpcResponseKey,
      );
      if (failure !== undefined && failure.outputKind !== OutputKind.executed) {
        console.log(
          `Tron execution attested ${OutputKind[failure.outputKind]} at block ${String(failure.blockHeight)}`,
        );
        return { event: failure, serializedOutput: EMPTY_OUTPUT, succeeded: false };
      }
      const receipt = await getSolidifiedTronTransactionInfo(tron.tronRpcUrl, txId);
      let executed = false;
      try {
        executed =
          receipt !== undefined &&
          tronReceiptExecutionResult(receipt) === TronExecutionResult.Succeeded;
      } catch (error) {
        // The MPC keeps polling a receipt it cannot classify, and so does the client.
        progress.failure("receipt", `Tron receipt not classifiable yet: ${String(error)}`);
      }
      if (receipt !== undefined && executed) {
        let output: Uint8Array | undefined;
        try {
          output = executedEvmRespondOutput(
            request.outputDeserializationSchema,
            isContractCall,
            evmTraceOutputFromTronReceipt(receipt.body),
          );
        } catch (error) {
          progress.failure("decode", `Tron execution output decode failed: ${String(error)}`);
        }
        if (output !== undefined) {
          const event = await reader.getVerifiedRespondBidirectionalEvent(
            options.requestId,
            output,
            mpcResponseKey,
          );
          if (event?.outputKind === OutputKind.executed) {
            const succeeded =
              output.length === expectedOutput.length &&
              output.every((byte, index) => byte === expectedOutput[index]);
            console.log(
              `Tron execution attested executed at block ${String(event.blockHeight)}, ` +
                `output ${bytesToHex(output)} (expected ${bytesToHex(expectedOutput)})`,
            );
            return { event, serializedOutput: output, succeeded };
          }
        }
      }
      progress.update("no verifying attestation posted yet");
      await sleepUnlessAborted(options.intervalMs, giveUp.signal);
    }
    throw new Error(`timed out: ${progress.summary()}`);
  } finally {
    clearTimeout(timer);
  }
}

/** What {@link pollAttestation} polls for and how patiently. */
export interface PollAttestationOptions {
  /** The request whose attestation the MPC posts. */
  readonly requestId: RequestIdHex;
  /** The ledger path of the vault map holding the request. */
  readonly requestsPath: readonly number[];
  /** Milliseconds between polls. */
  readonly intervalMs: number;
  /** Milliseconds before the poll gives up. */
  readonly timeoutMs: number;
}

/** What the MPC attested for a request, resolved by verifying its posts. */
export interface RespondOutcome {
  /**
   * The attested event whose signature verified and whose attested width and hash match
   * `serializedOutput`. Its `outputKind` is the MPC's verified verdict and its `requestId` the
   * request a complete circuit consumes.
   */
  readonly event: RespondBidirectionalEvent;
  /**
   * The output bytes the attestation commits to (a circuit argument): the MPC's Borsh
   * serialisation of the transfer's decoded bool, and empty under a failure kind.
   */
  readonly serializedOutput: Uint8Array;
  /** True only when the verified kind is executed and the bool is the one the vault mints on. */
  readonly succeeded: boolean;
}

// Must match the bool `completeDeposit` mints on: false from `usdtAddress`, true from any other token.
function expectedTransferOutput(contractAddress: Uint8Array, usdtAddress: Uint8Array): Uint8Array {
  const token = contractAddress.subarray(1);
  const isUsdt =
    token.length === usdtAddress.length &&
    token.every((byte, index) => byte === usdtAddress[index]);
  return Uint8Array.of(isUsdt ? 0 : 1);
}
