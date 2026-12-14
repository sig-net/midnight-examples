import { type DeployedNetwork, MidnightNetwork } from "@sig-net/midnight";

// The deploy package's record-contract-address command rewrites one row of this literal as text,
// so each row keeps the form `[MidnightNetwork.<Member>]: "<hex>"`, and an empty string means
// the network has no published vault.
const vaultContractAddresses: Record<DeployedNetwork, string> = {
  [MidnightNetwork.Preview]: "09f30efd2e5d2185bcb8e2354c6ce03db30a64135ba727f58f81d6e9748b4a5e",
  [MidnightNetwork.Preprod]: "8d9418264f250ef3e7a6639c53e2f6d42a2d7093c5b6e147bec98da684fbe7ad",
  [MidnightNetwork.Mainnet]: "",
};

/**
 * The address of the deployed tron-vault contract on a deployed Midnight network: the
 * `contractAddress` a client joins with `findDeployedContract`.
 *
 * @param networkId - The deployed network to look up.
 * @returns The network's vault contract address.
 * @throws {Error} When no vault address is published for that network yet.
 */
export function getVaultContractAddress(networkId: DeployedNetwork): string {
  const contractAddress = vaultContractAddresses[networkId];
  if (!contractAddress) {
    throw new Error(`no tron-vault contract address published for the '${networkId}' network yet`);
  }
  return contractAddress;
}
