// `startTronSwap` then `sendTronSwap`: surrender a shielded vault coin of the sold TRC-20
// worth the maximum input plus its swap fee (the contract burns it and mints the fee to
// the fee recipient), flush the queued swap, and record its SignBidirectionalEvent in the
// vault's bidirectionalTronSwapMap. It asks the MPC to sign a SunSwap V3
// `exactOutputSingle` on the pinned router from the VAULT's derived Tron account (path
// "vault") under the vault's swap fee limit. The settle side lives in
// complete-tron-swap.ts.
import { createCallTxOptions, submitCallTx } from "@midnight-ntwrk/midnight-js/contracts";
import {
  calculateRequestId,
  evmAddressAbiWord,
  hexToBytes,
  numericAbiWord,
  type RequestIdHex,
  requestIdHex,
  toSignBidirectionalEventIndex,
  tronAddressFromEvm,
} from "@sig-net/midnight";
import {
  feeRecipientEncryptionMapping,
  newInputIndex,
  pureCircuits,
  queuedRequestIndex,
  readVaultLedger,
  VAULT_PRIVATE_STATE_ID,
  vaultTronTokenConfig,
} from "@sig-net/midnight-examples-erc20-vault-contract";
import { vaultCompiledContract } from "@sig-net/midnight-examples-erc20-vault-deploy";

import { TRON_SWAP_MPC_ROUTING } from "../mpc-routing.ts";
import type { TronContext } from "../tron-context.ts";
import type { VaultContext } from "../vault-context.ts";
import { vaultTronTokenType } from "../vault-token.ts";
import {
  type QueuedTronRequest,
  startInTronWindow,
  tronVaultRequestRecord,
  type TronWindowOptions,
} from "./tron-vault-request.ts";
import { flushUntil } from "./vault-queue.ts";

/** The SunSwap V3 `exactOutputSingle` selector. */
export const SUNSWAP_EXACT_OUTPUT_SINGLE_SELECTOR = Uint8Array.of(0xdb, 0x3e, 0x21, 0x98);

/** Tron's int64 maximum, used as the swap deadline (no deadline). */
const TRON_INT64_MAX = 2n ** 63n - 1n;

/** Options for {@link queueTronSwap}. */
export interface StartTronSwapOptions extends TronWindowOptions {
  /** The sold TRC-20, whose coin the swap surrenders. */
  readonly tokenAddressIn: Uint8Array;
  /** The bought TRC-20, `amountOut` of which the swap mints. */
  readonly tokenAddressOut: Uint8Array;
  /** The SunSwap pool fee tier of the swapped pair. */
  readonly fee: bigint;
  /** The exact bought amount the swap mints, in the bought token's coin units. */
  readonly amountOut: bigint;
  /**
   * The most sold token the swap spends, in the sold token's coin units; the unspent
   * input returns as change.
   */
  readonly amountInMaximum: bigint;
}

/**
 * Queue a Tron swap with `startTronSwap` under a fresh input index and flush it. The entry
 * pins an ownership commitment of this wallet's identity secret, so only this caller can
 * complete the swap and take its bought amount and change or its re-mint. The window is
 * fresh unless `options.window` names one, and a fresh window whose request is already in
 * flight retries a millisecond later (see {@link startInTronWindow}).
 *
 * @param context - The flow context
 * @param tron - The Tron context
 * @param options - The swap arguments and window options
 * @returns The request id the send records, the flushed entry's index and the window
 * @throws {Error} If the vault is uninitialised, pins no SunSwap router or does not allow
 *   the sold TRC-20, or the request stays in flight through every attempt
 */
