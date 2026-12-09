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
 * Polls the responder for the MPC's attestation of a request's Tron call. An executed verdict
 * is checked over the output rebuilt from the transaction's final receipt, read from the
 * solidity router the MPC reads.
 *
 * @param context - The flow context
 * @param tron - The Tron context: its node serves the receipt the executed output is rebuilt from
 * @param options - What to poll for and how patiently
 * @returns The verified outcome: `succeeded` when the call executed and returned what
 *   `options.expectedOutput` names, never for a uint256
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
  const expectedOutput = expectedSuccessOutput(
    options.expectedOutput,
    request.txParams.contractAddress,
    usdtAddress,
  );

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
              output.length === expectedOutput?.length &&
              output.every((byte, index) => byte === expectedOutput[index]);
            console.log(
              `Tron execution attested executed at block ${String(event.blockHeight)}, ` +
                `output ${bytesToHex(output)}` +
                (expectedOutput === undefined
                  ? " (a value)"
                  : ` (expected ${bytesToHex(expectedOutput)})`),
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
  /** What the request's call returns when it did what the vault asked. */
  readonly expectedOutput: ExpectedOutput;
  /** Milliseconds between polls. */
  readonly intervalMs: number;
  /** Milliseconds before the poll gives up. */
  readonly timeoutMs: number;
}

/** What a request's executed call returns when it did what the vault asked. */
export enum ExpectedOutput {
  /** A TRC-20 `transfer`'s bool: false from the token at `usdtAddress`, true from any other. */
  TransferResult,
  /** A TRC-20 `approve`'s bool: true. */
  ApproveResult,
  /** An ERC-4626 `deposit`'s shares or `redeem`'s assets: a uint256, which the flow reads. */
  Uint256,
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
   * serialisation of the call's decoded output, and empty under a failure kind.
   */
  readonly serializedOutput: Uint8Array;
  /**
   * True only when the verified kind is executed and the output is the bool the expected
   * output names, so never for a uint256.
   */
  readonly succeeded: boolean;
}

/**
 * The output a complete circuit takes: the attested bytes when the call executed, else
 * `width` zero bytes, which the circuit leaves unread under a failure kind.
 *
 * @param outcome - The attested outcome from {@link pollAttestation}.
 * @param width - The width of the complete circuit's output argument.
 * @returns The bytes to pass as the complete circuit's serialized output.
 */
export function completeOutput(outcome: RespondOutcome, width: number): Uint8Array {
  return outcome.event.outputKind === OutputKind.executed
    ? outcome.serializedOutput
    : new Uint8Array(width);
}

// The attested bytes of a call that did what the vault asked, which for a transfer must match
// the bool `completeDeposit` and `completeWithdraw` settle on: one bool byte for a transfer or
// an approve, none for a uint256.
function expectedSuccessOutput(
  expected: ExpectedOutput,
  contractAddress: Uint8Array,
  usdtAddress: Uint8Array,
): Uint8Array | undefined {
  switch (expected) {
    case ExpectedOutput.TransferResult: {
      const token = contractAddress.subarray(1);
      const isUsdt =
        token.length === usdtAddress.length &&
        token.every((byte, index) => byte === usdtAddress[index]);
      return Uint8Array.of(isUsdt ? 0 : 1);
    }
    case ExpectedOutput.ApproveResult:
      return Uint8Array.of(1);
    case ExpectedOutput.Uint256:
      return undefined;
  }
}
