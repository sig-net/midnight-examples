// What the vault is configured against on Tron, resolved from the environment: the start
// height and the USDT address `initialise` seals, and the TRC-20s `addAllowedToken` lists with
// their fees and factors.

import { bytesToHex } from "@sig-net/midnight";
import {
  envOrUndefined,
  getNetworkId,
  MidnightNetwork,
  type NetworkId,
} from "@sig-net/midnight-contract-deploy";
import { addressBytes, type TokenFees } from "@sig-net/midnight-examples-tron-vault-contract";

import { address20Bytes, address20Hex } from "./address-20.ts";
import { resolveTokenFeesFor } from "./fee-config.ts";

/**
 * Resolve the Tron height `initialise` seals as the vault's first `lastSeen`: an attestation at
 * or below it is recorded unviable.
 *
 * @param env - The environment to read `TRON_START_HEIGHT` and `TRON_RPC_URL` from.
 * @returns `TRON_START_HEIGHT` when set, else the latest block `TRON_RPC_URL` reports.
 * @throws {Error} If `TRON_START_HEIGHT` is malformed, neither variable is set, or
 *   `TRON_RPC_URL` is not a URL, fails {@link assertTronNodeChain} or does not answer, naming
 *   only the URL's origin.
 */
export async function resolveTronStartHeight(
  env: Record<string, string | undefined>,
): Promise<bigint> {
  const preset = envOrUndefined(env, "TRON_START_HEIGHT");
  if (preset !== undefined) {
    if (!/^(0|[1-9]\d*)$/.test(preset)) {
      throw new Error(`TRON_START_HEIGHT must be a non-negative integer, got "${preset}".`);
    }
    return BigInt(preset);
  }
  const rpcUrl = envOrUndefined(env, "TRON_RPC_URL");
  if (rpcUrl === undefined) {
    throw new Error(
      "TRON_START_HEIGHT or TRON_RPC_URL is required to initialise the vault: the start height " +
        "bounds the attestations the vault accepts, and the RPC lets it be read from the chain.",
    );
  }
  if (!URL.canParse(rpcUrl)) {
    throw new Error("TRON_RPC_URL is not a URL, so the Tron start height cannot be read");
  }
  await assertTronNodeChain(env, rpcUrl);
  try {
    return await getTronBlockNumber(rpcUrl);
  } catch (error) {
    // The origin alone: an RPC URL can carry its API key in the path or the query.
    throw new Error(
      `TRON_RPC_URL (${new URL(rpcUrl).origin}) is not answering, so the Tron start height cannot be read`,
      { cause: error },
    );
  }
}

/**
 * Read the latest block number a Tron node reports.
 *
 * @param rpcUrl - The node's HTTP API base URL.
 * @returns The latest block number.
 * @throws {Error} If the node does not answer with a block number.
 */
