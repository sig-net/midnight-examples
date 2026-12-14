// `setLendPair`: the deployer pairs a listed underlying with its listed ERC-4626 share token, and
// names the smallest supply the vault admits, in underlying coin units. The circuit is one-shot,
// so a vault already holding the pair is left alone, and one holding another pair fails the run.

import type { PublicDataProvider } from "@midnight-ntwrk/midnight-js/types";
import { bytesToHex } from "@sig-net/midnight";
import { envOrUndefined, type WalletRegistry } from "@sig-net/midnight-contract-deploy";
import {
  addressBytes,
  type DeployedVaultContract,
  readVaultLedger,
} from "@sig-net/midnight-examples-tron-vault-contract";

import { resolveVaultContractAddress, withDeployerVault } from "./deployer-vault.ts";
import {
  assertTronNodeChain,
  resolveTokenFactors,
  stripTrailingSlashes,
  type TokenListings,
  tronAddressVariableBytes,
} from "./vault-targets.ts";

/** The pair and minimum `setLendPair` records. */
export interface LendPair {
  /** The underlying TRC-20, in its 20-byte form as lowercased 0x hex. */
  readonly underlying: string;
  /** The ERC-4626 share token over it, in the same form. */
  readonly shareToken: string;
  /** The smallest supply the vault admits, in underlying coin units. */
  readonly minSupply: bigint;
  /**
   * The share token's factor, which `TRON_TOKEN_FACTORS` must name: at factor 1 an 18-decimal
   * share token's shares overflow a coin on most supplies, which then cannot settle.
   */
  readonly shareFactor: bigint;
}

/** What a {@link setLendPairOnVaultContract} or {@link setLendPairOnVault} call did. */
export enum SetLendPairOutcome {
  /** The circuit ran and recorded the pair in this call. */
  Set = "set",
  /** The ledger already held the pair, so nothing was submitted. */
  AlreadySet = "already-set",
  /** The environment names no pair, so nothing was submitted. */
  NotConfigured = "not-configured",
}

const LEND_PAIR_VARIABLES = [
  "TRON_LEND_UNDERLYING",
  "TRON_LEND_SHARE_TOKEN",
  "TRON_LEND_MIN_SUPPLY",
] as const;

/**
 * Join a deployed vault as the deployer and record the lend pair the environment names: the
 * standalone counterpart of {@link setLendPairOnVaultContract} for entrypoints that hold no
 * session. An environment naming no pair starts no wallet.
 *
 * @param env - The environment: the variables {@link resolveLendPair} reads and everything
 *   {@link withDeployerVault} reads. Defaults to `process.env`.
 * @param contractAddress - The vault to configure. Defaults to `MIDNIGHT_VAULT_CONTRACT_ADDRESS`.
 * @param wallets - A registry to take the deployer wallet from, when the caller keeps wallets
 *   open across steps. Without one the wallet is opened for this call and closed after it.
 * @returns What the call did.
 * @throws {WalletUnfundedError} If the deployer wallet holds neither NIGHT nor DUST.
 * @throws {Error} If no contract address is available, a variable is malformed, the share
 *   token's asset is not the underlying (see {@link assertLendShareTokenAsset}), or the call
 *   fails as {@link setLendPairOnVaultContract} does.
 */
export async function setLendPairOnVault(
  env: Record<string, string | undefined> = process.env,
  contractAddress?: string,
  wallets?: WalletRegistry,
): Promise<SetLendPairOutcome> {
  const vaultContractAddress = resolveVaultContractAddress(
    env,
    contractAddress,
    "set the lend pair of",
  );
  const pair = resolveLendPair(env);
  if (pair === undefined) {
    console.log("TRON_LEND_SHARE_TOKEN names no lend pair, nothing to set");
    return SetLendPairOutcome.NotConfigured;
  }
  await assertLendShareTokenAsset(env, pair);
  return withDeployerVault(
    env,
    vaultContractAddress,
    "setting the lend pair of",
    Object.fromEntries(LEND_PAIR_VARIABLES.map((name) => [name, envOrUndefined(env, name)])),
    (vault, publicDataProvider) =>
      setLendPairOnVaultContract(vault, publicDataProvider, vaultContractAddress, pair),
    wallets,
  );
}

/**
 * Call the vault's `setLendPair` circuit with `pair`, unless the ledger already holds it. Both
 * tokens must already be listed: the check here fails before any call is submitted. The caller
 * must hold the DEPLOYER identity.
 *
 * @param vault - The joined vault contract handle.
 * @param publicDataProvider - The provider to read the vault's current ledger state through.
 * @param vaultContractAddress - The vault contract's address.
 * @param pair - The pair to record, from {@link resolveLendPair}.
 * @returns Whether this call recorded the pair or found it already recorded.
 * @throws {Error} If the vault is not initialised, holds another pair, does not list a token of
 *   `pair`, lists the share token at another factor than `pair.shareFactor`, or the circuit
 *   rejects the caller.
 */
