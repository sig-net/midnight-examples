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
export * from "./vault-addresses.ts";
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
 * The path of `bidirectionalDepositMap`, which `sendDeposit` packs, as the compiled
 * `contract-info.json` lists it. Every `VAULT_<ACTION>_REQUESTS_PATH` is chunk then offset,
 * as the vault has more than 15 ledger fields, and a ledger field added moves them.
 */
export const VAULT_DEPOSIT_REQUESTS_PATH: readonly number[] = [2, 0];
/** The path of `bidirectionalWithdrawMap`, which `sendWithdraw` packs. */
export const VAULT_WITHDRAW_REQUESTS_PATH: readonly number[] = [2, 2];
/** The path of `bidirectionalSwapMap`, which `sendSwap` packs. */
export const VAULT_SWAP_REQUESTS_PATH: readonly number[] = [2, 6];
/** The path of `bidirectionalApproveMap`, which `sendApprove` packs. */
export const VAULT_APPROVE_REQUESTS_PATH: readonly number[] = [1, 10];
/** The path of `bidirectionalSupplyMap`, which `sendSupply` packs. */
export const VAULT_SUPPLY_REQUESTS_PATH: readonly number[] = [2, 11];
/** The path of `bidirectionalRedeemMap`, which `sendRedeem` packs. */
export const VAULT_REDEEM_REQUESTS_PATH: readonly number[] = [2, 13];
