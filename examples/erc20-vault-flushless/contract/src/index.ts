// Curated export surface: everything the compiler emitted, the handwritten
// witnesses, the typed client surface, the ledger reads and the contract's own
// constants. Nothing here may touch environment-specific APIs: this surface runs
// unchanged in a browser or a backend.

import { asciiPadded, bytesToHex, deriveEvmAddress, PATH_BYTES } from "@sig-net/midnight";

export * from "./contract-surface.ts";
export * from "./evm.ts";
export * from "./managed/erc20-vault-flushless/contract/index.js";
export * from "./request-index.ts";
export * from "./vault-ledger.ts";
export * from "./witnesses.ts";

/**
 * The vault's own derivation path as the ledger stores it: `sendWithdraw`
 * sets the record's `path` to `pad(32, "vault")`.
 */
export const VAULT_PATH_BYTES = asciiPadded("vault", PATH_BYTES);

/**
 * The derivation-string rendering of {@link VAULT_PATH_BYTES}: the MPC renders
 * a record's path as the lowercase hex of the full 32 bytes, padding included,
 * and `deriveEvmAddress` takes the same rendering.
 */
export const VAULT_PATH_HEX = bytesToHex(VAULT_PATH_BYTES);

/**
 * Derive the EVM account the MPC signs the vault's transactions from:
 * `f(MPC public key, this vault's contract address, {@link VAULT_PATH_HEX})`.
 *
 * @param mpcSecp256k1PublicKey - The MPC network's secp256k1 public key (SEC1 hex).
 * @param vaultContractAddress - The deployed vault contract's address.
 * @returns The vault's EVM address, 0x-prefixed.
 */
export function deriveVaultEvmAddress(
  mpcSecp256k1PublicKey: string,
  vaultContractAddress: string,
): string {
  return deriveEvmAddress(mpcSecp256k1PublicKey, vaultContractAddress, VAULT_PATH_HEX);
}

// The vault has more than 15 ledger fields, so the compiler chunks the state
// tree two levels deep and every path is [chunk, offset], as
// managed/erc20-vault-flushless/compiler/contract-info.json lists it.

/**
 * Resolved ledger-tree path of `bidirectionalDepositMap`. Matches the depth 2 +
 * `requestsPath` [1, 11, 0, 0] the `sendDeposit` circuit packs.
 */
export const VAULT_DEPOSIT_REQUESTS_PATH: readonly number[] = [1, 11];

/**
 * Resolved ledger-tree path of `bidirectionalWithdrawMap`. Matches the depth 2 +
 * `requestsPath` [1, 13, 0, 0] the `sendWithdraw` circuit packs.
 */
export const VAULT_WITHDRAW_REQUESTS_PATH: readonly number[] = [1, 13];
