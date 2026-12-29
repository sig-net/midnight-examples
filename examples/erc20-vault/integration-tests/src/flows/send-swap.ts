// `sendSwap`: record the swap started under an input index in the vault's
// bidirectionalSwapMap at the nonce its start took, which asks the MPC to sign
// `exactOutputSingle((in, out, fee, recipient = the vault's EVM account, amountOut,
// amountInMaximum, no price limit))` on the pinned Uniswap router, sent from the VAULT's
// derived address (path "vault").
// The settle side lives in complete-swap.ts.
import { evmAddressAbiWord, numericAbiWord, type RequestIdHex } from "@sig-net/midnight";

import { EXACT_OUTPUT_SINGLE_SELECTOR } from "../evm-swap.ts";
import { SWAP_MPC_ROUTING } from "../mpc-routing.ts";
import type { VaultContext } from "../vault-context.ts";
import { sendStartedRequest } from "./send-started-request.ts";

/**
 * Send the swap started under `inIndex` with `sendSwap` and return its request id.
 *
 * @param context - The flow context. The send is permissionless, so any wallet may call it.
 * @param inIndex - The input index the swap was started under.
 * @returns The request id as 64-char lowercase hex.
 * @throws {Error} If no swap is started under `inIndex`, the circuit rejects the call, or the
 *   recomputed id does not appear on the ledger.
 */
export function sendSwap(context: VaultContext, inIndex: bigint): Promise<RequestIdHex> {
  return sendStartedRequest(context, inIndex, {
    action: "swap",
    routing: SWAP_MPC_ROUTING,
    transaction: (state) => {
      const { request, gas } = state.swapArgsMap.lookup(inIndex);
      return {
        to: state.uniswapRouter,
        gas,
        calldata: {
          selector: EXACT_OUTPUT_SINGLE_SELECTOR,
          noWords: 7n,
          words: [
            evmAddressAbiWord(request.erc20AddressIn),
            evmAddressAbiWord(request.erc20AddressOut),
            numericAbiWord(request.fee),
            evmAddressAbiWord(state.vaultEvmAddress),
            numericAbiWord(request.amountOut),
            numericAbiWord(request.amountInMaximum),
            numericAbiWord(0n),
          ],
        },
      };
    },
    call: (index) => context.vault.callTx.sendSwap(index),
    eventMap: (state) => state.bidirectionalSwapMap,
  });
}
