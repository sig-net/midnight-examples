// Env-accumulator assertions shared by the setup pipeline and the flow test
// files. The accumulator itself is lib's `buildBaseEnv`, which every deploy
// entrypoint starts from too. This module MUST stay free of `vitest` imports:
// it is loaded by globalSetup in vitest's main process, where the worker-only
// test APIs are unavailable. The worker-side half (inject + hooks) lives in
// flow-hooks.ts.

import { parseRequestIdHex, type RequestIdHex } from "@sig-net/midnight";

/**
 * Assert a prior setup step populated `name`, failing with a pointed message.
 *
 * @param env - The suite's env accumulator.
 * @param name - The env-var name a prior step (or the operator's `.env`) must have set.
 * @returns The non-empty value.
 * @throws {Error} If the variable is unset or empty.
 */
export function requireEnv(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) {
    throw new Error(
      `${name} is not set — did the step that derives it run (or is it missing from your .env)?`,
    );
  }
  return value;
}

/**
 * Read an optional env value, trimmed, a blank or whitespace-only one counting as unset: a `.env`
 * template's empty `NAME=` line means "use the default", never "the empty string".
 *
 * @param env - The suite's env accumulator.
 * @param name - The env-var name to read.
 * @returns The trimmed non-empty value, or undefined.
 */
export function optionalEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name]?.trim();
  if (!value) {
    return undefined;
  }
  return value;
}

/**
 * Read the request id a spec's resume variable names, set or unset by {@link optionalEnv}'s rule.
 *
 * @param env - The suite's env accumulator.
 * @param name - The resume variable, named `<EXAMPLE>_<FLOW>_REQUEST_ID`.
 * @returns The normalised request id, or undefined when the variable is unset or blank.
 * @throws {Error} If the value is not a 32-byte request id in hex.
 */
export function resumedRequestId(env: NodeJS.ProcessEnv, name: string): RequestIdHex | undefined {
  const value = optionalEnv(env, name);
  return value === undefined ? undefined : parseRequestIdHex(value);
}

/**
 * Names the Midnight block the scans of the signet signer's and the signet responder's events
 * start at.
 */
export const SIGNET_EVENTS_FROM_BLOCK_ENV_VAR = "MIDNIGHT_SIGNET_EVENTS_FROM_BLOCK";

/**
 * Read `MIDNIGHT_SIGNET_EVENTS_FROM_BLOCK`, the lower bound of a response reader's first scan of
 * the responder's events and of every notification poll of the signer's. A block above a pending
 * request's own hides that request's events without an error.
 *
 * @param env - The suite's env accumulator.
 * @returns The block height, or undefined when the variable is unset or blank.
 * @throws {Error} If the value is not a non-negative integer.
 */
export function signetEventsFromBlock(env: NodeJS.ProcessEnv): number | undefined {
  const raw = optionalEnv(env, SIGNET_EVENTS_FROM_BLOCK_ENV_VAR);
  if (raw === undefined) return undefined;
  if (!/^(0|[1-9]\d*)$/.test(raw)) {
    throw new Error(
      `${SIGNET_EVENTS_FROM_BLOCK_ENV_VAR} must be a non-negative integer, got "${raw}"`,
    );
  }
  return Number(raw);
}
