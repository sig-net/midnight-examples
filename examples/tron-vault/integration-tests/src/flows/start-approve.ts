import { bytesToHex, type RequestIdHex, requestIdHex } from "@sig-net/midnight";
import { ApproveSpender, readVaultLedger } from "@sig-net/midnight-examples-tron-vault-contract";

import type { TronContext } from "../tron-context.ts";
import type { VaultContext } from "../vault-context.ts";
import { flushUntil } from "./vault-queue.ts";
import { startInWindow, type WindowOptions } from "./vault-request.ts";

/**
 * Start the vault's approval of its lend share token and notify the MPC: call `startApprove`,
 * which returns the request id, flush that request and call `sendApprove` with the id. The
 * start is deployer-gated, so this wallet's identity must be the deployer's, and only it can
 * complete the approval. The window is fresh unless `options.window` names one (see
 * {@link startInWindow}).
 *
 * @param context - The flow context, holding the deployer's identity.
 * @param tron - The Tron context whose node serves the reference block.
 * @param options - The window options.
 * @returns The request id as 64-char lowercase hex.
 * @throws {Error} If the vault is not initialised or holds no lend pair, the request stays in
 *   flight through every attempt, or a circuit rejects the call or the caller.
 */
export async function startApprove(
  context: VaultContext,
  tron: TronContext,
  options: WindowOptions,
): Promise<RequestIdHex> {
  const state = await readVaultLedger(
    context.providers.publicDataProvider,
    context.vaultContractAddress,
  );
  if (!state.initialised) {
    throw new Error("vault is not initialised: initialise it first");
  }
  if (state.lendShareToken.every((byte) => byte === 0)) {
    throw new Error("the vault holds no lend pair: run `yarn set-lend-pair:tron-vault`");
  }
  console.log(`vault contract:    ${context.vaultContractAddress}`);
  console.log(`underlying:        0x${bytesToHex(state.lendUnderlying)}`);
  console.log(`spender:           0x${bytesToHex(state.lendShareToken)} (the share token)`);
  console.log(`fee limit:         ${String(state.vaultFeeLimits.approve)} sun`);

  const { started } = await startInWindow(tron, options, (window) =>
    context.vault.callTx.startApprove(window, state.lendUnderlying, ApproveSpender.lendShareToken),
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
