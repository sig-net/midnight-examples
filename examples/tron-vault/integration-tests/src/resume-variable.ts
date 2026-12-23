/**
 * The environment variables a spec resumes an earlier run's request from, each named
 * `<FLOW>_REQUEST_ID` and set to the id the failed run printed.
 */
export enum ResumeVariable {
  Deposit = "DEPOSIT_REQUEST_ID",
}
