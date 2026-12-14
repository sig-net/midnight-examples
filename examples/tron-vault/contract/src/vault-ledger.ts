// Vault ledger reads: raw contract state from a public data provider, decoded with the
// generated `ledger()`. Taking the provider and address lets a browser client, the deploy
// tooling and a read-only script all drive it the same way.

import { ContractState } from "@midnight-ntwrk/compact-runtime";
import type { PublicDataProvider } from "@midnight-ntwrk/midnight-js/types";
import type { CoinPublicKey, EncPublicKey } from "@midnight-ntwrk/midnight-js-protocol/v9";
import { bytesToHex } from "@sig-net/midnight";

import { type AllowedTokenConfig, ledger } from "./managed/tron-vault/contract/index.js";

/** The decoded vault public ledger state, as the generated `ledger()` returns it. */
export type VaultLedgerState = ReturnType<typeof ledger>;

/**
 * Read and decode the vault's public ledger state.
 *
 * @param publicDataProvider - The provider to query raw contract state through.
 * @param vaultContractAddress - The deployed vault contract address.
 * @returns The decoded ledger state.
 * @throws {Error} If no contract state exists at `vaultContractAddress`.
 */
export async function readVaultLedger(
  publicDataProvider: PublicDataProvider,
  vaultContractAddress: string,
): Promise<VaultLedgerState> {
  const read = await publicDataProvider.queryContractState(vaultContractAddress);
  if (!read) {
    throw new Error(`no contract state found at ${vaultContractAddress}: is the address right?`);
  }
  return ledger(read.contractState.deserialize({ v9: ContractState }).data);
}

/**
 * The listing the ledger holds for a token: its factor (the base units one coin unit
 * counts, which calldata multiplies by) and the colour its vault coins carry.
 *
 * @param state - The decoded vault ledger state.
 * @param tokenAddress - The token the vault coin stands for, as its 20 EVM-form bytes.
 * @returns That token's listing.
 * @throws {Error} If the vault does not allow the token.
 */
export function vaultTokenConfig(
  state: VaultLedgerState,
  tokenAddress: Uint8Array,
): AllowedTokenConfig {
  if (!state.allowedTokens.member(tokenAddress)) {
    throw new Error(`the vault does not allow token 0x${bytesToHex(tokenAddress)}`);
  }
  return state.allowedTokens.lookup(tokenAddress);
}

/**
 * The coin-to-encryption key mapping a call that takes a fee passes midnight-js, so the fee
 * coin's ciphertext is encrypted to the fee recipient's wallet, which then finds the coin.
 *
 * @param state - The decoded vault ledger state.
 * @returns One entry: the fee recipient's coin public key to its encryption public key.
 */
export function feeRecipientEncryptionMapping(
  state: VaultLedgerState,
): ReadonlyMap<CoinPublicKey, EncPublicKey> {
  return new Map([
    [
      bytesToHex(state.feeRecipientCoinPublicKey.bytes),
      bytesToHex(state.feeRecipientEncryptionPublicKey),
    ],
  ]);
}
