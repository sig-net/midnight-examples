// `startRedeem`: surrender a shielded vault coin of the pinned stataToken wrapper worth
// the shares plus the redeem fee (the contract burns it and mints the fee to the fee
// recipient) under a fresh input index, which takes the vault account's next EVM nonce.
// The send lives in send-redeem.ts and the settle side in complete-redeem.ts.
import { createCallTxOptions, submitCallTx } from "@midnightntwrk/midnight-js/contracts";
import { bytesToHex, hexToBytes } from "@sig-net/midnight";
import {
  feeRecipientEncryptionMapping,
  newInputIndex,
  readVaultLedger,
  VAULT_PRIVATE_STATE_ID,
  vaultTokenFees,
} from "@sig-net/midnight-examples-erc20-vault-contract";
import { vaultCompiledContract } from "@sig-net/midnight-examples-erc20-vault-deploy";

import { logTokenAmount } from "../evm-logging.ts";
import type { VaultContext } from "../vault-context.ts";
import { vaultTokenType } from "../vault-token.ts";

/** Options for {@link startRedeem}. */
export interface StartRedeemOptions {
  /** The stataToken shares to redeem, in the wrapper's base units. */
  readonly shares: bigint;
}

/**
 * Start a redeem with `startRedeem` under a fresh input index and return the
 * index, which `sendRedeem` takes.
 *
 * Surrenders a shielded vault coin of exactly `shares` plus the wrapper's
 * redeem fee read from the ledger, of the vault's pinned stataToken: its colour
 * comes from the compiled `vaultTokenDomainSeparator` circuit plus the
 * runtime's `rawTokenType`, and midnight-js funds its value from the caller's
 * shielded balance when it balances the call. The call carries the fee
 * recipient's encryption key, so the recipient's wallet discovers the fee coin. The entry pins
 * an ownership commitment of this wallet's identity secret, so only this caller
 * can complete the redeem and take its assets or its re-mint. The caller
 * chooses only the shares: the contract pins both tokens, the vault's account
 * signs, so the contract copies the vault's gas settings at start and the start
 * takes the nonce.
 *
 * @param context - The flow context.
 * @param options - The redeem arguments.
 * @returns The input index the redeem is started under.
 * @throws {Error} If the shares are not positive, the vault is uninitialised,
 *   the caller's shielded balance cannot cover `options.shares` plus the fee, or
 *   the circuit rejects the call.
 */
export async function startRedeem(
  context: VaultContext,
  options: StartRedeemOptions,
): Promise<bigint> {
  if (options.shares <= 0n) {
    throw new Error(`shares must be a positive integer, got ${String(options.shares)}.`);
  }
  const before = await readVaultLedger(
    context.providers.publicDataProvider,
    context.vaultContractAddress,
  );
  if (!before.initialised) {
    throw new Error("vault is not initialised, run the initialise flow first");
  }
  const wrapper = `0x${bytesToHex(before.stataToken)}`;
  console.log(`vault contract: ${context.vaultContractAddress}`);
  console.log(`wrapper:        ${wrapper}`);
  console.log(`underlying:     0x${bytesToHex(before.stataUnderlying)}`);
  await logTokenAmount(
    context.evmRpcUrl,
    wrapper,
    context.evmVaultAddress,
    options.shares,
    "start-redeem shares",
  );

  // The surrendered coin: the vault token for the pinned wrapper, of exactly
  // `shares` plus the redeem fee, under a fresh random nonce.
  const redeemFee = vaultTokenFees(before, before.stataToken).redeem;
  console.log(`redeem fee:     ${String(redeemFee)} base units`);
  const coin = {
    nonce: crypto.getRandomValues(new Uint8Array(32)),
    color: hexToBytes(vaultTokenType(wrapper, context.vaultContractAddress)),
    value: options.shares + redeemFee,
  };

  const inIndex = newInputIndex();
  const started = await submitCallTx(context.providers, {
    ...createCallTxOptions(
      vaultCompiledContract,
      "startRedeem",
      context.vaultContractAddress,
      VAULT_PRIVATE_STATE_ID,
      feeRecipientEncryptionMapping(before),
      [inIndex, { shares: options.shares }, coin],
    ),
    privateStateId: VAULT_PRIVATE_STATE_ID,
  });
  console.log(`redeem started in tx ${started.public.txId}`);
  return inIndex;
}
