# Swap

A swap sells vault coins of one listed TRC-20 for an exact amount of another on
SunSwap V3, and mints coins of the token bought plus change in the token sold.
This page says why the flow is built as it is and what it leaves at risk. What an
operator and a client do is in the README's
[Operating the vault](../README.md#operating-the-vault), and the circuits are in
the Swap router, Approvals and Swap sections of
[`contract/src/tron-vault.compact`](../contract/src/tron-vault.compact).

A swap is a Tron transaction the vault's own account signs, under the rules the
[withdraw](withdraw.md) page gives: the coin burned at the start, the fee limit
copied at the start, no time checks, one request in flight per Tron transaction,
a stale attestation settling as unviable, and the fee kept on a refund.

## Design

### A pinned router

`setSwapRouter` records the SunSwap V3 router every swap calls. It is
deployer-gated and runs once, after `initialise`, and until it has run
`startSwap` and a router approval are refused. The vault's Tron account holds the
tokens that back users' coins, so a router chosen per request would let whoever
starts one have the account call any contract.

### An unlimited approval per token sold

The router spends the token sold from the vault's account. `startApprove` with
the spender `swapRouter` has that account call `approve(swapRouter, 2^128 - 1)`
on a listed token, which every swap selling that token needs. It is
deployer-gated, burns no coin, and its complete only closes the request,
whatever the verdict. The approval is the one the [lend](lend.md) page
describes, with the router as spender.

### Exact output into the vault's account

`startSwap` builds `exactOutputSingle` on the router: it buys exactly
`amountOut` of the token bought for at most `amountInMaximum` of the token sold,
through the pool of the fee tier the request names. The recipient is pinned to
the vault's own Tron account, which backs the coins `completeSwap` mints. The
swap fee is the token sold's, and the coin surrendered is worth exactly
`amountInMaximum` plus that fee. Both amounts are in coin units of their token,
and calldata carries them times the token's factor.

Exact output fixes what the vault mints when the swap executed: `amountOut` of
the token bought, whatever the price. The router returns the input it spent, and
`completeSwap` mints the rest of the maximum as change in the token sold, floored
to coin units. The remainder, under one coin unit per swap, stays in the vault's
Tron account. `amountOut` and `amountInMaximum` are each at most `2^64 - 1`, so
every mint and every refund fits the `Uint<64>` mint API.

### The router's own limits

SunSwap's router takes a `deadline`, which the vault sets to the largest value
Tron's signed 64-bit field holds: the transaction's own expiration already bounds
when it can execute. The request sets no price limit (the calldata's last word is
zero), and `amountInMaximum` caps what the swap may spend: above it the router
reverts.

### Failure refunds the whole maximum

A swap that failed or was unviable spent nothing, so `completeSwap` re-mints the
whole `amountInMaximum` of the token sold. The fee is kept either way.

## Risks and limitations

- **The router is trusted.** The vault mints `amountOut` on an executed swap
  without seeing its account's balance, and mints change from the input the
  router reports it spent, checking only that it is within the maximum. A router
  that reported less than it took would make the vault mint coins nothing backs.
- **The router cannot be changed.** `setSwapRouter` runs once. Swaps keep
  calling the router it recorded, whatever happens to that router.
- **The allowance covers everything.** Each approval reaches all of that token in
  the vault's Tron account, including what backs coins from plain deposits. No
  circuit lowers it or removes a listing.
- **A swap before the approval.** A swap selling a token whose approval has not
  executed fails on Tron and is refunded without its fee.
- **The price is public before the swap lands.** The request, its maximum
  included, is public from the start, so whoever trades in the pool before the
  swap lands can move the price up to `amountInMaximum`.
- **A return that does not decode.** The MPC attests nothing for a transaction
  that succeeded but whose return data does not decode as the request's output
  schema, here the `uint256` input spent. A router that changed what
  `exactOutputSingle` returns would leave swaps open with their coins burned.
- **The withdraw's risks.** They reach a swap as they reach a withdrawal. A copy
  of a swap start is a request of the copier's own, settled to the copier, so
  the copier pays only the fee.
