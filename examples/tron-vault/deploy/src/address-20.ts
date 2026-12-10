// A Tron address in the 20-byte form the vault keys tokens and pins contracts by, read from a
// base58 Tron address or from hex.

import { bytesToHex, tronAddressFromBase58 } from "@sig-net/midnight";
import { addressBytes } from "@sig-net/midnight-examples-tron-vault-contract";

/**
 * Normalise a Tron address to its 20-byte form as hex.
 *
 * @param entry - A base58 Tron address or 20-byte hex (0x optional, any case).
 * @returns Its 20 bytes as lowercased 0x hex.
 * @throws {Error} If the entry is neither form.
 */
export function address20Hex(entry: string): string {
  return `0x${bytesToHex(address20Bytes(entry))}`;
}

/**
 * Read a Tron address as its 20 bytes, without the 0x41 prefix.
 *
 * @param entry - A base58 Tron address or 20-byte hex (0x optional, any case).
 * @returns Its 20 bytes.
 * @throws {Error} If the entry is neither form.
 */
export function address20Bytes(entry: string): Uint8Array {
  if (entry.startsWith("T")) return tronAddressFromBase58(entry).slice(1);
  return addressBytes(/^0x/i.test(entry) ? entry : `0x${entry}`);
}
