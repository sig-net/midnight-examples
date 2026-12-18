import { findDeployedContract } from "@midnightntwrk/midnight-js/contracts";
import {
  createVaultPrivateState,
  type DeployedVaultContract,
  VAULT_PRIVATE_STATE_ID,
  type VaultProviders,
} from "@sig-net/midnight-examples-erc20-vault-contract";

import { vaultCompiledContract } from "./vault-contract-binding.ts";

/**
 * Join the vault deployed at `contractAddress` over `providers`, as the caller whose identity
 * secret is `secretKey`.
 *
 * @param providers - The provider set every call of the handle builds, proves and submits through.
 * @param contractAddress - The vault's contract address on Midnight.
 * @param secretKey - The caller's identity secret, stored as the vault's private state.
 * @returns The joined vault.
 * @throws {Error} If no contract answers at `contractAddress`.
 */
export function joinVault(
  providers: VaultProviders,
  contractAddress: string,
  secretKey: Uint8Array,
): Promise<DeployedVaultContract> {
  return findDeployedContract(providers, {
    contractAddress,
    compiledContract: vaultCompiledContract,
    privateStateId: VAULT_PRIVATE_STATE_ID,
    initialPrivateState: createVaultPrivateState(secretKey),
  });
}
