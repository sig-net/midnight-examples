// `initialise`: the deployer's one-off call sealing the vault's post-deploy configuration. The
// vault's Tron address and the MPC response key both derive from the vault's own contract
// address, so neither can be a constructor argument.

import type { PublicDataProvider } from "@midnight-ntwrk/midnight-js/types";
import {
  deriveMidnightResponseKey,
  formatSecp256k1PublicKey,
  hexToBytes,
  parseSecp256k1PublicKey,
  SIGNET_DEFAULT_KEY_VERSION,
  type TronAddress,
} from "@sig-net/midnight";
import {
  envOrUndefined,
  resolveMpcRootPublicKey,
  type WalletRegistry,
} from "@sig-net/midnight-contract-deploy";
import {
  addressBytes,
  type DeployedVaultContract,
  deriveVaultTronAddress,
  readVaultLedger,
} from "@sig-net/midnight-examples-tron-vault-contract";

import { resolveVaultContractAddress, withDeployerVault } from "./deployer-vault.ts";
import { type FeeRecipientKeys, resolveFeeRecipient } from "./fee-config.ts";
import {
  assertUsdtSealedIfAllowed,
  resolveAllowedTokens,
  resolveTronStartHeight,
  resolveUsdtAddress,
} from "./vault-targets.ts";

/**
 * Join a deployed vault as the deployer and initialise it: the standalone counterpart of
 * {@link initialiseVaultContract} for entrypoints that hold no session.
 *
 * @param env - The environment: everything {@link withDeployerVault} and
 *   {@link resolveInitialiseConfig} read. Defaults to `process.env`.
 * @param contractAddress - The vault to initialise. Defaults to `MIDNIGHT_VAULT_CONTRACT_ADDRESS`.
 * @param wallets - A registry to take the deployer wallet from, when the caller keeps wallets
 *   open across steps. Without one the wallet is opened for this call and closed after it.
 * @param addressFree - The inputs a preflight already resolved from `env` (see
 *   {@link resolveInitialiseAddressFreeInputs}), sealed as they are. Without them they are
 *   resolved here.
 * @returns Whether this call initialised the vault or found it already initialised.
 * @throws {WalletUnfundedError} If the deployer wallet holds neither NIGHT nor DUST: the error
 *   carries the wallet's NIGHT receive address to fund.
 * @throws {Error} If no contract address is available, an argument does not resolve (see
 *   {@link resolveInitialiseConfig}), no spendable DUST appears after registering the wallet's
 *   NIGHT, no contract answers at the address, or the circuit rejects the caller.
 */
export async function initialiseVault(
  env: Record<string, string | undefined> = process.env,
  contractAddress?: string,
  wallets?: WalletRegistry,
  addressFree?: InitialiseAddressFreeInputs,
): Promise<InitialiseVaultOutcome> {
  const vaultContractAddress = resolveVaultContractAddress(env, contractAddress, "initialise");

  // Resolved before a wallet starts, so a missing variable fails ahead of a sync.
  const config = await resolveInitialiseConfig(env, vaultContractAddress, addressFree);

  return withDeployerVault(
    env,
    vaultContractAddress,
    "initialising",
    {
      TRON_RPC_URL: envOrUndefined(env, "TRON_RPC_URL"),
      TRON_START_HEIGHT: String(config.tronStartHeight),
      TRON_USDT_ADDRESS: config.usdtAddress,
      MPC_SECP256K1_PUBKEY: resolveMpcRootPublicKey(env).value,
      VAULT_FEE_RECIPIENT_COIN_PUBLIC_KEY: config.feeRecipient.coinPublicKey,
      VAULT_FEE_RECIPIENT_ENCRYPTION_PUBLIC_KEY: config.feeRecipient.encryptionPublicKey,
    },
    (vault, publicDataProvider) =>
      initialiseVaultContract(vault, publicDataProvider, vaultContractAddress, config),
    wallets,
  );
}

/** What an {@link initialiseVaultContract} call did. */
export enum InitialiseVaultOutcome {
  /** The initialise circuit ran and sealed the configuration in this call. */
  Initialised = "initialised",
  /** The ledger already reported the vault initialised, so nothing was submitted. */
  AlreadyInitialised = "already-initialised",
}

