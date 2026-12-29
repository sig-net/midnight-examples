// `sendRedeem`: record the redeem started under an input index in the vault's
// bidirectionalRedeemMap at the nonce its start took, which asks the MPC to sign
// `redeem(shares, vault, vault)` on the pinned stataToken wrapper, sent from the VAULT's derived address (path "vault").
// The settle side lives in complete-redeem.ts.
import { evmAddressAbiWord, numericAbiWord, type RequestIdHex } from "@sig-net/midnight";

import { STATA_REDEEM_SELECTOR } from "../evm-stata.ts";
import { REDEEM_MPC_ROUTING } from "../mpc-routing.ts";
import type { VaultContext } from "../vault-context.ts";
import { sendStartedRequest } from "./send-started-request.ts";

/**
 * Send the redeem started under `inIndex` with `sendRedeem` and return its request id.
 *
 * @param context - The flow context. The send is permissionless, so any wallet may call it.
 * @param inIndex - The input index the redeem was started under.
 * @returns The request id as 64-char lowercase hex.
 * @throws {Error} If no redeem is started under `inIndex`, the circuit rejects the call, or the
 *   recomputed id does not appear on the ledger.
 */
export function sendRedeem(context: VaultContext, inIndex: bigint): Promise<RequestIdHex> {
  return sendStartedRequest(context, inIndex, {
    action: "redeem",
    routing: REDEEM_MPC_ROUTING,
    transaction: (state) => {
      const { request, gas } = state.redeemArgsMap.lookup(inIndex);
      return {
        to: state.stataToken,
        gas,
        calldata: {
          selector: STATA_REDEEM_SELECTOR,
          noWords: 3n,
          words: [
            numericAbiWord(request.shares),
            evmAddressAbiWord(state.vaultEvmAddress),
            evmAddressAbiWord(state.vaultEvmAddress),
          ],
        },
      };
    },
    call: (index) => context.vault.callTx.sendRedeem(index),
    eventMap: (state) => state.bidirectionalRedeemMap,
  });
}
