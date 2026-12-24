/**
 * The environment variables a spec resumes an earlier run's request from, each named
 * `TRON_<FLOW>_REQUEST_ID` and set to the id the failed run printed.
 *
 * The `TRON_` prefix is what keeps this example's variables apart from every other example's in
 * the shared `.env`.
 */
export enum ResumeVariable {
  Deposit = "TRON_DEPOSIT_REQUEST_ID",
}
