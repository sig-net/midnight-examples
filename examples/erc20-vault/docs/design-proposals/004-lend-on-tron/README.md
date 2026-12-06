# Lend On Tron

This design proposal adds lending to the vault's Tron side: a supply and a redeem on an ERC-4626 share token, the Tron counterparts of the Ethereum [supply](../../supply/supply.md) and [redeem](../../redeem/redeem.md). The pair the example targets is Tron USDT and jUSDTv2, the share token of the USDT vault of JustLend V2, a lending protocol on Tron.

The flow is the same as the Ethereum one. Every lend call is a Tron transaction the vault's own account signs, under the rules [proposal 003](../003-withdraw-to-tron/README.md) gives a withdrawal, and the fee is taken as [proposal 001](../001-take-fees-on-vault-operations/README.md) describes. Two things are new: a factor per Tron token, which lets a vault coin hold an 18-decimal share token, and a lend pair the deployer records after `initialise()`.

## How a Supply and a Redeem Run

The deployer sets lending up once:

1. **List.** `addAllowedTronToken` lists the underlying and the share token, each with its fees and its factor.
2. **Pair.** `setTronLendPair` records the two tokens and the smallest supply.
3. **Approve.** A Tron approve, from `startTronApprove` to `completeTronApprove`, has the vault's Tron account grant the share token an allowance on the underlying.

A supply then runs as a withdrawal does in proposal 003:

1. **Start.** The supplier calls `startTronSupply` with a fresh random input index, the amount in underlying coin units, a `TronTxWindow` and an underlying coin worth the amount plus the underlying's `supply` fee. The circuit refuses an amount below `tronLendMinSupply` and a request already in flight, burns the coin, mints the fee to the fee recipient and stores the request's arguments.
2. **Flush.** Anyone calls `flushQueue`.
3. **Send.** Anyone calls `sendTronSupply`, at any time. The MPC signs `deposit(amount·underlyingFactor, vaultEvmAddress)` on the share token from the vault's Tron account.
4. **Broadcast and attest.** As steps 4 and 5 of a withdrawal.
5. **Complete.** Only the supplier can call `completeTronSupply`. An executed supply mints the shares the deposit returned, floored to share coin units. A failed or unviable one re-mints the amount. The fee is kept either way.

A redeem swaps the roles. `startTronRedeem` takes a share coin worth the shares plus the share token's `redeem` fee, the MPC signs `redeem(shares·shareFactor, vaultEvmAddress, vaultEvmAddress)`, and `completeTronRedeem` mints the assets the redeem returned, floored to underlying coin units, or re-mints the shares.

## A Factor Per Tron Token

Midnight's mint API takes a `Uint<64>`, so one vault coin holds at most `2^64 - 1` units. Counted in base units that is about 18.4 tokens of an 18-decimal token, and jUSDTv2 shares carry 18 decimals. Each listed Tron token therefore carries a factor: one coin unit stands for that many base units. Every Tron amount in a request, a coin or a fee is in coin units, and calldata carries coin units times the factor. The example lists jUSDTv2 at factor `10^12`, so its coins have 6 decimals, and Tron USDT at factor 1, so nothing changes for it.

The Tron listing becomes a struct of its own, and the Ethereum listing is unchanged:

```compact
// A Tron token's coins count in units of `factor` base units (10^s, 1 for an unshifted
// token), so a coin's Uint<64> reaches (2^64 - 1)·factor base units. The factor is fixed at
// listing: changing it would reprice every coin already minted. Fees are in coin units.
// colour is tronCoinColour(token, factor), fixed with it: computing it once here keeps the
// hash out of every circuit that mints or checks a Tron coin.
export struct AllowedTronTokenConfig {
  fees: TokenFees;
  factor: Uint<64>;
  colour: Bytes<32>;
}
```

- **Listing.** `addAllowedTronToken` takes the factor with the fees, and refuses a factor of 0 and a token already listed ("TRC-20 already allowed"). `setTronTokenFees` reprices a listed token and keeps its factor and colour.
- **Colour.** `tronCoinColour` gives a token at factor 1 the `vaultTronTokenDomainSeparator` it already has, and hashes the factor into the colour of any other, so a coin's colour names both its token and its factor.
- **Rounding.** An amount the client chooses is whole coin units, and `tronBaseOfUnits` converts it exactly. The shares or assets the chain returns are in base units and are floored to coin units. Compact cannot divide, so the caller's `unitsOfBase` witness supplies the quotient and `tronUnitsOfBaseFloor` accepts only the floor:

