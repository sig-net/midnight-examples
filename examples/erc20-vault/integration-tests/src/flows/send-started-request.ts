import {
  calculateRequestId,
  hexToBytes,
  type RequestIdHex,
  requestIdHex,
  type SignBidirectionalEvent,
  SIGNET_DEFAULT_KEY_VERSION,
  stripHexPrefix,
  toSignBidirectionalEventIndex,
  TxParamType,
} from "@sig-net/midnight";
import {
  type GasParams,
  readVaultLedger,
  VAULT_PATH_BYTES,
  type VaultLedgerState,
} from "@sig-net/midnight-examples-erc20-vault-contract";

import { logEvmFeeCap } from "../evm-logging.ts";
import type { VaultMpcRouting } from "../mpc-routing.ts";
import { readWithinIndexerLag } from "../read-within-indexer-lag.ts";
import type { VaultContext } from "../vault-context.ts";

/**
 * Send the request started under `inIndex` and return its request id once the id recomputed
 * off chain is an index of the action's event map. The send circuits are permissionless, so
 * when another wallet has sent the request already this one finds it and returns its id
 * without a call, and a call the circuit rejects because another send landed first carries on
 * in the same way once the indexer shows that send. The caller must keep `inIndex` between the
 * start and the send: it is the only handle on the request until the send gives it an id.
 *
 * The recomputed record carries what the send circuit fixes besides the action's own
 * transaction: the vault contract as sender (`kernel.self()` in-circuit), the vault's own
 * 32-byte derivation path, the pinned chain, and the nonce `vaultNonces` holds for the index.
 * The event map's index is the request id, a hash of the event's seven execution fields, so
 * finding it proves both sides agree on those fields, not on the output schema,
 * signatureDest or params.
 *
 * @param context - The flow context. The send is permissionless, so any wallet may call it.
 * @param inIndex - The input index the request was started under.
 * @param send - The action's side of the send.
 * @returns The request id as 64-char lowercase hex.
 * @throws {Error} If the vault holds no request under `inIndex`, the circuit rejects the call
 *   and the request is still started after the indexer's lag, or the recomputed id does not
 *   appear on the ledger.
 */
export async function sendStartedRequest(
  context: VaultContext,
  inIndex: bigint,
  send: StartedRequestSend,
): Promise<RequestIdHex> {
  const before = await readVaultLedger(
    context.providers.publicDataProvider,
    context.vaultContractAddress,
  );
  if (!before.vaultNonces.member(inIndex)) {
    throw new Error(`the vault holds no request under input index ${String(inIndex)}`);
  }
  const evmNonce = before.vaultNonces.lookup(inIndex);
  console.log(`vault EVM nonce: ${String(evmNonce)}`);

  const { to, gas, calldata } = send.transaction(before);
  const expectedRecord: SignBidirectionalEvent = {
    sender: { bytes: hexToBytes(stripHexPrefix(context.vaultContractAddress)) },
    keyVersion: SIGNET_DEFAULT_KEY_VERSION,
    path: VAULT_PATH_BYTES,
    ...send.routing,
    txParamType: TxParamType.evmType2,
    txParams: {
      to,
      chainId: before.evmChainId,
      nonce: evmNonce,
      gasLimit: gas.gasLimit,
      maxFeePerGas: gas.maxFeePerGas,
      maxPriorityFeePerGas: gas.maxPriorityFeePerGas,
      value: 0n,
      accessListEntryCount: 0n,
      accessList: [],
      calldata: { is_some: true, value: calldata },
    },
  };
  const expectedIdHex = requestIdHex(calculateRequestId(expectedRecord));
  logEvmFeeCap(
    expectedIdHex,
    context.evmVaultAddress,
    gas.gasLimit,
    gas.maxFeePerGas,
    gas.maxPriorityFeePerGas,
  );

  let after = before;
  if (before.startedRequests.member(inIndex)) {
    let rejection: { readonly error: unknown } | undefined;
    try {
      const sent = await send.call(inIndex);
      console.log(`${send.action} sent in tx ${sent.public.txId}`);
    } catch (error) {
      rejection = { error };
    }
    if (rejection === undefined) {
      after = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
    } else {
      const sentByAnother = await readWithinIndexerLag(async () => {
        const state = await readVaultLedger(
          context.providers.publicDataProvider,
          context.vaultContractAddress,
        );
        return state.startedRequests.member(inIndex) ? undefined : state;
      });
      if (sentByAnother === undefined) {
        throw rejection.error;
      }
      after = sentByAnother;
      console.log(
        `another wallet sent the ${send.action} under input index ${String(inIndex)} first`,
      );
    }
  } else {
    console.log(`${send.action} under input index ${String(inIndex)} was sent by another wallet`);
  }
  const index = toSignBidirectionalEventIndex(send.eventMap(after));
  if (!index.has(expectedIdHex)) {
    throw new Error(
      `recomputed request id ${expectedIdHex} not found in the vault's ${send.action} map ` +
        `(present ids: [${[...index.keys()].join(", ")}])`,
    );
  }
  console.log(`request id:     ${expectedIdHex}`);
  return expectedIdHex;
}

/** The action's side of {@link sendStartedRequest}. */
export interface StartedRequestSend {
  /** The action's name in log lines and errors. */
  readonly action: string;
  /** The contract-fixed routing the action's event carries. */
  readonly routing: VaultMpcRouting;
  /**
   * The EVM transaction the send circuit builds, read from the action's args map: its
   * target, the gas the start fixed and the calldata.
   */
  readonly transaction: (state: VaultLedgerState) => StartedTransaction;
  /** Calls the action's send circuit. */
  readonly call: (inIndex: bigint) => Promise<{ readonly public: { readonly txId: string } }>;
  /** The action's event map, keyed by request id. */
  readonly eventMap: (
    state: VaultLedgerState,
  ) => Parameters<typeof toSignBidirectionalEventIndex>[0];
}

/** What {@link StartedRequestSend.transaction} returns. */
export interface StartedTransaction {
  /** The contract the transaction calls. */
  readonly to: Uint8Array;
  /** The gas envelope the start fixed. */
  readonly gas: GasParams;
  /** The calldata the send circuit builds: the raw selector and the ABI-ready words. */
  readonly calldata: SignBidirectionalEvent["txParams"]["calldata"]["value"];
}
