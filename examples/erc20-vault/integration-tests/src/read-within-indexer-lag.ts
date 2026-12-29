import { sleepUnlessAborted } from "./sleep-unless-aborted.ts";

/**
 * Call `read` until it finds what it looks for or {@link INDEXER_LAG_MS} has passed. A node
 * refuses the loser of a race at once, while the indexer shows the winner's transaction
 * seconds later, so a flow that decides from a ledger read after a refused call waits here.
 *
 * @param read - Reads the ledger, resolving undefined while it does not yet show the change.
 * @returns What `read` found, or undefined when it found nothing within the bound.
 */
export async function readWithinIndexerLag<T>(
  read: () => Promise<T | undefined>,
): Promise<T | undefined> {
  const deadline = Date.now() + INDEXER_LAG_MS;
  for (;;) {
    const found = await read();
    if (found !== undefined || Date.now() >= deadline) {
      return found;
    }
    await sleepUnlessAborted(INDEXER_LAG_POLL_MS);
  }
}

/** How long a flow waits for the indexer to show a transaction the node already holds. */
export const INDEXER_LAG_MS = 30_000;

const INDEXER_LAG_POLL_MS = 1_000;
