// `sendWithdraw`: record the withdraw started under an input index in the vault's
// bidirectionalWithdrawMap at the nonce its start took, which asks the MPC to sign
// `transfer(destination, amount)` on the withdrawn ERC20, sent from the VAULT's derived address (path "vault").
// The settle side lives in complete-withdraw.ts.
import { evmAddressAbiWord, numericAbiWord, type RequestIdHex } from "@sig-net/midnight";

import { ERC20_TRANSFER_SELECTOR } from "../evm-transfer.ts";
import { TRANSFER_RESULT_MPC_ROUTING } from "../mpc-routing.ts";
import type { VaultContext } from "../vault-context.ts";
import { sendStartedRequest } from "./send-started-request.ts";

/**
 * Send the withdraw started under `inIndex` with `sendWithdraw` and return its request id.
 *
 * @param context - The flow context. The send is permissionless, so any wallet may call it.
 * @param inIndex - The input index the withdraw was started under.
 * @returns The request id as 64-char lowercase hex.
 * @throws {Error} If no withdraw is started under `inIndex`, the circuit rejects the call, or the
 *   recomputed id does not appear on the ledger.
 */
export function sendWithdraw(context: VaultContext, inIndex: bigint): Promise<RequestIdHex> {
  return sendStartedRequest(context, inIndex, {
    action: "withdraw",
    routing: TRANSFER_RESULT_MPC_ROUTING,
    transaction: (state) => {
      const { request, gas } = state.withdrawArgsMap.lookup(inIndex);
      return {
        to: request.erc20Address,
        gas,
        calldata: {
          selector: ERC20_TRANSFER_SELECTOR,
          noWords: 2n,
          words: [evmAddressAbiWord(request.destEvmAddress), numericAbiWord(request.amount)],
        },
      };
    },
    call: (index) => context.vault.callTx.sendWithdraw(index),
    eventMap: (state) => state.bidirectionalWithdrawMap,
  });
}
