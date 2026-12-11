import { createCallTxOptions, submitCallTx } from "@midnight-ntwrk/midnight-js/contracts";
import { bytesToHex, hexToBytes, type RequestIdHex, requestIdHex } from "@sig-net/midnight";
import {
  feeRecipientEncryptionMapping,
  readVaultLedger,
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
 * Start a redeem and notify the MPC: call `startRedeem`, which burns a vault coin of the lend
 * share token worth the shares plus its redeem fee and returns the request id, flush that
 * request and call `sendRedeem` with the id. Only this wallet's identity can complete the
 * redeem and take its assets or its re-mint. The window is fresh unless `options.window`
 * names one (see {@link startInWindow}).
 *
 * @param context - The flow context, whose wallet holds the share token's vault coins.
 * @param tron - The Tron context whose node serves the reference block.
 * @param options - The shares and window options.
 * @returns The request id as 64-char lowercase hex.
 * @throws {Error} If the shares are not positive, the vault is not initialised or holds no
 *   lend pair, the wallet cannot cover the shares plus the fee, the request stays in flight
 *   through every attempt, or a circuit rejects the call.
 */
export async function startRedeem(
  context: VaultContext,
  tron: TronContext,
  options: StartRedeemOptions,
): Promise<RequestIdHex> {
  if (options.shares <= 0n) {
    throw new Error(`shares must be a positive integer, got ${String(options.shares)}`);
  }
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
  const share = vaultTokenConfig(state, state.lendShareToken);
  const fee = share.fees.redeem;
  console.log(`vault contract:    ${context.vaultContractAddress}`);
  console.log(`underlying:        0x${bytesToHex(state.lendUnderlying)}`);
  console.log(`share token:       0x${bytesToHex(state.lendShareToken)}`);
  console.log(`redeem fee:        ${String(fee)} coin units`);
  console.log(`fee limit:         ${String(state.vaultFeeLimits.redeem)} sun`);

  const coin = {
    nonce: crypto.getRandomValues(new Uint8Array(32)),
    color: hexToBytes(vaultTokenType(share, context.vaultContractAddress)),
    value: options.shares + fee,
  };
  const { started } = await startInWindow(tron, options, (window) =>
    submitCallTx(context.providers, {
      ...createCallTxOptions(
        vaultCompiledContract,
        "startRedeem",
        context.vaultContractAddress,
        VAULT_PRIVATE_STATE_ID,
        feeRecipientEncryptionMapping(state),
        [{ shares: options.shares }, window, coin],
      ),
      privateStateId: VAULT_PRIVATE_STATE_ID,
    }),
  );
  const requestId = started.private.result;
  console.log(`redeem started in tx ${started.public.txId}`);

  await flushUntil(context, (flushed) => flushed.outputRequestBuffer.member(requestId), {
    requestIds: [requestId],
    attestationIds: [],
  });
  const sent = await context.vault.callTx.sendRedeem(requestId);
  console.log(`redeem sent in tx ${sent.public.txId}`);
  const requestIdText = requestIdHex(requestId);
  console.log(`request id:        ${requestIdText}`);
  return requestIdText;
}

/** What {@link startRedeem} redeems, and in which window. */
export interface StartRedeemOptions extends WindowOptions {
  /**
   * The shares to redeem, in the share token's coin units: the redeem burns shares·factor. The
   * vault sets no minimum, so a caller first asks the share token's `previewRedeem` what they
   * redeem to: under one underlying coin unit, the redeem mints a coin worth nothing.
   */
  readonly shares: bigint;
}
