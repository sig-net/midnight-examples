// `startDeposit` then `sendDeposit`: start a deposit, then record its
// SignBidirectionalEvent in the vault's bidirectionalDepositMap. It asks the MPC to sign an
// EVM `transfer(vault, amount)` on the ERC20, sent from the depositor's derived address at
// the depositor's own nonce. The settle side lives in complete-deposit.ts.
import { createCallTxOptions } from "@midnight-ntwrk/midnight-js/contracts";
import {
  evmAddressBytes,
  newInputIndex,
  readVaultLedger,
  VAULT_PRIVATE_STATE_ID,
} from "@sig-net/midnight-examples-erc20-vault-flushless-contract";
import { vaultCompiledContract } from "@sig-net/midnight-examples-erc20-vault-flushless-deploy";
import { getErc20Balance } from "@sig-net/midnight-examples-test-harness";

import { fundingSummary, logTokenAmount } from "../evm-logging.ts";
import {
  ERC20_TRANSFER_GAS_LIMIT,
  ERC20_TRANSFER_MAX_FEE_PER_GAS,
  ERC20_TRANSFER_MAX_PRIORITY_FEE_PER_GAS,
} from "../evm-transfer.ts";
import type { VaultContext } from "../vault-context.ts";
import type { VaultCall } from "./vault-call.ts";

/** Options for {@link startDepositCall}. */
export interface StartDepositOptions {
  /** Base units of the context's ERC20 to deposit. */
  readonly amount: bigint;
  /** The depositor's derived EVM account's nonce the sweep signs at. */
  readonly evmNonce: bigint;
}

/** A deposit start, ready to land, and the request index it starts under. */
export interface DepositStart {
  /** The `startDeposit` call. */
  readonly call: VaultCall;
  /** The fresh request index the call starts the deposit under. */
  readonly inIndex: bigint;
}

/**
 * Build the `startDeposit` call of the context's depositor, after checking the vault is
 * initialised and the depositor's EVM account holds the amount.
 *
 * @param context - The depositor's vault context.
 * @param options - The amount and the EVM nonce.
 * @returns The call and its request index.
 * @throws {Error} If the amount is not positive, the vault is not initialised, or the
 *   depositor's EVM account cannot pay the sweep.
 */
export async function startDepositCall(
  context: VaultContext,
  options: StartDepositOptions,
): Promise<DepositStart> {
  if (options.amount <= 0n) {
    throw new Error(`amount must be a positive integer; got ${String(options.amount)}.`);
  }
  await logTokenAmount(
    context.evmRpcUrl,
    context.erc20Address,
    context.evmUserAddress,
    options.amount,
    "start-deposit amount",
  );
  const { balance, decimals } = await getErc20Balance(
    context.evmRpcUrl,
    context.erc20Address,
    context.evmUserAddress,
  );
  const funding = fundingSummary(balance, options.amount, decimals, context.erc20Address);
  console.log(`${context.evmUserAddress}: ${funding}`);
  if (balance < options.amount) {
    throw new Error(
      `${context.evmUserAddress} cannot pay this deposit's sweep (${funding}): fund it on EVM and rerun`,
    );
  }
  const state = await readVaultLedger(
    context.providers.publicDataProvider,
    context.vaultContractAddress,
  );
  if (!state.initialised) {
    throw new Error("vault is not initialised, run the initialise flow first");
  }

  const inIndex = newInputIndex();
  const call: VaultCall = {
    context,
    options: createCallTxOptions(
      vaultCompiledContract,
      "startDeposit",
      context.vaultContractAddress,
      VAULT_PRIVATE_STATE_ID,
      undefined,
      [
        inIndex,
        options.evmNonce,
        {
          gasLimit: ERC20_TRANSFER_GAS_LIMIT,
          maxFeePerGas: ERC20_TRANSFER_MAX_FEE_PER_GAS,
          maxPriorityFeePerGas: ERC20_TRANSFER_MAX_PRIORITY_FEE_PER_GAS,
        },
        { erc20Address: evmAddressBytes(context.erc20Address), amount: options.amount },
      ],
    ),
  };
  return { call, inIndex };
}

/**
 * Build the `sendDeposit` call for the deposit started under `inIndex`. Permissionless: any
 * context's wallet can land it.
 *
 * @param context - The context whose wallet submits the call.
 * @param inIndex - The request index the deposit was started under.
 * @returns The call.
 */
export function sendDepositCall(context: VaultContext, inIndex: bigint): VaultCall {
  return {
    context,
    options: createCallTxOptions(
      vaultCompiledContract,
      "sendDeposit",
      context.vaultContractAddress,
      VAULT_PRIVATE_STATE_ID,
      undefined,
      [inIndex],
    ),
  };
}
