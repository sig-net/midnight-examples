// `startDeposit` then `sendDeposit`: queue a deposit, flush it, and record its
// SignBidirectionalEvent in the vault's Deposit_requests. It asks the MPC to sign an EVM `transfer(vault, amount)` on the ERC20, sent from the user's
// derived address. The request id is recomputed off-chain with the library's TS twin of the
// request-id circuit and asserted against the ledger map index before it is returned. The
// settle side lives in complete-deposit.ts.
import {
  calculateRequestId,
  evmAddressAbiWord,
  hexToBytes,
  newInputIndex,
  numericAbiWord,
  queuedRequestIndex,
  type RequestIdHex,
  requestIdHex,
  type SignBidirectionalEvent,
  SIGNET_DEFAULT_KEY_VERSION,
  stripHexPrefix,
  toSignBidirectionalEventIndex,
  TxParamType,
} from "@sig-net/midnight";
import {
  evmAddressBytes,
  pureCircuits,
  readVaultLedger,
} from "@sig-net/midnight-examples-erc20-vault-contract";
import { getErc20Balance } from "@sig-net/midnight-examples-test-harness";

import { fundingSummary, logEvmFeeCap, logTokenAmount } from "../evm-logging.ts";
import {
  ERC20_TRANSFER_GAS_LIMIT,
  ERC20_TRANSFER_MAX_FEE_PER_GAS,
  ERC20_TRANSFER_MAX_PRIORITY_FEE_PER_GAS,
  ERC20_TRANSFER_SELECTOR,
} from "../evm-transfer.ts";
import { TRANSFER_RESULT_MPC_ROUTING } from "../mpc-routing.ts";
import type { VaultContext } from "../vault-context.ts";
import { flushUntil } from "./vault-queue.ts";

/** Options for {@link startDeposit}. */
export interface StartDepositOptions {
  /** Deposit amount in ERC20 base units. */
  readonly amount: bigint;
  /** Nonce of the user's derived EVM account (the sweep tx sender). */
  readonly evmNonce: bigint;
  /**
   * The ERC20 to deposit; defaults to the suite's `ERC20_ADDRESS`. The vault mints a distinct
   * colour per token (`vaultTokenType(erc20Address, …)`), so the Aave leg deposits its own
   * underlying (Aave USDC) while the swap/withdraw legs keep the default.
   */
  readonly erc20Address?: string;
}

/**
 * Queue a deposit with `startDeposit` under a fresh input index, flush it into
 * the output buffer, send it with `sendDeposit`, and return the resulting
 * request id.
 *
 * The circuits take only what the caller genuinely chooses, all at start: their
 * derived account's nonce, the gas envelope (this flow uses the shared
 * `ERC20_TRANSFER_*` defaults, and the caller's account pays) and the deposit
 * itself. Everything else (chain, calldata, routing,
 * and even the derivation path, which is the caller's identity commitment
 * recomputed in-circuit) is contract-composed from the initialise-pinned
 * config. The expected event record is reconstructed off-chain (chain fields
 * read from the ledger, routing from the {@link TRANSFER_RESULT_MPC_ROUTING} mirror),
 * its id computed with the library's `calculateRequestId` TS twin, and
 * asserted present as a ledger map index after the call.
 *
 * @param context - The flow context.
 * @param options - The deposit arguments.
 * @returns The request id as 64-char lowercase hex.
 * @throws {Error} If an option is invalid, the user's derived account holds less
 *   than `amount` of the ERC20, the vault is uninitialised, or the recomputed id
 *   does not appear on the ledger.
 */
