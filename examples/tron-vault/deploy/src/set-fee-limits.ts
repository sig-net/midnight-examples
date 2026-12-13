// `setFeeLimits`: the deployer resets the fee limit, in sun, of each kind of transaction the
// vault's own Tron account signs. Each `VAULT_TRON_FEE_LIMIT_*` variable replaces one limit and an
// unset one keeps the vault's value, so a rerun against a vault already at those limits submits
// nothing.

import type { PublicDataProvider } from "@midnight-ntwrk/midnight-js/types";
import { envOrUndefined, type WalletRegistry } from "@sig-net/midnight-contract-deploy";
import {
  type DeployedVaultContract,
  readVaultLedger,
  type VaultFeeLimits,
} from "@sig-net/midnight-examples-tron-vault-contract";

import { resolveVaultContractAddress, withDeployerVault } from "./deployer-vault.ts";

/**
 * Join a deployed vault as the deployer and store the fee limits the environment asks for: the
 * standalone counterpart of {@link setFeeLimitsOnVaultContract} for entrypoints that hold no
 * session.
 *
 * @param env - The environment: {@link VAULT_FEE_LIMIT_VARIABLES} and everything
 *   {@link withDeployerVault} reads. Defaults to `process.env`.
 * @param contractAddress - The vault to reset. Defaults to `MIDNIGHT_VAULT_CONTRACT_ADDRESS`.
 * @param wallets - A registry to take the deployer wallet from, when the caller keeps wallets
 *   open across steps. Without one the wallet is opened for this call and closed after it.
 * @returns The limits the vault holds after the call.
 * @throws {WalletUnfundedError} If the deployer wallet holds neither NIGHT nor DUST.
 * @throws {Error} If no contract address is available, or the call fails as
 *   {@link setFeeLimitsOnVaultContract} does.
 */
export async function setFeeLimitsOnVault(
  env: Record<string, string | undefined> = process.env,
  contractAddress?: string,
  wallets?: WalletRegistry,
): Promise<VaultFeeLimits> {
  const vaultContractAddress = resolveVaultContractAddress(
    env,
    contractAddress,
    "reset the fee limits of",
  );
  return withDeployerVault(
    env,
    vaultContractAddress,
    "resetting the fee limits of",
    Object.fromEntries(
      Object.values(VAULT_FEE_LIMIT_VARIABLES).map((name) => [name, envOrUndefined(env, name)]),
    ),
    (vault, publicDataProvider) =>
      setFeeLimitsOnVaultContract(vault, publicDataProvider, vaultContractAddress, env),
    wallets,
  );
}

/**
 * Call the vault's `setFeeLimits` circuit with the limits `env` asks for, unless the ledger
 * already holds them. A request in flight keeps the fee limit it was started with. The caller
 * must hold the DEPLOYER identity.
 *
 * @param vault - The joined vault contract handle.
 * @param publicDataProvider - The provider to read the vault's current ledger state through.
 * @param vaultContractAddress - The vault contract's address.
 * @param env - The environment naming the limits, as {@link resolveVaultFeeLimits} reads it.
 * @returns The limits the vault holds after the call.
 * @throws {Error} If the vault is not initialised, a variable is malformed, or the circuit
 *   rejects the caller.
 */
export async function setFeeLimitsOnVaultContract(
  vault: DeployedVaultContract,
  publicDataProvider: PublicDataProvider,
  vaultContractAddress: string,
  env: Record<string, string | undefined>,
): Promise<VaultFeeLimits> {
  const state = await readVaultLedger(publicDataProvider, vaultContractAddress);
  if (!state.initialised) {
    throw new Error("the vault is not initialised: run `yarn initialise:tron-vault` first");
  }
  const current = state.vaultFeeLimits;
  const limits = resolveVaultFeeLimits(env, current);
  if (sameVaultFeeLimits(limits, current)) {
    console.log(`vault fee limits already ${formatVaultFeeLimits(current)}, skipping`);
    return current;
  }
  const result = await vault.callTx.setFeeLimits(limits);
  console.log(
    `vault fee limits were ${formatVaultFeeLimits(current)}\n` +
      `vault fee limits set to ${formatVaultFeeLimits(limits)} in tx ${result.public.txId}`,
  );
  return limits;
}

