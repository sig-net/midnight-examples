# Lend On Tron

This design proposal adds lending to the vault's Tron side: a supply and a redeem on an ERC-4626 share token. The pair the example targets is Tron USDT and jUSDTv2, the share token of the USDT vault of JustLend V2, a lending protocol on Tron.

The flow is the same as the Ethereum [supply](../../supply/supply.md) and [redeem](../../redeem/redeem.md). Every lend call is a Tron transaction the vault's own account signs, under the rules [proposal 003](../003-withdraw-to-tron/README.md) gives a withdrawal, and the fee is taken as [proposal 001](../001-take-fees-on-vault-operations/README.md) describes. Three things are new: a factor per Tron token, a lend pair and a fee limit per action.

## How a Supply and a Redeem Run

The deployer sets lending up once:

1. **List.** `addAllowedTronToken` lists the underlying and the share token, each with its fees and its factor (see A Factor Per Tron Token).
2. **Pair.** `setTronLendPair` records the two tokens and the smallest supply.
3. **Approve.** A Tron approval, from `startTronApprove` to `completeTronApprove`, has the vault's Tron account call `approve(shareToken, 2^128 - 1)` on the underlying. Its complete only closes the request, whatever the verdict.

A supply then runs as a withdrawal does in proposal 003:

1. **Start.** The supplier calls `startTronSupply` as a withdrawer calls `startTronWithdraw`: the request is the amount in underlying coin units, and the coin is an underlying coin worth the amount plus the underlying's `supply` fee. The circuit also refuses an amount below `tronLendMinSupply`.
2. **Flush and send.** As steps 2 and 3 of a withdrawal. `sendTronSupply` has the MPC sign `deposit(amount·underlyingFactor, vaultEvmAddress)` on the share token.
3. **Broadcast and attest.** As steps 4 and 5 of a withdrawal.
4. **Complete.** Only the supplier can call `completeTronSupply`. An executed supply mints the shares the deposit returned, floored to share coin units. A failed or unviable one re-mints the amount.

A redeem swaps the roles. `startTronRedeem` takes a share coin worth the shares plus the share token's `redeem` fee, the MPC signs `redeem(shares·shareFactor, vaultEvmAddress, vaultEvmAddress)`, and `completeTronRedeem` mints the assets the redeem returned, floored to underlying coin units, or re-mints the shares.

## A Factor Per Tron Token

Each listed Tron token carries a factor: one coin unit stands for that many base units (see Design Decisions). Every Tron amount in a request, a coin or a fee is in coin units, and calldata carries coin units times the factor. The example lists jUSDTv2, whose shares carry 18 decimals, at factor `10^12`, so its coins have 6 decimals, and Tron USDT at factor 1, so nothing changes for it.

The Tron listing becomes a struct of its own, and the Ethereum listing is unchanged:

```compact
export struct AllowedTronTokenConfig {
  fees: TokenFees;
  factor: Uint<64>;
  colour: Bytes<32>;
}
```

- **Listing.** `addAllowedTronToken` refuses a factor of 0 and a token already listed ("TRC-20 already allowed"). `setTronTokenFees` reprices a listed token and keeps its factor and colour, where proposal 003 calls `addAllowedTronToken` again.
- **Colour.** `tronCoinColour` keeps `vaultTronTokenDomainSeparator` for a token at factor 1 and hashes the factor into the colour of any other, so a coin's colour names both its token and its factor.

An amount the client chooses is whole coin units, and `tronBaseOfUnits` converts it exactly. The chain returns base units, and Compact cannot divide, so the caller's `unitsOfBase` witness supplies the quotient and `tronUnitsOfBaseFloor` accepts only the floor:

```compact
export pure circuit tronUnitsOfBaseFloor(base: Uint<128>, factor: Uint<64>, q: Uint<64>): Uint<64> {
  const low = tronBaseOfUnits(q, factor);
  assert(low <= base, "Quotient too large");
  assert(((base - low) as Uint<128>) < (factor as Uint<128>), "Quotient too small");
  return q;
}
```

The remainder, under one coin unit per request, stays in the vault's Tron account. A supply of 100 USDT whose deposit returns 99,285,280,840,766,226,500 share base units mints 99,285,280 share coin units and leaves 840,766,226,500 base units there.

The Tron deposit and withdraw use the factor too, and mint, check and refund under the stored `colour`. Share coins can therefore leave the vault as jUSDTv2 without a redeem, and a deposit of jUSDTv2 mints the same coins a supply does.

## The Lend Pair and Its State

`setTronLendPair` is deployer-gated and runs once ("Tron lend pair already set"). It takes two different listed tokens and a positive minimum, which the example sets to 1,000,000 coin units, one USDT. The lend circuits take no token argument: they read the pair from the ledger, as their Ethereum twins read `stataUnderlying` and `stataToken`, and refuse to start until it is set ("Tron lend pair not set").

