// `addAllowedToken`: the deployer lists each TRC-20 `TRON_ALLOWED_TOKENS` names, with its fees and
// its factor. A listing is permanent and its factor fixed, so a token already listed is skipped,
// and one listed with another factor fails the run before any call.

import type { PublicDataProvider } from "@midnight-ntwrk/midnight-js/types";
import { bytesToHex } from "@sig-net/midnight";
import { envOrUndefined, type WalletRegistry } from "@sig-net/midnight-contract-deploy";
import {
  addressBytes,
  type DeployedVaultContract,
  readVaultLedger,
} from "@sig-net/midnight-examples-tron-vault-contract";

import { resolveVaultContractAddress, withDeployerVault } from "./deployer-vault.ts";
import { feeRunSettings, formatTokenFees } from "./fee-config.ts";
import {
  assertUsdtSealedIfAllowed,
  resolveTokenListings,
  type TokenListings,
} from "./vault-targets.ts";

/**
 * Join a deployed vault as the deployer and list every TRC-20 `TRON_ALLOWED_TOKENS` names that
 * it does not list yet, with the fees `VAULT_TOKEN_FEES` or the flat `VAULT_FEE_*` variables give
 * it in coin units and the factor `TRON_TOKEN_FACTORS` gives it (1 when unnamed). An empty list
 * starts no wallet.
 *
 * @param env - The environment: everything {@link withDeployerVault} and
 *   {@link resolveTokenListings} read. Defaults to `process.env`.
 * @param contractAddress - The vault to configure. Defaults to `MIDNIGHT_VAULT_CONTRACT_ADDRESS`.
 * @param wallets - A registry to take the deployer wallet from, when the caller keeps wallets
 *   open across steps. Without one the wallet is opened for this call and closed after it.
 * @returns The TRC-20s this call added.
 * @throws {WalletUnfundedError} If the deployer wallet holds neither NIGHT nor DUST.
 * @throws {Error} If no contract address is available, the listing is refused as
 *   {@link resolveTokenListings} refuses it, or {@link addAllowedTokensToVaultContract} refuses
 *   the run.
 */
export async function addAllowedTokensToVault(
  env: Record<string, string | undefined> = process.env,
  contractAddress?: string,
  wallets?: WalletRegistry,
): Promise<readonly string[]> {
  const vaultContractAddress = resolveVaultContractAddress(
    env,
    contractAddress,
    "add allowed TRC-20s to",
  );
  const tokens = resolveTokenListings(env);
  if (tokens.size === 0) {
    console.log("TRON_ALLOWED_TOKENS lists no TRC-20s, nothing to allow");
    return [];
  }
  return withDeployerVault(
    env,
    vaultContractAddress,
    "allowing TRC-20s on",
    {
      TRON_ALLOWED_TOKENS: [...tokens.keys()].join(","),
      TRON_TOKEN_FACTORS: envOrUndefined(env, "TRON_TOKEN_FACTORS"),
      ...feeRunSettings(env),
    },
    (vault, publicDataProvider) =>
      addAllowedTokensToVaultContract(vault, publicDataProvider, vaultContractAddress, tokens),
    wallets,
  );
}

/**
 * Call the vault's `addAllowedToken` circuit for each of `tokens` the vault does not list yet.
 * The caller must hold the DEPLOYER identity.
 *
 * @param vault - The joined vault contract handle.
 * @param publicDataProvider - The provider to read the vault's current ledger state through.
 * @param vaultContractAddress - The vault contract's address.
 * @param tokens - The TRC-20s to list, from {@link resolveTokenListings}.
 * @returns The TRC-20s this call added.
 * @throws {Error} If the vault is not initialised, lists one of `tokens` with another factor, or
 *   a known Tron USDT is allowed while the ledger seals the zero USDT address.
 */
export async function addAllowedTokensToVaultContract(
  vault: DeployedVaultContract,
  publicDataProvider: PublicDataProvider,
  vaultContractAddress: string,
  tokens: TokenListings,
): Promise<readonly string[]> {
  const state = await readVaultLedger(publicDataProvider, vaultContractAddress);
  if (!state.initialised) {
    throw new Error("the vault is not initialised: run `yarn initialise:tron-vault` first");
  }
  assertUsdtSealedIfAllowed(Array.from(tokens.keys()), `0x${bytesToHex(state.usdtAddress)}`);
  for (const [token, { factor }] of tokens) {
    const tokenBytes = addressBytes(token);
    if (!state.allowedTokens.member(tokenBytes)) continue;
    const listed = state.allowedTokens.lookup(tokenBytes).factor;
    if (listed !== factor) {
      throw new Error(
        `TRC-20 ${token} is listed with factor ${String(listed)}, not ${String(factor)}: a ` +
          "listing's factor is fixed, so set TRON_TOKEN_FACTORS to the listed one",
      );
    }
  }
  const added: string[] = [];
  for (const [token, { fees, factor }] of tokens) {
    const tokenBytes = addressBytes(token);
    if (state.allowedTokens.member(tokenBytes)) {
      console.log(`TRC-20 ${token} is already allowed, skipping`);
      continue;
    }
    const result = await vault.callTx.addAllowedToken(tokenBytes, fees, factor);
    console.log(
      `allowed TRC-20 ${token} (factor ${String(factor)}, fees ${formatTokenFees(fees)} coin ` +
        `units) in tx ${result.public.txId}`,
    );
    added.push(token);
  }
  return added;
}
