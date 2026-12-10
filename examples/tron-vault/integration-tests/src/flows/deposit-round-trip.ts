import { TronExecutionResult, tronReceiptExecutionResult } from "@sig-net/midnight";
import { waitForFacadeState } from "@sig-net/midnight-examples-lib";
import {
  readVaultLedger,
  VAULT_DEPOSIT_REQUESTS_PATH,
  vaultTokenConfig,
} from "@sig-net/midnight-examples-tron-vault-contract";

import { POLL_TIMEOUT_MS } from "../poll-timeout.ts";
import { withTronBlockPusher } from "../tron-block-pusher.ts";
import type { TronContext } from "../tron-context.ts";
import type { VaultSession } from "../vault-session.ts";
import { vaultTokenType } from "../vault-token.ts";
import { broadcastTron } from "./broadcast-tron.ts";
import { completeDeposit } from "./complete-deposit.ts";
import { ExpectedOutput, pollAttestation, type RespondOutcome } from "./poll-attestation.ts";
import { pollSignedTransaction } from "./poll-signed-transaction.ts";
import { startDeposit, type StartDepositOptions } from "./start-deposit.ts";

/**
 * Deposit a TRC-20 from the session's derived Tron account through to its minted coins: start
 * it, poll the MPC's signature, broadcast it, poll the attestation and complete it, then wait
 * until the session's wallet holds `options.amount` more coins of the token, with Tron blocks
 * pushed throughout.
 *
 * @param vaultSession - The depositor's session.
 * @param tron - The Tron context of the depositor.
 * @param options - The token and amount to deposit.
 * @returns The attested outcome the deposit completed with.
 * @throws {Error} If the start is refused, the transfer does not execute or is attested
 *   unsuccessful, a poll or the broadcast times out, or the coins do not arrive.
 */
export async function depositRoundTrip(
  vaultSession: VaultSession,
  tron: TronContext,
  options: StartDepositOptions,
): Promise<RespondOutcome> {
  const context = await vaultSession.vaultContext();
  const wallet = await vaultSession.wallet();
  const ledger = await readVaultLedger(
    context.providers.publicDataProvider,
    context.vaultContractAddress,
  );
  const colour = vaultTokenType(
    vaultTokenConfig(ledger, options.tokenAddress),
    context.vaultContractAddress,
  );
  const coinsBefore = (await wallet.facade.waitForSyncedState()).shielded.balances[colour] ?? 0n;

  const requestId = await startDeposit(context, tron, options);
  const outcome = await withTronBlockPusher(tron.tronRpcUrl, tron.funder, async () => {
    const signed = await pollSignedTransaction(context, {
      requestId,
      requestsPath: VAULT_DEPOSIT_REQUESTS_PATH,
      intervalMs: 1000,
      timeoutMs: POLL_TIMEOUT_MS,
      mpcRootPublicKey: tron.mpcRootPublicKey,
    });
    const receipt = await broadcastTron(tron, { ...signed, timeoutMs: POLL_TIMEOUT_MS });
    if (tronReceiptExecutionResult(receipt) !== TronExecutionResult.Succeeded) {
      throw new Error(`deposit ${requestId} did not execute on Tron`);
    }
    return pollAttestation(context, tron, {
      requestId,
      requestsPath: VAULT_DEPOSIT_REQUESTS_PATH,
      expectedOutput: ExpectedOutput.TransferResult,
      intervalMs: 1000,
      timeoutMs: POLL_TIMEOUT_MS,
    });
  });
  if (!outcome.succeeded) {
    throw new Error(`deposit ${requestId} was attested unsuccessful`);
  }

  await completeDeposit(context, outcome);
  await waitForFacadeState(
    wallet.facade,
    (synced) => (synced.shielded.balances[colour] ?? 0n) >= coinsBefore + options.amount,
  );
  return outcome;
}