| Field | Holds |
|---|---|
| `tronLendUnderlying`, `tronLendShareToken` | The pair. |
| `tronLendMinSupply` | The smallest supply, in underlying coin units. |
| `tronApproveArgsMap`, `tronSupplyArgsMap`, `tronRedeemArgsMap` | As proposal 003's `tronWithdrawArgsMap`. |
| `bidirectionalTronApproveMap`, `bidirectionalTronSupplyMap`, `bidirectionalTronRedeemMap` | As proposal 003's `bidirectionalTronWithdrawMap`. |

A supply's arguments are a `TronSupplyArgs` and a redeem's a `TronRedeemArgs`: the amount or the shares, and a `TronTxFields`. Neither has the `fee` field `TronWithdrawArgs` has, so proposal 001's fee discovery takes the fee as the surrendered coin's value less the amount or the shares.

`Action` gains `tronApprove`, `tronSupply` and `tronRedeem`. `indexIsFree` gains the three args maps, and `startReplaceNonce` refuses the three actions as it refuses a Tron withdrawal. The new ledger fields shift the compiled ledger path of every request map again.

## How It Differs From the Tron Withdraw

### The Return Value

A supply or redeem returns a `uint256`, so the rule of [proposal 002](../002-tron-deposit/README.md#usdt-returns-false) that counts a `false` from Tron USDT as a success does not reach lending, and `completeTronApprove` never decodes the bool in its output.

### One Request in Flight Per Tron Transaction

`openTronRequestIds` holds the ids of lend requests too. An approval has no request fields of its own, so its window and its fee limit alone name its transaction, and the deployer gives each approval a fresh `timestamp`.

### Fee Limits Per Action

`vaultTronFeeLimit` becomes `vaultTronFeeLimits`, a `VaultTronFeeLimits` with one limit each for `withdraw`, `approve`, `supply` and `redeem`. `initialise()` sets them to 100, 50, 150 and 150 TRX. `setGasParams` takes all four as `newTronFeeLimits` and checks each as proposal 003 checks the single limit.

On mainnet a deposit on jUSDTv2 from the vault's account uses up to about 436k energy, a redeem up to about 461k and the vault's first approval about 100k. With no staked energy, at 100 sun per unit of energy, that is up to about 44, 46 and 10 TRX. A call that runs out of energy is attested failed, and the TRX it burned stays burned.

## What Clients and Operators Do

A client drives a supply or redeem as proposal 003 has it drive a Tron withdrawal. Before a redeem it asks the share token's `previewRedeem` what the shares redeem to, and does not start one worth less than one underlying coin unit. The vault sets no minimum redeem: one share coin unit of jUSDTv2 is worth more than one USDT coin unit, so the smallest redeem returns one, and the vault cannot read the share price to check a redeem itself.

The operator lists each token at the right factor the first time: the deploy tooling lists a token at factor 1 unless given a factor, and refuses to pair a share token it was given no factor for. The operator's duties in proposal 003 carry over to the approve, the supply and the redeem.

## Design Decisions

- **A factor per token, fixed at listing.** Midnight's mint API takes a `Uint<64>`, so at factor 1 a supply returning `2^64` share base units or more, about 18.4 jUSDTv2, could never settle. The factor lives in the listing and not in each request because a coin carries only its colour, value and nonce. It is fixed because a changed factor would reprice every coin already minted.
- **Floor.** Rounding down keeps every minted coin backed by tokens in the vault's Tron account.
- **A pinned pair.** The vault's Tron account holds the underlying that backs users' coins, so a free token or spender argument would let the deployer point its allowance anywhere. The pair is recorded after `initialise()` because both tokens must be listed first.
- **An unlimited approval.** One approval lasts until `2^128 - 1` base units have moved through it.
- **A minimum supply.** A supply too small to return one share coin unit would burn a coin and mint a share coin worth nothing.
- **One fee limit per action.** One limit would have to fit the dearest call and would cap the cheapest far above its cost.

## Residual Risk

- **The share token is trusted.** The vault mints whatever shares or assets the MPC attests the call returned, and no cap bounds what its Tron account holds in the share token. A share token that reported more than it paid would make the vault mint coins nothing backs. For jUSDTv2 that trust covers an upgradable proxy whose admin is one key, and source code that Tronscan, Tron's block explorer, does not show as verified.
- **The allowance covers everything.** It reaches all the underlying in the vault's Tron account, including what backs coins from plain Tron deposits. No circuit lowers it or removes a listing.
- **A supply before the approval.** A supply whose `deposit` reaches Tron before the approval has executed fails there and is refunded without its fee.
- **A return that does not decode.** The MPC attests executed supplies and redeems only when their return data decodes as a `uint256`, so a share token that changed its return would leave them open with their coins burned.
- **A wrong factor.** It cannot be corrected, and the contract checks only that it is positive. With too small a factor, a supply or redeem whose returned amount divided by the factor reaches `2^64` can never settle. Too large a factor floors away more per request.
- **A wrong `tronUsdtAddress`.** Without lending, a vault initialised with the wrong one has no USDT coin to withdraw. A redeem mints one, and an executed withdrawal of it is refunded although the tokens left.
- **Proposal 003's risks.** They reach lend requests as they reach a withdrawal. A copy of a supply or redeem start is a request of the copier's own, settled to the copier, so the copier pays only the fee.
