// Env-accumulator assertions shared by the setup pipeline and the flow test
// files. The accumulator itself is lib's `buildBaseEnv`, which every deploy
// entrypoint starts from too. This module MUST stay free of `vitest` imports:
// it is loaded by globalSetup in vitest's main process, where the worker-only
// test APIs are unavailable. The worker-side half (inject + hooks) lives in
// flow-hooks.ts.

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
 * Read an optional env value, a blank one counting as unset: a `.env`
 * template's empty `NAME=` line means "use the default", never "the empty
 * string".
 *
 * @param env - The suite's env accumulator.
 * @param name - The env-var name to read.
 * @returns The non-empty value, or undefined.
 */
export function optionalEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name];
  if (!value) {
    return undefined;
  }
  return value;
}

/** Names the Midnight block a response reader's first scan of the responder's events starts at. */
export const RESPONDER_EVENTS_FROM_BLOCK_ENV_VAR = "MIDNIGHT_RESPONDER_EVENTS_FROM_BLOCK";

/**
 * Read `MIDNIGHT_RESPONDER_EVENTS_FROM_BLOCK`. A block above the oldest pending request's own
 * hides that request's responses without an error.
 *
 * @param env - The suite's env accumulator.
 * @returns The block height, or undefined when the variable is unset or blank.
 * @throws {Error} If the value is not a non-negative integer.
 */
export function responderEventsFromBlock(env: NodeJS.ProcessEnv): number | undefined {
  const raw = optionalEnv(env, RESPONDER_EVENTS_FROM_BLOCK_ENV_VAR)?.trim();
  if (raw === undefined || raw === "") return undefined;
  if (!/^(0|[1-9]\d*)$/.test(raw)) {
    throw new Error(
      `${RESPONDER_EVENTS_FROM_BLOCK_ENV_VAR} must be a non-negative integer, got "${raw}"`,
    );
  }
  return Number(raw);
}
