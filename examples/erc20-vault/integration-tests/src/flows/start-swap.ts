// `startSwap`: surrender a shielded vault coin of the sold ERC20 worth the spend cap plus
// the swap fee (the contract burns it and mints the fee to the fee recipient) under a
// fresh input index, which takes the vault account's next EVM nonce. The send lives in
// send-swap.ts and the settle side in complete-swap.ts.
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

/** Options for {@link startSwap}. The sold ERC20 is the context's `erc20Address`. */
export interface StartSwapOptions {
  /** The ERC20 to buy (20-byte 0x hex). */
  readonly erc20AddressOut: string;
  /** The Uniswap V3 pool fee tier (500, 3000, ...). */
  readonly fee: bigint;
  /** The exact amount of `erc20AddressOut` to receive, in its base units. */
  readonly amountOut: bigint;
  /** The most of the sold ERC20 the swap may spend, in its base units: the coin surrendered. */
  readonly amountInMaximum: bigint;
}

/**
 * Start a swap with `startSwap` under a fresh input index and return the
 * index, which `sendSwap` takes.
 *
 * Surrenders a shielded vault coin of the context's ERC20 worth exactly
 * `amountInMaximum` plus the token's swap fee read from the ledger: its colour
 * comes from the compiled `vaultTokenDomainSeparator` circuit plus the
 * runtime's `rawTokenType`, and midnight-js funds its value from the caller's
 * shielded balance when it balances the call. The call carries the fee
 * recipient's encryption key, so the recipient's wallet discovers the fee coin. The entry pins an ownership commitment of this wallet's
 * identity secret, so only this caller can complete the swap and take its
 * mints. The caller chooses only the swap itself: the vault's account signs,
 * so the contract copies the vault's gas settings at start and the start takes
 * the nonce.
 *
 * @param context - The flow context.
 * @param options - The swap arguments.
 * @returns The input index the swap is started under.
 * @throws {Error} If an option is invalid, the vault is uninitialised or does not
 *   allow the sold ERC20, the caller's shielded balance cannot cover
 *   `options.amountInMaximum` plus the fee, or the circuit rejects the call.
 */
export async function startSwap(context: VaultContext, options: StartSwapOptions): Promise<bigint> {
  if (options.amountOut <= 0n) {
    throw new Error(`amountOut must be a positive integer; got ${String(options.amountOut)}.`);
  }
  if (options.amountInMaximum <= 0n) {
    throw new Error(
      `amountInMaximum must be a positive integer; got ${String(options.amountInMaximum)}.`,
    );
  }
  const erc20AddressIn = evmAddressBytes(context.erc20Address);
  const erc20AddressOut = evmAddressBytes(options.erc20AddressOut);
  console.log(`vault contract: ${context.vaultContractAddress}`);
  console.log(`erc20 in:       ${context.erc20Address}`);
  console.log(`erc20 out:      ${options.erc20AddressOut}`);

  await logTokenAmount(
    context.evmRpcUrl,
    context.erc20Address,
    context.evmVaultAddress,
    options.amountInMaximum,
    "swap maximum input",
  );
  await logTokenAmount(
    context.evmRpcUrl,
    options.erc20AddressOut,
    context.evmVaultAddress,
    options.amountOut,
    "swap output",
  );
  const before = await readVaultLedger(
    context.providers.publicDataProvider,
    context.vaultContractAddress,
  );
  if (!before.initialised) {
    throw new Error("vault is not initialised, run the initialise flow first");
  }

  // The surrendered coin: the vault token of the sold ERC20, of exactly
  // amountInMaximum plus the swap fee, under a fresh random nonce.
  const swapFee = vaultTokenFees(before, erc20AddressIn).swap;
  console.log(`swap fee:       ${String(swapFee)} base units`);
  const coin = {
    nonce: crypto.getRandomValues(new Uint8Array(32)),
    color: hexToBytes(vaultTokenType(context.erc20Address, context.vaultContractAddress)),
    value: options.amountInMaximum + swapFee,
  };

  const inIndex = newInputIndex();
  const started = await submitCallTx(context.providers, {
    ...createCallTxOptions(
      vaultCompiledContract,
      "startSwap",
      context.vaultContractAddress,
      VAULT_PRIVATE_STATE_ID,
      feeRecipientEncryptionMapping(before),
      [
        inIndex,
        {
          erc20AddressIn,
          erc20AddressOut,
          fee: options.fee,
          amountOut: options.amountOut,
          amountInMaximum: options.amountInMaximum,
        },
        coin,
      ],
    ),
    privateStateId: VAULT_PRIVATE_STATE_ID,
  });
  console.log(`swap started in tx ${started.public.txId}`);
  return inIndex;
}
