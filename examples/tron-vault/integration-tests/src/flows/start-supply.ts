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
 * Start a supply and notify the MPC: call `startSupply`, which burns a vault coin of the lend
 * underlying worth the amount plus its supply fee and returns the request id, flush that
 * request and call `sendSupply` with the id. Only this wallet's identity can complete the
 * supply and take its shares or its re-mint. The window is fresh unless `options.window`
 * names one (see {@link startInWindow}).
 *
 * @param context - The flow context, whose wallet holds the underlying's vault coins.
 * @param tron - The Tron context whose node serves the reference block.
 * @param options - The amount and window options.
 * @returns The request id as 64-char lowercase hex.
 * @throws {Error} If the amount is below the vault's minimum supply, the vault is not
 *   initialised or holds no lend pair, the wallet cannot cover the amount plus the fee, the
 *   request stays in flight through every attempt, or a circuit rejects the call.
 */
export async function startSupply(
  context: VaultContext,
  tron: TronContext,
  options: StartSupplyOptions,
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
  if (options.amount < state.lendMinSupply) {
    throw new Error(
      `amount ${String(options.amount)} is below the vault's minimum supply ` +
        `${String(state.lendMinSupply)} underlying coin units`,
    );
  }
  const underlying = vaultTokenConfig(state, state.lendUnderlying);
  const fee = underlying.fees.supply;
  console.log(`vault contract:    ${context.vaultContractAddress}`);
  console.log(`underlying:        0x${bytesToHex(state.lendUnderlying)}`);
  console.log(`share token:       0x${bytesToHex(state.lendShareToken)}`);
  console.log(`supply fee:        ${String(fee)} coin units`);
  console.log(`fee limit:         ${String(state.vaultFeeLimits.supply)} sun`);

  const coin = {
    nonce: crypto.getRandomValues(new Uint8Array(32)),
    color: hexToBytes(vaultTokenType(underlying, context.vaultContractAddress)),
    value: options.amount + fee,
  };
  const { started } = await startInWindow(tron, options, (window) =>
    submitCallTx(context.providers, {
      ...createCallTxOptions(
        vaultCompiledContract,
        "startSupply",
        context.vaultContractAddress,
        VAULT_PRIVATE_STATE_ID,
        feeRecipientEncryptionMapping(state),
        [{ amount: options.amount }, window, coin],
      ),
      privateStateId: VAULT_PRIVATE_STATE_ID,
    }),
  );
  const requestId = started.private.result;
  console.log(`supply started in tx ${started.public.txId}`);

  await flushUntil(context, (flushed) => flushed.outputRequestBuffer.member(requestId), {
    requestIds: [requestId],
    attestationIds: [],
  });
  const sent = await context.vault.callTx.sendSupply(requestId);
  console.log(`supply sent in tx ${sent.public.txId}`);
  const requestIdText = requestIdHex(requestId);
  console.log(`request id:        ${requestIdText}`);
  return requestIdText;
}

/** What {@link startSupply} supplies, and in which window. */
export interface StartSupplyOptions extends WindowOptions {
  /** Supply amount in the underlying's coin units: the deposit moves amount·factor base units. */
  readonly amount: bigint;
}
