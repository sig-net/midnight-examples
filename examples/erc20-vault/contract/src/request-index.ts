/**
 * A fresh input index for the start of a vault-signed action: 64 random bits, so the
 * index links no two requests of one caller.
 *
 * @returns The index to start the request under.
 */
export function newInputIndex(): bigint {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return new DataView(bytes.buffer).getBigUint64(0);
}
