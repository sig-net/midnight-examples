// `sendApprove`: record the approve started under an input index in the vault's
// bidirectionalApproveMap at the nonce its start took, which asks the MPC to sign
// `approve(spender, unlimitedAllowance())` on the approved ERC20, sent from the VAULT's derived address (path "vault").
// The settle side lives in complete-approve.ts.
import { evmAddressAbiWord, numericAbiWord, type RequestIdHex } from "@sig-net/midnight";
import { pureCircuits } from "@sig-net/midnight-examples-erc20-vault-contract";

import { ERC20_APPROVE_SELECTOR } from "../evm-transfer.ts";
import { TRANSFER_RESULT_MPC_ROUTING } from "../mpc-routing.ts";
import type { VaultContext } from "../vault-context.ts";
import { sendStartedRequest } from "./send-started-request.ts";

/**
 * Send the approve started under `inIndex` with `sendApprove` and return its request id.
 *
 * @param context - The flow context. The send is permissionless, so any wallet may call it.
 * @param inIndex - The input index the approve was started under.
 * @returns The request id as 64-char lowercase hex.
 * @throws {Error} If no approve is started under `inIndex`, the circuit rejects the call, or the
 *   recomputed id does not appear on the ledger.
 */
export function sendApprove(context: VaultContext, inIndex: bigint): Promise<RequestIdHex> {
  return sendStartedRequest(context, inIndex, {
    action: "approve",
    routing: TRANSFER_RESULT_MPC_ROUTING,
    transaction: (state) => {
      const { request, gas } = state.approveArgsMap.lookup(inIndex);
      return {
        to: request.erc20Address,
        gas,
        calldata: {
          selector: ERC20_APPROVE_SELECTOR,
          noWords: 2n,
          words: [
            evmAddressAbiWord(request.spender),
            numericAbiWord(pureCircuits.unlimitedAllowance()),
          ],
        },
      };
    },
    call: (index) => context.vault.callTx.sendApprove(index),
    eventMap: (state) => state.bidirectionalApproveMap,
  });
}
