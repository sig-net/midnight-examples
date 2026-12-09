// The user's vault identity: secret key -> commitment -> MPC derivation path.
// Derivation calls the compiled circuits, never a TS re-implementation. The
// secret itself is parsed by the deploy SDK's `parseIdentitySecretKey`
// (`VAULT_USER_SECRET_KEY`, defaulting to the `USER_SEED` bytes).

import { bytesToHex } from "@sig-net/midnight";
import { parseIdentitySecretKey } from "@sig-net/midnight-contract-deploy";
import { resolveUserSeed } from "@sig-net/midnight-examples-test-harness";
import { pureCircuits } from "@sig-net/midnight-examples-tron-vault-contract";

/** The caller identity every vault interaction is bound to. */
export interface UserIdentity {
  /** The 32-byte secret answering the vault's `callerSecretKey` witness. */
  readonly secretKey: Uint8Array;
  /**
   * `userCommitment(secretKey)`: the identity form that reaches the ledger,
   * and the MPC derivation path of the user's deposit requests (the contract
   * recomputes it in-circuit, so it is never a circuit argument).
   */
  readonly commitment: Uint8Array;
  /**
   * Canonical lowercase hex of the commitment (no 0x prefix): the MPC renders
   * a request's 32 path bytes this way, so this string derives the user's
   * Tron account off-chain.
   */
  readonly commitmentHex: string;
}

/**
 * Derive the user's vault identity from the environment: the secret from
 * `VAULT_USER_SECRET_KEY` (falling back to the `USER_SEED` bytes) and the
 * commitment via the vault's compiled `userCommitment` circuit.
 *
 * @param env - The environment holding the identity secret (or seed).
 * @returns The derived identity.
 * @throws {ParseError} If the identity secret/seed is malformed.
 */
export function resolveUserIdentity(env: NodeJS.ProcessEnv): UserIdentity {
  const secretKey = parseIdentitySecretKey("VAULT_USER_SECRET_KEY", env, resolveUserSeed(env));
  const commitment = pureCircuits.userCommitment(secretKey);
  return {
    secretKey,
    commitment,
    commitmentHex: bytesToHex(commitment),
  };
}
