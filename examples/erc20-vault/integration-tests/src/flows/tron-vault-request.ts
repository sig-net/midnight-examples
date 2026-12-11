// What every Tron request the vault's own account signs shares on the client side: the
// window the requester picks (a solidified reference block, a timestamp of now, an
// expiration a window later), the retry of a start whose request is already in flight, the
// record the send stores (the vault's own path, the Tron routing, the action's fee limit
// copied at start), and the coin units an attested supply or redeem mints. Tron has no
// nonce: the fields alone name the transaction, and the vault keeps one request per
// transaction in flight, so a start naming one already in flight retries with a fresh
// timestamp.
import {
  bytesToBigint,
  getSolidifiedTronReferenceBlock,
  hexToBytes,
  type RequestIdHex,
  type SignBidirectionalEvent,
  SIGNET_DEFAULT_KEY_VERSION,
  stripHexPrefix,
  type TronTriggerSmartContractTxParams,
  TxParamType,
} from "@sig-net/midnight";
import { pureCircuits, VAULT_PATH_BYTES } from "@sig-net/midnight-examples-erc20-vault-contract";

import type { VaultMpcRouting } from "../mpc-routing.ts";
import type { TronContext } from "../tron-context.ts";
import type { VaultContext } from "../vault-context.ts";

/**
 * The validity window a vault-signed Tron request asks for by default: one hour. A request's
 * timestamp and expiration are public, so a window of another length sets a client's requests
 * apart from the others.
 */
export const TRON_REQUEST_WINDOW_MS = 3_600_000n;

/** The requester's TaPoS reference and validity window, in Tron's milliseconds. */
export interface TronTxWindow {
  readonly refBlockBytes: Uint8Array;
  readonly refBlockHash: Uint8Array;
  readonly timestamp: bigint;
  readonly expiration: bigint;
}

/** A started and flushed vault-signed Tron request, ready for its action's send. */
export interface QueuedTronRequest {
  /** The request id the send records, computed off-chain from the args the start stored. */
  readonly requestId: RequestIdHex;
  /** The flushed entry's index, which the send names. */
  readonly outIndex: Uint8Array;
  readonly window: TronTxWindow;
}

/** The window options every vault-signed Tron start takes. */
export interface TronWindowOptions {
  /**
   * The window, counted from the timestamp. Defaults to {@link TRON_REQUEST_WINDOW_MS}, which a
   * client keeps so its requests look like the others.
   */
  readonly windowMs?: bigint;
  /** Exact reference and window fields, used verbatim instead of a fresh window. */
  readonly window?: TronTxWindow;
}

/**
 * A fresh window on the solidified head, which cannot be reorganised away: a timestamp of
 * now, expiring `windowMs` later.
 *
 * @param tron - The Tron context whose node serves the solidified head
 * @param windowMs - The window, counted from the timestamp
 * @returns The window
 * @throws {Error} If the node does not answer
 */
async function freshTronTxWindow(tron: TronContext, windowMs: bigint): Promise<TronTxWindow> {
  const reference = await getSolidifiedTronReferenceBlock(tron.tronRpcUrl);
  const timestamp = BigInt(Date.now());
  return {
    refBlockBytes: reference.refBlockBytes,
    refBlockHash: reference.refBlockHash,
    timestamp,
    expiration: timestamp + windowMs,
  };
}

/** How many timestamps {@link startInTronWindow} tries while the request is in flight. */
export const TRON_START_ATTEMPTS = 5;

// The vault's refusal of a start whose Tron request is already in flight.
const IN_FLIGHT_ERROR = "Identical request in flight";

/** What {@link startInTronWindow} ran: the start's result and the window it ran in. */
export interface StartedInTronWindow<T> {
  readonly started: T;
  readonly window: TronTxWindow;
}

/**
 * Run a vault-signed Tron start in `options.window` verbatim, else in a fresh window. The
 * vault refuses a start whose request (the same fields, so the same Tron transaction) is
 * already in flight: a fresh window then retries with its timestamp one millisecond later,
 * up to {@link TRON_START_ATTEMPTS} times, while an `options.window` runs once.
 *
 * @param tron - The Tron context whose node serves the solidified head
 * @param options - The start's window options
 * @param start - Submits the start in the window it is given
 * @returns The start's result and the window it ran in
 * @throws {Error} Whatever the start throws, and the in-flight refusal of the last attempt
 */
export async function startInTronWindow<T>(
  tron: TronContext,
  options: TronWindowOptions,
  start: (window: TronTxWindow) => Promise<T>,
): Promise<StartedInTronWindow<T>> {
  let window =
    options.window ?? (await freshTronTxWindow(tron, options.windowMs ?? TRON_REQUEST_WINDOW_MS));
  for (let attempt = 1; ; attempt++) {
    try {
      return { started: await start(window), window };
    } catch (error) {
      const inFlight = error instanceof Error && error.message.includes(IN_FLIGHT_ERROR);
      if (!inFlight || options.window !== undefined || attempt >= TRON_START_ATTEMPTS) {
        throw error;
      }
      console.log("Tron request in flight, retrying one millisecond later");
      window = { ...window, timestamp: window.timestamp + 1n };
    }
  }
}

/**
 * The record a vault-signed Tron send stores: the vault contract as sender, the vault's
 * own path, the action's routing and the transaction its args fix.
 *
 * @param context - The flow context
 * @param routing - The action's MPC routing, carrying its output schema
 * @param txParams - The transaction: the window, the fee limit the start copied, the
 *   contract called and its calldata
 * @returns The record, whose `calculateRequestId` is the id the send records
 */
export function tronVaultRequestRecord(
  context: VaultContext,
  routing: VaultMpcRouting,
  txParams: TronTriggerSmartContractTxParams,
): SignBidirectionalEvent<TronTriggerSmartContractTxParams> {
  return {
    sender: { bytes: hexToBytes(stripHexPrefix(context.vaultContractAddress)) },
    keyVersion: SIGNET_DEFAULT_KEY_VERSION,
    path: VAULT_PATH_BYTES,
    ...routing,
    txParamType: TxParamType.tronTriggerSmartContract,
    txParams,
  };
}

/**
 * The coin units an executed Tron supply or redeem mints: the attested uint256 (32 bytes,
 * little-endian) floored to coin units by the contract's `tronUnitsOfBaseFloor`, given the
 * quotient the `unitsOfBase` witness computes.
 *
 * @param serializedOutput - The attested output bytes
 * @param factor - The minted token's factor
 * @returns The coin units the complete circuit mints
 * @throws {Error} If the value reaches 2^128 or its quotient Uint<64>, which the complete
 *   circuit refuses too
 */
export function tronAttestedUnits(serializedOutput: Uint8Array, factor: bigint): bigint {
  const base = bytesToBigint(serializedOutput);
  return pureCircuits.tronUnitsOfBaseFloor(base, factor, base / factor);
}
