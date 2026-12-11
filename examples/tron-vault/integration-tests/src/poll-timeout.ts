/**
 * Give-up horizon for every poll on an MPC response, the signature and the
 * attestation alike. A test that awaits a poll budgets this on top of its own
 * proving time.
 */
export const POLL_TIMEOUT_MS = 20 * 60_000;
