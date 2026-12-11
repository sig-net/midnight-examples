import { bytesToHex, type RequestIdHex, requestIdHex } from "@sig-net/midnight";
import {
  ApproveSpender,
  readVaultLedger,
  type VaultLedgerState,
  vaultTokenConfig,
} from "@sig-net/midnight-examples-tron-vault-contract";

import type { TronContext } from "../tron-context.ts";
import type { VaultContext } from "../vault-context.ts";
import { flushUntil } from "./vault-queue.ts";
import { startInWindow, type WindowOptions } from "./vault-request.ts";

/**
 * Start the vault's approval of a spender on a token and notify the MPC: call `startApprove`,
 * which returns the request id, flush that request and call `sendApprove` with the id. The
 * start is deployer-gated, so this wallet's identity must be the deployer's, and only it can
 * complete the approval. The window is fresh unless `options.window` names one (see
 * {@link startInWindow}).
 *
 * @param context - The flow context, holding the deployer's identity.
 * @param tron - The Tron context whose node serves the reference block.
 * @param options - The token, the spender and the window options.
 * @returns The request id as 64-char lowercase hex.
 * @throws {Error} If the vault is not initialised or does not allow the token, the share token
 *   is the spender and the token is not the lend pair's underlying, the router is the spender
 *   and none is set, the request stays in flight through every attempt, or a circuit rejects
 *   the call or the caller.
 */
export async function startApprove(
  context: VaultContext,
  tron: TronContext,
  options: StartApproveOptions,
): Promise<RequestIdHex> {
  const state = await readVaultLedger(
    context.providers.publicDataProvider,
    context.vaultContractAddress,
  );
  if (!state.initialised) {
    throw new Error("vault is not initialised: initialise it first");
  }
  vaultTokenConfig(state, options.tokenAddress);
  const spender = approveSpenderAddress(state, options);
  console.log(`vault contract:    ${context.vaultContractAddress}`);
  console.log(`token:             0x${bytesToHex(options.tokenAddress)}`);
  console.log(`spender:           0x${bytesToHex(spender)} (${ApproveSpender[options.spender]})`);
  console.log(`fee limit:         ${String(state.vaultFeeLimits.approve)} sun`);

  const { started } = await startInWindow(tron, options, (window) =>
    context.vault.callTx.startApprove(window, options.tokenAddress, options.spender),
  );
  const requestId = started.private.result;
  console.log(`approve started in tx ${started.public.txId}`);

  await flushUntil(context, (flushed) => flushed.outputRequestBuffer.member(requestId), {
    requestIds: [requestId],
    attestationIds: [],
  });
  const sent = await context.vault.callTx.sendApprove(requestId);
  console.log(`approve sent in tx ${sent.public.txId}`);
  const requestIdText = requestIdHex(requestId);
  console.log(`request id:        ${requestIdText}`);
  return requestIdText;
}

/** What {@link startApprove} approves, and in which window. */
export interface StartApproveOptions extends WindowOptions {
  /** The token the spender may spend from the vault's Tron account, as its 20 EVM-form bytes. */
  readonly tokenAddress: Uint8Array;
  /** Which of the two contract-pinned spenders the approval names. */
  readonly spender: ApproveSpender;
}

// The spender's address, after the checks startApprove makes of it.
function approveSpenderAddress(state: VaultLedgerState, options: StartApproveOptions): Uint8Array {
  switch (options.spender) {
    case ApproveSpender.lendShareToken:
      if (state.lendShareToken.every((byte) => byte === 0)) {
        throw new Error("the vault holds no lend pair: run `yarn set-lend-pair:tron-vault`");
      }
      if (bytesToHex(options.tokenAddress) !== bytesToHex(state.lendUnderlying)) {
        throw new Error(
          `the share token may spend only the underlying 0x${bytesToHex(state.lendUnderlying)}`,
        );
      }
      return state.lendShareToken;
    case ApproveSpender.swapRouter:
      if (state.swapRouter.every((byte) => byte === 0)) {
        throw new Error("the vault holds no swap router: run `yarn set-swap-router:tron-vault`");
      }
      return state.swapRouter;
  }
}