export async function queueTronSwap(
  context: VaultContext,
  tron: TronContext,
  options: StartTronSwapOptions,
): Promise<QueuedTronRequest> {
  const state = await readVaultLedger(
    context.providers.publicDataProvider,
    context.vaultContractAddress,
  );
  if (!state.initialised) {
    throw new Error("vault is not initialised, run the initialise flow first");
  }
  if (state.sunswapRouter.every((byte) => byte === 0)) {
    throw new Error("the vault pins no SunSwap router");
  }
  const tokenIn = vaultTronTokenConfig(state, options.tokenAddressIn);
  const fee = tokenIn.fees.swap;
  const feeLimit = state.vaultTronFeeLimits.swap;
  console.log(`vault contract:    ${context.vaultContractAddress}`);
  console.log(`Tron owner:        ${tron.tronVaultAddress.base58}`);
  console.log(`swap fee:          ${String(fee)} coin units`);
  console.log(`Tron fee limit:    ${String(feeLimit)} sun`);

  const coin = {
    nonce: crypto.getRandomValues(new Uint8Array(32)),
    color: hexToBytes(vaultTronTokenType(tokenIn, context.vaultContractAddress)),
    value: options.amountInMaximum + fee,
  };
  const inIndex = newInputIndex();
  const { started, window } = await startInTronWindow(tron, options, (startWindow) =>
    submitCallTx(context.providers, {
      ...createCallTxOptions(
        vaultCompiledContract,
        "startTronSwap",
        context.vaultContractAddress,
        VAULT_PRIVATE_STATE_ID,
        feeRecipientEncryptionMapping(state),
        [
          inIndex,
          startWindow,
          {
            tokenAddressIn: options.tokenAddressIn,
            tokenAddressOut: options.tokenAddressOut,
            fee: options.fee,
            amountOut: options.amountOut,
            amountInMaximum: options.amountInMaximum,
          },
          coin,
        ],
      ),
      privateStateId: VAULT_PRIVATE_STATE_ID,
    }),
  );
  console.log(`Tron swap queued in tx ${started.public.txId}`);
  const queuedState = await readVaultLedger(
    context.providers.publicDataProvider,
    context.vaultContractAddress,
  );
  const outIndex = queuedRequestIndex(queuedState, inIndex);
  const stored = queuedState.tronSwapArgsMap.lookup(inIndex);
  const tokenOut = vaultTronTokenConfig(queuedState, options.tokenAddressOut);
  // The record `sendTronSwap` stores: `exactOutputSingle` on the pinned router under the
  // window and fee limit the start stored, both read back from its args. The amounts are
  // the request's coin units scaled to base units by each token's factor, as the circuit
  // does.
  const requestId = requestIdHex(
    calculateRequestId(
      tronVaultRequestRecord(context, TRON_SWAP_MPC_ROUTING, {
        ...stored.tx,
        contractAddress: tronAddressFromEvm(state.sunswapRouter),
        callValue: 0n,
        calldata: {
          is_some: true,
          value: {
            selector: SUNSWAP_EXACT_OUTPUT_SINGLE_SELECTOR,
            noWords: 8n,
            words: [
              evmAddressAbiWord(options.tokenAddressIn),
              evmAddressAbiWord(options.tokenAddressOut),
              numericAbiWord(options.fee),
              evmAddressAbiWord(state.vaultEvmAddress),
              numericAbiWord(TRON_INT64_MAX),
              numericAbiWord(pureCircuits.tronBaseOfUnits(options.amountOut, tokenOut.factor)),
              numericAbiWord(pureCircuits.tronBaseOfUnits(options.amountInMaximum, tokenIn.factor)),
              numericAbiWord(0n),
            ],
          },
        },
      }),
    ),
  );

  await flushUntil(context, (flushed) => !flushed.inputRequestBuffer.member(inIndex), {
    inIndexes: [inIndex],
    requestIds: [],
  });
  return { requestId, outIndex, window };
}

/**
 * Send a flushed Tron swap with `sendTronSwap`, which anyone may call, and check the vault
 * recorded the request id the start computed.
 *
 * @param context - The flow context
 * @param queued - The flushed swap from {@link queueTronSwap}
 * @returns The request id as 64-char lowercase hex
 * @throws {Error} If the vault refuses the send (for example a second send of the request)
 *   or the expected id is not on the ledger after it
 */
export async function sendTronSwap(
  context: VaultContext,
  queued: QueuedTronRequest,
): Promise<RequestIdHex> {
  const result = await context.vault.callTx.sendTronSwap(queued.outIndex);
  console.log(`Tron swap sent in tx ${result.public.txId}`);
  const after = await readVaultLedger(
    context.providers.publicDataProvider,
    context.vaultContractAddress,
  );
  const index = toSignBidirectionalEventIndex(after.bidirectionalTronSwapMap);
  if (!index.has(queued.requestId)) {
    throw new Error(
      `recomputed request id ${queued.requestId} not found in the vault's Tron swap map ` +
        `(present ids: [${[...index.keys()].join(", ")}])`,
    );
  }
  console.log(`request id:        ${queued.requestId}`);
  return queued.requestId;
}

/**
 * {@link queueTronSwap} then {@link sendTronSwap}.
 *
 * @param context - The flow context
 * @param tron - The Tron context
 * @param options - The swap arguments and window options
 * @returns The request id as 64-char lowercase hex
 * @throws {Error} Whatever either step throws
 */
export async function startTronSwap(
  context: VaultContext,
  tron: TronContext,
  options: StartTronSwapOptions,
): Promise<RequestIdHex> {
  return sendTronSwap(context, await queueTronSwap(context, tron, options));
}
