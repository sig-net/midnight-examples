// `startWithdraw`: surrender a shielded vault coin worth the amount plus the withdraw fee
// (the contract burns it and mints the fee to the fee recipient) under a fresh input
// index, which takes the vault account's next EVM nonce. The send lives in
// send-withdraw.ts and the settle side in complete-withdraw.ts.
import { createCallTxOptions, submitCallTx } from "@midnightntwrk/midnight-js/contracts";
import { hexToBytes } from "@sig-net/midnight";
import {
  evmAddressBytes,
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

/** Options for {@link startWithdraw}. */
export interface StartWithdrawOptions {
  /** Withdraw amount in ERC20 base units. */
  readonly amount: bigint;
  /** Destination EVM address (20-byte 0x hex) receiving the ERC20. */
  readonly destEvmAddress: string;
}

/**
 * Start a withdrawal with `startWithdraw` under a fresh input index and return the
 * index, which `sendWithdraw` takes.
 *
 * Surrenders a shielded vault coin of exactly `amount` plus the token's
 * withdraw fee read from the ledger: its colour comes from the compiled
 * `vaultTokenDomainSeparator` circuit plus the runtime's `rawTokenType`, and
 * midnight-js funds its value from the caller's shielded balance when it
 * balances the call. The call carries the fee recipient's encryption key, so
 * the recipient's wallet discovers the fee coin. The entry pins an ownership commitment of
 * this wallet's identity secret, so only this caller can complete the
 * withdrawal and take any re-mint. The caller chooses only the withdrawal
 * itself: the vault's account signs, so the contract copies the vault's gas
 * settings at start and the start takes the nonce.
 *
 * @param context - The flow context.
 * @param options - The withdraw arguments.
 * @returns The input index the withdrawal is started under.
 * @throws {Error} If an option is invalid, the vault is uninitialised or does not
 *   allow the ERC20, the caller's shielded balance cannot cover `options.amount`
 *   plus the fee, or the circuit rejects the call.
 */
export async function startWithdraw(
  context: VaultContext,
  options: StartWithdrawOptions,
): Promise<bigint> {
  if (options.amount <= 0n) {
    throw new Error(`amount must be a positive integer; got ${String(options.amount)}.`);
  }
  const destEvmAddress = evmAddressBytes(options.destEvmAddress);
  const erc20 = evmAddressBytes(context.erc20Address);
  console.log(`vault contract: ${context.vaultContractAddress}`);
  console.log(`erc20:          ${context.erc20Address}`);
  console.log(`destination:    ${options.destEvmAddress}`);

  await logTokenAmount(
    context.evmRpcUrl,
    context.erc20Address,
    context.evmUserAddress,
    options.amount,
    "start-withdraw amount",
  );
  const before = await readVaultLedger(
    context.providers.publicDataProvider,
    context.vaultContractAddress,
  );
  if (!before.initialised) {
    throw new Error("vault is not initialised, run the initialise flow first");
  }

  // The surrendered coin: the vault token for THIS erc20, of exactly `amount`
  // plus the withdraw fee, under a fresh random nonce.
  const withdrawFee = vaultTokenFees(before, erc20).withdraw;
  console.log(`withdraw fee:   ${String(withdrawFee)} base units`);
  const coin = {
    nonce: crypto.getRandomValues(new Uint8Array(32)),
    color: hexToBytes(vaultTokenType(context.erc20Address, context.vaultContractAddress)),
    value: options.amount + withdrawFee,
  };

  const inIndex = newInputIndex();
  const started = await submitCallTx(context.providers, {
    ...createCallTxOptions(
      vaultCompiledContract,
      "startWithdraw",
      context.vaultContractAddress,
      VAULT_PRIVATE_STATE_ID,
      feeRecipientEncryptionMapping(before),
      [inIndex, { erc20Address: erc20, amount: options.amount, destEvmAddress }, coin],
    ),
    privateStateId: VAULT_PRIVATE_STATE_ID,
  });
  console.log(`withdraw started in tx ${started.public.txId}`);
  return inIndex;
}
