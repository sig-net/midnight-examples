// `setTokenFees`: the deployer reprices each TRC-20 `VAULT_TOKEN_FEES` names to the fees it gives
// in that token's coin units, keeping its factor. A token already at its fees is left alone, so a
// rerun submits nothing.

import type { PublicDataProvider } from "@midnight-ntwrk/midnight-js/types";
import { envOrUndefined, type WalletRegistry } from "@sig-net/midnight-contract-deploy";
import {
  addressBytes,
  type DeployedVaultContract,
  readVaultLedger,
  type TokenFees,
} from "@sig-net/midnight-examples-tron-vault-contract";

import { resolveVaultContractAddress, withDeployerVault } from "./deployer-vault.ts";
import { formatTokenFees, resolveTokenFeesByToken, type TokenFeesByToken } from "./fee-config.ts";
import type { TokenListings } from "./vault-targets.ts";

/**
 * Join a deployed vault as the deployer and reprice every TRC-20 `VAULT_TOKEN_FEES` names to the
 * fees it gives: the standalone counterpart of {@link setTokenFeesOnVaultContract} for
 * entrypoints that hold no session. An empty map starts no wallet.
 *
 * @param env - The environment: `VAULT_TOKEN_FEES` and everything {@link withDeployerVault}
 *   reads. Defaults to `process.env`.
 * @param contractAddress - The vault to reprice. Defaults to `MIDNIGHT_VAULT_CONTRACT_ADDRESS`.
 * @param wallets - A registry to take the deployer wallet from, when the caller keeps wallets
 *   open across steps. Without one the wallet is opened for this call and closed after it.
 * @returns The TRC-20s this call repriced.
 * @throws {WalletUnfundedError} If the deployer wallet holds neither NIGHT nor DUST.
 * @throws {Error} If no contract address is available, `VAULT_TOKEN_FEES` is malformed, or the
 *   call fails as {@link setTokenFeesOnVaultContract} does.
 */
export async function setTokenFeesOnVault(
  env: Record<string, string | undefined> = process.env,
  contractAddress?: string,
  wallets?: WalletRegistry,
): Promise<readonly string[]> {
  const vaultContractAddress = resolveVaultContractAddress(env, contractAddress, "reprice");
  const tokens = resolveTokenFeesByToken(env);
  if (tokens.size === 0) {
    console.log("VAULT_TOKEN_FEES prices no TRC-20s, nothing to reprice");
    return [];
  }
  return withDeployerVault(
    env,
    vaultContractAddress,
    "repricing TRC-20s on",
    { VAULT_TOKEN_FEES: envOrUndefined(env, "VAULT_TOKEN_FEES") },
    (vault, publicDataProvider) =>
      setTokenFeesOnVaultContract(vault, publicDataProvider, vaultContractAddress, tokens),
    wallets,
  );
}

/**
 * Call the vault's `setTokenFees` circuit for each of `tokens` whose ledger fees differ from the
 * ones given. Every token must already be listed: the check here fails before any call is
 * submitted. The caller must hold the DEPLOYER identity.
 *
 * @param vault - The joined vault contract handle.
 * @param publicDataProvider - The provider to read the vault's current ledger state through.
 * @param vaultContractAddress - The vault contract's address.
 * @param tokens - Each TRC-20 to reprice with its new fees, from {@link resolveTokenFeesByToken}.
 * @returns The TRC-20s this call repriced, in `tokens` order.
 * @throws {Error} If the vault is not initialised, a token is not listed, or the circuit rejects
 *   the caller.
 */
export async function setTokenFeesOnVaultContract(
  vault: DeployedVaultContract,
  publicDataProvider: PublicDataProvider,
  vaultContractAddress: string,
  tokens: TokenFeesByToken,
): Promise<readonly string[]> {
  const state = await readVaultLedger(publicDataProvider, vaultContractAddress);
  if (!state.initialised) {
    throw new Error("the vault is not initialised: run `yarn initialise:tron-vault` first");
  }
  for (const token of tokens.keys()) {
    if (!state.allowedTokens.member(addressBytes(token))) {
      throw new Error(
        `the vault does not allow TRC-20 ${token}: run \`yarn add-allowed-tokens:tron-vault\` first`,
      );
    }
  }
  const repriced: string[] = [];
  for (const [token, fees] of tokens) {
    const tokenBytes = addressBytes(token);
    if (sameFees(state.allowedTokens.lookup(tokenBytes).fees, fees)) {
      console.log(`TRC-20 ${token} already charges ${formatTokenFees(fees)}, skipping`);
      continue;
    }
    const result = await vault.callTx.setTokenFees(tokenBytes, fees);
    console.log(`repriced TRC-20 ${token} to ${formatTokenFees(fees)} in tx ${result.public.txId}`);
    repriced.push(token);
  }
  return repriced;
}

/**
 * Refuse a repricing of a TRC-20 this run's listing leaves out: a fresh deploy lists its TRC-20s
 * just before it reprices them, and {@link setTokenFeesOnVaultContract} refuses an unlisted token
 * only once the vault exists.
 *
 * @param tokens - The TRC-20s the environment reprices, from {@link resolveTokenFeesByToken}.
 * @param listings - The TRC-20s this run lists, from `resolveTokenListings`.
 * @throws {Error} If `listings` leaves out a token of `tokens`.
 */
export function assertTokenFeesListed(tokens: TokenFeesByToken, listings: TokenListings): void {
  for (const token of tokens.keys()) {
    if (!listings.has(token)) {
      throw new Error(
        `VAULT_TOKEN_FEES prices ${token}, which TRON_ALLOWED_TOKENS does not list, so it cannot ` +
          "be repriced.",
      );
    }
  }
}

function sameFees(a: TokenFees, b: TokenFees): boolean {
  return (
    a.withdraw === b.withdraw && a.swap === b.swap && a.supply === b.supply && a.redeem === b.redeem
  );
}
