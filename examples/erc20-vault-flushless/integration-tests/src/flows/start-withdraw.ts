// `startWithdraw` then `sendWithdraw`: surrender a shielded vault coin worth the amount
// (the contract burns it and numbers the withdrawal with the vault account's next EVM
// nonce), then record its SignBidirectionalEvent in the vault's bidirectionalWithdrawMap.
// It asks the MPC to sign an EVM `transfer(destination, amount)` on the ERC20, sent from the
// VAULT's derived address (path "vault"). The settle side lives in complete-withdraw.ts.
import { createCallTxOptions } from "@midnight-ntwrk/midnight-js/contracts";
import { hexToBytes } from "@sig-net/midnight";
import {
  evmAddressBytes,
  newInputIndex,
  VAULT_PRIVATE_STATE_ID,
} from "@sig-net/midnight-examples-erc20-vault-flushless-contract";
import { vaultCompiledContract } from "@sig-net/midnight-examples-erc20-vault-flushless-deploy";

import type { VaultContext } from "../vault-context.ts";
import { vaultTokenType } from "../vault-token.ts";
import type { VaultCall } from "./vault-call.ts";

/** Options for {@link startWithdrawCall}. */
export interface StartWithdrawOptions {
  /** Base units of the context's ERC20 to withdraw: the value of the vault coin surrendered. */
  readonly amount: bigint;
  /** The EVM address the vault transfers the ERC20 to. */
  readonly destEvmAddress: string;
}

/** A withdrawal start, ready to land, and the request index it starts under. */
export interface WithdrawStart {
  /** The `startWithdraw` call. */
  readonly call: VaultCall;
  /** The fresh request index the call starts the withdrawal under. */
  readonly inIndex: bigint;
}

/**
 * Build the `startWithdraw` call of the context's wallet. The circuit takes a coin of the
 * vault token's colour worth the amount, which the wallet covers from its own vault coins
 * when it balances the transaction.
 *
 * @param context - The withdrawer's vault context.
 * @param options - The amount and the EVM destination.
 * @returns The call and its request index.
 * @throws {Error} If the amount is not positive or the destination is not an EVM address.
 */
export function startWithdrawCall(
  context: VaultContext,
  options: StartWithdrawOptions,
): WithdrawStart {
  if (options.amount <= 0n) {
    throw new Error(`amount must be a positive integer; got ${String(options.amount)}.`);
  }
  const inIndex = newInputIndex();
  const coin = {
    nonce: crypto.getRandomValues(new Uint8Array(32)),
    color: hexToBytes(vaultTokenType(context.erc20Address, context.vaultContractAddress)),
    value: options.amount,
  };
  const call: VaultCall = {
    context,
    options: createCallTxOptions(
      vaultCompiledContract,
      "startWithdraw",
      context.vaultContractAddress,
      VAULT_PRIVATE_STATE_ID,
      undefined,
      [
        inIndex,
        {
          erc20Address: evmAddressBytes(context.erc20Address),
          amount: options.amount,
          destEvmAddress: evmAddressBytes(options.destEvmAddress),
        },
        coin,
      ],
    ),
  };
  return { call, inIndex };
}

/**
 * Build the `sendWithdraw` call for the withdrawal started under `inIndex`. Permissionless:
 * any context's wallet can land it.
 *
 * @param context - The context whose wallet submits the call.
 * @param inIndex - The request index the withdrawal was started under.
 * @returns The call.
 */
export function sendWithdrawCall(context: VaultContext, inIndex: bigint): VaultCall {
  return {
    context,
    options: createCallTxOptions(
      vaultCompiledContract,
      "sendWithdraw",
      context.vaultContractAddress,
      VAULT_PRIVATE_STATE_ID,
      undefined,
      [inIndex],
    ),
  };
}