/** The variable naming each kind's fee limit, in sun. */
export const VAULT_FEE_LIMIT_VARIABLES: Readonly<Record<keyof VaultFeeLimits, string>> = {
  withdraw: "VAULT_TRON_FEE_LIMIT_WITHDRAW",
  approve: "VAULT_TRON_FEE_LIMIT_APPROVE",
  swap: "VAULT_TRON_FEE_LIMIT_SWAP",
  supply: "VAULT_TRON_FEE_LIMIT_SUPPLY",
  redeem: "VAULT_TRON_FEE_LIMIT_REDEEM",
};

// Tron reads a transaction's fee limit as an int64.
const INT64_MAX = 2n ** 63n - 1n;

/**
 * The fee limits a run asks for: `current` with each set {@link VAULT_FEE_LIMIT_VARIABLES}
 * variable replacing its limit.
 *
 * @param env - The environment to read the five variables from.
 * @param current - The limits the vault holds, which every unset variable keeps.
 * @returns The limits to store.
 * @throws {Error} If a set variable is malformed (see {@link resolveVaultFeeLimitOverrides}).
 */
export function resolveVaultFeeLimits(
  env: Record<string, string | undefined>,
  current: VaultFeeLimits,
): VaultFeeLimits {
  const overrides = resolveVaultFeeLimitOverrides(env);
  return {
    withdraw: overrides.withdraw ?? current.withdraw,
    approve: overrides.approve ?? current.approve,
    swap: overrides.swap ?? current.swap,
    supply: overrides.supply ?? current.supply,
    redeem: overrides.redeem ?? current.redeem,
  };
}

/**
 * The fee limits the set {@link VAULT_FEE_LIMIT_VARIABLES} variables name, read without the
 * vault's own limits.
 *
 * @param env - The environment to read the five variables from.
 * @returns Each set variable's limit, keyed by its kind: an unset variable has no entry.
 * @throws {Error} If a set variable is not a positive integer or exceeds Tron's int64.
 */
export function resolveVaultFeeLimitOverrides(
  env: Record<string, string | undefined>,
): Partial<VaultFeeLimits> {
  const overrides: Partial<Record<keyof VaultFeeLimits, bigint>> = {};
  for (const [kind, name] of Object.entries(VAULT_FEE_LIMIT_VARIABLES) as [
    keyof VaultFeeLimits,
    string,
  ][]) {
    const text = envOrUndefined(env, name);
    if (text === undefined) continue;
    if (!/^[1-9]\d*$/.test(text)) {
      throw new Error(`${name} must be a positive integer, got "${text}".`);
    }
    const value = BigInt(text);
    if (value > INT64_MAX) {
      throw new Error(`${name} must be at most ${String(INT64_MAX)}, got ${text}.`);
    }
    overrides[kind] = value;
  }
  return overrides;
}

/**
 * Whether two sets of fee limits hold the same figure for every kind.
 *
 * @param a - The limits a run asks for.
 * @param b - The limits the vault holds.
 * @returns True when no limit differs, so a call would change nothing.
 */
export function sameVaultFeeLimits(a: VaultFeeLimits, b: VaultFeeLimits): boolean {
  return (
    a.withdraw === b.withdraw &&
    a.approve === b.approve &&
    a.swap === b.swap &&
    a.supply === b.supply &&
    a.redeem === b.redeem
  );
}

/**
 * Render fee limits for the deploy log.
 *
 * @param limits - The limits to render.
 * @returns Every kind's limit, in sun.
 */
export function formatVaultFeeLimits(limits: VaultFeeLimits): string {
  return (
    `withdraw ${String(limits.withdraw)}, approve ${String(limits.approve)}, ` +
    `swap ${String(limits.swap)}, supply ${String(limits.supply)}, redeem ${String(limits.redeem)} sun`
  );
}