/** Every argument the vault's `initialise` circuit takes, fully resolved. */
export interface VaultInitialiseConfig {
  /** The vault's own derived Tron account, the enforced recipient of every deposit. */
  readonly vaultTronAddress: TronAddress;
  /** The Tron height the vault starts from: an attestation at or below it is recorded unviable. */
  readonly tronStartHeight: bigint;
  /** The Tron USDT contract in its 20-byte form as 0x hex, the zero address for none. */
  readonly usdtAddress: string;
  /**
   * The MPC response key for THIS vault contract (SEC1 hex): `f(MPC root key, vault contract
   * address)`, the vault's key of the `attestation` purpose. `queueAttestation` accepts only
   * attestations ECDSA-signed by it.
   */
  readonly mpcResponseKey: string;
  /** The MPC signing key version the response key and every vault request are derived under. */
  readonly mpcKeyVersion: bigint;
  /** The wallet every fee coin is minted to. */
  readonly feeRecipient: FeeRecipientKeys;
}

/**
 * Resolve every `initialise` argument for the vault at `vaultContractAddress`. The vault's Tron
 * address and MPC response key derive from the MPC's secp256k1 public key and that contract
 * address. A value already pinned in the environment is checked against the derivation, since
 * a stale pin would seal an account the MPC never signs from.
 *
 * @param env - The environment providing `MPC_SECP256K1_PUBKEY` where the SDK publishes no MPC
 *   root public key for the network (see `resolveMpcRootPublicKey`), the variables
 *   {@link resolveTronStartHeight}, {@link resolveUsdtAddress} and {@link resolveFeeRecipient}
 *   read, `TRON_ALLOWED_TOKENS`, and the optional pins `TRON_VAULT_ADDRESS` and
 *   `MPC_RESPONSE_KEY`.
 * @param vaultContractAddress - The deployed vault contract's address.
 * @param addressFree - The arguments a preflight already resolved from `env`, taken as they are.
 *   Without them they are resolved here (see {@link resolveInitialiseAddressFreeInputs}).
 * @returns The resolved arguments.
 * @throws {Error} If no MPC root public key or start height resolves, `MPC_SECP256K1_PUBKEY` is
 *   not a secp256k1 public key, a Tron variable is malformed, a known USDT is allowed while no
 *   USDT is sealed, `TRON_VAULT_ADDRESS` or `MPC_RESPONSE_KEY` contradicts the derivation, or
 *   the fee recipient does not resolve (see {@link resolveFeeRecipient}).
 */
export async function resolveInitialiseConfig(
  env: Record<string, string | undefined>,
  vaultContractAddress: string,
  addressFree?: InitialiseAddressFreeInputs,
): Promise<VaultInitialiseConfig> {
  const { mpcSecp256k1PublicKey, tronStartHeight, usdtAddress, feeRecipient } =
    addressFree ?? (await resolveInitialiseAddressFreeInputs(env));

  const vaultTronAddress = deriveVaultTronAddress(mpcSecp256k1PublicKey, vaultContractAddress);
  assertDerivedMatch(
    envOrUndefined(env, "TRON_VAULT_ADDRESS"),
    vaultTronAddress.base58,
    "TRON_VAULT_ADDRESS",
    (text) => text,
  );

  const mpcResponseKey = formatSecp256k1PublicKey(
    deriveMidnightResponseKey(mpcSecp256k1PublicKey, vaultContractAddress),
  );
  assertDerivedMatch(
    envOrUndefined(env, "MPC_RESPONSE_KEY"),
    mpcResponseKey,
    "MPC_RESPONSE_KEY",
    (text) => text.toLowerCase(),
  );

  return {
    vaultTronAddress,
    tronStartHeight,
    usdtAddress,
    mpcResponseKey,
    mpcKeyVersion: SIGNET_DEFAULT_KEY_VERSION,
    feeRecipient,
  };
}

