/**
 * The environment variables a spec resumes an earlier run's request from, each named
 * `ERC20_<FLOW>_REQUEST_ID` and set to the id the failed run printed.
 *
 * The `ERC20_` prefix is what keeps this example's variables apart from every other example's in
 * the shared `.env`.
 */
export enum ResumeVariable {
  Deposit = "ERC20_DEPOSIT_REQUEST_ID",
  Withdraw = "ERC20_WITHDRAW_REQUEST_ID",
  FailureRefundDeposit = "ERC20_FAILURE_REFUND_DEPOSIT_REQUEST_ID",
  FailureRefundWithdraw = "ERC20_FAILURE_REFUND_WITHDRAW_REQUEST_ID",
  DepositClaimantNotCallerDeposit = "ERC20_DEPOSIT_CLAIMANT_NOT_CALLER_DEPOSIT_REQUEST_ID",
  FalseClaimerDeposit = "ERC20_FALSE_CLAIMER_DEPOSIT_REQUEST_ID",
  BearerTransferDeposit = "ERC20_BEARER_TRANSFER_DEPOSIT_REQUEST_ID",
  BearerTransferWithdraw = "ERC20_BEARER_TRANSFER_WITHDRAW_REQUEST_ID",
  ApproveRouter = "ERC20_APPROVE_ROUTER_REQUEST_ID",
  ApproveStata = "ERC20_APPROVE_STATA_REQUEST_ID",
  SwapE2eDeposit = "ERC20_SWAP_E2E_DEPOSIT_REQUEST_ID",
  SwapE2eSwap = "ERC20_SWAP_E2E_SWAP_REQUEST_ID",
  SupplyDeposit = "ERC20_SUPPLY_DEPOSIT_REQUEST_ID",
  Supply = "ERC20_SUPPLY_REQUEST_ID",
  Redeem = "ERC20_REDEEM_REQUEST_ID",
  SupplyRefundDeposit = "ERC20_SUPPLY_REFUND_DEPOSIT_REQUEST_ID",
  SupplyRefundSupply = "ERC20_SUPPLY_REFUND_SUPPLY_REQUEST_ID",
  SwapRefundDeposit = "ERC20_SWAP_REFUND_DEPOSIT_REQUEST_ID",
  SwapRefundSwap = "ERC20_SWAP_REFUND_SWAP_REQUEST_ID",
  RedeemRefundDeposit = "ERC20_REDEEM_REFUND_DEPOSIT_REQUEST_ID",
  RedeemRefundSupply = "ERC20_REDEEM_REFUND_SUPPLY_REQUEST_ID",
  RedeemRefundRedeem = "ERC20_REDEEM_REFUND_REDEEM_REQUEST_ID",
  ReplaceNonceDeposit = "ERC20_REPLACE_NONCE_DEPOSIT_REQUEST_ID",
  ReplaceNonceWithdraw = "ERC20_REPLACE_NONCE_WITHDRAW_REQUEST_ID",
  ReplaceNonceReplacement = "ERC20_REPLACE_NONCE_REPLACEMENT_REQUEST_ID",
  ConcurrentFlushDeposit = "ERC20_CONCURRENT_FLUSH_DEPOSIT_REQUEST_ID",
  ConcurrentFlushCanary = "ERC20_CONCURRENT_FLUSH_CANARY_REQUEST_ID",
}