export async function getTronBlockNumber(rpcUrl: string): Promise<bigint> {
  const response = await fetch(`${stripTrailingSlashes(rpcUrl)}/wallet/getnowblock`, {
    method: "POST",
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    throw new Error(`Tron getnowblock answered HTTP ${String(response.status)}`);
  }
  const block = (await response.json()) as TronNowBlock;
  const number = block.block_header?.raw_data?.number;
  if (number === undefined) {
    throw new Error("Tron getnowblock returned no block_header.raw_data.number");
  }
  return BigInt(number);
}

interface TronNowBlock {
  readonly block_header?: { readonly raw_data?: { readonly number?: number } };
}

/**
 * Drop the trailing slashes of a Tron node URL, so an API path appends to it.
 *
 * @param url - The node's HTTP API base URL.
 * @returns The URL without trailing slashes.
 */
export function stripTrailingSlashes(url: string): string {
  let stripped = url;
  while (stripped.endsWith("/")) {
    stripped = stripped.slice(0, -1);
  }
  return stripped;
}

/**
 * Resolve the TRC-20s `TRON_ALLOWED_TOKENS` lists, comma-separated, each in either address form.
 *
 * @param env - The environment to read `TRON_ALLOWED_TOKENS` from.
 * @returns The listed TRC-20s in the 20-byte form the vault keys them by, in listed order, each
 *   once.
 * @throws {Error} If an entry is neither form or is the zero address.
 */
export function resolveAllowedTokens(env: Record<string, string | undefined>): readonly string[] {
  const listed = envOrUndefined(env, "TRON_ALLOWED_TOKENS");
  if (!listed) return [];
  const tokens: string[] = [];
  for (const entry of listed.split(",")) {
    const trimmed = entry.trim();
    if (trimmed === "") continue;
    const bytes = tronAddressVariableBytes("TRON_ALLOWED_TOKENS", trimmed);
    if (bytes.every((byte) => byte === 0)) {
      throw new Error("TRON_ALLOWED_TOKENS lists the zero address, which the vault never allows.");
    }
    const token = `0x${bytesToHex(bytes)}`;
    if (!tokens.includes(token)) tokens.push(token);
  }
  return tokens;
}

/**
 * Resolve the factors `TRON_TOKEN_FACTORS` gives: a JSON object mapping a TRC-20 (either address
 * form) to its factor, the base units one coin unit counts (10^s), as a positive integer string
 * or a safe integer. Unset or blank gives no factor.
 *
 * @param env - The environment to read `TRON_TOKEN_FACTORS` from.
 * @returns Each named token's factor, keyed by its 20-byte form as lowercased 0x hex.
 * @throws {Error} If the value is not a JSON object, a key is neither address form or is the
 *   zero address or names a token twice, or a factor is not a positive integer that fits a
 *   Uint<64>.
 */
export function resolveTokenFactors(
  env: Record<string, string | undefined>,
): ReadonlyMap<string, bigint> {
  const raw = envOrUndefined(env, "TRON_TOKEN_FACTORS");
  if (raw === undefined) return new Map();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error("TRON_TOKEN_FACTORS must be a JSON object keyed by TRC-20 address.", {
      cause: error,
    });
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("TRON_TOKEN_FACTORS must be a JSON object keyed by TRC-20 address.");
  }
  const factors = new Map<string, bigint>();
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    const bytes = tronAddressVariableBytes("TRON_TOKEN_FACTORS", key.trim());
    if (bytes.every((byte) => byte === 0)) {
      throw new Error("TRON_TOKEN_FACTORS names the zero address, which the vault never allows.");
    }
    const token = `0x${bytesToHex(bytes)}`;
    if (factors.has(token)) {
      throw new Error(`TRON_TOKEN_FACTORS names ${token} twice.`);
    }
    factors.set(token, parseTokenFactor(`TRON_TOKEN_FACTORS[${key}]`, value));
  }
  return factors;
}

const UINT64_MAX = 2n ** 64n - 1n;

function parseTokenFactor(label: string, value: unknown): bigint {
  if (typeof value === "number" && !Number.isSafeInteger(value)) {
    throw new Error(`${label} must be an integer, got ${String(value)}.`);
  }
  if (typeof value !== "string" && typeof value !== "number") {
    throw new Error(`${label} must be a positive integer, as a string or a number.`);
  }
  const text = String(value);
  if (!/^[1-9]\d*$/.test(text)) {
    throw new Error(`${label} must be a positive integer, got "${text}".`);
  }
  const factor = BigInt(text);
  if (factor > UINT64_MAX) {
    throw new Error(`${label} must fit a Uint<64>, got ${text}.`);
  }
  return factor;
}

/**
 * A TRC-20's listing, as `addAllowedToken` records it: its fees, and the factor, fixed at
 * listing, that one coin unit counts in the token's base units.
 */
export interface TokenListing {
  /** The per-action fees, in the token's coin units. */
  readonly fees: TokenFees;
  /** Base units per coin unit: 10^s, 1 for an unshifted token. */
  readonly factor: bigint;
}

/** Each listed TRC-20's listing, keyed by its 20-byte form as lowercased 0x hex, in listed order. */
export type TokenListings = ReadonlyMap<string, TokenListing>;

/**
 * Resolve the listing of every TRC-20 `TRON_ALLOWED_TOKENS` lists: its fees from
 * `VAULT_TOKEN_FEES` or the flat `VAULT_FEE_*` values (see {@link resolveTokenFeesFor}), and its
 * factor from `TRON_TOKEN_FACTORS`, 1 when the map leaves it out. A factor is fixed at listing,
 * so a factor naming a token the list leaves out (a mistyped key) is refused, and so is a list
 * naming `TRON_LEND_SHARE_TOKEN` without a factor for it.
 *
 * @param env - The environment to read the list, the fees, the factors and
 *   `TRON_LEND_SHARE_TOKEN` from.
 * @returns Each listed token's listing, in listed order.
 * @throws {Error} If the list, the fees or the factors are malformed (see
 *   {@link resolveAllowedTokens}, {@link resolveTokenFeesFor} and {@link resolveTokenFactors}),
 *   the list names tokens and a factor names one it leaves out, or the list names the lend share
 *   token and no factor does.
 */