/** The `initialise` arguments that do not derive from the vault's contract address. */
export interface InitialiseAddressFreeInputs {
  /** The MPC root public key, canonical uncompressed SEC1 hex. */
  readonly mpcSecp256k1PublicKey: string;
  /** See {@link VaultInitialiseConfig.tronStartHeight}. */
  readonly tronStartHeight: bigint;
  /** See {@link VaultInitialiseConfig.usdtAddress}. */
  readonly usdtAddress: string;
  /** See {@link VaultInitialiseConfig.feeRecipient}. */
  readonly feeRecipient: FeeRecipientKeys;
}

/**
 * Resolve every `initialise` argument that holds before the vault exists, so a deploy can fail
 * on one before it spends a transaction.
 *
 * @param env - The environment {@link resolveInitialiseConfig} reads, less its two pins.
 * @returns The resolved arguments.
 * @throws {Error} As {@link resolveInitialiseConfig} does, except for the two pins.
 */
export async function resolveInitialiseAddressFreeInputs(
  env: Record<string, string | undefined>,
): Promise<InitialiseAddressFreeInputs> {
  // The SDK's published key for a deployed network, or MPC_SECP256K1_PUBKEY in any spelling,
  // canonicalised so the derivations read one form.
  const mpcSecp256k1PublicKey = resolveMpcRootPublicKey(env).value;
  const tronStartHeight = await resolveTronStartHeight(env);
  const usdtAddress = resolveUsdtAddress(env);
  assertUsdtSealedIfAllowed(resolveAllowedTokens(env), usdtAddress);
  return {
    mpcSecp256k1PublicKey,
    tronStartHeight,
    usdtAddress,
    feeRecipient: resolveFeeRecipient(env),
  };
}

// A preset that contradicts the derivation would seal a value nothing can sign for.
function assertDerivedMatch(
  preset: string | undefined,
  derived: string,
  name: string,
  canonical: (text: string) => string,
): void {
  if (preset !== undefined && canonical(preset) !== canonical(derived)) {
    throw new Error(
      `${name} is set to ${preset}, but the vault contract derives ${derived}. ` +
        "Unset it, or point it at the contract it belongs to.",
    );
  }
}

/**
 * Run the vault's one-shot `initialise` circuit, skipping when the ledger already reports the
 * vault initialised, so a rerun against a kept contract address is a no-op. The caller must hold
 * the DEPLOYER identity.
 *
 * @param vault - The joined vault contract handle.
 * @param publicDataProvider - The provider to read the vault's current ledger state through.
 * @param vaultContractAddress - The vault contract's address (the state to read).
 * @param config - The resolved circuit arguments, from {@link resolveInitialiseConfig}.
 * @returns Whether this call initialised the vault or found it already initialised.
 * @throws {Error} If an argument is malformed or the circuit rejects the caller.
 */
export async function initialiseVaultContract(
  vault: DeployedVaultContract,
  publicDataProvider: PublicDataProvider,
  vaultContractAddress: string,
  config: VaultInitialiseConfig,
): Promise<InitialiseVaultOutcome> {
  if ((await readVaultLedger(publicDataProvider, vaultContractAddress)).initialised) {
    console.log("vault is already initialised, skipping initialise");
    return InitialiseVaultOutcome.AlreadyInitialised;
  }

  console.log(`vault contract:     ${vaultContractAddress}`);
  console.log(`vault Tron address: ${config.vaultTronAddress.base58}`);
  console.log(`Tron start height:  ${String(config.tronStartHeight)}`);
  console.log(`Tron USDT:          ${config.usdtAddress}`);
  console.log(`MPC response key:   ${config.mpcResponseKey}`);
  console.log(`MPC key version:    ${String(config.mpcKeyVersion)}`);
  console.log(`fee recipient:      coin ${config.feeRecipient.coinPublicKey}`);
  console.log(`                    enc  ${config.feeRecipient.encryptionPublicKey}`);

  const result = await vault.callTx.initialise(
    config.vaultTronAddress.bytes.slice(1),
    parseSecp256k1PublicKey(config.mpcResponseKey),
    config.mpcKeyVersion,
    config.tronStartHeight,
    addressBytes(config.usdtAddress),
    { bytes: hexToBytes(config.feeRecipient.coinPublicKey) },
    hexToBytes(config.feeRecipient.encryptionPublicKey),
  );
  console.log(`initialise finalized in tx ${result.public.txId}`);
  return InitialiseVaultOutcome.Initialised;
}
