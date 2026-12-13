import {
  getSolidifiedTronReferenceBlock,
  type RequestIdHex,
  requestIdHex,
  tronAddressFromEvm,
} from "@sig-net/midnight";
import {
  pureCircuits,
  readVaultLedger,
  type TxFields,
  vaultTokenConfig,
} from "@sig-net/midnight-examples-tron-vault-contract";

import type { TronContext } from "../tron-context.ts";
import { getTrc20Balance } from "../tron-http.ts";
import type { VaultContext } from "../vault-context.ts";
import { flushUntil } from "./vault-queue.ts";

/**
 * Start a deposit and notify the MPC: call `startDeposit`, which returns the request id, flush
 * that request and call `sendDeposit` with the id.
 *
 * @param context - The flow context.
 * @param tron - The Tron context the user's balance and the reference block are read through.
 * @param options - The token, the amount to deposit and the window.
 * @returns The request id as 64-char lowercase hex.
 * @throws {Error} If the amount is not positive, the vault is not initialised or does not list
 *   the token, the user's Tron account holds less than the deposit and `options.allowUnfunded`
 *   is unset, or a circuit rejects the call.
 */
export async function startDeposit(
  context: VaultContext,
  tron: TronContext,
  options: StartDepositOptions,
): Promise<RequestIdHex> {
  if (options.amount <= 0n) {
    throw new Error(`amount must be a positive integer; got ${String(options.amount)}.`);
  }
  const token = tronAddressFromEvm(options.tokenAddress);
  console.log(`vault contract:    ${context.vaultContractAddress}`);
  console.log(`Tron owner:        ${tron.tronUserAddress.base58}`);

  const before = await readVaultLedger(
    context.providers.publicDataProvider,
    context.vaultContractAddress,
  );
  if (!before.initialised) {
    throw new Error("vault is not initialised: initialise it first");
  }
  const baseAmount = pureCircuits.baseOfUnits(
    options.amount,
    vaultTokenConfig(before, options.tokenAddress).factor,
  );

  if (options.allowUnfunded !== true) {
    const balance = await getTrc20Balance(tron.tronRpcUrl, token, tron.tronUserAddress.bytes);
    if (balance < baseAmount) {
      throw new Error(
        `${tron.tronUserAddress.base58} holds ${String(balance)} base units of the TRC-20, less ` +
          `than the deposit's ${String(baseAmount)}: fund it on Tron and rerun`,
      );
    }
  }

  const reference = await getSolidifiedTronReferenceBlock(tron.tronRpcUrl);
  const timestamp = BigInt(Date.now());
  const tronTx: TxFields = {
    refBlockBytes: reference.refBlockBytes,
    refBlockHash: reference.refBlockHash,
    timestamp,
    expiration: timestamp + (options.windowMs ?? DEPOSIT_WINDOW_MS),
    feeLimit: DEPOSIT_FEE_LIMIT,
  };

  const started = await context.vault.callTx.startDeposit(tronTx, {
    tokenAddress: options.tokenAddress,
    amount: options.amount,
  });
  const requestId = started.private.result;
  const requestIdText = requestIdHex(requestId);
  console.log(`deposit started in tx ${started.public.txId}`);

  await flushUntil(context, (state) => state.outputRequestBuffer.member(requestId), {
    requestIds: [requestId],
    attestationIds: [],
  });
  const sent = await context.vault.callTx.sendDeposit(requestId);
  console.log(`deposit sent in tx ${sent.public.txId}`);
  console.log(`request id:        ${requestIdText}`);
  return requestIdText;
}

/** How long after its timestamp a deposit's Tron transaction stays includable. */
export const DEPOSIT_WINDOW_MS = 3_600_000n;

/** The most TRX, in sun, a deposit's transfer may burn for energy. */
export const DEPOSIT_FEE_LIMIT = 100_000_000n;

/** What {@link startDeposit} deposits. */
export interface StartDepositOptions {
  /** The TRC-20 to deposit, as its 20 EVM-form bytes: the vault must list it. */
  readonly tokenAddress: Uint8Array;
  /** Deposit amount in the TRC-20's coin units: the transfer moves amount·factor base units. */
  readonly amount: bigint;
  /** Start the deposit even when the Tron account holds less than it, so its transfer reverts. */
  readonly allowUnfunded?: boolean;
  /**
   * The window, counted from the timestamp. Defaults to {@link DEPOSIT_WINDOW_MS}: a window of
   * another length sets the deposit apart from the others, whose window fields are public.
   */
  readonly windowMs?: bigint;
}
