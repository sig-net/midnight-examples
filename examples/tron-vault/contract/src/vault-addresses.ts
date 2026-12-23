import { type DeployedNetwork, MidnightNetwork } from "@sig-net/midnight";

// The deploy package's record-contract-address command rewrites one row of this literal as text,
// so each row keeps the form `[MidnightNetwork.<Member>]: "<hex>"`, and an empty string means
// the network has no published vault.
const vaultContractAddresses: Record<DeployedNetwork, string> = {
  [MidnightNetwork.Preview]: "",
  [MidnightNetwork.Preprod]: "3871b3a0a0d811dddb4d68fa409f49d5db582eebb64b015315152e25e9879729",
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
