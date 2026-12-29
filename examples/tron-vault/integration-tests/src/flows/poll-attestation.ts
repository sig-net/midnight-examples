import {
  assembleCalldata,
  bytesToHex,
  type EvmSchemaInput,
  evmTraceOutputFromTronReceipt,
  executedEvmRespondOutput,
  getSolidifiedTronTransactionInfo,
  isEvmContractCall,
  OutputKind,
  type RequestIdHex,
  type RespondBidirectionalEvent,
  respondOutputWidth,
  serializeRespondOutput,
  signBidirectionalEventToUnsignedTronTransaction,
  TronExecutionResult,
  tronReceiptExecutionResult,
} from "@sig-net/midnight";
import { pureCircuits, readVaultLedger } from "@sig-net/midnight-examples-tron-vault-contract";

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
 * @returns The verified outcome, its `succeeded` read by {@link attestedCallSucceeded}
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
            const succeeded = attestedCallSucceeded(
              options.expectedOutput,
              event.outputKind,
              output,
              request.txParams.contractAddress.subarray(1),
              usdtAddress,
            );
            console.log(
              `Tron execution attested executed at block ${String(event.blockHeight)}, ` +
                `output ${bytesToHex(output)}, ${succeeded ? "succeeded" : "did not succeed"}`,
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
  /** A TRC-20 `transfer`'s bool, read as `transferSucceeded` in `tron-vault.compact` reads it. */
  TransferResult,
  /** A TRC-20 `approve`'s bool: true. */
  ApproveResult,
  /** An ERC-4626 `deposit`'s shares or `redeem`'s assets: any uint256. */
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
   * The output bytes the attestation commits to (a circuit argument): the Midnight
   * serialisation of the call's decoded output, version bytes included, and empty under a
   * failure kind.
   */
  readonly serializedOutput: Uint8Array;
  /** Whether the call did what the vault asked, as {@link attestedCallSucceeded} reads it. */
  readonly succeeded: boolean;
}

/**
 * The output a complete circuit takes: the attested bytes when the vault recorded the call
 * executed, else zero bytes at the width `schema` serialises to, which the circuit leaves unread
 * under any other recorded kind.
 *
 * @param outcome - The attested outcome from {@link pollAttestation}.
 * @param recordedKind - The kind the vault recorded for the attestation.
 * @param schema - The output schema of the request the complete circuit settles.
 * @returns The bytes to pass as the complete circuit's serialized output.
 */
export function completeOutput(
  outcome: RespondOutcome,
  recordedKind: OutputKind,
  schema: EvmSchemaInput,
): Uint8Array {
  return recordedKind === OutputKind.executed
    ? outcome.serializedOutput
    : new Uint8Array(respondOutputWidth(schema));
}

/**
 * Whether an attested call did what the vault asked: a transfer as `transferSucceeded` in
 * `tron-vault.compact` reads it, an approve when it executed and returned true, and a uint256
 * when it executed.
 *
 * @param expected - What the request's call returns.
 * @param outputKind - The MPC's verified verdict.
 * @param serializedOutput - The attested output: a serialised bool for a transfer or an approve.
 * @param token - The 20-byte address of the contract the call went to, without the Tron prefix.
 * @param usdtAddress - The vault's `usdtAddress` ledger field.
 * @returns True when the call succeeded.
 */
export function attestedCallSucceeded(
  expected: ExpectedOutput,
  outputKind: OutputKind,
  serializedOutput: Uint8Array,
  token: Uint8Array,
  usdtAddress: Uint8Array,
): boolean {
  const executed = outputKind === OutputKind.executed;
  const returnedTrue = bytesToHex(serializedOutput) === bytesToHex(RETURNED_TRUE);
  switch (expected) {
    case ExpectedOutput.TransferResult: {
      const isUsdt =
        token.length === usdtAddress.length &&
        token.every((byte, index) => byte === usdtAddress[index]);
      return executed && (returnedTrue || isUsdt);
    }
    case ExpectedOutput.ApproveResult:
      return executed && returnedTrue;
    case ExpectedOutput.Uint256:
      return executed;
  }
}

/** The attested output of a transfer or an approve that returned true. */
const RETURNED_TRUE = serializeRespondOutput(pureCircuits.vaultOutputSchema(), { success: true });
