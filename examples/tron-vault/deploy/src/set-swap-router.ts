// `setSwapRouter`: the deployer pins the SunSwap V3 router every Tron swap calls and the router
// approval names as spender. The circuit is one-shot, so a vault already holding the router is
// left alone, and one holding another router fails the run.

import type { PublicDataProvider } from "@midnight-ntwrk/midnight-js/types";
import { bytesToHex } from "@sig-net/midnight";
import {
  envOrUndefined,
  getNetworkId,
  MidnightNetwork,
  type NetworkId,
  type WalletRegistry,
} from "@sig-net/midnight-contract-deploy";
import {
  addressBytes,
  type DeployedVaultContract,
  readVaultLedger,
} from "@sig-net/midnight-examples-tron-vault-contract";

import { resolveVaultContractAddress, withDeployerVault } from "./deployer-vault.ts";
import { tronAddressVariableBytes } from "./vault-targets.ts";

/** What a {@link setSwapRouterOnVaultContract} or {@link setSwapRouterOnVault} call did. */
export enum SetSwapRouterOutcome {
  /** The circuit ran and pinned the router in this call. */
  Set = "set",
  /** The ledger already held the router, so nothing was submitted. */
  AlreadySet = "already-set",
  /** The router resolves to the zero address, so nothing was submitted. */
  NotConfigured = "not-configured",
}

/**
 * Join a deployed vault as the deployer and pin the router {@link resolveSwapRouter} resolves:
 * the standalone counterpart of {@link setSwapRouterOnVaultContract} for entrypoints that hold no
 * session. A router resolving to the zero address starts no wallet, and the vault's Tron approve
 * and swap stay disabled.
 *
 * @param env - The environment: the variables {@link resolveSwapRouter} reads and everything
 *   {@link withDeployerVault} reads. Defaults to `process.env`.
 * @param contractAddress - The vault to configure. Defaults to `MIDNIGHT_VAULT_CONTRACT_ADDRESS`.
 * @param wallets - A registry to take the deployer wallet from, when the caller keeps wallets
 *   open across steps. Without one the wallet is opened for this call and closed after it.
 * @returns What the call did.
 * @throws {WalletUnfundedError} If the deployer wallet holds neither NIGHT nor DUST.
 * @throws {Error} If no contract address is available, `TRON_SUNSWAP_ROUTER` is malformed, or the
 *   call fails as {@link setSwapRouterOnVaultContract} does.
 */
export async function setSwapRouterOnVault(
  env: Record<string, string | undefined> = process.env,
  contractAddress?: string,
  wallets?: WalletRegistry,
): Promise<SetSwapRouterOutcome> {
  const vaultContractAddress = resolveVaultContractAddress(
    env,
    contractAddress,
    "set the swap router of",
  );
  const router = resolveSwapRouter(env);
  if (addressBytes(router).every((byte) => byte === 0)) {
    console.log(
      envOrUndefined(env, "TRON_SUNSWAP_ROUTER")
        ? "TRON_SUNSWAP_ROUTER is the zero address, nothing to set"
        : `TRON_SUNSWAP_ROUTER is unset and ${getNetworkId(env)} has no known router, nothing to set`,
    );
    return SetSwapRouterOutcome.NotConfigured;
  }
  return withDeployerVault(
    env,
    vaultContractAddress,
    "setting the swap router of",
    { TRON_SUNSWAP_ROUTER: router },
    (vault, publicDataProvider) =>
      setSwapRouterOnVaultContract(vault, publicDataProvider, vaultContractAddress, router),
    wallets,
  );
}

/**
 * Call the vault's `setSwapRouter` circuit with `router`, unless the ledger already holds it. The
 * caller must hold the DEPLOYER identity.
 *
 * @param vault - The joined vault contract handle.
 * @param publicDataProvider - The provider to read the vault's current ledger state through.
 * @param vaultContractAddress - The vault contract's address.
 * @param router - The router to pin, a nonzero address from {@link resolveSwapRouter}.
 * @returns Whether this call pinned the router or found it already pinned.
 * @throws {Error} If the vault is not initialised, holds another router (see
 *   {@link swapRouterOutcomeFor}), or the circuit rejects the caller or the router.
 */
export async function setSwapRouterOnVaultContract(
  vault: DeployedVaultContract,
  publicDataProvider: PublicDataProvider,
  vaultContractAddress: string,
  router: string,
): Promise<SetSwapRouterOutcome> {
  const state = await readVaultLedger(publicDataProvider, vaultContractAddress);
  if (!state.initialised) {
    throw new Error("the vault is not initialised: run `yarn initialise:tron-vault` first");
  }
  const outcome = swapRouterOutcomeFor(`0x${bytesToHex(state.swapRouter)}`, router);
  if (outcome === SetSwapRouterOutcome.AlreadySet) {
    console.log(`swap router already ${router}, skipping`);
    return outcome;
  }
  const result = await vault.callTx.setSwapRouter(addressBytes(router));
  console.log(`swap router set to ${router} in tx ${result.public.txId}`);
  return outcome;
}

/**
 * The outcome a `setSwapRouter` run reaches against a vault holding `held`.
 *
 * @param held - The router the vault's ledger holds, as lowercased 0x hex: the zero address
 *   while none is pinned.
 * @param router - The router the run pins, as {@link resolveSwapRouter} returns it.
 * @returns `Set` when the vault holds no router, and `AlreadySet` when it holds `router`.
 * @throws {Error} If the vault holds another router, which the one-shot circuit cannot replace.
 */
export function swapRouterOutcomeFor(
  held: string,
  router: string,
): SetSwapRouterOutcome.Set | SetSwapRouterOutcome.AlreadySet {
  if (addressBytes(held).every((byte) => byte === 0)) return SetSwapRouterOutcome.Set;
  if (held === router) return SetSwapRouterOutcome.AlreadySet;
  throw new Error(
    `the vault already routes swaps through ${held}, not ${router}, and setSwapRouter is one-shot`,
  );
}

/**
 * Resolve the SunSwap V3 SwapRouter the vault's Tron swaps call.
 *
 * @param env - The environment to read `TRON_SUNSWAP_ROUTER` and `NETWORK_ID` from.
 * @returns The router in its 20-byte form as lowercased 0x hex: `TRON_SUNSWAP_ROUTER` when set,
 *   else the network's known router (Nile on preprod, mainnet on mainnet), else the zero address.
 * @throws {Error} If the value is neither a base58 Tron address nor a 20-byte hex address.
 */
export function resolveSwapRouter(env: Record<string, string | undefined>): string {
  const value = envOrUndefined(env, "TRON_SUNSWAP_ROUTER") ?? KNOWN_SWAP_ROUTER[getNetworkId(env)];
  if (!value) return `0x${"00".repeat(20)}`;
  return `0x${bytesToHex(tronAddressVariableBytes("TRON_SUNSWAP_ROUTER", value))}`;
}

const KNOWN_SWAP_ROUTER: Partial<Record<NetworkId, string>> = {
  [MidnightNetwork.Preprod]: "TFkswj6rUfK3cQtFGzungCkNXxD2UCpEVD",
  [MidnightNetwork.Mainnet]: "TQAvWQpT9H916GckwWDJNhYZvQMkuRL7PN",
};
