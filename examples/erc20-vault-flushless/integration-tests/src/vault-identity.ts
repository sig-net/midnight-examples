// The user's vault identity: secret key -> commitment -> MPC derivation path.
// Derivation calls the compiled circuits, never a TS re-implementation. The
// secret itself is parsed by the deploy SDK's `parseIdentitySecretKey`
// (`VAULT_USER_SECRET_KEY`, defaulting to the `USER_SEED` bytes).

import { bytesToHex } from "@sig-net/midnight";
import { parseIdentitySecretKey } from "@sig-net/midnight-contract-deploy";
import { pureCircuits } from "@sig-net/midnight-examples-erc20-vault-flushless-contract";
import { resolveUserSeed } from "@sig-net/midnight-examples-test-harness";

/** The caller identity every vault interaction is bound to. */
export interface UserIdentity {
  /** The 32-byte secret answering the vault's `callerSecretKey` witness. */
  readonly secretKey: Uint8Array;
  /**
   * `userCommitment(secretKey)`: the only identity form that reaches the
   * ledger. Doubles as the MPC derivation path of the user's deposit events
   * (the path field is 32 opaque bytes of the contract's choosing, and the
   * vault chooses the caller's commitment, which the contract recomputes
   * in-circuit, so it is never a circuit argument).
   */
  readonly commitment: Uint8Array;
  /**
   * Canonical lowercase hex of the commitment (no 0x prefix). Doubles as
   * the MPC's epsilon-derivation PATH STRING for the user's account: the
   * MPC renders a record's 32 path bytes as their full-width lowercase hex,
   * so the string that derives the user's EVM address off-chain is exactly
   * this rendering.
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

/**
 * The environment the second depositor runs under: the `bearer` role wallet, whose seed
 * doubles as its identity secret, with `EVM_USER_ADDRESS` naming its derived EVM account
 * (`EVM_BEARER_ADDRESS`, once the setup has derived it).
 *
 * @param env - The suite's env accumulator.
 * @returns A copy of `env` that the session, identity and context helpers read as the bearer.
 */
export function bearerEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const bearerSeed = env.BEARER_SEED ?? "";
  return {
    ...env,
    USER_SEED: bearerSeed,
    VAULT_USER_SECRET_KEY: bearerSeed,
    EVM_USER_ADDRESS: env.EVM_BEARER_ADDRESS,
  };
}
