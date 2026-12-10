import { createCallTxOptions, submitCallTx } from "@midnight-ntwrk/midnight-js/contracts";
import { bytesToHex, hexToBytes, type RequestIdHex, requestIdHex } from "@sig-net/midnight";
import {
  feeRecipientEncryptionMapping,
  readVaultLedger,
  type SwapRequest,
  VAULT_PRIVATE_STATE_ID,
  vaultTokenConfig,
} from "@sig-net/midnight-examples-tron-vault-contract";
import { vaultCompiledContract } from "@sig-net/midnight-examples-tron-vault-deploy";

import type { TronContext } from "../tron-context.ts";
import type { VaultContext } from "../vault-context.ts";
import { vaultTokenType } from "../vault-token.ts";
import { flushUntil } from "./vault-queue.ts";
import { startInWindow, type WindowOptions } from "./vault-request.ts";

/**
 * Start a swap and notify the MPC: call `startSwap`, which burns a vault coin of `tokenIn`
 * worth `amountInMaximum` plus its swap fee and returns the request id, flush that request and
 * call `sendSwap` with the id. Only this wallet's identity can complete the swap and take what
 * it mints. The window is fresh unless `options.window` names one (see {@link startInWindow}).
 *
 * @param context - The flow context, whose wallet holds `tokenIn`'s vault coins.
 * @param tron - The Tron context whose node serves the reference block.
 * @param options - The swap request and window options.
 * @returns The request id as 64-char lowercase hex.
 * @throws {Error} If the vault is not initialised, holds no swap router or does not allow
 *   either token, the wallet cannot cover the maximum plus the fee, the request stays in flight
 *   through every attempt, or a circuit rejects the call.
 */
export async function startSwap(
  context: VaultContext,
  tron: TronContext,
  options: StartSwapOptions,
): Promise<RequestIdHex> {
  const state = await readVaultLedger(
    context.providers.publicDataProvider,
    context.vaultContractAddress,
  );
  if (!state.initialised) {
    throw new Error("vault is not initialised: initialise it first");
  }
  if (state.swapRouter.every((byte) => byte === 0)) {
    throw new Error("the vault holds no swap router: run `yarn set-swap-router:tron-vault`");
  }
  const { request } = options;
  const tokenIn = vaultTokenConfig(state, request.tokenIn);
  vaultTokenConfig(state, request.tokenOut);
  const fee = tokenIn.fees.swap;
  console.log(`vault contract:    ${context.vaultContractAddress}`);
  console.log(`router:            0x${bytesToHex(state.swapRouter)}`);
  console.log(`token in:          0x${bytesToHex(request.tokenIn)}`);
  console.log(`token out:         0x${bytesToHex(request.tokenOut)}`);
  console.log(`pool fee:          ${String(request.poolFee)}`);
  console.log(`amount out:        ${String(request.amountOut)} coin units`);
  console.log(`amount in maximum: ${String(request.amountInMaximum)} coin units`);
  console.log(`swap fee:          ${String(fee)} coin units`);
  console.log(`fee limit:         ${String(state.vaultFeeLimits.swap)} sun`);

  const coin = {
    nonce: crypto.getRandomValues(new Uint8Array(32)),
    color: hexToBytes(vaultTokenType(tokenIn, context.vaultContractAddress)),
    value: request.amountInMaximum + fee,
  };
  const { started } = await startInWindow(tron, options, (window) =>
    submitCallTx(context.providers, {
      ...createCallTxOptions(
        vaultCompiledContract,
        "startSwap",
        context.vaultContractAddress,
        VAULT_PRIVATE_STATE_ID,
        feeRecipientEncryptionMapping(state),
        [request, window, coin],
      ),
      privateStateId: VAULT_PRIVATE_STATE_ID,
    }),
  );
  const requestId = started.private.result;
  console.log(`swap started in tx ${started.public.txId}`);

  await flushUntil(context, (flushed) => flushed.outputRequestBuffer.member(requestId), {
    requestIds: [requestId],
    attestationIds: [],
  });
  const sent = await context.vault.callTx.sendSwap(requestId);
  console.log(`swap sent in tx ${sent.public.txId}`);
  const requestIdText = requestIdHex(requestId);
  console.log(`request id:        ${requestIdText}`);
  return requestIdText;
}

/** What {@link startSwap} swaps, and in which window. */
export interface StartSwapOptions extends WindowOptions {
  /** The swap, its amounts in coin units: the calldata carries units·factor base units. */
  readonly request: SwapRequest;
}
