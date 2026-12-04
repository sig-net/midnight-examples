// The byte conversion every EVM address crosses to reach a circuit.

import { hexToBytes } from "@sig-net/midnight";

/**
 * Decode a 20-byte 0x-prefixed hex EVM address to the raw bytes a circuit's
 * `Bytes<20>` argument takes.
 *
 * @param hex - The address, e.g. `0xA0c8…1514`.
 * @returns The 20 address bytes.
 * @throws {Error} If the input is not a 20-byte 0x hex string.
 */
export function evmAddressBytes(hex: string): Uint8Array {
  if (!/^0x[0-9a-fA-F]{40}$/.test(hex)) {
    throw new Error(`expected a 20-byte 0x hex EVM address; got "${hex}".`);
  }
  return hexToBytes(hex);
}
