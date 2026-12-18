// The serialised output the MPC attests for a failed or unviable transaction. Under
// OutputKind.failed (reverted) and OutputKind.unviable (its nonce taken by another
// transaction) the attestation digest commits to zero output bytes, so a client needs no
// observation to check a post declaring either kind. completeReplaceNonce checks it as
// Bytes<0> on those verdicts, and the other complete circuits ignore their output on them.

/** The zero-byte output every failure attestation commits to. */
export const EMPTY_OUTPUT: Uint8Array = new Uint8Array(0);
