// One vault approval's three transactions as one arrange-stage helper: the start, then, after
// the MPC signature, the broadcast and the MPC attestation, the attestation's record and
// completeApprove.
import { type RequestIdHex, TronExecutionResult } from "@sig-net/midnight";
import { VAULT_APPROVE_REQUESTS_PATH } from "@sig-net/midnight-examples-tron-vault-contract";

import type { TronContext } from "../tron-context.ts";
import type { VaultContext } from "../vault-context.ts";
import { completeApprove } from "./complete-approve.ts";
import { ExpectedOutput } from "./poll-attestation.ts";
import { startApprove, type StartApproveOptions } from "./start-approve.ts";
import { vaultSignedRoundTrip } from "./vault-signed-round-trip.ts";

/**
 * Carry one approval from {@link startApprove} through {@link vaultSignedRoundTrip} to
 * {@link completeApprove}, the flow functions happy-day-e2e runs long-hand with its per-step
 * assertions. Arrange-stage plumbing for specs that need the vault account's allowance but not
 * those assertions.
 *
 * @param context - The flow context, holding the deployer's identity.
 * @param tron - The Tron context.
 * @param options - The token, the spender and the window options.
 * @returns The approval's request id.
 * @throws {Error} If a leg times out, the approve does not succeed on Tron, or the MPC attests
 *   anything but success.
 */
export async function approveRoundTrip(
  context: VaultContext,
  tron: TronContext,
  options: StartApproveOptions,
): Promise<RequestIdHex> {
  const requestId = await startApprove(context, tron, options);
  const approved = await vaultSignedRoundTrip(context, tron, {
    requestId,
    requestsPath: VAULT_APPROVE_REQUESTS_PATH,
    expectedOutput: ExpectedOutput.ApproveResult,
    expectedExecution: TronExecutionResult.Succeeded,
  });
  if (!approved.succeeded) {
    throw new Error(`the MPC attested approval ${requestId} as not succeeded`);
  }
  await completeApprove(context, approved);
  return requestId;
}
