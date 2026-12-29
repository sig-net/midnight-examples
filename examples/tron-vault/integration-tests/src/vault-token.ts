// The vault's shielded token type, computed from what the ledger holds: the
// colour a token's listing stores, under which `completeDeposit` mints, and the
// runtime's `rawTokenType`, which binds that colour to the minting contract.

import {
  type ContractAddress,
  type RawTokenType,
  rawTokenType,
} from "@midnightntwrk/compact-runtime-v1";
import type { AllowedTokenConfig } from "@sig-net/midnight-examples-tron-vault-contract";

/**
 * Compute the shielded token colour the vault at `vaultContractAddress` mints for a TRC-20:
 * the colour its listing stores.
 *
 * @param config - The TRC-20's listing, from `vaultTokenConfig`.
 * @param vaultContractAddress - The deployed vault contract address.
 * @returns The raw token type (hex) of the vault token for this TRC-20.
 */
export function vaultTokenType(
  config: AllowedTokenConfig,
  vaultContractAddress: ContractAddress,
): RawTokenType {
  return rawTokenType(config.colour, vaultContractAddress);
}
