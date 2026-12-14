// Everything a fresh vault needs after its deploy, in one call, and the checks that let a deploy
// fail on a bad input before it spends a transaction.

import { envOrUndefined, type WalletRegistry } from "@sig-net/midnight-contract-deploy";
import type { VaultFeeLimits } from "@sig-net/midnight-examples-tron-vault-contract";

import { addAllowedTokensToVault } from "./add-allowed-tokens.ts";
import { resolveTokenFeesByToken } from "./fee-config.ts";
import {
  type InitialiseAddressFreeInputs,
  initialiseVault,
  type InitialiseVaultOutcome,
  resolveInitialiseAddressFreeInputs,
} from "./initialise-vault.ts";
import { resolveVaultFeeLimitOverrides, setFeeLimitsOnVault } from "./set-fee-limits.ts";
import { setFeeRecipientOnVault, type SetFeeRecipientOutcome } from "./set-fee-recipient.ts";
import {
  assertLendPairListed,
  assertLendShareTokenAsset,
  resolveLendPair,
  setLendPairOnVault,
  type SetLendPairOutcome,
} from "./set-lend-pair.ts";
import {
  resolveSwapRouter,
  setSwapRouterOnVault,
  type SetSwapRouterOutcome,
} from "./set-swap-router.ts";
import { assertTokenFeesListed, setTokenFeesOnVault } from "./set-token-fees.ts";
import { resolveTokenListings } from "./vault-targets.ts";

/**
 * Configure a deployed vault from the environment: initialise it, list its TRC-20s, reprice
 * them, set the fee recipient, the fee limits, the lend pair and the swap router, in that order,
 * each through the flow its own command runs.
 *
 * @param env - The environment every flow reads.
 * @param contractAddress - The vault to configure.
 * @param wallets - The registry every flow takes the deployer wallet from.
 * @param preflight - What {@link assertVaultConfigurationInputs} resolved from `env` before the
 *   deploy, which `initialise` seals as it is. Without it `initialise` resolves its inputs again.
 * @returns What each flow did.
 * @throws {WalletUnfundedError} If the deployer wallet holds neither NIGHT nor DUST.
 * @throws {Error} If a flow fails: the flows before it have run, and a rerun skips them.
 */
export async function configureVault(
  env: Record<string, string | undefined>,
  contractAddress: string,
  wallets: WalletRegistry,
  preflight?: InitialiseAddressFreeInputs,
): Promise<VaultConfiguration> {
  const initialised = await initialiseVault(env, contractAddress, wallets, preflight);
  const allowedTokens = await addAllowedTokensToVault(env, contractAddress, wallets);
  const repricedTokens = await setTokenFeesOnVault(env, contractAddress, wallets);
  const feeRecipient = await setFeeRecipientOnVault(env, contractAddress, wallets);
  const feeLimits = await setFeeLimitsOnVault(env, contractAddress, wallets);
  const lendPair = await setLendPairOnVault(env, contractAddress, wallets);
  const swapRouter = await setSwapRouterOnVault(env, contractAddress, wallets);
  return {
    initialised,
    allowedTokens,
    repricedTokens,
    feeRecipient,
    feeLimits,
    lendPair,
    swapRouter,
  };
}

/** What each flow of a {@link configureVault} call did. */
export interface VaultConfiguration {
  /** Whether the call initialised the vault. */
  readonly initialised: InitialiseVaultOutcome;
  /** The TRC-20s the call listed. */
  readonly allowedTokens: readonly string[];
  /** The TRC-20s the call repriced. */
  readonly repricedTokens: readonly string[];
  /** Whether the call set the fee recipient. */
  readonly feeRecipient: SetFeeRecipientOutcome;
  /** The limits the vault holds after the call. */
  readonly feeLimits: VaultFeeLimits;
  /** Whether the call set the lend pair. */
  readonly lendPair: SetLendPairOutcome;
  /** Whether the call pinned the swap router. */
  readonly swapRouter: SetSwapRouterOutcome;
}

/**
 * Resolve every input of {@link configureVault} that holds before the vault exists, with the
 * resolvers its flows use, so a missing or malformed one fails ahead of the deploy.
 *
 * @param env - The environment {@link configureVault} will read.
 * @returns The `initialise` inputs it resolved, for {@link configureVault} to seal, so a Tron start
 *   height read from the chain is read once.
 * @throws {Error} If an input is missing or malformed, a known USDT is allowed while none is
 *   sealed, `VAULT_TOKEN_FEES` or the lend pair names a TRC-20 `TRON_ALLOWED_TOKENS` leaves out,
 *   `TRON_RPC_URL` is read and is not a node of the network's Tron chain (see
 *   `assertTronNodeChain`), or the lend share token's asset is not the underlying (see
 *   {@link assertLendShareTokenAsset}): each error names its variable.
 */
export async function assertVaultConfigurationInputs(
  env: Record<string, string | undefined>,
): Promise<InitialiseAddressFreeInputs> {
  const initialiseInputs = await resolveInitialiseAddressFreeInputs(env);
  const listings = resolveTokenListings(env);
  assertTokenFeesListed(resolveTokenFeesByToken(env), listings);
  resolveVaultFeeLimitOverrides(env);
  const pair = resolveLendPair(env);
  resolveSwapRouter(env);
  if (pair !== undefined) {
    assertLendPairListed(pair, listings);
    await assertLendShareTokenAsset(env, pair);
  }
  return initialiseInputs;
}

// A fresh deploy mints a new address, so any of these already set belongs to a previous vault.
const VAULT_BOUND_VARIABLES = [
  "MIDNIGHT_VAULT_CONTRACT_ADDRESS",
  "TRON_VAULT_ADDRESS",
  "MPC_RESPONSE_KEY",
] as const;

/**
 * Refuse a deploy whose environment carries a vault address or a value derived from one, which
 * {@link resolveInitialiseConfig} can check only once the new vault exists.
 *
 * @param env - The environment the deploy and {@link configureVault} will read.
 * @throws {Error} If `MIDNIGHT_VAULT_CONTRACT_ADDRESS`, `TRON_VAULT_ADDRESS` or `MPC_RESPONSE_KEY`
 *   is set.
 */
export function assertNoVaultBoundPresets(env: Record<string, string | undefined>): void {
  const stale = VAULT_BOUND_VARIABLES.filter((name) => envOrUndefined(env, name) !== undefined);
  if (stale.length === 0) return;
  throw new Error(
    `${stale.join(", ")} ${stale.length === 1 ? "is" : "are"} set, but a fresh deploy mints a ` +
      "new vault address that these values derive from, so they belong to a previous vault. " +
      "Unset them to deploy a new vault, or run `yarn initialise:tron-vault` to initialise the " +
      "one they name.",
  );
}