export function resolveTokenListings(env: Record<string, string | undefined>): TokenListings {
  const factors = resolveTokenFactors(env);
  const listings = new Map<string, TokenListing>();
  for (const [token, fees] of resolveTokenFeesFor(env, resolveAllowedTokens(env))) {
    listings.set(token, { fees, factor: factors.get(token) ?? 1n });
  }
  if (listings.size > 0) {
    for (const token of factors.keys()) {
      if (!listings.has(token)) {
        throw new Error(
          `TRON_TOKEN_FACTORS names ${token}, which TRON_ALLOWED_TOKENS does not list.`,
        );
      }
    }
  }
  const shareToken = envOrUndefined(env, "TRON_LEND_SHARE_TOKEN");
  if (shareToken !== undefined) {
    const token = `0x${bytesToHex(tronAddressVariableBytes("TRON_LEND_SHARE_TOKEN", shareToken))}`;
    if (listings.has(token) && !factors.has(token)) {
      throw new Error(
        `TRON_TOKEN_FACTORS must name TRON_LEND_SHARE_TOKEN ${token}: its factor is fixed at ` +
          "listing, and at factor 1 an 18-decimal share token's larger supplies cannot settle.",
      );
    }
  }
  return listings;
}

// Block 0's id on each network's Tron chain, as `/wallet/getblockbynum` answers it.
const KNOWN_TRON_GENESIS_BLOCK_ID: Partial<Record<NetworkId, string>> = {
  [MidnightNetwork.Preprod]: "0000000000000000d698d4192c56cb6be724a558448e2684802de4d6cd8690dc",
  [MidnightNetwork.Mainnet]: "00000000000000001ebf88508a03865c71d452e25f4d51194196a1d22b6653dc",
};

/**
 * Refuse a Tron node that is not on the Tron chain of the network `NETWORK_ID` names (Nile on
 * preprod, Tron mainnet on mainnet), by its block 0 id. A network with no known chain asks
 * nothing.
 *
 * @param env - The environment to read `NETWORK_ID` from.
 * @param rpcUrl - The node's HTTP API base URL, from `TRON_RPC_URL`.
 * @throws {Error} If the node does not answer or answers another block 0 id, naming only the
 *   URL's origin.
 */
export async function assertTronNodeChain(
  env: Record<string, string | undefined>,
  rpcUrl: string,
): Promise<void> {
  const network = getNetworkId(env);
  const genesisBlockId = KNOWN_TRON_GENESIS_BLOCK_ID[network];
  if (genesisBlockId === undefined) return;
  // The origin alone: an RPC URL can carry its API key in the path or the query.
  const node = `TRON_RPC_URL (${new URL(rpcUrl).origin})`;
  let blockId: string | undefined;
  try {
    blockId = await getTronGenesisBlockId(rpcUrl);
  } catch (error) {
    throw new Error(`${node} is not answering, so its Tron chain cannot be proven ${network}'s`, {
      cause: error,
    });
  }
  if (blockId?.toLowerCase() !== genesisBlockId) {
    throw new Error(
      `${node} answers block 0 as ${blockId ?? "nothing"}, but ${network}'s Tron chain starts ` +
        `at ${genesisBlockId}: point TRON_RPC_URL at a node of that chain.`,
    );
  }
}

async function getTronGenesisBlockId(rpcUrl: string): Promise<string | undefined> {
  const response = await fetch(`${stripTrailingSlashes(rpcUrl)}/wallet/getblockbynum`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ num: 0 }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    throw new Error(`Tron getblockbynum answered HTTP ${String(response.status)}`);
  }
  const block = (await response.json()) as TronBlock | null;
  return typeof block?.blockID === "string" ? block.blockID : undefined;
}

interface TronBlock {
  readonly blockID?: string;
}

