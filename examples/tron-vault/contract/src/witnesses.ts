// The vault's identity model: callerSecretKey supplies the user's secret from private
// state, and only its commitments (deployerCommitment, userCommitment and ownershipCommitment in the contract)
// ever reach the ledger.

import type { Witnesses } from "./managed/tron-vault/contract/index.js";

/** Private state carried through vault circuit calls. */
export interface VaultPrivateState {
  /** The caller's 32-byte identity secret, never disclosed on-chain. */
  readonly secretKey: Uint8Array;
}

/**
 * Build the vault's private state.
 *
 * @param secretKey - The caller's 32-byte identity secret.
 * @returns A fresh private state holding `secretKey`.
 */
export const createVaultPrivateState = (secretKey: Uint8Array): VaultPrivateState => ({
  secretKey,
});

/**
 * Witness implementations, typed against the generated `Witnesses` shape.
 * `callerSecretKey` feeds the contract's identity commitment, and thereby a deposit's MPC
 * derivation path, from private state. `unitsOfBase` divides a base-unit amount by its
 * token's factor, which Compact cannot, and the contract checks the quotient.
 */
export const witnesses: Witnesses<VaultPrivateState> = {
  callerSecretKey: ({ privateState }): [VaultPrivateState, Uint8Array] => [
    privateState,
    privateState.secretKey,
  ],
  unitsOfBase: ({ privateState }, base, factor): [VaultPrivateState, bigint] => [
    privateState,
    base / factor,
  ],
};