```compact
export pure circuit tronUnitsOfBaseFloor(base: Uint<128>, factor: Uint<64>, q: Uint<64>): Uint<64> {
  const low = tronBaseOfUnits(q, factor);
  assert(low <= base, "Quotient too large");
  assert(((base - low) as Uint<128>) < (factor as Uint<128>), "Quotient too small");
  return q;
}
```

The remainder, under one coin unit per request, stays in the vault's Tron account. A supply of 100 USDT whose deposit returns 99,285,280,840,766,226,500 share base units mints 99,285,280 share coin units and leaves 840,766,226,500 base units there.

The Tron deposit and withdraw use the factor too. Their calldata carries the amount times the factor, and they mint, check and refund under the stored `colour`. Share coins can therefore leave the vault as jUSDTv2 without a redeem, and a deposit of jUSDTv2 mints the same coins a supply does.

## The Lend Pair and Its State

| Field | Holds |
|---|---|
| `tronLendUnderlying`, `tronLendShareToken` | The pair. |
| `tronLendMinSupply` | The smallest supply, in underlying coin units. |
| `vaultTronFeeLimits` | One fee limit per action, in place of proposal 003's `vaultTronFeeLimit`. |
| `tronApproveArgsMap`, `tronSupplyArgsMap`, `tronRedeemArgsMap` | Each request's arguments, from its start to its complete. |
| `bidirectionalTronApproveMap`, `bidirectionalTronSupplyMap`, `bidirectionalTronRedeemMap` | Each sent request's `SignBidirectionalEvent`. |

`setTronLendPair` is deployer-gated and runs once ("Tron lend pair already set"). It takes two different listed tokens and a positive minimum. The lend circuits take no token argument: they read the pair from the ledger, as their Ethereum twins read `stataUnderlying` and `stataToken`, and refuse to start until it is set ("Tron lend pair not set"). The example sets the minimum to 1,000,000 coin units, one USDT.

A supply's arguments are a `TronSupplyArgs`, its amount and a `TronTxFields`, and a redeem's a `TronRedeemArgs`, its shares and a `TronTxFields`. Neither has the `fee` field `TronWithdrawArgs` has. The fee of a Tron supply or redeem is the surrendered coin's value less the amount or the shares.

`Action` gains `tronApprove`, `tronSupply` and `tronRedeem`. `indexIsFree` gains the three args maps, and `startReplaceNonce` refuses the three actions as it refuses a Tron withdrawal.

## How It Differs From the Ethereum Lend

### The Three Calls

| Action | Started by | Call from the vault's Tron account | Executed | Failed or unviable |
|---|---|---|---|---|
| Approve | The deployer | `approve(tronLendShareToken, 2^128 - 1)` on the underlying | Closes the request | Closes the request |
| Supply | A holder of underlying coins | `deposit(amount·underlyingFactor, vaultEvmAddress)` on the share token | Mints the returned shares, floored | Re-mints the amount |
| Redeem | A holder of share coins | `redeem(shares·shareFactor, vaultEvmAddress, vaultEvmAddress)` on the share token | Mints the returned assets, floored | Re-mints the shares |

The receiver and the owner are `vaultEvmAddress`, the 20 bytes that follow the `0x41` prefix in the vault's Tron address, so the shares and the assets stay in the account that backs the coins. A redeem burns the vault's own shares, so it needs no allowance.

A supply or redeem returns a `uint256`, which the MPC attests as 32 little-endian bytes. `checkedTruncationU128` refuses one at or above `2^128` before the floor. The rule of proposal 002 that counts a `false` from Tron USDT as a success does not reach lending, and `completeTronApprove` never decodes the bool in its output.

`startTronSupply` refuses an amount above `2^64 - 1`, and `startTronRedeem` refuses shares of 0 or above `2^64 - 1`, because a refund is minted as a `Uint<64>`.

### The Rules of Proposal 003

Each start builds the request's `TronTxFields` from the caller's `TronTxWindow` and the action's fee limit, refuses a request id already in `openTronRequestIds` ("Identical request in flight") and adds it. Each complete removes it. Each send is permissionless and can come at any time, and a stale attestation settles as unviable.

An approval has no request fields of its own, so its window and its fee limit alone name its transaction. The deployer gives each approval a fresh `timestamp`.

### Fee Limits Per Action