export async function setLendPairOnVaultContract(
  vault: DeployedVaultContract,
  publicDataProvider: PublicDataProvider,
  vaultContractAddress: string,
  pair: LendPair,
): Promise<SetLendPairOutcome> {
  const state = await readVaultLedger(publicDataProvider, vaultContractAddress);
  if (!state.initialised) {
    throw new Error("the vault is not initialised: run `yarn initialise:tron-vault` first");
  }
  if (!state.lendShareToken.every((byte) => byte === 0)) {
    const held: LendPair = {
      underlying: `0x${bytesToHex(state.lendUnderlying)}`,
      shareToken: `0x${bytesToHex(state.lendShareToken)}`,
      minSupply: state.lendMinSupply,
      shareFactor: state.allowedTokens.lookup(state.lendShareToken).factor,
    };
    if (formatLendPair(held) !== formatLendPair(pair)) {
      throw new Error(
        `the vault already pairs ${formatLendPair(held)}, and setLendPair is one-shot`,
      );
    }
    console.log(`lend pair already ${formatLendPair(held)}, skipping`);
    return SetLendPairOutcome.AlreadySet;
  }
  for (const token of [pair.underlying, pair.shareToken]) {
    if (!state.allowedTokens.member(addressBytes(token))) {
      throw new Error(
        `the vault does not allow TRC-20 ${token}: run \`yarn add-allowed-tokens:tron-vault\` first`,
      );
    }
  }
  const listedFactor = state.allowedTokens.lookup(addressBytes(pair.shareToken)).factor;
  if (listedFactor !== pair.shareFactor) {
    throw new Error(
      `the vault lists share token ${pair.shareToken} at factor ${String(listedFactor)}, not ` +
        `the ${String(pair.shareFactor)} TRON_TOKEN_FACTORS names: the listing cannot change, ` +
        "so the pair is left unset",
    );
  }
  const result = await vault.callTx.setLendPair(
    addressBytes(pair.underlying),
    addressBytes(pair.shareToken),
    pair.minSupply,
  );
  console.log(`lend pair set to ${formatLendPair(pair)} in tx ${result.public.txId}`);
  return SetLendPairOutcome.Set;
}

function formatLendPair(pair: LendPair): string {
  return (
    `${pair.underlying} -> ${pair.shareToken} (factor ${String(pair.shareFactor)}), ` +
    `min supply ${String(pair.minSupply)}`
  );
}

const UINT64_MAX = 2n ** 64n - 1n;

/**
 * Resolve the pair `TRON_LEND_UNDERLYING` and `TRON_LEND_SHARE_TOKEN` name (each a base58 Tron
 * address or 20-byte hex) with the minimum `TRON_LEND_MIN_SUPPLY` gives in underlying coin units,
 * and the share token's factor from `TRON_TOKEN_FACTORS`. The three variables are set together or
 * not at all.
 *
 * @param env - The environment to read the three variables and `TRON_TOKEN_FACTORS` from.
 * @returns The pair, or `undefined` when none of the three is set.
 * @throws {Error} If only some are set, an address is malformed or zero, the two name one token,
 *   the minimum is not a positive integer that fits a Uint<64>, or `TRON_TOKEN_FACTORS` does not
 *   name the share token.
 */
export function resolveLendPair(env: Record<string, string | undefined>): LendPair | undefined {
  const underlying = envOrUndefined(env, "TRON_LEND_UNDERLYING");
  const shareToken = envOrUndefined(env, "TRON_LEND_SHARE_TOKEN");
  const minSupply = envOrUndefined(env, "TRON_LEND_MIN_SUPPLY");
  if (underlying === undefined && shareToken === undefined && minSupply === undefined) {
    return undefined;
  }
  if (underlying === undefined || shareToken === undefined || minSupply === undefined) {
    throw new Error(`${LEND_PAIR_VARIABLES.join(", ")} name one pair, so set all three or none.`);
  }
  if (!/^[1-9]\d*$/.test(minSupply) || BigInt(minSupply) > UINT64_MAX) {
    throw new Error(
      `TRON_LEND_MIN_SUPPLY must be a positive integer that fits a Uint<64>, got "${minSupply}".`,
    );
  }
  const underlyingAddress = `0x${bytesToHex(tronAddressVariableBytes("TRON_LEND_UNDERLYING", underlying))}`;
  const shareTokenAddress = `0x${bytesToHex(tronAddressVariableBytes("TRON_LEND_SHARE_TOKEN", shareToken))}`;
  for (const [name, token] of [
    ["TRON_LEND_UNDERLYING", underlyingAddress],
    ["TRON_LEND_SHARE_TOKEN", shareTokenAddress],
  ] as const) {
    if (addressBytes(token).every((byte) => byte === 0)) {
      throw new Error(`${name} is the zero address, which the vault never pairs.`);
    }
  }
  if (underlyingAddress === shareTokenAddress) {
    throw new Error("TRON_LEND_UNDERLYING and TRON_LEND_SHARE_TOKEN name the same token.");
  }
  const shareFactor = resolveTokenFactors(env).get(shareTokenAddress);
  if (shareFactor === undefined) {
    throw new Error(
      `TRON_TOKEN_FACTORS must name TRON_LEND_SHARE_TOKEN ${shareTokenAddress}: its factor is ` +
        "fixed at listing, and at factor 1 an 18-decimal share token's larger supplies cannot settle.",
    );
  }
  return {
    underlying: underlyingAddress,
    shareToken: shareTokenAddress,
    minSupply: BigInt(minSupply),
    shareFactor,
  };
}

