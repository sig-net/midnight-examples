/**
 * A fresh request index for a start circuit: 64 random bits.
 *
 * @returns The index to start the request under.
 */
export function newInputIndex(): bigint {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return new DataView(bytes.buffer).getBigUint64(0);
}
