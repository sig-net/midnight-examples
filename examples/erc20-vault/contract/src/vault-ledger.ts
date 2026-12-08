// Vault ledger reads: raw contract state from a public data provider, decoded
// with the generated `ledger()`. Takes the provider and address, so a browser
// client, the deploy tooling and a read-only script all drive it the same way.

import { ContractState } from "@midnight-ntwrk/compact-runtime";
import type { PublicDataProvider } from "@midnight-ntwrk/midnight-js/types";
import type { CoinPublicKey, EncPublicKey } from "@midnight-ntwrk/midnight-js-protocol/v9";
import { bytesToHex, hexToBytes, toSignBidirectionalEventIndex } from "@sig-net/midnight";

import {
  type AllowedTronTokenConfig,
  ledger,
  type TokenFees,
} from "./managed/erc20-vault/contract/index.js";

/** The decoded vault public ledger state, as the generated `ledger()` returns it. */
export type VaultLedgerState = ReturnType<typeof ledger>;

/**
 * Read + decode the vault's public ledger state.
 *
 * @param publicDataProvider - The provider to query raw contract state through.
 * @param vaultContractAddress - The deployed vault contract address.
 * @returns The decoded ledger state.
 * @throws {Error} If no contract state exists at `vaultContractAddress`.
 */
export async function readVaultLedger(
  publicDataProvider: PublicDataProvider,
  vaultContractAddress: string,
): Promise<VaultLedgerState> {
  const read = await publicDataProvider.queryContractState(vaultContractAddress);
  if (!read) {
    throw new Error(`no contract state found at ${vaultContractAddress} — is the address right?`);
  }
  return ledger(read.contractState.deserialize({ v9: ContractState }).data);
}

/**
 * Read and print the vault's public ledger state: initialisation status, the
 * configured vault EVM address, the pinned EVM chain, the vault EVM account's
 * next nonce, the Tron fee limits, the ERC20s and TRC-20s the vault allows (each
 * TRC-20 with its factor and coin colour), the Tron lend pair, and the pending
 * signet signature requests of each action's map. No proving keys or
 * transactions involved.
 *
 * @param publicDataProvider - The provider to query raw contract state through.
 * @param vaultContractAddress - The deployed vault contract address, as bare hex.
 * @throws {Error} If `vaultContractAddress` is not hex, or no contract state
 *   exists there.
 */
export async function printVaultState(
  publicDataProvider: PublicDataProvider,
  vaultContractAddress: string,
): Promise<void> {
  // Re-encode the address through bytes before it reaches the log: hexToBytes
  // rejects anything that is not hex, so an env secret misrouted into the
  // address variable is never printed.
  const address = bytesToHex(hexToBytes(vaultContractAddress));
  const state = await readVaultLedger(publicDataProvider, address);
  console.log(`vault contract:    ${address}`);
  console.log(`initialised:       ${String(state.initialised)}`);
  console.log(`vault EVM address: 0x${bytesToHex(state.vaultEvmAddress)}`);
  console.log(`EVM chain id:      ${String(state.evmChainId)}`);
  console.log(`EVM last seen:     ${String(state.globalLastSeen)}`);
  console.log(`Tron last seen:    ${String(state.tronLastSeen)}`);
  console.log(`Tron USDT:         0x${bytesToHex(state.tronUsdtAddress)}`);
  console.log(`SunSwap router:    0x${bytesToHex(state.sunswapRouter)}`);
  console.log(
    `Tron fee limits:   approve ${String(state.vaultTronFeeLimits.approve)}, ` +
      `swap ${String(state.vaultTronFeeLimits.swap)}`,
  );
  console.log(`vault EVM nonce:   ${String(state.vaultAccountNonce)}`);
  const tronFeeLimits = state.vaultTronFeeLimits;
  console.log(
    `Tron fee limits:   withdraw ${String(tronFeeLimits.withdraw)}, approve ${String(tronFeeLimits.approve)}, ` +
      `supply ${String(tronFeeLimits.supply)}, redeem ${String(tronFeeLimits.redeem)} sun`,
  );
  console.log(`fee recipient:     coin ${bytesToHex(state.feeRecipientCoinPublicKey.bytes)}`);
  console.log(`                   enc  ${bytesToHex(state.feeRecipientEncryptionPublicKey)}`);
  console.log(`allowed ERC20s:    ${String(state.allowedTokens.size())}`);
  for (const [token, { fees }] of state.allowedTokens) {
    console.log(
      `- 0x${bytesToHex(token)} fees: withdraw ${String(fees.withdraw)}, swap ${String(fees.swap)}, ` +
        `supply ${String(fees.supply)}, redeem ${String(fees.redeem)}`,
    );
  }
  console.log(`allowed TRC-20s:   ${String(state.allowedTronTokens.size())}`);
  for (const [token, { fees, factor, colour }] of state.allowedTronTokens) {
    console.log(
      `- 0x${bytesToHex(token)} factor ${String(factor)}, colour ${bytesToHex(colour)}, ` +
        `fees (coin units): withdraw ${String(fees.withdraw)}, swap ${String(fees.swap)}, ` +
        `supply ${String(fees.supply)}, redeem ${String(fees.redeem)}`,
    );
  }
  if (state.tronLendShareToken.every((byte) => byte === 0)) {
    console.log("Tron lend pair:    not set");
  } else {
    console.log(
      `Tron lend pair:    0x${bytesToHex(state.tronLendUnderlying)} -> ` +
        `0x${bytesToHex(state.tronLendShareToken)}, ` +
        `min supply ${String(state.tronLendMinSupply)} underlying coin units`,
    );
  }

  printRequestMap("deposit", state.bidirectionalDepositMap);
  printRequestMap("Tron deposit", state.bidirectionalTronDepositMap);
  printRequestMap("Tron approve", state.bidirectionalTronApproveMap);
  printRequestMap("Tron swap", state.bidirectionalTronSwapMap);
  printRequestMap("withdraw", state.bidirectionalWithdrawMap);
  printRequestMap("approve", state.bidirectionalApproveMap);
  printRequestMap("nonce replacement", state.bidirectionalReplaceNonceMap);
  printRequestMap("swap", state.bidirectionalSwapMap);
  printRequestMap("supply", state.bidirectionalSupplyMap);
  printRequestMap("redeem", state.bidirectionalRedeemMap);
  printRequestMap("Tron withdraw", state.bidirectionalTronWithdrawMap);
  printRequestMap("Tron approve", state.bidirectionalTronApproveMap);
  printRequestMap("Tron supply", state.bidirectionalTronSupplyMap);
  printRequestMap("Tron redeem", state.bidirectionalTronRedeemMap);
}