export async function startDeposit(
  context: VaultContext,
  options: StartDepositOptions,
): Promise<RequestIdHex> {
  if (options.amount <= 0n) {
    throw new Error(`amount must be a positive integer; got ${String(options.amount)}.`);
  }
  if (options.evmNonce < 0n) {
    throw new Error(`evmNonce must be non-negative; got ${String(options.evmNonce)}.`);
  }
  const erc20Address = options.erc20Address ?? context.erc20Address;
  const erc20 = evmAddressBytes(erc20Address);
  console.log(`vault contract:    ${context.vaultContractAddress}`);
  console.log(`erc20:             ${erc20Address}`);

  console.log(`caller commitment: ${context.identity.commitmentHex}`);

  await logTokenAmount(
    context.evmRpcUrl,
    erc20Address,
    context.evmUserAddress,
    options.amount,
    "start-deposit amount",
  );
  // The sweep the MPC signs moves `amount` out of the user's derived account, so a request
  // that account cannot pay is refused here: once recorded, its sweep reverts only after a
  // Midnight proof is paid and an EVM nonce burned, and the request then settles as failed.
  const { balance, decimals } = await getErc20Balance(
    context.evmRpcUrl,
    erc20Address,
    context.evmUserAddress,
  );
  const funding = fundingSummary(balance, options.amount, decimals, erc20Address);
  console.log(`${context.evmUserAddress}: ${funding}`);
  if (balance < options.amount) {
    throw new Error(
      `${context.evmUserAddress} cannot pay this deposit's sweep (${funding}): fund it on EVM and rerun`,
    );
  }
  // Pre-call ledger read: the sealed vault EVM address the calldata pays to, and the
  // pinned chain id.
  const before = await readVaultLedger(
    context.providers.publicDataProvider,
    context.vaultContractAddress,
  );
  if (!before.initialised) {
    throw new Error("vault is not initialised, run the initialise flow first");
  }
  const vaultEvmAddress = before.vaultEvmAddress;

  const gasLimit = ERC20_TRANSFER_GAS_LIMIT;
  const maxFeePerGas = ERC20_TRANSFER_MAX_FEE_PER_GAS;
  const maxPriorityFeePerGas = ERC20_TRANSFER_MAX_PRIORITY_FEE_PER_GAS;
  const keyVersion = SIGNET_DEFAULT_KEY_VERSION;

  // The record the contract will store, reconstructed byte for byte: the
  // event's own sender (the vault contract, kernel.self() in-circuit), the
  // contract-composed envelope on the initialise-pinned chain, the
  // contract-built `transfer(vaultEvmAddress, amount)` calldata (the raw
  // selector, the ABI-ready big-endian address and amount words, as broadcast), the
  // caller's identity commitment as the 32-byte derivation path, and the
  // contract-fixed routing.
  const expectedRecord: SignBidirectionalEvent = {
    sender: { bytes: hexToBytes(stripHexPrefix(context.vaultContractAddress)) },
    keyVersion,
    path: context.identity.commitment,
    ...TRANSFER_RESULT_MPC_ROUTING,
    txParamType: TxParamType.evmType2,
    txParams: {
      to: erc20,
      chainId: before.evmChainId,
      nonce: options.evmNonce,
      gasLimit,
      maxFeePerGas,
      maxPriorityFeePerGas,
      value: 0n,
      accessListEntryCount: 0n,
      accessList: [],
      calldata: {
        is_some: true,
        value: {
          selector: ERC20_TRANSFER_SELECTOR,
          noWords: 2n,
          words: [evmAddressAbiWord(vaultEvmAddress), numericAbiWord(options.amount)],
        },
      },
    },
  };
  const expectedIdHex = requestIdHex(calculateRequestId(expectedRecord));
  logEvmFeeCap(
    expectedIdHex,
    context.evmUserAddress,
    expectedRecord.txParams.gasLimit,
    expectedRecord.txParams.maxFeePerGas,
    expectedRecord.txParams.maxPriorityFeePerGas,
  );

  const inIndex = newInputIndex();
  const queued = await context.vault.callTx.startDeposit(
    inIndex,
    options.evmNonce,
    { gasLimit, maxFeePerGas, maxPriorityFeePerGas },
    { erc20Address: erc20, amount: options.amount },
  );
  console.log(`deposit queued in tx ${queued.public.txId}`);
  const outIndex = queuedRequestIndex(
    await readVaultLedger(context.providers.publicDataProvider, context.vaultContractAddress),
    inIndex,
    pureCircuits,
  );
  // Only the flush removes an entry from the input buffer. An identical open request
  // holds outIndex already, so outputRequestBuffer membership would not show this one moved.
  await flushUntil(context, (state) => !state.inputRequestBuffer.member(inIndex), {
    inIndexes: [inIndex],
    requestIds: [],
  });
  const result = await context.vault.callTx.sendDeposit(outIndex);
  console.log(`deposit sent in tx ${result.public.txId}`);

  // The Deposit_requests index is the request id, a hash of the event's seven
  // execution fields (the transaction enters as a digest of its used entries): finding
  // the recomputed id on the ledger proves both sides agree on those fields, not on the
  // output schema, signatureDest or params.
  const after = await readVaultLedger(
    context.providers.publicDataProvider,
    context.vaultContractAddress,
  );
  const index = toSignBidirectionalEventIndex(after.Deposit_requests);
  if (!index.has(expectedIdHex)) {
    throw new Error(
      `recomputed request id ${expectedIdHex} not found in the vault's deposit map ` +
        `(present ids: [${[...index.keys()].join(", ")}], was another request submitted concurrently?)`,
    );
  }
  console.log(`request id:        ${expectedIdHex}`);
  return expectedIdHex;
}
