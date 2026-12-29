// `startApproveRouter` or `startApproveStata`: start the vault's approval of a
// contract-fixed spender under a fresh input index, which takes the vault account's next
// EVM nonce. The send lives in send-approve.ts and the settle side in complete-approve.ts.
import { bytesToHex } from "@sig-net/midnight";
import {
  evmAddressBytes,
  newInputIndex,
  readVaultLedger,
  type VaultLedgerState,
} from "@sig-net/midnight-examples-erc20-vault-contract";

import type { VaultContext } from "../vault-context.ts";

/** Options for {@link startApproveRouter}. */
export interface StartApproveRouterOptions {
  /** The ERC20 (20-byte 0x hex) the vault lets the Uniswap router spend. */
  readonly erc20Address: string;
}

/**
 * Start the vault's approval of the pinned Uniswap router for one ERC20 with
 * `startApproveRouter` under a fresh input index, and return the index, which
 * `sendApprove` takes. A swap out of that ERC20
 * needs the approval on the EVM side first. The start is deployer-gated, so
 * this wallet's identity must be the deployer's, and only it can complete the
 * approval.
 *
 * @param context - The flow context.
 * @param options - The ERC20 to approve the router for.
 * @returns The input index the approval is started under.
 * @throws {Error} If the vault is uninitialised, or the circuit rejects the call.
 */
export async function startApproveRouter(
  context: VaultContext,
  options: StartApproveRouterOptions,
): Promise<bigint> {
  const erc20 = evmAddressBytes(options.erc20Address);
  const before = await initialisedLedger(context);
  console.log(`vault contract: ${context.vaultContractAddress}`);
  console.log(`erc20:          ${options.erc20Address}`);
  console.log(`spender:        0x${bytesToHex(before.uniswapRouter)} (Uniswap router)`);

  const inIndex = newInputIndex();
  const started = await context.vault.callTx.startApproveRouter(inIndex, erc20);
  console.log(`router approval started in tx ${started.public.txId}`);
  return inIndex;
}

/**
 * Start the vault's approval of the pinned stataToken wrapper to spend the
 * pinned underlying with `startApproveStata` under a fresh input index, and
 * return the index, which `sendApprove` takes. A supply needs the approval on the EVM side first. The start is
 * deployer-gated, so this wallet's identity must be the deployer's, and only
 * it can complete the approval.
 *
 * @param context - The flow context.
 * @returns The input index the approval is started under.
 * @throws {Error} If the vault is uninitialised, or the circuit rejects the call.
 */
export async function startApproveStata(context: VaultContext): Promise<bigint> {
  const before = await initialisedLedger(context);
  console.log(`vault contract: ${context.vaultContractAddress}`);
  console.log(`erc20:          0x${bytesToHex(before.stataUnderlying)} (stata underlying)`);
  console.log(`spender:        0x${bytesToHex(before.stataToken)} (stataToken)`);

  const inIndex = newInputIndex();
  const started = await context.vault.callTx.startApproveStata(inIndex);
  console.log(`stata approval started in tx ${started.public.txId}`);
  return inIndex;
}

/**
 * Read the vault ledger and refuse an uninitialised vault, whose starts reject.
 *
 * @param context - The flow context.
 * @returns The ledger state before the start.
 * @throws {Error} If the vault is not initialised.
 */
async function initialisedLedger(context: VaultContext): Promise<VaultLedgerState> {
  const state = await readVaultLedger(
    context.providers.publicDataProvider,
    context.vaultContractAddress,
  );
  if (!state.initialised) {
    throw new Error("vault is not initialised, run the initialise flow first");
  }
  return state;
}
