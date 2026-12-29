// `sendSupply`: record the supply started under an input index in the vault's
// bidirectionalSupplyMap at the nonce its start took, which asks the MPC to sign
// `deposit(amount, vault)` on the pinned stataToken wrapper, sent from the VAULT's derived address (path "vault").
// The settle side lives in complete-supply.ts.
import { evmAddressAbiWord, numericAbiWord, type RequestIdHex } from "@sig-net/midnight";

import { STATA_DEPOSIT_SELECTOR } from "../evm-stata.ts";
import { SUPPLY_MPC_ROUTING } from "../mpc-routing.ts";
import type { VaultContext } from "../vault-context.ts";
import { sendStartedRequest } from "./send-started-request.ts";

/**
 * Send the supply started under `inIndex` with `sendSupply` and return its request id.
 *
 * @param context - The flow context. The send is permissionless, so any wallet may call it.
 * @param inIndex - The input index the supply was started under.
 * @returns The request id as 64-char lowercase hex.
 * @throws {Error} If no supply is started under `inIndex`, the circuit rejects the call, or the
 *   recomputed id does not appear on the ledger.
 */
export function sendSupply(context: VaultContext, inIndex: bigint): Promise<RequestIdHex> {
  return sendStartedRequest(context, inIndex, {
    action: "supply",
    routing: SUPPLY_MPC_ROUTING,
    transaction: (state) => {
      const { request, gas } = state.supplyArgsMap.lookup(inIndex);
      return {
        to: state.stataToken,
        gas,
        calldata: {
          selector: STATA_DEPOSIT_SELECTOR,
          noWords: 2n,
          words: [numericAbiWord(request.amount), evmAddressAbiWord(state.vaultEvmAddress)],
        },
      };
    },
    call: (index) => context.vault.callTx.sendSupply(index),
    eventMap: (state) => state.bidirectionalSupplyMap,
  });
}
