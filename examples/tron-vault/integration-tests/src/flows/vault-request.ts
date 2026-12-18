// What every request the vault's own Tron account signs shares on the client side: the window
// the requester picks, the retry of a start whose request is already in flight, and the coin
// units an attested supply, redeem or swap mints. Tron has no nonce, so the window's fields name the
// transaction, and a start naming one already in flight retries with a fresh timestamp.
import {
  bytesToBigint,
  getSolidifiedTronReferenceBlock,
  tronRequestTimeWindow,
} from "@sig-net/midnight";
import { pureCircuits, type TxWindow } from "@sig-net/midnight-examples-tron-vault-contract";

import type { TronContext } from "../tron-context.ts";

/**
 * Run a vault-signed start in `options.window` verbatim, else in a fresh window. The vault
 * refuses a start whose request (the same fields, so the same Tron transaction) is already in
 * flight: a fresh window then retries with its timestamp one millisecond later, up to
 * {@link START_ATTEMPTS} times, while an `options.window` runs once.
 *
 * @param tron - The Tron context whose node serves the solidified head.
 * @param options - The start's window options.
 * @param start - Submits the start in the window it is given.
 * @returns The start's result and the window it ran in.
 * @throws {Error} Whatever the start throws, and the in-flight refusal of the last attempt.
 */
export async function startInWindow<T>(
  tron: TronContext,
  options: WindowOptions,
  start: (window: TxWindow) => Promise<T>,
): Promise<StartedInWindow<T>> {
  let window = options.window ?? (await freshWindow(tron, options.windowMs ?? REQUEST_WINDOW_MS));
  for (let attempt = 1; ; attempt++) {
    try {
      return { started: await start(window), window };
    } catch (error) {
      const inFlight = error instanceof Error && error.message.includes(IN_FLIGHT_ERROR);
      if (!inFlight || options.window !== undefined || attempt >= START_ATTEMPTS) {
        throw error;
      }
      console.log("request in flight, retrying one millisecond later");
      window = { ...window, timestamp: window.timestamp + 1n };
    }
  }
}

/**
 * The validity window a vault-signed request asks for by default: one hour. A request's
 * timestamp and expiration are public, so a window of another length sets a client's requests
 * apart from the others.
 */
export const REQUEST_WINDOW_MS = 3_600_000n;

/** How many timestamps {@link startInWindow} tries while the request is in flight. */
export const START_ATTEMPTS = 5;

// The vault's refusal of a start whose request is already in flight.
const IN_FLIGHT_ERROR = "Identical request in flight";

/** The window options every vault-signed start takes. */
export interface WindowOptions {
  /**
   * The window, counted from the timestamp. Defaults to {@link REQUEST_WINDOW_MS}, which a
   * client keeps so its requests look like the others.
   */
  readonly windowMs?: bigint;
  /** Exact reference and window fields, used verbatim and tried once. */
  readonly window?: TxWindow;
}

/** What {@link startInWindow} ran: the start's result and the window it ran in. */
export interface StartedInWindow<T> {
  readonly started: T;
  readonly window: TxWindow;
}

/**
 * The uint256 an executed call returned, read from its attested output.
 *
 * @param serializedOutput - The attested output: the two version bytes, then the uint256 as 32
 *   little-endian bytes.
 * @returns The returned value.
 * @throws {Error} If the output is not 34 bytes long.
 */
export function attestedUint256(serializedOutput: Uint8Array): bigint {
  if (serializedOutput.length !== 34) {
    throw new Error(
      `an attested uint256 is 34 bytes long, got ${String(serializedOutput.length)} bytes`,
    );
  }
  return bytesToBigint(serializedOutput.subarray(2));
}

/**
 * The coin units an executed supply or redeem mints: the attested uint256 floored to coin
 * units by the contract's `unitsOfBaseFloor`, given the quotient its `unitsOfBase` witness
 * computes.
 *
 * @param serializedOutput - The attested output of a uint256, as {@link attestedUint256} reads it.
 * @param factor - The minted token's factor.
 * @returns The coin units the complete circuit mints.
 * @throws {Error} If the output is not an attested uint256, or the quotient exceeds Uint<64>,
 *   which the complete circuit refuses too.
 */
export function attestedUnits(serializedOutput: Uint8Array, factor: bigint): bigint {
  const base = attestedUint256(serializedOutput);
  return pureCircuits.unitsOfBaseFloor(base, factor, base / factor);
}

/**
 * The change an executed swap mints in `tokenIn` coin units: the unspent input,
 * `amountInMaximum·factor` less the attested amount spent, floored to coin units as
 * `completeSwap` floors it.
 *
 * @param serializedOutput - The attested amount spent in `tokenIn` base units, as
 *   {@link attestedUint256} reads it.
 * @param amountInMaximum - The swap's maximum input, in `tokenIn` coin units.
 * @param factor - `tokenIn`'s factor.
 * @returns The coin units of `tokenIn` the complete circuit mints as change.
 * @throws {Error} If the output is not an attested uint256, or the amount spent exceeds the
 *   maximum, which the complete circuit refuses too.
 */
export function swapChangeUnits(
  serializedOutput: Uint8Array,
  amountInMaximum: bigint,
  factor: bigint,
): bigint {
  const spent = attestedUint256(serializedOutput);
  const maximum = amountInMaximum * factor;
  if (spent > maximum) {
    throw new Error(
      `the swap spent ${String(spent)} base units, above its maximum of ${String(maximum)}`,
    );
  }
  const unspent = maximum - spent;
  return pureCircuits.unitsOfBaseFloor(unspent, factor, unspent / factor);
}

/**
 * A window on the solidified head, which cannot be reorganised away: the head's timestamp,
 * expiring `windowMs` later.
 *
 * @param tron - The Tron context whose node serves the solidified head.
 * @param windowMs - The window's length, counted from the timestamp.
 * @returns The reference block fields and the window.
 * @throws {Error} If the Tron node cannot be reached or answers without a block.
 */
export async function freshWindow(tron: TronContext, windowMs: bigint): Promise<TxWindow> {
  const reference = await getSolidifiedTronReferenceBlock(tron.tronRpcUrl);
  return {
    refBlockBytes: reference.refBlockBytes,
    refBlockHash: reference.refBlockHash,
    ...tronRequestTimeWindow(reference.timestamp, windowMs),
  };
}
