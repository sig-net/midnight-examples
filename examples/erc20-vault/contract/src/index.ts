// Curated export surface: the "sdk" face of the package.
// Everything the compiler emitted, the handwritten witnesses, the typed client
// surface, the ledger reads, the contract's EVM-side constants and the
// published per-network vault addresses. Nothing here
// may touch environment-specific APIs: this surface runs unchanged in a browser
// or a backend. Anything that cannot (the Node compiled-contract binding, a
// live provider set, deploy tooling) lives in a sibling package.

import { asciiPadded, bytesToHex, deriveEvmAddress, PATH_BYTES } from "@sig-net/midnight";

export * from "./contract-surface.ts";
export * from "./evm.ts";
export * from "./managed/erc20-vault/contract/index.js";
export * from "./vault-addresses.ts";
export * from "./vault-ledger.ts";
export * from "./vault-queue.ts";
export * from "./witnesses.ts";

/**
 * The vault's own derivation path as the ledger stores it: every circuit that
 * records a vault-signed event sets the record's `path` to `pad(32, "vault")`.
 */
export const VAULT_PATH_BYTES = asciiPadded("vault", PATH_BYTES);

/**
 * The derivation-string rendering of {@link VAULT_PATH_BYTES}: the MPC renders
 * a record's path as the lowercase hex of the full 32 bytes, padding included,
 * and `deriveEvmAddress` takes the same rendering. Deriving the vault's EVM
 * account with any other rendering of "vault" yields an account the MPC will
 * never sign from.
 */
export const VAULT_PATH_HEX = bytesToHex(VAULT_PATH_BYTES);

/**
 * Derive the EVM account the MPC signs the vault's transactions from:
 * `f(MPC public key, this vault's contract address, {@link VAULT_PATH_HEX})`.
 * The one definition of that derivation, so the address a deploy seals in and
 * the address a test funds cannot drift apart.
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

// THIS contract's signet ledger layout: each action's SignetQueuedEvmRequests
// instance owns a SignBidirectionalEventMapV1, its `requests` map. Every raw reader
// takes the resolved ledger-tree path explicitly, and the path must match the depth
// and path generics of that instance's import in erc20-vault.compact, which its send
// packs into the MPC notification. The compiler records each field's path as its
// "index" in managed/erc20-vault/compiler/contract-info.json, where every instance's
// map is named `requests`, in import order. The vault has more than 15 ledger fields,
// so the compiler chunks the state tree two levels deep and every path is
// [chunk, offset] (depth 2).

/**
 * Resolved ledger-tree path of `Deposit_requests`, which holds the deposit requests, as the
 * compiled `contract-info.json` lists it. Matches the depth 2 and path [1, 5] the
 * `Deposit_` import passes SignetQueuedEvmRequests.
 */
export const VAULT_DEPOSIT_REQUESTS_PATH: readonly number[] = [1, 5];

/**
 * Resolved ledger-tree path of `Withdraw_requests`, which holds the withdraw requests, as the
 * compiled `contract-info.json` lists it. Matches the depth 2 and path [1, 6] the
 * `Withdraw_` import passes SignetQueuedEvmRequests.
 */
export const VAULT_WITHDRAW_REQUESTS_PATH: readonly number[] = [1, 6];

/**
 * Resolved ledger-tree path of `Approve_requests`, which holds the approve requests of both spenders (the Uniswap router and the stataToken wrapper), as the
 * compiled `contract-info.json` lists it. Matches the depth 2 and path [1, 4] the
 * `Approve_` import passes SignetQueuedEvmRequests.
 */
export const VAULT_APPROVE_REQUESTS_PATH: readonly number[] = [1, 4];

/**
 * Resolved ledger-tree path of `ReplaceNonce_requests`, which holds the nonce replacement requests, as the
 * compiled `contract-info.json` lists it. Matches the depth 2 and path [1, 3] the
 * `ReplaceNonce_` import passes SignetQueuedEvmRequests.
 */
export const VAULT_REPLACE_NONCE_REQUESTS_PATH: readonly number[] = [1, 3];

/**
 * Resolved ledger-tree path of `Swap_requests`, which holds the swap requests, as the
 * compiled `contract-info.json` lists it. Matches the depth 2 and path [1, 7] the
 * `Swap_` import passes SignetQueuedEvmRequests.
 */
export const VAULT_SWAP_REQUESTS_PATH: readonly number[] = [1, 7];

/**
 * Resolved ledger-tree path of `Supply_requests`, which holds the supply requests, as the
 * compiled `contract-info.json` lists it. Matches the depth 2 and path [1, 8] the
 * `Supply_` import passes SignetQueuedEvmRequests.
 */
export const VAULT_SUPPLY_REQUESTS_PATH: readonly number[] = [1, 8];

/**
 * Resolved ledger-tree path of `Redeem_requests`, which holds the redeem requests, as the
 * compiled `contract-info.json` lists it. Matches the depth 2 and path [1, 9] the
 * `Redeem_` import passes SignetQueuedEvmRequests.
 */
export const VAULT_REDEEM_REQUESTS_PATH: readonly number[] = [1, 9];
