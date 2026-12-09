// The curated export surface of the package. Nothing here may touch environment-specific
// APIs: it runs unchanged in a browser or a backend.

import {
  asciiPadded,
  bytesToHex,
  deriveTronAddress,
  PATH_BYTES,
  type TronAddress,
} from "@sig-net/midnight";

export * from "./address-bytes.ts";
export * from "./contract-surface.ts";
export * from "./managed/tron-vault/contract/index.js";
export * from "./vault-ledger.ts";
export * from "./vault-queue.ts";
export * from "./witnesses.ts";

/**
 * Derive the Tron account the MPC signs the vault's own transactions from:
 * `f(MPC public key, this vault's contract address, {@link VAULT_PATH_HEX})`. Its 20-byte
 * form is the `vaultTronAddress` a deposit's transfer pays.
 *
 * @param mpcSecp256k1PublicKey - The MPC network's secp256k1 public key (SEC1 hex).
 * @param vaultContractAddress - The deployed vault contract's address.
 * @returns The vault's Tron address.
 */
export function deriveVaultTronAddress(
  mpcSecp256k1PublicKey: string,
  vaultContractAddress: string,
): TronAddress {
  return deriveTronAddress(mpcSecp256k1PublicKey, vaultContractAddress, VAULT_PATH_HEX);
}

/** The vault's own derivation path, `"vault"` padded to the path width. */
export const VAULT_PATH_BYTES = asciiPadded("vault", PATH_BYTES);

/**
 * The derivation-string rendering of {@link VAULT_PATH_BYTES}: the MPC renders a path as
 * the lowercase hex of the full 32 bytes, padding included, and any other rendering of
 * "vault" derives an account the MPC never signs from.
 */
export const VAULT_PATH_HEX = bytesToHex(VAULT_PATH_BYTES);

/**
 * Resolved ledger-tree path of `bidirectionalDepositMap`, which holds the deposit
 * requests, as the compiled `contract-info.json` lists it. Matches the depth 1 and
 * `requestsPath` [13, 0, 0, 0] that `sendDeposit` packs. The vault has 15 ledger fields, so
 * the tree is flat: a sixteenth field chunks it and moves every path.
 */
export const VAULT_DEPOSIT_REQUESTS_PATH: readonly number[] = [13];