/**
 * Refuse a pair whose tokens this run's listing leaves out: a fresh deploy lists its TRC-20s just
 * before it records the pair, and the circuit refuses an unlisted token only once the vault
 * exists.
 *
 * @param pair - The pair the environment names, from {@link resolveLendPair}.
 * @param listings - The TRC-20s this run lists, from `resolveTokenListings`.
 * @throws {Error} If `listings` leaves out the pair's underlying or share token.
 */
export function assertLendPairListed(pair: LendPair, listings: TokenListings): void {
  for (const [name, token] of [
    ["TRON_LEND_UNDERLYING", pair.underlying],
    ["TRON_LEND_SHARE_TOKEN", pair.shareToken],
  ] as const) {
    if (!listings.has(token)) {
      throw new Error(`${name} ${token} is not in TRON_ALLOWED_TOKENS, so the pair cannot be set.`);
    }
  }
}

/**
 * Refuse a pair whose share token, asked through `TRON_RPC_URL`, does not answer ERC-4626
 * `asset()` with the pair's underlying.
 *
 * @param env - The environment to read `TRON_RPC_URL` and `NETWORK_ID` from.
 * @param pair - The pair the environment names, from {@link resolveLendPair}.
 * @throws {Error} If `TRON_RPC_URL` is unset or not a URL, the node fails
 *   {@link assertTronNodeChain} or does not answer (naming only the URL's origin), the answer
 *   carries a `result.code` or `result.message`, it holds anything but one 32-byte word with
 *   twelve zero upper bytes, or the word's address is not `pair.underlying`.
 */
export async function assertLendShareTokenAsset(
  env: Record<string, string | undefined>,
  pair: LendPair,
): Promise<void> {
  const subject = `TRON_LEND_SHARE_TOKEN ${pair.shareToken}'s asset()`;
  const rpcUrl = envOrUndefined(env, "TRON_RPC_URL");
  if (rpcUrl === undefined) {
    throw new Error(
      `TRON_RPC_URL is required to read ${subject}, which must be TRON_LEND_UNDERLYING ` +
        `${pair.underlying} before the pair is set.`,
    );
  }
  if (!URL.canParse(rpcUrl)) {
    throw new Error(`TRON_RPC_URL is not a URL, so ${subject} cannot be read`);
  }
  await assertTronNodeChain(env, rpcUrl);
  let answer: TronConstantCallAnswer | null;
  try {
    answer = await callShareTokenAsset(rpcUrl, pair.shareToken);
  } catch (error) {
    // The origin alone: an RPC URL can carry its API key in the path or the query.
    throw new Error(
      `TRON_RPC_URL (${new URL(rpcUrl).origin}) is not answering, so ${subject} cannot be read`,
      { cause: error },
    );
  }
  const notErc4626 =
    `so it is not an ERC-4626 over TRON_LEND_UNDERLYING ${pair.underlying}: ` +
    "the pair is left unset.";
  const failure = answer?.result;
  if (failure?.code !== undefined || failure?.message !== undefined) {
    throw new Error(
      `${subject} was answered with an error (${failure.code ?? "no code"}), ${notErc4626}`,
    );
  }
  const words = answer?.constant_result;
  const word = words?.length === 1 ? words[0] : undefined;
  // An address is an ABI word whose upper 12 bytes are zero.
  if (typeof word !== "string" || !/^(?:00){12}[0-9a-fA-F]{40}$/.test(word)) {
    throw new Error(`${subject} returned no 32-byte address word, ${notErc4626}`);
  }
  const asset = `0x${word.slice(24).toLowerCase()}`;
  if (asset !== pair.underlying) {
    throw new Error(
      `${subject} is ${asset}, not TRON_LEND_UNDERLYING ${pair.underlying}: the pair is left unset.`,
    );
  }
}

const ERC4626_ASSET_SIGNATURE = "asset()";

interface TronConstantCallAnswer {
  readonly constant_result?: readonly string[];
  readonly result?: { readonly code?: string; readonly message?: string };
}

async function callShareTokenAsset(
  rpcUrl: string,
  shareToken: string,
): Promise<TronConstantCallAnswer | null> {
  // The node refuses a constant call that names no owner_address, so the share token stands in.
  const tronHex = `41${shareToken.slice(2)}`;
  const response = await fetch(`${stripTrailingSlashes(rpcUrl)}/wallet/triggerconstantcontract`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      owner_address: tronHex,
      contract_address: tronHex,
      function_selector: ERC4626_ASSET_SIGNATURE,
      parameter: "",
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    throw new Error(`Tron triggerconstantcontract answered HTTP ${String(response.status)}`);
  }
  return (await response.json()) as TronConstantCallAnswer | null;
}