`vaultTronFeeLimit` becomes `vaultTronFeeLimits`, a `VaultTronFeeLimits` with one limit each for `withdraw`, `approve`, `supply` and `redeem`. `initialise()` sets them to 100, 50, 150 and 150 TRX. `setGasParams` takes all four as `newTronFeeLimits` and checks each as proposal 003 checks the single limit.

On mainnet a deposit on jUSDTv2 from the vault's account uses up to about 436k energy, a redeem up to about 461k and the vault's first approve about 100k. With no staked energy, at 100 sun per unit of energy, that is about 44, 46 and 10 TRX. A call that runs out of energy is attested failed: a supply or redeem is refunded, an approve closes, and the TRX it burned stays burned.

## What Changes in Proposals 002 and 003

- A Tron token is listed once, at a factor. Proposal 003 reprices a token by calling `addAllowedTronToken` again, and that moves to `setTronTokenFees`.
- The deposit and the withdraw count coin units and use the stored `colour`. At factor 1 their calldata and colours are the ones proposals 002 and 003 describe.
- `setGasParams` takes `newTronFeeLimits` in place of `newTronFeeLimit`.
- The new ledger fields shift the compiled ledger path of every request map again.

## What Clients and Operators Do

A client drives a supply or redeem as it drives a Tron withdrawal: a reference block from Tron's solidified head, and another `timestamp` when the start is refused as in flight. The complete takes no extra argument, since the `unitsOfBase` witness computes the quotient.

The deployer:

- Lists both tokens before pairing them, each at the right factor the first time. The deploy tooling refuses to pair a share token it has been given no factor for, and lists a token it has no factor for at factor 1.
- Runs one Tron approve after the pair. `startTronSupply` does not check that it has executed.
- Keeps TRX or staked energy in the vault's Tron account for every withdraw, approve, supply and redeem.
- Reprices the Tron fees with `setTronTokenFees` and the fee limits with `setGasParams`.

## Design Decisions

- **A factor per token, fixed at listing.** At factor 1 a supply returning `2^64` share base units or more, about 18.4 jUSDTv2, could never settle. The factor lives in the listing and not in each request because a coin carries only its colour, value and nonce. It is fixed because a changed factor would reprice every coin already minted.
- **Floor.** Rounding down keeps every minted coin backed by tokens in the vault's Tron account.
- **A pinned pair.** The vault's Tron account holds the underlying that backs users' coins, so a free token or spender argument would let the deployer point its allowance anywhere. The pair is recorded after `initialise()` because both tokens must be listed first.
- **An unlimited approval.** One approval lasts until `2^128 - 1` base units have moved through it.
- **A minimum supply.** A supply too small to return one share coin unit would burn a coin and mint a share coin worth nothing.
- **One fee limit per action.** A deposit or redeem on the share token uses about four times the energy of the vault's first approve.

## Residual Risk

- **The share token is trusted.** The vault mints whatever shares or assets the MPC attests the call returned, and no cap bounds what its Tron account holds in the share token. A share token that reported more than it paid would make the vault mint coins nothing backs. For jUSDTv2 that trust covers an upgradable proxy whose admin is one key and source code Tronscan, Tron's block explorer, does not show as verified.
- **The allowance covers everything.** It reaches all the underlying in the vault's Tron account, including what backs coins from plain Tron deposits. No circuit lowers it, records another pair or removes a listing.
- **A supply before the approval.** A supply whose `deposit` reaches Tron before the approval has executed fails there and is refunded without its fee.
- **A return that does not decode.** The MPC answers no request whose return data does not decode as a `uint256`, so a share token that changed its return would leave supplies and redeems open with their coins burned.
- **A wrong factor.** It cannot be corrected, and the contract checks only that it is positive. With too small a factor, a supply whose shares divided by the factor reach `2^64` can never settle. With too large a one, more is floored away per request. The underlying has the same limit on a redeem.
- **A small minimum.** The contract checks only that `tronLendMinSupply` is positive, and an executed supply whose shares floor to zero settles with a coin of value 0.
- **A wrong `tronUsdtAddress`.** A redeem mints USDT coins whatever that address is. In a vault initialised with the wrong one, each withdrawal of such a coin that executes is refunded although the tokens left.
- **Proposal 003's risks.** They reach lend requests as they reach a withdrawal. A copy of a supply or redeem start is a request of the copier's own, settled to the copier, so the copier pays only the fee.
- **Fee and limit pricing.** Each fee is a fixed amount in coin units and each fee limit a fixed amount of sun, while the prices of energy, TRX and the tokens move.
