/**
 * The zero-byte output a failed (reverted) or unviable attestation commits to, so a client needs
 * no observation of the transaction to check a post declaring either kind.
 */
export const EMPTY_OUTPUT: Uint8Array = new Uint8Array(0);