/**
 * Print one request map's pending entries under a heading naming the kinds it
 * holds.
 *
 * @param kinds - The request kinds recorded in this map.
 * @param map - The map to enumerate.
 */
function printRequestMap(
  kinds: string,
  map: Parameters<typeof toSignBidirectionalEventIndex>[0],
): void {
  const index = toSignBidirectionalEventIndex(map);
  console.log(`pending ${kinds} signature requests: ${String(index.size)}`);
  for (const requestIdHex of index.keys()) {
    console.log(`- ${requestIdHex}`);
  }
}

/** The transaction kinds the vault signs with its own EVM account. */
export type VaultGasKind = "withdraw" | "approve" | "swap" | "supply" | "redeem";

/** The EIP-1559 gas envelope of one vault-signed transaction. */
export interface VaultGasEnvelope {
  readonly gasLimit: bigint;
  readonly maxFeePerGas: bigint;
  readonly maxPriorityFeePerGas: bigint;
}

/**
 * The gas envelope a `kind` request's start circuit copies into its arguments, read
 * from the ledger.
 *
 * @param state - The decoded vault ledger state.
 * @param kind - The vault-signed operation.
 * @returns The gas limit for that kind plus the fee ceiling and tip.
 */
export function vaultGasEnvelope(state: VaultLedgerState, kind: VaultGasKind): VaultGasEnvelope {
  return {
    gasLimit: state.vaultGasLimits[kind],
    maxFeePerGas: state.vaultMaxFeePerGas,
    maxPriorityFeePerGas: state.vaultMaxPriorityFeePerGas,
  };
}

/**
 * The flat per-action fees the ledger holds for an ERC20's vault coin, which a start
 * circuit adds to the surrendered principal and takes from the coin.
 *
 * @param state - The decoded vault ledger state.
 * @param erc20Address - The ERC20 the vault coin stands for, as 20 bytes.
 * @returns That token's fees, in its base units.
 * @throws {Error} If the vault does not allow the ERC20.
 */
export function vaultTokenFees(state: VaultLedgerState, erc20Address: Uint8Array): TokenFees {
  if (!state.allowedTokens.member(erc20Address)) {
    throw new Error(`the vault does not allow ERC20 0x${bytesToHex(erc20Address)}`);
  }
  return state.allowedTokens.lookup(erc20Address).fees;
}

/**
 * The listing the ledger holds for a TRC-20: its per-action fees in coin units, which a
 * start circuit adds to the surrendered principal and takes from the coin, its factor (the
 * base units one coin unit counts, which calldata multiplies by), and the colour its vault
 * coins carry.
 *
 * @param state - The decoded vault ledger state.
 * @param tokenAddress - The TRC-20 the vault coin stands for, as its 20 EVM-form bytes.
 * @returns That token's listing.
 * @throws {Error} If the vault does not allow the TRC-20.
 */
export function vaultTronTokenConfig(
  state: VaultLedgerState,
  tokenAddress: Uint8Array,
): AllowedTronTokenConfig {
  if (!state.allowedTronTokens.member(tokenAddress)) {
    throw new Error(`the vault does not allow TRC-20 0x${bytesToHex(tokenAddress)}`);
  }
  return state.allowedTronTokens.lookup(tokenAddress);
}

/**
 * The coin-to-encryption key mapping a fee-charging call passes midnight-js, so the
 * fee coin's ciphertext is encrypted to the recipient wallet the ledger names and that
 * wallet discovers the coin.
 *
 * @param state - The decoded vault ledger state.
 * @returns One entry: the fee recipient's coin public key to its encryption public key.
 */
export function feeRecipientEncryptionMapping(
  state: VaultLedgerState,
): ReadonlyMap<CoinPublicKey, EncPublicKey> {
  return new Map([
    [
      bytesToHex(state.feeRecipientCoinPublicKey.bytes),
      bytesToHex(state.feeRecipientEncryptionPublicKey),
    ],
  ]);
}
