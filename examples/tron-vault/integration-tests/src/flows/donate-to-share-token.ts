import { bytesToHex, tronAddressFromEvm } from "@sig-net/midnight";

import type { TronContext } from "../tron-context.ts";
import { sendTrc20, TRON_TX_TIMEOUT_MS, waitForTronTransaction } from "../tron-http.ts";

/**
 * Transfer underlying from the funder straight to an ERC-4626 share token, which raises the
 * price of each of its shares as accrued yield would.
 *
 * @param tron - The Tron context whose funder pays the donation.
 * @param options - The underlying, the share token and the amount.
 * @throws {Error} If the transfer is refused, does not land or does not execute.
 */
export async function donateToShareToken(
  tron: TronContext,
  options: DonateToShareTokenOptions,
): Promise<void> {
  const shareToken = tronAddressFromEvm(options.shareToken);
  const txid = await sendTrc20(
    tron.tronRpcUrl,
    tron.funder,
    tronAddressFromEvm(options.underlying),
    shareToken,
    options.baseUnits,
  );
  const info = await waitForTronTransaction(tron.tronRpcUrl, txid, TRON_TX_TIMEOUT_MS);
  if (info.receiptResult !== "SUCCESS") {
    throw new Error(`the donation to the share token ran ${info.receiptResult}`);
  }
  console.log(
    `donated ${String(options.baseUnits)} underlying base units to share token ` +
      `0x${bytesToHex(options.shareToken)} in Tron transaction ${bytesToHex(txid)}`,
  );
}

/** What {@link donateToShareToken} transfers, and to which share token. */
export interface DonateToShareTokenOptions {
  /** The share token's underlying, as its 20 EVM-form bytes. */
  readonly underlying: Uint8Array;
  /** The ERC-4626 share token, as its 20 EVM-form bytes. */
  readonly shareToken: Uint8Array;
  /** The amount in the underlying's base units. */
  readonly baseUnits: bigint;
}
