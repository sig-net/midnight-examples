// The form the vault keys a TRC-20 by: its 20-byte address, read from a base58 Tron address or
// from hex.

import { bytesToHex, tronAddressFromBase58 } from "@sig-net/midnight";
import { addressBytes } from "@sig-net/midnight-examples-tron-vault-contract";

/**
 * Normalise a TRC-20 address to the form the vault keys it by.
 *
 * @param entry - A TRC-20 as a base58 Tron address or 20-byte hex (0x optional, any case).
 * @returns Its 20-byte form as lowercased 0x hex.
 * @throws {Error} If the entry is neither form.
 */
export function tokenAddressHex(entry: string): string {
  return `0x${bytesToHex(tokenAddressBytes(entry))}`;
}

/**
 * Read a TRC-20 address as the 20 bytes the vault keys it by.
 *
 * @param entry - A TRC-20 as a base58 Tron address or 20-byte hex (0x optional, any case).
 * @returns Its 20 bytes.
 * @throws {Error} If the entry is neither form.
 */
export function tokenAddressBytes(entry: string): Uint8Array {
  if (entry.startsWith("T")) return tronAddressFromBase58(entry).slice(1);
  return addressBytes(/^0x/i.test(entry) ? entry : `0x${entry}`);
}
