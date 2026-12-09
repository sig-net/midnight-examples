import { createCallTxOptions, submitCallTx } from "@midnight-ntwrk/midnight-js/contracts";
import { hexToBytes, type RequestIdHex, requestIdHex } from "@sig-net/midnight";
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
 * Start a withdrawal and notify the MPC: call `startWithdraw`, which burns a vault coin worth
 * the amount plus the withdraw fee and returns the request id, flush that request and call
 * `sendWithdraw` with the id. The vault's own Tron account signs the transfer, and the window
 * is fresh unless `options.window` names one (see {@link startInWindow}).
 *
 * @param context - The flow context, whose wallet holds the vault coins.
 * @param tron - The Tron context whose node serves the reference block.
 * @param options - The token, amount, destination and window options.
 * @returns The request id as 64-char lowercase hex.
 * @throws {Error} If an option is invalid, the vault is not initialised or does not list the
 *   token, the wallet cannot cover the amount plus the fee, the request stays in flight
 *   through every attempt, or a circuit rejects the call.
 */
export async function startWithdraw(
  context: VaultContext,
  tron: TronContext,
  options: StartWithdrawOptions,
): Promise<RequestIdHex> {
  if (options.amount <= 0n) {
    throw new Error(`amount must be a positive integer, got ${String(options.amount)}`);
  }
  if (options.destTronAddress.length !== 21 || options.destTronAddress[0] !== 0x41) {
    throw new Error("destTronAddress must be 21 bytes with the 0x41 prefix");
  }
  const state = await readVaultLedger(
    context.providers.publicDataProvider,
    context.vaultContractAddress,
  );
  if (!state.initialised) {
    throw new Error("vault is not initialised: initialise it first");
  }
  const config = vaultTokenConfig(state, options.tokenAddress);
  const fee = config.fees.withdraw;
  console.log(`vault contract:    ${context.vaultContractAddress}`);
  console.log(`withdraw fee:      ${String(fee)} coin units`);
  console.log(`fee limit:         ${String(state.vaultFeeLimits.withdraw)} sun`);

  const coin = {
    nonce: crypto.getRandomValues(new Uint8Array(32)),
    color: hexToBytes(vaultTokenType(config, context.vaultContractAddress)),
    value: options.amount + fee,
  };
  const { started } = await startInWindow(tron, options, (window) =>
    submitCallTx(context.providers, {
      ...createCallTxOptions(
        vaultCompiledContract,
        "startWithdraw",
        context.vaultContractAddress,
        VAULT_PRIVATE_STATE_ID,
        feeRecipientEncryptionMapping(state),
        [
          {
            tokenAddress: options.tokenAddress,
            amount: options.amount,
            destAddress: options.destTronAddress.subarray(1),
          },
          window,
          coin,
        ],
      ),
      privateStateId: VAULT_PRIVATE_STATE_ID,
    }),
  );
  const requestId = started.private.result;
  console.log(`withdraw started in tx ${started.public.txId}`);

  await flushUntil(context, (flushed) => flushed.outputRequestBuffer.member(requestId), {
    requestIds: [requestId],
    attestationIds: [],
  });
  const sent = await context.vault.callTx.sendWithdraw(requestId);
  console.log(`withdraw sent in tx ${sent.public.txId}`);
  const requestIdText = requestIdHex(requestId);
  console.log(`request id:        ${requestIdText}`);
  return requestIdText;
}

/** What {@link startWithdraw} withdraws, and in which window. */
export interface StartWithdrawOptions extends WindowOptions {
  /** The TRC-20 to withdraw, as its 20 EVM-form bytes: the vault must list it. */
  readonly tokenAddress: Uint8Array;
  /** Withdraw amount in the TRC-20's coin units: the transfer moves amount·factor base units. */
  readonly amount: bigint;
  /** The recipient's 21-byte, 0x41-prefixed Tron address. */
  readonly destTronAddress: Uint8Array;
}
