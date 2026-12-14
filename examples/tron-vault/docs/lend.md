# Lend

Lending puts vault coins of an underlying TRC-20 into an ERC-4626 share token on
Tron and back: a supply deposits the underlying and mints share coins, a redeem
burns share coins and mints the underlying they return. This page says why the
flow is built as it is and what it leaves at risk. What an operator and a client
do is in the README's [Operating the vault](../README.md#operating-the-vault),
and the circuits are in the Lend pair, Approvals and Lend sections of
[`contract/src/tron-vault.compact`](../contract/src/tron-vault.compact).

Every lend request is a Tron transaction the vault's own account signs, under the
rules the [withdraw](withdraw.md) page gives: the coin burned at the start, the
fee limit copied at the start, no time checks, one request in flight per Tron
transaction, a stale attestation settling as unviable, and the fee kept on a
refund.

## Design

### One pinned pair

`setLendPair` records an underlying and its share token, both listed and
different, with the smallest supply it admits. It is deployer-gated and runs
once, and the lend circuits take no token argument: they read the pair from the
ledger and refuse to start until it is set. The vault's Tron account holds the
underlying that backs users' coins, so a free token or spender argument would let
whoever starts a request point the account's allowance or its funds anywhere. The
pair is recorded after `initialise` because both tokens must be listed first.

### An unlimited approval to a pinned spender

A supply needs the share token to pull the underlying from the vault's account.
`startApprove` with the spender `lendShareToken` has that account call
`approve(lendShareToken, 2^128 - 1)` on the underlying, and refuses any other
token. It is deployer-gated, burns no coin, and its complete only closes the
request, whatever the verdict. One approval lasts until `2^128 - 1` base units
have moved through it. A redeem burns shares the vault's account owns, so it
needs no allowance.

### A factor per token, fixed at listing

Midnight mints through a `Uint<64>` API. A share token with 18 decimals at factor
1 could never settle a supply returning `2^64` share base units or more, about
18.4 whole shares. Each listed token therefore carries a factor: one coin unit
stands for `factor` base units, every amount in a request, a coin or a fee is in
coin units, and calldata carries coin units times the factor. A share token at
factor `10^12` has coins of 6 decimals. The factor lives in the listing and not
in each request because a coin carries only its colour, its value and its nonce,
and the colour (`coinColour(token, factor)`) names both the token and the factor.
It is fixed because a changed factor would reprice every coin already minted.

The deposit and the withdraw use the same factor and colour, so share coins can
leave the vault as the share token without a redeem, and a deposit of the share
token mints the same coins a supply does.

### Floor the amounts the chain decides

An amount the client chooses (the supply amount, the redeem shares) is whole coin
units and converts exactly. An amount the chain decides (the shares a supply
returns, the assets a redeem returns) arrives in base units. Compact cannot
divide, so the caller's `unitsOfBase` witness supplies the quotient and
`unitsOfBaseFloor` accepts only the floor. Rounding down keeps every minted coin
backed by tokens in the vault's Tron account. The remainder, under one coin unit
per request, stays in that account.

### A minimum supply

`startSupply` refuses an amount below the pair's minimum. A supply too small to
return one share coin unit would burn a coin and mint a share coin worth nothing.
The vault sets no minimum redeem: it cannot read the share price to check one.

### One fee limit per action

`vaultFeeLimits` holds a limit each for withdraw, approve, swap, supply and
redeem. One limit would have to fit the dearest call and would cap the cheapest
far above its cost. The defaults `initialise` writes follow mainnet simulations
of JustLend V2's USDT vault: about 397k energy for a deposit and 395k for a
redeem, about 34k for a USDT approve, which at 100 sun per unit of energy is
about 40, 40 and 3.4 TRX. The defaults, 150 TRX for a supply or a redeem and
50 TRX for an approve, leave room for Tron's dynamic energy penalty to rise.

### The return value

A supply or redeem returns a `uint256`, the shares minted or the assets paid out,
so the rule that counts a `false` from Tron USDT as a success does not reach
lending. `completeApprove` checks an executed approval's output against the
attestation and does not decode its bool.

## Risks and limitations

- **The share token is trusted.** The vault mints whatever shares or assets the
  MPC attests the call returned, and no cap bounds what its Tron account holds in
  the share token. A share token that reported more than it paid would make the
  vault mint coins nothing backs, and one whose code can be replaced carries the
  trust in whoever can replace it.
- **The allowance covers everything.** It reaches all the underlying in the
  vault's Tron account, including what backs coins from plain deposits. No
  circuit lowers it or removes a listing.
- **A supply before the approval.** A supply whose `deposit` reaches Tron before
  the approval has executed fails there and is refunded without its fee.
- **A return that does not decode.** The MPC attests nothing for a transaction
  that succeeded but whose return data does not decode as the request's output
  schema. A share token that changed what its `deposit` or `redeem` returns
  would leave supplies and redeems open with their coins burned.
- **A wrong factor.** No circuit corrects it, and `addAllowedToken` checks only
  that it is positive. With too small a factor, a supply or redeem whose returned
  amount divided by the factor reaches `2^64` can never settle and stays open
  with its coin burned. Too large a factor floors away more per request.
- **A small redeem.** A redeem whose assets are worth less than one underlying
  coin unit burns its share coin and mints a coin worth nothing. A client asks
  the share token's `previewRedeem` before a small redeem.
- **The withdraw's risks.** They reach lend requests as they reach a withdrawal.
  A copy of a supply or redeem start is a request of the copier's own, settled
  to the copier, so the copier pays only the fee.
