// `startReplaceNonce`: as the deployer, record a replacement of a sent vault-signed
// request's transaction in the vault's bidirectionalReplaceNonceMap. It asks the MPC
// to sign a zero-value self-transfer to the vault's own EVM address, with no
// calldata, sent from the VAULT's derived address (path "vault") at the nonce the
// replaced request's own event holds. The
// request id is recomputed off-chain with the library's TS twin of the request-id
// circuit and asserted against the ledger map index before it is returned. The settle
// side lives in complete-replace-nonce.ts.
import {
  calculateRequestId,
  hexToBytes,
  requestIdBytes,
  type RequestIdHex,
  requestIdHex,
  type SignBidirectionalEvent,
  SIGNET_DEFAULT_KEY_VERSION,
  stripHexPrefix,
  toSignBidirectionalEventIndex,
  TxParamType,
} from "@sig-net/midnight";
import {
  Action,
  readVaultLedger,
  VAULT_PATH_BYTES,
  type VaultLedgerState,
} from "@sig-net/midnight-examples-erc20-vault-contract";

import { logEvmFeeCap } from "../evm-logging.ts";
import { REPLACE_NONCE_MPC_ROUTING } from "../mpc-routing.ts";
import type { VaultContext } from "../vault-context.ts";

/** Options for {@link startReplaceNonce}. */
export interface StartReplaceNonceOptions {
  /** The sent request whose vault account nonce the replacement takes. */
  readonly requestId: RequestIdHex;
  /** The request's action, which names the event map holding it. */
  readonly action: Action;
}

/**
 * Start a nonce replacement with `startReplaceNonce`, which records it and notifies the
 * MPC, and return its request id.
 *
 * The contract's warning on `startReplaceNonce` applies in full: the replacement
 * takes the replaced request's nonce, and that request's own transaction can then
 * never execute. Call this only for a transaction that can never be mined and is in
 * flight nowhere. The circuit is deployer-gated, so the context's identity must be
 * the deployer's. The caller names only the sent request: the contract reads the
 * nonce from that request's own event, fixes the transfer and copies the vault's
 * fee settings at start under a 21000 gas limit. The expected record is
 * reconstructed off-chain from the replaced event and the vault's fee settings, its id
 * computed with the library's `calculateRequestId` TS twin, and checked against the id
 * the circuit returns and the ledger map index after the start.
 *
 * @param context - The flow context, holding the deployer's identity.
 * @param options - The sent request to replace.
 * @returns The request id as 64-char lowercase hex.
 * @throws {Error} If the vault is uninitialised, the request is not sent under the
 *   named action, the context's identity is not the deployer's, or the recomputed
 *   id does not appear on the ledger.
 */
export async function startReplaceNonce(
  context: VaultContext,
  options: StartReplaceNonceOptions,
): Promise<RequestIdHex> {
  console.log(`vault contract:   ${context.vaultContractAddress}`);
  console.log(`vault account:    ${context.evmVaultAddress}`);
  console.log(`replaced request: ${options.requestId} (${Action[options.action]})`);

  const before = await readVaultLedger(
    context.providers.publicDataProvider,
    context.vaultContractAddress,
  );
  if (!before.initialised) {
    throw new Error("vault is not initialised, run the initialise flow first");
  }

  const evmNonce = sentVaultNonce(before, options);
  const gas = {
    gasLimit: REPLACE_NONCE_GAS_LIMIT,
    maxFeePerGas: before.vaultMaxFeePerGas,
    maxPriorityFeePerGas: before.vaultMaxPriorityFeePerGas,
  };
  console.log(`replaced nonce:   ${String(evmNonce)}`);

  // The record the contract will store, reconstructed byte for byte: the event's own
  // sender (the vault contract, kernel.self() in-circuit), the pinned chain, the
  // replaced request's nonce, the gas the start fixes, a zero-value transfer to the
  // vault's own EVM address with no calldata, the vault's own 32-byte derivation path,
  // and the contract-fixed routing under the empty output schema.
  const keyVersion = SIGNET_DEFAULT_KEY_VERSION;
  const expectedRecord: SignBidirectionalEvent = {
    sender: { bytes: hexToBytes(stripHexPrefix(context.vaultContractAddress)) },
    keyVersion,
    path: VAULT_PATH_BYTES,
    ...REPLACE_NONCE_MPC_ROUTING,
    txParamType: TxParamType.evmType2,
    txParams: {
      to: before.vaultEvmAddress,
      chainId: before.evmChainId,
      nonce: evmNonce,
      gasLimit: gas.gasLimit,
      maxFeePerGas: gas.maxFeePerGas,
      maxPriorityFeePerGas: gas.maxPriorityFeePerGas,
      value: 0n,
      accessListEntryCount: 0n,
      accessList: [],
      calldata: {
        is_some: false,
        value: { selector: new Uint8Array(4), noWords: 0n, words: [] },
      },
    },
  };
  const expectedIdHex = requestIdHex(calculateRequestId(expectedRecord));
  logEvmFeeCap(
    expectedIdHex,
    context.evmVaultAddress,
    expectedRecord.txParams.gasLimit,
    expectedRecord.txParams.maxFeePerGas,
    expectedRecord.txParams.maxPriorityFeePerGas,
  );

  const started = await context.vault.callTx.startReplaceNonce(
    requestIdBytes(options.requestId),
    options.action,
  );
  console.log(`replacement started in tx ${started.public.txId}`);
  const returnedIdHex = requestIdHex(started.private.result);
  if (returnedIdHex !== expectedIdHex) {
    throw new Error(
      `startReplaceNonce returned request id ${returnedIdHex}, not the recomputed ${expectedIdHex}`,
    );
  }

  // The bidirectionalReplaceNonceMap index is the request id, a hash of the event's seven
  // execution fields (the transaction enters as a digest of its used entries): finding
  // the recomputed id on the ledger proves both sides agree on those fields, not on the
  // output schema, signatureDest or params.
  const after = await readVaultLedger(
    context.providers.publicDataProvider,
    context.vaultContractAddress,
  );
  const index = toSignBidirectionalEventIndex(after.bidirectionalReplaceNonceMap);
  if (!index.has(expectedIdHex)) {
    throw new Error(
      `recomputed request id ${expectedIdHex} not found in the vault's nonce replacement map ` +
        `(present ids: [${[...index.keys()].join(", ")}])`,
    );
  }
  console.log(`request id:     ${expectedIdHex}`);
  return expectedIdHex;
}

// The gas limit `startReplaceNonce` fixes for a plain transfer.
const REPLACE_NONCE_GAS_LIMIT = 21_000n;

// The nonce the sent request holds in its own event, which the replacement signs at.
function sentVaultNonce(state: VaultLedgerState, options: StartReplaceNonceOptions): bigint {
  const requestId = requestIdBytes(options.requestId);
  const map = (() => {
    switch (options.action) {
      case Action.withdraw:
        return state.bidirectionalWithdrawMap;
      case Action.swap:
        return state.bidirectionalSwapMap;
      case Action.supply:
        return state.bidirectionalSupplyMap;
      case Action.redeem:
        return state.bidirectionalRedeemMap;
      case Action.approve:
        return state.bidirectionalApproveMap;
      case Action.replaceNonce:
        return state.bidirectionalReplaceNonceMap;
      case Action.deposit:
        throw new Error("a deposit signs with the depositor's account and holds no vault nonce");
    }
  })();
  if (!map.member(requestId)) {
    throw new Error(`no ${Action[options.action]} request ${options.requestId} is sent`);
  }
  return map.lookup(requestId).txParams.nonce;
}
