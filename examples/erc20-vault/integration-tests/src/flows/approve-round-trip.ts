// One vault approval's full journey as one arrange-stage helper: the start, the send, MPC
// signature, broadcast the approve, MPC attestation, recordAttestation, completeApprove.
import { requestIdBytes, type RequestIdHex } from "@sig-net/midnight";
import {
  readVaultLedger,
  VAULT_APPROVE_REQUESTS_PATH,
} from "@sig-net/midnight-examples-erc20-vault-contract";
import { logSkip } from "@sig-net/midnight-examples-test-harness";

import { POLL_TIMEOUT_MS } from "../poll-timeout.ts";
import type { ApprovalStage } from "../vault-approvals.ts";
import type { VaultSession } from "../vault-session.ts";
import { broadcastEvm } from "./broadcast-evm.ts";
import { settleApprove } from "./complete-approve.ts";
import { pollRespondBidirectional } from "./poll-respond-bidirectional.ts";
import { pollSignatureResponse } from "./poll-signature-response.ts";

/**
 * Run one approval through its seven steps against the live stack: the stage's
 * start and send, poll the MPC's signature from the vault's account,
 * broadcast the approve, poll the MPC's attestation, and {@link settleApprove},
 * which records the attestation and completes.
 *
 * Arrange-stage plumbing for specs that need the vault account's allowance but
 * not approve-e2e's per-step assertions: it asserts each leg produced what the
 * next one needs (pointed throws, nothing skips silently). approve-e2e itself
 * runs the same flow functions long-hand. Rerun-tolerant against kept addresses:
 * an already-settled request logs a skip instead of failing.
 *
 * @param session - The flow file's shared session; its identity must be the deployer.
 * @param stage - The approval to run.
 * @param reuseRequestId - An open request to resume instead of starting one, for recovering a
 *   run that died mid-round-trip: every later leg is idempotent.
 * @returns The approval's request id.
 * @throws {Error} If any leg times out, the approve reverts on-chain, or the MPC
 *   attests it as anything but succeeded.
 */
export async function runApproveRoundTrip(
  session: VaultSession,
  stage: ApprovalStage,
  reuseRequestId?: RequestIdHex,
): Promise<RequestIdHex> {
  const context = await session.vaultContext();
  let requestId: RequestIdHex;
  if (reuseRequestId) {
    requestId = reuseRequestId;
    logSkip(stage.name, `resuming the round trip from existing request ${requestId}`);
  } else {
    requestId = await stage.start(context);
    console.log(`${stage.name} request id: ${requestId} (resume with ${stage.resumeVariable})`);
  }

  // An approve is sent FROM the vault's derived account, which the MPC signs for.
  const signedApprove = await pollSignatureResponse(context, {
    requestId,
    intervalMs: 1000,
    timeoutMs: POLL_TIMEOUT_MS,
    expectedSigner: context.evmVaultAddress,
    requestsPath: VAULT_APPROVE_REQUESTS_PATH,
  });

  // Waits for one confirmation and throws on a revert, which would leave no allowance.
  await broadcastEvm(context, { transaction: signedApprove });

  const outcome = await pollRespondBidirectional(context, {
    requestId,
    intervalMs: 1000,
    timeoutMs: POLL_TIMEOUT_MS,
    requestsPath: VAULT_APPROVE_REQUESTS_PATH,
  });
  if (!outcome.succeeded) {
    throw new Error(
      `the MPC attested the ${stage.name} ${requestId} as FAILED, ` +
        `though its approve mined above (stale responder config?)`,
    );
  }

  const ledger = await readVaultLedger(
    context.providers.publicDataProvider,
    context.vaultContractAddress,
  );
  if (ledger.bidirectionalApproveMap.member(requestIdBytes(requestId))) {
    await settleApprove(context, outcome);
  } else {
    logSkip("completeApprove", `${stage.name} ${requestId} already settled (not on the ledger)`);
  }
  return requestId;
}
