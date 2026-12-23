/**
 * The environment variables a spec resumes an earlier run's request from, each named
 * `<FLOW>_REQUEST_ID` and set to the id the failed run printed.
 */
export enum ResumeVariable {
  Deposit = "DEPOSIT_REQUEST_ID",
  Withdraw = "WITHDRAW_REQUEST_ID",
  FailureRefundDeposit = "FAILURE_REFUND_DEPOSIT_REQUEST_ID",
  FailureRefundWithdraw = "FAILURE_REFUND_WITHDRAW_REQUEST_ID",
  DepositClaimantNotCallerDeposit = "DEPOSIT_CLAIMANT_NOT_CALLER_DEPOSIT_REQUEST_ID",
  FalseClaimerDeposit = "FALSE_CLAIMER_DEPOSIT_REQUEST_ID",
  BearerTransferDeposit = "BEARER_TRANSFER_DEPOSIT_REQUEST_ID",
  BearerTransferWithdraw = "BEARER_TRANSFER_WITHDRAW_REQUEST_ID",
  ApproveRouter = "APPROVE_ROUTER_REQUEST_ID",
  ApproveStata = "APPROVE_STATA_REQUEST_ID",
  SwapE2eDeposit = "SWAP_E2E_DEPOSIT_REQUEST_ID",
  SwapE2eSwap = "SWAP_E2E_SWAP_REQUEST_ID",
  SupplyDeposit = "SUPPLY_DEPOSIT_REQUEST_ID",
  Supply = "SUPPLY_REQUEST_ID",
  Redeem = "REDEEM_REQUEST_ID",
  SupplyRefundDeposit = "SUPPLY_REFUND_DEPOSIT_REQUEST_ID",
  SupplyRefundSupply = "SUPPLY_REFUND_SUPPLY_REQUEST_ID",
  SwapRefundDeposit = "SWAP_REFUND_DEPOSIT_REQUEST_ID",
  SwapRefundSwap = "SWAP_REFUND_SWAP_REQUEST_ID",
  RedeemRefundDeposit = "REDEEM_REFUND_DEPOSIT_REQUEST_ID",
  RedeemRefundSupply = "REDEEM_REFUND_SUPPLY_REQUEST_ID",
  RedeemRefundRedeem = "REDEEM_REFUND_REDEEM_REQUEST_ID",
  ReplaceNonceDeposit = "REPLACE_NONCE_DEPOSIT_REQUEST_ID",
  ReplaceNonceWithdraw = "REPLACE_NONCE_WITHDRAW_REQUEST_ID",
  ReplaceNonceReplacement = "REPLACE_NONCE_REPLACEMENT_REQUEST_ID",
  ConcurrentFlushDeposit = "CONCURRENT_FLUSH_DEPOSIT_REQUEST_ID",
  ConcurrentFlushCanary = "CONCURRENT_FLUSH_CANARY_REQUEST_ID",
}