const KNOWN_USDT: Partial<Record<NetworkId, string>> = {
  [MidnightNetwork.Preprod]: "TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf",
  [MidnightNetwork.Mainnet]: "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t",
};

/**
 * Resolve the Tron USDT contract `initialise` seals, the one token whose executed transfer the
 * vault reads as a success whatever it returned.
 *
 * @param env - The environment to read `TRON_USDT_ADDRESS` and `NETWORK_ID` from.
 * @returns The USDT contract in its 20-byte form as lowercased 0x hex, as
 *   {@link resolveNetworkPinnedAddress} resolves it against the network's known USDT (Nile on
 *   preprod, mainnet USDT on mainnet).
 * @throws {Error} If the value is neither a base58 Tron address nor a 20-byte hex address, or
 *   differs from the known USDT on a network that has one.
 */
export function resolveUsdtAddress(env: Record<string, string | undefined>): string {
  return resolveNetworkPinnedAddress(env, "TRON_USDT_ADDRESS", KNOWN_USDT);
}

/**
 * Resolve a Tron contract that a deployed network pins and a local or preview run names in the
 * environment.
 *
 * @param env - The environment to read `name` and `NETWORK_ID` from.
 * @param name - The variable that names the contract.
 * @param known - The contract each network pins, base58.
 * @returns The contract in its 20-byte form as lowercased 0x hex: the network's known contract
 *   when it has one, else the variable's value, else the zero address.
 * @throws {Error} If the value is neither a base58 Tron address nor a 20-byte hex address, or the
 *   network has a known contract and the value resolves to other bytes, naming the variable, the
 *   network, the value and the known contract.
 */
export function resolveNetworkPinnedAddress(
  env: Record<string, string | undefined>,
  name: string,
  known: Partial<Record<NetworkId, string>>,
): string {
  const value = envOrUndefined(env, name);
  const given =
    value === undefined ? undefined : `0x${bytesToHex(tronAddressVariableBytes(name, value))}`;
  const network = getNetworkId(env);
  const pinned = known[network];
  if (pinned === undefined) return given ?? `0x${"00".repeat(20)}`;
  const pinnedAddress = address20Hex(pinned);
  if (given !== undefined && given !== pinnedAddress) {
    throw new Error(
      `${name} holds "${String(value)}", but ${network} pins it to ${pinned} ` +
        `(${pinnedAddress}): unset ${name}, or set it to that address.`,
    );
  }
  return pinnedAddress;
}

/**
 * Refuse allowing a known USDT while the vault seals the zero USDT address, which would read
 * USDT's false transfer result as a failure.
 *
 * @param allowedTokens - The TRC-20s the deployer allows, in the 20-byte form.
 * @param usdtAddress - The USDT contract `initialise` seals, in the 20-byte form.
 * @throws {Error} If a known USDT is allowed while `usdtAddress` is the zero address.
 */
export function assertUsdtSealedIfAllowed(
  allowedTokens: readonly string[],
  usdtAddress: string,
): void {
  if (!addressBytes(usdtAddress).every((byte) => byte === 0)) return;
  const knownUsdt = Object.values(KNOWN_USDT).flatMap((base58) =>
    base58 === undefined ? [] : [address20Hex(base58)],
  );
  const listed = allowedTokens.find((token) => knownUsdt.includes(token.toLowerCase()));
  if (listed === undefined) return;
  throw new Error(
    `TRON_ALLOWED_TOKENS lists the Tron USDT ${listed}, but the usdtAddress initialise seals is ` +
      "the zero address, so the vault would read USDT's false transfer result as a failure. " +
      "Set TRON_USDT_ADDRESS to that USDT, or remove it from TRON_ALLOWED_TOKENS.",
  );
}

/**
 * Read a Tron address an environment variable gives, as {@link address20Bytes} reads it.
 *
 * @param name - The variable the address comes from, which a refusal names.
 * @param entry - A base58 Tron address or 20-byte hex (0x optional, any case).
 * @returns Its 20 bytes.
 * @throws {Error} If the entry is neither form, naming `name`.
 */
export function tronAddressVariableBytes(name: string, entry: string): Uint8Array {
  try {
    return address20Bytes(entry);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`${name} holds "${entry}", which is not a Tron address: ${reason}`, {
      cause: error,
    });
  }
}
