import { hexToBytes } from "@sig-net/midnight";

/**
 * Decode a 20-byte 0x-prefixed hex address to the raw bytes a circuit's `Bytes<20>`
 * argument takes: a Tron address in its EVM form, such as the vault's own account or a
 * token contract.
 *
 * @param hex - The address, e.g. `0xA0c8…1514`.
 * @returns The 20 address bytes.
 * @throws {Error} If the input is not a 20-byte 0x hex string.
 */
export function addressBytes(hex: string): Uint8Array {
  if (!/^0x[0-9a-fA-F]{40}$/.test(hex)) {
    throw new Error(`expected a 20-byte 0x hex address; got "${hex}".`);
  }
  return hexToBytes(hex);
}
