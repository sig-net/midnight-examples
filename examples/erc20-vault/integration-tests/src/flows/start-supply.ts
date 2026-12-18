// `startSupply`: surrender a shielded vault coin of the pinned stataUnderlying worth the
// amount plus the supply fee (the contract burns it and mints the fee to the fee
// recipient) under a fresh input index, which takes the vault account's next EVM nonce.
// The send lives in send-supply.ts and the settle side in complete-supply.ts.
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

/** Options for {@link startSupply}. */
export interface StartSupplyOptions {
  /** Supply amount in the stataUnderlying's base units. */
  readonly amount: bigint;
}

/**
 * Start a supply with `startSupply` under a fresh input index and return the
 * index, which `sendSupply` takes.
 *
 * Surrenders a shielded vault coin of exactly `amount` plus the underlying's
 * supply fee read from the ledger, of the vault's pinned stataUnderlying: its
 * colour comes from the compiled `vaultTokenDomainSeparator` circuit plus the
 * runtime's `rawTokenType`, and midnight-js funds its value from the caller's
 * shielded balance when it balances the call. The call carries the fee
 * recipient's encryption key, so the recipient's wallet discovers the fee coin. The entry pins an ownership commitment of this wallet's
 * identity secret, so only this caller can complete the supply and take its
 * shares or its re-mint. The caller chooses only the amount: the contract pins
 * both tokens, the vault's account signs, so the contract copies the vault's
 * gas settings at start and the start takes the nonce.
 *
 * @param context - The flow context.
 * @param options - The supply arguments.
 * @returns The input index the supply is started under.
 * @throws {Error} If the amount is not positive, the vault is uninitialised,
 *   the caller's shielded balance cannot cover `options.amount` plus the fee, or
 *   the circuit rejects the call.
 */
export async function startSupply(
  context: VaultContext,
  options: StartSupplyOptions,
): Promise<bigint> {
  if (options.amount <= 0n) {
    throw new Error(`amount must be a positive integer, got ${String(options.amount)}.`);
  }
  const before = await readVaultLedger(
    context.providers.publicDataProvider,
    context.vaultContractAddress,
  );
  if (!before.initialised) {
    throw new Error("vault is not initialised, run the initialise flow first");
  }
  const underlying = `0x${bytesToHex(before.stataUnderlying)}`;
  console.log(`vault contract: ${context.vaultContractAddress}`);
  console.log(`underlying:     ${underlying}`);
  console.log(`wrapper:        0x${bytesToHex(before.stataToken)}`);
  await logTokenAmount(
    context.evmRpcUrl,
    underlying,
    context.evmVaultAddress,
    options.amount,
    "start-supply amount",
  );

  // The surrendered coin: the vault token for the pinned underlying, of exactly
  // `amount` plus the supply fee, under a fresh random nonce.
  const supplyFee = vaultTokenFees(before, before.stataUnderlying).supply;
  console.log(`supply fee:     ${String(supplyFee)} base units`);
  const coin = {
    nonce: crypto.getRandomValues(new Uint8Array(32)),
    color: hexToBytes(vaultTokenType(underlying, context.vaultContractAddress)),
    value: options.amount + supplyFee,
  };

  const inIndex = newInputIndex();
  const started = await submitCallTx(context.providers, {
    ...createCallTxOptions(
      vaultCompiledContract,
      "startSupply",
      context.vaultContractAddress,
      VAULT_PRIVATE_STATE_ID,
      feeRecipientEncryptionMapping(before),
      [inIndex, { amount: options.amount }, coin],
    ),
    privateStateId: VAULT_PRIVATE_STATE_ID,
  });
  console.log(`supply started in tx ${started.public.txId}`);
  return inIndex;
}
