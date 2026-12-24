// The one indexer poll loop behind the golden-notification tests. Event
// indexing lags finalization, so matching an emitted signet notification
// means polling — this module owns only that plumbing; every assertion on
// the decoded notification stays in the test bodies.

import {
  type DecodedSignetEventNamed,
  decodeSignetEventNamed,
  type IndexedSignetMiscEvent,
  type RequestIdHex,
  type SignBidirectionalNotification,
  SignetEventName,
  signetEventSourceFromIndexer,
  stripHexPrefix,
} from "@sig-net/midnight";
import { getMidnightNodeConfig } from "@sig-net/midnight-contract-deploy";

import { requireEnv, signetEventsFromBlock } from "./e2e-env.ts";

/** What to poll the signet signer's notification events for. */
export interface SignetNotificationPoll {
  /** The setup-populated env accumulator (signet address, node config). */
  env: NodeJS.ProcessEnv;
  /** The caller contract a matching notification must name (any hex form). */
  callerAddress: string;
  /**
   * The request-map path a matching notification must carry, e.g. `[2, 5]` for
   * the vault's deposit map.
   */
  requestsPath: readonly number[];
  /** The stored request id a matching notification must declare. */
  requestId: RequestIdHex;
  /** Human fragment for the timeout error, e.g. `for the withdraw request`. */
  description: string;
  /** Give-up timeout; default 60s. */
  timeoutMs?: number;
}

/**
 * Poll the signet signer's emitted Misc events (read the way the MPC reads
 * them: through the indexer's contract-events query and the shared event
 * decoders), from the block `MIDNIGHT_SIGNET_EVENTS_FROM_BLOCK` names or the
 * first event when it is unset, until a SignBidirectionalEvent notification declaring
 * `requestId` and naming `callerAddress` with `requestsPath` appears and
 * decodes, or `timeoutMs` (default 60s) passes. Undecodable events are
 * skipped: the poll is a matcher, not a validator.
 *
 * @param options - The env, expected request id and caller pointer, and
 *   patience.
 * @returns The decoded V1 notification.
 * @throws {Error} When no matching decodable event is indexed in time, or
 *   `MIDNIGHT_SIGNET_EVENTS_FROM_BLOCK` is not a non-negative integer.
 */
export async function pollSignetNotification(
  options: SignetNotificationPoll,
): Promise<SignBidirectionalNotification> {
  const signetAddress = requireEnv(options.env, "MIDNIGHT_SIGNER_CONTRACT_ADDRESS");
  const eventSource = signetEventSourceFromIndexer({
    queryUrl: getMidnightNodeConfig(options.env).indexerUrl,
  });
  const bounds = { fromBlock: signetEventsFromBlock(options.env) };
  const expectedCaller = stripHexPrefix(options.callerAddress).toLowerCase();
  const expectedPath = [...options.requestsPath];

  const timeoutMs = options.timeoutMs ?? 60_000;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for await (const event of eventSource.streamSignetEvents(signetAddress, bounds)) {
      let decoded:
        | DecodedSignetEventNamed<SignetEventName.SignBidirectionalEvent, IndexedSignetMiscEvent>
        | undefined;
      try {
        decoded = decodeSignetEventNamed(event, SignetEventName.SignBidirectionalEvent);
      } catch {
        continue;
      }
      if (
        decoded?.requestId === options.requestId &&
        decoded.record.callerAddress === expectedCaller &&
        decoded.record.requestsPath.length === expectedPath.length &&
        decoded.record.requestsPath.every((entry, i) => entry === expectedPath[i])
      ) {
        return decoded.record;
      }
    }
    await new Promise((r) => setTimeout(r, 1000));
  }

  throw new Error(
    `no notification event ${options.description} emitted on ${signetAddress} within ${String(timeoutMs / 1000)}s`,
  );
}
