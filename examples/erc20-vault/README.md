# ERC20 Vault

This example bridges ERC20 assets from an EVM chain into shielded tokens on
Midnight and back again, through a Midnight contract (the vault) that owns an
EVM account whose key nobody holds.

> ## ⚠️ CAUTION ⚠️
>
> This example application is for educational and experimental purposes.
> Expect rapid iteration.
> **Use at your own risk.**

## The vault's circuits

Every action runs the same six Midnight transactions around one MPC-signed EVM
transaction: the requester's start circuit queues the request, a flush moves
it into the output buffer, a send records the signature request for the MPC,
the MPC's attestation is queued and flushed, and the requester's complete
circuit settles it. The two cells every request shares, `globalLastSeen` and
`vaultAccountNonce`, are read and written only by the permissionless
`flushQueue` (`initialise` sets `globalLastSeen` once), so users' own calls
never conflict with each other:
[Contention handling](docs/contention-handling.md) documents the pattern, its
invariants and its costs. The
[deposit walkthrough](docs/deposit/deposit.md) runs through every step of one
action.

| Circuit(s) | What it does |
|---|---|
| [`initialise`](#setup-step-4-pin-the-derived-addresses-and-the-response-key) | Deployment setup rather than an MPC flow: the deployer-gated one-shot that pins the vault's derived EVM address, the EVM chain, the Uniswap router, the Aave stataToken pair, the MPC response key and the EVM and Tron start heights: an Ethereum attestation must exceed its height, and a Tron one at or below its height settles as unviable. |
| `setGasParams` | The deployer resets the fee envelope and the per-action gas limits of the transactions the vault's own EVM account signs, and the per-action fee limits (`withdraw`, `approve`, `swap`, `supply`, `redeem`) of those its Tron account signs. A request keeps the values it was started with. |
| `addAllowedToken` / `setTokenFees` | The deployer allows one more ERC20 into the vault, with the flat fee each fee-charging action takes on it, and reprices an allowed token's fees later. `startDeposit` accepts only an allowed ERC20, and `startSwap` buys only an allowed `erc20AddressOut`. `initialise` allows the stata pair itself, and no circuit removes a token. Check a token against [Whitelisting](#whitelisting) before you allow it. |
| `addAllowedTronToken` / `setTronTokenFees` | The deployer lists one more TRC-20 for Tron deposits, withdrawals and lending, once, with the same per-action fees `addAllowedToken` takes (in the token's coin units) and a factor fixed for good (see [Supported tokens](#supported-tokens)), and reprices a listed TRC-20's fees later. `allowedTronTokens` is a separate map from `allowedTokens`, and each entry also holds the factor and the coin colour `tronCoinColour(token, factor)`. A Tron deposit takes no fee, as an Ethereum deposit takes none, a Tron withdrawal takes the token's `withdraw` fee, and no circuit removes a token. |
| `setFeeRecipient` | The deployer moves the wallet every fee coin is minted to: its coin public key and the encryption public key clients encrypt the coin's ciphertext to. `initialise` names the first one. |
| [`flushQueue`](docs/contention-handling.md#the-flush) | The only writer of `globalLastSeen` and `tronLastSeen` after `initialise` and of `vaultAccountNonce`: moves up to 10 queued requests and attestations into the output buffers, assigning each vault-signed request the vault account's next EVM nonce. Anyone may submit it. |
| [`queueAttestation`](docs/contention-handling.md#why-the-queue-needs-no-output) | Verify an MPC attestation's signature over the output width and hash it carries, and queue it for the flush, whatever the output's width. Anyone may submit one. |
| [`startDeposit`](docs/deposit/deposit.md) → [`sendDeposit`](docs/deposit/deposit.md) → [`completeDeposit`](docs/deposit/deposit.md) | **The reference flow, documented step by step in the [deposit walkthrough](docs/deposit/deposit.md).** The depositor's derived EVM account transfers the ERC20 to the vault's account, and `completeDeposit` mints the shielded vault token when the attested transfer returned true. |
| `startTronDeposit` → `sendTronDeposit` → `completeTronDeposit` | The deposit from Tron: the depositor's derived Tron account (a different key from their EVM account) transfers `amount·factor` base units of a TRC-20 to the vault's Tron account, `tronAddress(vaultEvmAddress)`, under the reference block, validity window and fee limit the depositor chose, and `completeTronDeposit` mints `amount` coin units of the shielded Tron vault token when the MPC attests the transfer executed. The MPC attests the transfer's bool return, and `completeTronDeposit` mints only when it matches the expected result. |
| `startTronWithdraw` → `sendTronWithdraw` → `completeTronWithdraw` | The withdrawal to Tron, the ETH withdrawal's twin: `startTronWithdraw` burns the surrendered Tron vault coin, the vault's Tron account, `tronAddress(vaultEvmAddress)`, transfers `amount·factor` base units of the TRC-20 under the reference block and validity window the withdrawer chose and the vault's withdraw fee limit, and `completeTronWithdraw` re-mints the burned amount when the MPC attests the transfer failed or unviable, or that it moved nothing (see [Tron withdrawals](#tron-withdrawals)). |
| `startTronApproveRouter` → `sendTronApprove` → `completeTronApprove` | Deployer-gated: the vault's Tron account grants the pinned SunSwap V3 router (`sunswapRouter`) an unlimited allowance of one TRC-20, which a Tron swap of that token draws on. The deployer chooses the reference block and validity window, and the fee limit is the vault's (see [Tron swaps](#tron-swaps)). |
| `startTronSwap` → `sendTronSwap` → `completeTronSwap` | The swap on Tron: SunSwap V3's `exactOutputSingle` on the pinned router, signed with the vault's Tron account. `startTronSwap` burns the surrendered Tron vault coin of `tokenAddressIn` and takes that token's swap fee, and `completeTronSwap` mints the exact `amountOut` of `tokenAddressOut` plus the unspent input as change, or re-mints the surrendered amount when the MPC attests the swap failed or unviable. Both TRC-20s must be allowed (see [Tron swaps](#tron-swaps)). |
| `setTronLendPair` | Deployer-gated and one-shot: pairs a listed Tron underlying with its listed ERC-4626 share token, and sets `tronLendMinSupply`, the smallest supply in underlying coin units (see [Tron lending](#tron-lending)). |
| `startTronApprove` → `sendTronApprove` → `completeTronApprove` | Deployer-gated: the vault's Tron account grants the pinned share token an unlimited allowance on the pinned underlying, which Tron supplies draw on. |
| `startTronSupply` → `sendTronSupply` → `completeTronSupply` | The Tron twin of supply: `startTronSupply` burns the surrendered underlying coin, the vault's Tron account calls the share token's `deposit(amount·factor, vault)`, and `completeTronSupply` mints the attested shares floored to share coin units, or re-mints the amount when the MPC attests the deposit failed or unviable (see [Tron lending](#tron-lending)). |
| `startTronRedeem` → `sendTronRedeem` → `completeTronRedeem` | The return leg: `startTronRedeem` burns the surrendered share coin, the vault's Tron account calls `redeem(shares·factor, vault, vault)`, and `completeTronRedeem` mints the attested assets floored to underlying coin units, or re-mints the shares when the MPC attests the redeem failed or unviable. |
| [`startWithdraw`](docs/withdraw/withdraw.md) → [`sendWithdraw`](docs/withdraw/withdraw.md) → [`completeWithdraw`](docs/withdraw/withdraw.md) | The other direction, plus the coin-spend-as-authorisation pattern: `startWithdraw` burns the surrendered vault coin, the vault's account transfers the ERC20, and `completeWithdraw` re-mints the burned amount when the MPC attests the transfer failed or unviable, or that it returned false. |
| `startApproveRouter` / `startApproveStata` → `sendApprove` → `completeApprove` | Deployer-gated: the vault's account grants the pinned Uniswap router, or the pinned stataToken wrapper, an unlimited allowance the later swaps and supplies draw on (see [Vault-signed requests](docs/contention-handling.md#vault-signed-requests)). |
| [`startSwap`](docs/swap/swap.md) → [`sendSwap`](docs/swap/swap.md) → [`completeSwap`](docs/swap/swap.md) | `exactOutputSingle` on the pinned router: `startSwap` burns the surrendered `erc20AddressIn` coin, and `completeSwap` mints the exact `amountOut` of `erc20AddressOut` plus the unspent input as change, or re-mints the surrendered coin when the MPC attests the swap failed or unviable. |
| [`startSupply`](docs/supply/supply.md) → [`sendSupply`](docs/supply/supply.md) → [`completeSupply`](docs/supply/supply.md) | The vault lending on Aave through the stataToken wrapper: `startSupply` burns the surrendered underlying vault coin, the vault's account calls the wrapper's `deposit(amount, vaultEvmAddress)`, and `completeSupply` mints shielded stataToken vault tokens for the attested shares. |
| [`startRedeem`](docs/redeem/redeem.md) → [`sendRedeem`](docs/redeem/redeem.md) → [`completeRedeem`](docs/redeem/redeem.md) | The return leg: `startRedeem` burns the surrendered stataToken coin, the vault's account calls the wrapper's `redeem(shares, vaultEvmAddress, vaultEvmAddress)`, and `completeRedeem` mints shielded underlying vault tokens for the attested assets (principal plus accrued interest). |
| `startReplaceNonce` → `sendReplaceNonce` → `completeReplaceNonce` | Deployer-gated emergency recovery: replaces a vault-signed transaction that can never be mined with a zero-value self-transfer at the same nonce (see [Nonce replacement](docs/contention-handling.md#nonce-replacement)). |

Each complete circuit settles every verdict the MPC can attest: an executed
transaction, a failed one (reverted on chain) and an unviable one (its nonce
consumed by another transaction). See
[Handling Failure](https://github.com/sig-net/midnight-integration/blob/main/README.md#handling-failure)
for the protocol side.

Tron USDT returns false on a successful transfer. Other TRC-20s return true.
So `completeTronDeposit` expects false for the token at `tronUsdtAddress` and
true for every other TRC-20, and `completeTronWithdraw` refunds a false return
of every TRC-20 but that one. A transfer that fails reverts, and the MPC
attests it failed. `TRON_USDT_ADDRESS` names it, and unset it defaults to the
network's known USDT: on mainnet `TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t`, on
preprod Nile's `TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf`. `initialise` seals it
once, so allow USDT only in a vault initialised with it: in any other vault every executed
USDT withdrawal returns false and is refunded although the tokens left, and
every USDT deposit is taken without a mint.

### Tron withdrawals

A Tron transaction has no nonce. It names a reference block (TaPoS:
`refBlockBytes`, `refBlockHash`) and a validity window (`timestamp`,
`expiration`, milliseconds), and the withdrawer chooses them at
`startTronWithdraw`. Build them on the solidified head
(`getSolidifiedTronReferenceBlock` in `@sig-net/midnight`): a transaction
naming a block the chain does not hold is signed but can never land, and the
MPC never attests it. A transaction that never lands expires, the MPC attests
it unviable, and `completeTronWithdraw` refunds the amount, so Tron needs no
nonce replacement.

Keep the window the example flows use, one hour. The `timestamp` and
`expiration` are public, so a window of another length sets a client's
requests apart from the others.

The vault never compares the window with the block time, at the start or at
the send: `startTronWithdraw` checks only that Tron can encode the fields
(int64 times, an expiration after the timestamp), and anyone may call
`sendTronWithdraw` at any time. `completeTronWithdraw` is the only way a
withdrawal ends. A transaction whose window closed before the send, or before
it reached the chain, can never land: the MPC attests it unviable and
`completeTronWithdraw` re-mints the amount, keeping the fee as a failed
withdrawal does. That answer can come from a block at or below the `lastSeen`
the flush recorded, and the vault settles such a stale Tron attestation as
unviable whatever kind the MPC signed (see
[The last seen height](docs/contention-handling.md#the-last-seen-height)).
A late send needs an MPC that admits a request whose window has closed: an MPC
that rejects such a request at admission never answers it, and with no other
way to end a withdrawal its coin stays burned.
Tron has no nonce, so the same fields name the same Tron transaction, which
Tron takes only once, and its request id is known at the start. The vault
records the request id of every Tron request its account signs in
`openTronRequestIds` from its start to its complete, and refuses a start whose
request id is already there, before any coin is touched: a copy of someone's
public start can neither hold the original back nor share its request id.
Two starts that differ in any transaction field (token, amount, destination,
reference block, window or fee limit) never block each other. A refused
client picks another timestamp, as the start flows in
[`integration-tests/src/flows/`](integration-tests/src/flows/) do. Once a
request has completed, an identical one is accepted, but its transaction
already ran or expired: its only answer is the earlier one, at or below its
`lastSeen`, so it settles as unviable and is refunded, fee kept. Every other
request the vault's Tron account signs (approve, supply, redeem) follows the
same rules: a supply or redeem answered unviable is refunded the same way, and
an approve, which surrendered nothing, only closes.

The vault's Tron account signs and pays every withdrawal, approve, supply and
redeem: fund `tronAddress(vaultEvmAddress)` with TRX, which the network burns
for the energy and bandwidth a call uses, or stake TRX for energy and bandwidth
so calls burn none. Each transaction may burn at most its action's fee limit
(`vaultTronFeeLimits`, in sun, set by `initialise`, reset with `setGasParams`,
copied by each request at its start), so set each above the worst energy price
of its call:

| Action | Fee limit from `initialise` | Mainnet simulation (100 sun per unit of energy) |
|---|---|---|
| `withdraw` | 100 TRX | a TRC-20 transfer |
| `approve` | 50 TRX | ~34k energy for a USDT approve |
| `swap` | 300 TRX | a SunSwap V3 exactOutputSingle swap |
| `supply` | 150 TRX | ~397k energy for a JustLend V2 USDT vault deposit |
| `redeem` | 150 TRX | ~395k energy for a JustLend V2 USDT vault redeem |

The limits leave room for Tron's dynamic energy penalty to rise. A call that
runs out of energy or TRX fails on Tron, the MPC attests it failed, and the
request is refunded; the TRX it burned stays burned.

### Tron lending

The Tron twin of the stata supply and redeem lends one listed Tron underlying
through one listed ERC-4626 share token, which the deployer pairs once with
`setTronLendPair`. The pair this example targets is Tron USDT
(`TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t`) under JustLend V2's USDT vault
(`TXejU9jmd1ooQyY3Zmpo15yN7MjSFYUESg`, symbol `jUSDTv2`): `deposit(assets,
vault)` and `redeem(shares, vault, vault)` with the selectors and output
schemas the Ethereum supply and redeem use. The deployer then approves the
share token once with `startTronApprove`, whose spender the vault pins, as
`startApproveStata` pins the stataToken.

jUSDTv2 shares carry 18 decimals, so the vault lists jUSDTv2 with factor
10^12 and Tron USDT with factor 1 (see [Supported tokens](#supported-tokens)).
A supply burns `amount` USDT coin units and deposits `amount` base units; the
vault mints the attested shares floored to share coin units, which it checks
in-circuit with `tronUnitsOfBaseFloor` against the quotient the `unitsOfBase`
witness computes. A redeem burns `shares` share coin units, redeems
`shares·10^12` share base units, and mints the attested assets floored to USDT
coin units. A supply that returned less than one share coin unit would mint
nothing, so `startTronSupply` refuses an amount below `tronLendMinSupply`. A
failed or unviable deposit or redeem re-mints what was burned, and the fee is
kept, as on Ethereum.

The vault sets no minimum redeem. The smallest redeem, one share coin unit,
returns one underlying coin unit while a share coin unit is worth at least
that much, as jUSDTv2's is (about 1.0077 USDT base units, on-chain read
2026-12-09). The vault cannot read the share price, so a client checks: before
a redeem it asks the share token `previewRedeem(shares·10^12)` and does not
start one that returns less than one underlying coin unit, which would burn
the shares and mint a coin worth nothing.

```sh
export TRON_LEND_UNDERLYING=TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t
export TRON_LEND_SHARE_TOKEN=TXejU9jmd1ooQyY3Zmpo15yN7MjSFYUESg
export TRON_LEND_MIN_SUPPLY=1000000      # 1 USDT, in underlying coin units
export TRON_TOKEN_FACTORS='{"TXejU9jmd1ooQyY3Zmpo15yN7MjSFYUESg":"1000000000000"}'
yarn set-tron-lend-pair:erc20-vault
```

`setTronLendPair` needs both tokens listed first, and `TRON_TOKEN_FACTORS`
must name the share token at the factor it was listed with: a pair is refused
otherwise, since a listing cannot change. The vault trusts the
share token as the Ethereum side trusts the stata pair: see
[Choosing the Supply and Redeem Pair](#choosing-the-supply-and-redeem-pair)
for the risks this pair carries.

### Tron swaps

A Tron swap is SunSwap V3's `exactOutputSingle` on the router `initialise`
seals (`sunswapRouter`), signed and paid by the vault's Tron account. Before a
TRC-20 can be sold, the deployer has the vault approve the router for it once
(`startTronApproveRouter`). `TRON_SUNSWAP_ROUTER` names the router, and unset
it defaults to the network's known SunSwap V3 SwapRouter: on mainnet
`TQAvWQpT9H916GckwWDJNhYZvQMkuRL7PN`, on preprod Nile's
`TFkswj6rUfK3cQtFGzungCkNXxD2UCpEVD`, and the zero address elsewhere, which
disables the Tron approve and swap. SunSwap's router takes a `deadline`, which
the vault sets to the int64 maximum: the transaction's own expiration already
bounds when it can execute.

The approval and the swap take the same reference block and validity window a
Tron withdrawal takes (`TronTxWindow`), and follow the withdrawal's rules: the
vault never compares the window with the block time, at the start or at the
send, and anyone may call `sendTronApprove` or `sendTronSwap` at any time.
`completeTronApprove` and `completeTronSwap` are the only way an approval or a
swap ends. A transaction whose window closed before the send, or before it
reached the chain, can never land: the MPC attests it unviable and the
complete re-mints the surrendered cap, keeping the fee as a failed swap does.
That answer can come from a block at or below the `lastSeen` the flush
recorded, and the vault settles such a stale Tron attestation as unviable
whatever kind the MPC signed (see
[The last seen height](docs/contention-handling.md#the-last-seen-height)).

Unlike a withdrawal, a swap does not name who receives its result: the coins
go to the caller whose start was sent. The same fields name the same Tron
transaction and the same request id, and the fields of an open swap are public.
So `startTronApproveRouter` and `startTronSwap` refuse a request id already in
flight (`openTronRequestIds`, shared with Tron withdrawals), before the coin is
taken: nobody can start a second request with the fields of an open one and
hold its request id. `completeTronApprove` and `completeTronSwap` free the id,
so the set holds open requests only. A refused start costs only a retry with a
fresh timestamp, as the flows do. Once an approval or swap has completed, an
identical one is accepted, but Tron already took its transaction: its only
answer is the earlier one, at or below its `lastSeen`, so it settles as
unviable and is refunded, fee kept.

Each swap may burn at most `vaultTronFeeLimits.swap` (300 TRX from
`initialise`) and each approval `vaultTronFeeLimits.approve` (50 TRX), both
in sun, reset with `setGasParams` and copied by each request at its start.

Requests carry coin units and calldata carries base units, as everywhere on
Tron: `amountOut` and `amountInMaximum` are coin units of the bought and sold
tokens, scaled by each token's factor on the way to the router. The change is
the scaled cap minus the base spend, floored to sold coin units: flooring the
spend first would understate it and over-mint change. The vault never mints
more than its Tron account holds; the remainder, under one coin unit per swap,
stays in that account.

The four starts whose EVM transaction the vault's own account pays for
(`startWithdraw`, `startSwap`, `startSupply`, `startRedeem`) take a flat,
non-refundable fee in the surrendered vault token on top of the principal,
read per token and action from `allowedTokens` and minted straight to the fee
recipient `initialise` names. A failed or unviable request re-mints the
principal alone, so a request guaranteed to revert costs its sender the fee:
[design proposal 001](docs/design-proposals/001-take-fees-on-vault-operations/README.md)
holds the reasoning and the residual risk.

Start circuits take inIndex as a caller chosen request number. The contract refuses a value held by any open request. Clients must pass a fresh random value per request using the `newInputIndex` helper. Reuse of one value with one secret repeats ownershipCommitment, so watchers link the two requests.

## The actors

![ERC20 vault actor map](docs/actor-map.drawio.png)

The actor map lays out every actor in the example and the vault contract's
anatomy: its exported circuits, its witness and its exported ledger fields.

The edges it draws are the dashed key derivations (see
[Derived keys and accounts](#derived-keys-and-accounts)) plus the three
standing responsibilities of the dApp/relayer: picking up the responder's
`SignatureRespondedEvent`s and `RespondBidirectionalEvent`s, and broadcasting
the MPC-signed transactions. Every other runtime interaction between these
actors belongs to a specific MPC flow, and each flow's own walkthrough page
draws and describes its steps (see [The flows](#the-flows)).

- **Sig Network Distributed MPC**: signs requested transactions with keys
  derived for the requesting contract, and attests their execution outcomes.
  It never broadcasts them.
- **Midnight Blockchain (source chain)** hosts three contracts: the
  **Sig Network Signer Contract**, which the vault notifies of each
  request, the **Sig Network Responder Contract**, through which the MPC posts
  its responses as contract events, and the **ERC20 Vault Contract**, this example's contract, whose exported circuits
  appear on the map and are listed in
  [The vault's circuits](#the-vaults-circuits).
- **EVM Blockchain (target chain)** hosts what the vault transacts with:
  the ERC20 token contract being bridged, the Uniswap V3 router (swap) and
  the Aave stataToken wrapper (supply / redeem), the vault's own derived EVM
  account holding the pooled tokens, and the destination account a withdraw
  pays out to (`WithdrawRequest.destEvmAddress`, any non-zero EVM address the caller
  names). The vault's own account grants two standing allowances on those
  token contracts: an approval started with `startApproveRouter` lets the
  Uniswap router spend an ERC20, and one started with `startApproveStata`
  lets the stataToken wrapper pull the underlying token during a supply.
- **Vault dApp/Relayer**: the off-chain client. It polls the responder's
  emitted events for the MPC's signature, assembles and broadcasts the
  MPC-signed transaction to the EVM chain, then polls for the MPC's
  attestation and hands the attested output back for settling. The MPC never
  broadcasts: broadcasting is the relayer's responsibility. The permissionless
  Midnight calls (`flushQueue`, the send circuits and `queueAttestation`) may
  come from any wallet: the integration flows submit them from the user's
  own.
- **Users**: each user holds a Midnight wallet (calls the circuits and
  receives the shielded vault tokens), their own EVM wallet, and a derived
  EVM deposit account the MPC signs deposit sweeps from (see
  [Derived keys and accounts](#derived-keys-and-accounts)).

## The underlying protocol

Every flow here is one pass through the sign bidirectional flow: the vault
records a signature request on Midnight, the MPC signs the EVM transaction, the
relayer broadcasts it, the MPC attests the outcome, and the vault settles by
verifying that attestation in-circuit. The vault splits each Midnight end into
several transactions around a request queue (see
[Contention handling](docs/contention-handling.md)). Read
[Sign Bidirectional Flow](../../README.md#sign-bidirectional-protocol-flow) in the repo
README for the protocol diagram and its step walkthrough, which points on to
the integration repository for the full detail.

## Supported tokens

Midnight's mint API takes a `Uint<64>`, so one vault coin holds at most
`2^64 - 1` base units. For an 18-decimal token such as WETH or DAI, that is
~18.4 tokens. 6-decimal USDC and 8-decimal WBTC are well inside the limit.

Every `start*` circuit rejects an input at or above `2^64`. So any allowed
token can have 18 decimals: one deposit, withdraw or swap of it moves at most
~18.4 tokens, and a larger amount is rejected before anything runs.

The attested output of a supply or redeem is not known at start. If it reaches
`2^64`, the settle circuit can never succeed, and the funds stay locked. So the
stata pair must stay below `2^64` in total supply, in base units (see
[Choosing the Supply and Redeem Pair](#choosing-the-supply-and-redeem-pair)).

On Tron each listed token carries a factor `f = 10^s`, which the deployer sets
at `addAllowedTronToken` and nothing changes afterwards: one coin unit is `f`
of the token's base units. Every Tron amount the vault handles is in coin
units (deposit and withdraw amounts, supply amounts, redeem shares, and the
token's fees), and calldata carries `amount·f`. So one coin holds up to
`(2^64 - 1)·f` base units.

| Token | Decimals | Factor | One coin unit |
|---|---|---|---|
| Tron USDT | 6 | 1 | 1 base unit (10^-6 USDT) |
| jUSDTv2 (JustLend V2 USDT vault shares) | 18 | 10^12 | 10^12 base units, ~1.007 × 10^-6 USDT |

- **Colour.** A token with factor 1 mints under
  `vaultTronTokenDomainSeparator(token)`. A shifted token hashes its factor in
  (`tronCoinColour(token, factor)`), so a coin's colour names both its token
  and its factor, and the listing stores it.
- **Amounts the client chooses** (a deposit, a withdrawal, a supply amount,
  redeem shares) are whole coin units, so they convert exactly.
- **Amounts the chain decides** (the shares a supply returns, the assets a
  redeem returns) round **down** to coin units, so the vault never mints more
  than its Tron account holds. The remainder, under one coin unit per request,
  stays in the vault's Tron account. A supply too small to return one share
  coin unit would mint nothing, so the deployer sets a minimum supply with the
  pair (see [Tron lending](#tron-lending)).
- A shifted token moves through Tron deposits and withdrawals like any other:
  share coins can leave as jUSDTv2 without a redeem first.

This limit is temporary on Ethereum. We are working to support 18-decimal
tokens there. Progress is tracked in
[#100](https://github.com/sig-net/midnight-examples/issues/100).

## Integration guide

Integrating any Compact contract with the Signature Network is the same shape
every time: add the protocol dependencies, import the Signet module, declare
the protocol-required ledger fields, and pin the derived addresses and the
response key after deploy. Read
[Integration guide](../../README.md#integrator-guide) in the repo README for
that overview, and the [Integration walkthrough](#integration-walkthrough)
below for the vault's own code, step by step.

## The flows

Each user flow has its own walkthrough page pairing the flow's diagram with its
step-by-step description linking into the contract and the flow code:

- [Deposit](docs/deposit/deposit.md)
- [Withdraw](docs/withdraw/withdraw.md)
- [Swap](docs/swap/swap.md)
- [Supply](docs/supply/supply.md)
- [Redeem](docs/redeem/redeem.md)

Each page numbers its own steps from 1 in that flow's execution order, so a
step number identifies a step within one flow and never across two: deposit
opens with a fund step and runs steps 1 to 10, while withdraw has nothing to
fund (the value to move is already pooled in the vault's account) and runs
steps 1 to 9 starting at the request phase.

The two deployer-gated admin actions, approvals and nonce replacement, run
the same steps and are described in
[Contention handling](docs/contention-handling.md#vault-signed-requests).

## Derived keys and accounts

Every key the MPC signs with is scoped by the requesting contract:

`derivedSigningKey = f(mpcRootKey, keyVersion, caip2ChainId, vaultContractAddress, path)`

`caip2ChainId` is the fixed `midnight:mainnet` for every Midnight network. The
path is 32 opaque bytes of the client contract's choosing. There are no
format requirements, except that the reserved value
`pad(32, "midnight response key")` is refused, and the contract address is
always part of the derivation, so no contract can ever reach another
contract's derived keys. Within one contract, distinct paths yield disjoint
accounts. The vault uses exactly four derivations:

| Account / key | Path | What it does |
|---|---|---|
| The user's deposit account (EVM) | `userCommitment(callerSecretKey)`, the caller's 32-byte identity commitment | Signs the deposit sweep `transfer(vault, amount)`. The user funds this address with the ERC20 being deposited plus gas ETH. One account per identity: the contract recomputes the commitment in-circuit from the secret-key witness, so the path is never a circuit argument and the MPC can only ever sign with THIS caller's account. |
| The user's deposit account (Tron) | `tronUserCommitment(callerSecretKey)`, a 32-byte hash of the same secret under a Tron-only domain | Signs the Tron deposit's TRC-20 `transfer(vault, amount)`. The user funds this address with the TRC-20 being deposited plus TRX. A different path from the EVM row, so it is a different key from the user's EVM deposit account. |
| The vault's own account (EVM) | The contract-fixed literal `"vault"` (`pad(32, "vault")`) | Holds the vault's ERC20 and stataToken balances and signs every withdrawal, approval, swap, supply, redeem and nonce replacement, at the nonce the flush assigns (a replacement reuses the nonce of the sent request it replaces). It also pays their gas, so the fee envelope is the vault's own gas settings, which only the deployer may change (`setGasParams`) and which each request copies at its start. The same key on Tron, `tronAddress(vaultEvmAddress)`, holds the vault's TRC-20 balances, the Tron lend share token included, and signs and pays every Tron withdrawal, approval, supply and redeem under the action's fee limit. |
| The MPC RESPONSE key (secp256k1, not an account) | The fixed literal `"midnight response key"` | Signs every `RespondBidirectionalEvent` the MPC posts back for this contract, ECDSA over the attestation digest of the request id, block height, output kind, output width and output hash (the event carries all of them, the digest and the signature, never the output). It never signs transactions: it is per-client-contract yet independent of any request's own path, and the queue circuit (`queueAttestation`) verifies every attestation against it in-circuit. |

The identity secret behind the first row is the user's OWN random value, held
by the application itself and never by a wallet: a Lace wallet cannot expose
its seed, so the `callerSecretKey()` witness needs a value the app holds
independently. The integration tests take it from the `VAULT_USER_SECRET_KEY`
environment variable.

Deposits therefore move between two MPC-derived accounts on the EVM chain,
and withdrawals pay out of one of them. Neither key ever exists anywhere: the
MPC network signs for them on the vault's request, and only through the
vault's circuits.

Derivation happens off-chain with the `@sig-net/midnight` helpers:
`deriveEvmAddress(mpcSecp256k1PublicKey, vaultContractAddress, path)` for the two EVM
accounts and `deriveMidnightResponseKey(mpcSecp256k1PublicKey, vaultContractAddress)`
for the response key (the setup pipeline derives all three and prints them).
The actor map renders both helpers as one abstract `keyDerivation(...)` note per
derived value: a note reading `keyDerivation(v2.0.0, MPC_ROOT_PUBLIC_KEY,
MIDNIGHT_VAULT_CONTRACT_ADDRESS, <path>)` is `deriveEvmAddress` for the two EVM
accounts and `deriveMidnightResponseKey` for the response key, with `v2.0.0`
the SDK's epsilon derivation version. `MPC_ROOT_PUBLIC_KEY` is the MPC root
public key (`mpcRootKey` above, the helpers' `mpcSecp256k1PublicKey`), and
`MIDNIGHT_VAULT_CONTRACT_ADDRESS` is the vault's contract address. The flow
diagrams name the same two inputs in their footnote.

The vault's own address and the response key both take the contract address
as INPUT, so they cannot exist at construction time: the deployer-gated
one-shot `initialise` circuit pins them right after deploy, when the address
(and therefore the derivations) exist.

The MPC composes the derivation string by rendering the 32 opaque path bytes
as their full-width lowercase hex (no `0x` prefix, padding included), a total
and injective rendering that accepts any bytes the contract chooses. Client
code deriving an account off-chain must feed `deriveEvmAddress` the same
rendering: `bytesToHex` of the stored path bytes, so the vault's own account
derives from the hex of `pad(32, "vault")` and the user's account from the
hex of the identity commitment (see the shared setup section of the
[deposit walkthrough](docs/deposit/deposit.md)).

## Integration walkthrough

Integrating the vault with the Sig Network MPC consists of 4 once-off
**setup** steps, run once per vault deployment, after which each flow runs its
own per-request **runtime** steps, documented flow by flow in the walkthrough
pages listed under [The flows](#the-flows). Each Compact snippet is abridged
from [`contract/src/erc20-vault.compact`](contract/src/erc20-vault.compact),
which is laid out in banner sections: `Configuration`, the admin sections
that send no EVM transaction (`Initialisation`, `Gas settings`, `Allowed tokens`), the
`Request queue` every action shares, the admin actions that do
(`Replace nonce`, `Approve`), then the application's actions (`Deposit`,
`Withdraw`, `Swap`, `Supply`, `Redeem`). Each snippet keeps the
declaration and circuit names of the code it abridges, so searching one of
those names reaches the full code in its section. Each off-chain snippet has
an executable counterpart in
[`integration-tests/src/flows/`](integration-tests/src/flows/), the example's
executable documentation.

### Setup step 1: add the protocol dependencies

The contract package's dependency list is the minimal integration surface:

```jsonc
// contract/package.json
"dependencies": {
  "@midnight-ntwrk/compact-runtime": "0.21.0",
  "@midnight-ntwrk/midnight-js": "5.0.0",
  "@midnight-ntwrk/midnight-js-protocol": "5.0.0",
  "@sig-net/midnight": "0.27.0-rc.8",
  "@sig-net/midnight-signer": "0.27.0-rc.8"
}
```

`@sig-net/midnight` is the client-agnostic protocol library: the Compact
module the contract imports, plus the TypeScript twins, state readers and
derivation helpers used off-chain. `@sig-net/midnight-signer` supplies the
Signet signer's compiled artefacts, which the vault's cross-contract calls
link against. The Midnight packages are what the generated module, the
provider types and the vault's flush helpers
([`contract/src/vault-queue.ts`](contract/src/vault-queue.ts)) import.

### Setup step 2: import the Signet module and compile

At the top of `erc20-vault.compact`:

```compact
import "@sig-net/midnight/src/Signet";
```

The compile script resolves that import through `node_modules` with
`COMPACT_PATH` and links the
Signet signer's managed artefacts in as `src/managed/SignetSigner` for the
cross-contract call:

```sh
COMPACT_PATH=../../../node_modules compact compile \
  src/erc20-vault.compact src/managed/erc20-vault
ln -sfn ../../../../../node_modules/@sig-net/midnight-signer/dist/managed \
  src/managed/SignetSigner
```

This is `yarn compile:zk` in [`contract/package.json`](contract/package.json).
The plain `compile` variant adds `--skip-zk` for fast iteration without
generating proving keys.

### Setup step 3: declare the ledger state

The vault declares the protocol-required fields (the Signet signer
reference, the response key and, per action, the event map the MPC reads the
requests from) plus its own state:

```compact
// ==== Configuration ====
// The Signet signer the send circuits cross-contract call to notify the MPC.
sealed ledger signetSigner: SignetSigner;

// Verifies every attestation (the signet responder emits MPC posts unverified).
export ledger mpcResponseKey: Secp256k1Point;

// ... then the vault's own configuration: the gas settings, initialised,
//     vaultEvmAddress, evmChainId, mpcKeyVersion, the sealed deployer
//     commitment, the pinned EVM contracts, allowedTokens (each token's
//     per-action fees) and the fee recipient's keys ...

constructor(deployerCommitment: Bytes<32>, initialSignetSigner: SignetSigner) {
  deployer = disclose(deployerCommitment);
  signetSigner = disclose(initialSignetSigner);
}

// ==== Request queue ====
// The EVM height initialise() set, raised to the highest block height of any
// attestation the flush has folded.
export ledger globalLastSeen: Uint<64>;

// The vault EVM account's next nonce. Starts at 0: each deployment derives a fresh
// account from its own contract address.
export ledger vaultAccountNonce: Uint<64>;

export ledger inputRequestBuffer: Map<Uint<64>, RequestBufferEntry>;
export ledger outputRequestBuffer: Map<Bytes<32>, OutputRequestEntry>;
export ledger inputAttestationBuffer: Map<RequestId, AttestationRecord>;
export ledger outputAttestationBuffer: Map<RequestId, AttestationRecord>;
export ledger evictionMap: Map<RequestId, Bytes<32>>;

// ==== Deposit ====
// Deposit requests (2-word ERC20 transfer, 34-byte output schema).
export ledger bidirectionalDepositMap: SignBidirectionalEventMapV1<EvmType2TxParams<2, 0, 0>, 34>;

// inIndex -> the arguments of the deposit queued under it, from start to complete.
export ledger depositArgsMap: Map<Uint<64>, DepositArgs>;

// ... then every other action's section: its own event map, typed for its
//     calldata width and output schema width, and its own args map ...
```

Each request carries one schema, the ABI field list the MPC decodes its EVM
return data with. The attested bytes derive from it: the MPC maps each decoded
value to its Compact type and Borsh-serialises the result, which the settle
circuit reads back in-circuit. The exported schema circuits in [the
contract](contract/src/erc20-vault.compact) supply the off-chain routing values.
The `respondSerializationSchema` field of every request is reserved and pinned
to `Bytes<0>`.

| Actions | ABI output schema | Attested bytes |
| --- | --- | --- |
| Deposit, withdraw, approve (Ethereum and Tron) | `[{"name":"success","type":"bool"}]` | 1: the bool |
| Replace nonce | `[]` | 0: a plain transfer returns nothing |
| Swap | `[{"name":"amountIn","type":"uint256"}]` | 32: the `uint256` whole, little-endian |
| Supply (Ethereum and Tron) | `[{"name":"shares","type":"uint256"}]` | 32: the `uint256` whole, little-endian |
| Redeem (Ethereum and Tron) | `[{"name":"assets","type":"uint256"}]` | 32: the `uint256` whole, little-endian |

Nothing is narrowed off chain. A `uint256` reaches the circuit as `Bytes<32>`,
and the vault's readers (`swapAmountIn`, `supplyShares`, `redeemAssets`) narrow
it in-circuit: the SDK's `checkedTruncationU128` to `Uint<128>`, then a checked
cast to the `Uint<64>` the mint API takes, so an attested value at or above
`2^64` fails the settle circuit under a valid signature (see
[Supported tokens](#supported-tokens)). A Tron supply or redeem narrows to
`Uint<128>` the same way, then floors the value to coin units with
`tronUnitsOfBaseFloor`, so only a quotient at or above `2^64` fails. The simulator tests
exercise those bounds and decode SDK-produced bytes with the compiled circuits.
Failed and unviable outcomes carry an empty output, and so does an executed
nonce replacement: its settle verifies at width 0 and closes the request on
every verdict.

The mapping from ABI types to Compact types is documented in the protocol
repository's [Output Recovery and Serialisation](https://github.com/sig-net/midnight-integration/blob/v0.27.0-rc.8/README.md#output-recovery-and-serialisation).
The local stack uses the fakenet image pinned in [Docker Compose](../../docker-compose.yaml).

Three vault-specific points:

- Each event map's ledger type fixes the calldata width and the output schema
  width of the requests it holds, so every action owns its own map, and the
  arguments a request's transaction is built from live in that action's args
  map. The queue buffers hold one small entry type for every action, which is
  what keeps the flush's cost independent of the actions the vault supports
  (see [Contention handling](docs/contention-handling.md#buffers)).
- The contract package exports each event map's resolved ledger-tree path
  (`VAULT_DEPOSIT_REQUESTS_PATH`, `VAULT_WITHDRAW_REQUESTS_PATH`,
  `VAULT_TRON_DEPOSIT_REQUESTS_PATH`, `VAULT_TRON_WITHDRAW_REQUESTS_PATH`,
  `VAULT_TRON_APPROVE_REQUESTS_PATH`, `VAULT_TRON_SWAP_REQUESTS_PATH`,
  `VAULT_TRON_SUPPLY_REQUESTS_PATH`, `VAULT_TRON_REDEEM_REQUESTS_PATH`,
  `VAULT_APPROVE_REQUESTS_PATH`,
  `VAULT_REPLACE_NONCE_REQUESTS_PATH`, `VAULT_SWAP_REQUESTS_PATH`,
  `VAULT_SUPPLY_REQUESTS_PATH`, `VAULT_REDEEM_REQUESTS_PATH`) so off-chain
  readers cannot drift from them.
  The vault has 58 ledger fields, past the 15-field flat limit, so the
  compiler chunks the state tree from the last field back: chunk 0 holds
  fields 0–12, chunks 1, 2 and 3 hold fields 13–27, 28–42 and 43–57, and every
  path is depth 2. The
  deposit map has the path `[2, 2]`, and `sendDeposit` packs
  `requestsPathDepth` 2 + `requestsPath` [2, 2, 0, 0] into its notification.
  The compiler records the same paths as each field's "index" in the compiled
  `contract-info.json`, and a ledger declaration change re-chunks the tree, so
  re-read them there and update every notification vector in the same change.
  [`contract/tests/ledger-paths.test.ts`](contract/tests/ledger-paths.test.ts)
  pins every exported path, and a literal copy of the path each notification
  vector names, to the compiled index, so a re-chunk fails a unit test.
- The deploy tooling ([`deploy/src/deploy-vault.ts`](deploy/src/deploy-vault.ts)) computes
  `deployerCommitment` off-chain by calling the compiled `userCommitment`
  circuit over the deployer's secret, never a TypeScript re-implementation.

### Setup step 4: pin the derived addresses and the response key

Both post-deploy values take the vault's contract address as derivation
input, so they cannot exist at construction time. Right after deploy, derive
them off-chain:

```ts
import { deriveMidnightResponseKey } from "@sig-net/midnight";
import { deriveVaultEvmAddress } from "@sig-net/midnight-examples-erc20-vault-contract";

// The vault's own EVM account: the path pad(32, "vault"), rendered as VAULT_PATH_HEX.
const vaultEvmAddress = deriveVaultEvmAddress(mpcSecp256k1PublicKey, vaultContractAddress);

// The vault's response key: path fixed to "midnight response key" by the protocol.
const mpcResponseKey = deriveMidnightResponseKey(mpcSecp256k1PublicKey, vaultContractAddress);
```

and seal them with the deployer-gated one-shot `initialise` circuit, together
with the one EVM chain this vault operates on, the swap and lending contracts
it calls (the Uniswap router and the Aave stataToken pair), the MPC key
version, the EVM height every attestation the vault settles must exceed, the
fees of the stata pair and the wallet the fee coins are minted to:

```compact
export circuit initialise(
  vaultEvm: Bytes<20>,
  swapRouter: Bytes<20>,
  stataUnderlyingAddr: Bytes<20>,
  stataTokenAddr: Bytes<20>,
  chainId: Uint<64>,
  responseKey: Secp256k1Point,
  responseKeyVersion: Uint<8>,
  evmHeight: Uint<64>,
  tronHeight: Uint<64>,
  tronUsdt: Bytes<20>,
  stataUnderlyingFees: TokenFees,
  stataTokenFees: TokenFees,
  feeRecipientCoinKey: ZswapCoinPublicKey,
  feeRecipientEncryptionKey: Bytes<32>
): [] {
  assert(!initialised, "Already initialised");
  assert(responseKeyVersion == 1, "keyVersion must be 1");
  requireDeployer();
  // ... the chain id and the pinned addresses must be nonzero ...
  initialised = true;
  vaultEvmAddress = disclose(vaultEvm);
  // ... the router, the stataToken pair (allowing both in allowedTokens with
  //     their fees), the fee recipient's keys, the chain id and the MPC key ...
  globalLastSeen = disclose(evmHeight);
  tronLastSeen = disclose(tronHeight);
  tronUsdtAddress = disclose(tronUsdt);
  // ... then the default gas settings of the vault account's transactions ...
}
```

The chain id is the only per-network value a request carries: it binds each
signed transaction to one Ethereum network (mainnet, Sepolia or a local anvil),
and it must name the network the MPC watches. Every request's `executionDest` is the
SDK's fixed `ethereumCaip2Id()`, whichever Ethereum network that is.

`evmHeight` seeds `globalLastSeen`. Each request records `globalLastSeen` when
the flush moves it, and every attestation for that request must exceed that
recorded height (see [The last seen height](docs/contention-handling.md#the-last-seen-height)).
The deploy tooling passes `EVM_START_HEIGHT` when set, otherwise the latest
block `EVM_RPC_URL` reports, and zero when neither is set. `tronHeight` seeds
`tronLastSeen`, the same bound for Tron requests, except that a Tron
attestation at or below it settles as unviable instead of being refused:
`TRON_START_HEIGHT` when set,
otherwise the latest block `TRON_RPC_URL` reports (`/wallet/getnowblock`), and
zero when neither is set. `tronUsdt` seeds `tronUsdtAddress`, the TRC-20 whose
transfer must return false: `TRON_USDT_ADDRESS` (base58 or 20-byte hex), else
the network's known USDT on preprod and mainnet, else the zero address. The
deploy refuses to allow a known USDT in `TRON_ALLOWED_TOKENS` while this is the
zero address.

The gate prevents front-running: nobody else can initialise the vault to
point at their own address, chain or key. Flow function:
[`initialise.ts`](integration-tests/src/flows/initialise.ts). The setup
pipeline derives and prints all three derived values as `EVM_VAULT_ADDRESS`,
`EVM_USER_ADDRESS` and `MPC_RESPONSE_KEY`.

### Runtime: joining the deployed vault

At runtime, every flow's circuit calls go through the deployed vault, joined
once with the caller's secret key as private state (the witnesses answer the
contract's `callerSecretKey()` from it during proving):

```ts
import { findDeployedContract } from "@midnight-ntwrk/midnight-js/contracts";
import {
  createVaultPrivateState,
  VAULT_PRIVATE_STATE_ID,
} from "@sig-net/midnight-examples-erc20-vault-contract";

const vault = await findDeployedContract(providers, {
  contractAddress: vaultContractAddress,
  compiledContract: vaultCompiledContract, // the deploy package's binding: generated module + witnesses + managed/ assets
  privateStateId: VAULT_PRIVATE_STATE_ID,
  initialPrivateState: createVaultPrivateState(callerSecretKey),
});
```

### Runtime: flushing the queue

A start circuit only queues its request, and a queue circuit only queues its
attestation: neither moves until a `flushQueue` carries it. The contract
package publishes the client side of the flush in
[`contract/src/vault-queue.ts`](contract/src/vault-queue.ts): `flushPending`
fills one flush from the ledger, the items its caller names first, and
`flushUntil` flushes until a ledger predicate holds, retrying a flush that
loses its race to another. `queuedRequestIndex` and `flushedRequestIndex` return
the output buffer index a send circuit takes. See
[The flush](docs/contention-handling.md#the-flush) for what a flush carries
and when two flushes conflict.

From here, each flow's per-request steps live on its own walkthrough page:
the deposit round trip, from funding the deposit account through
`completeDeposit`, is described step by step in
[docs/deposit/deposit.md](docs/deposit/deposit.md).

## Package layout

| Package | What it is |
|---|---|
| [`contract/`](contract/) | The Compact contract (`src/erc20-vault.compact`), its witnesses, and the curated environment-agnostic export surface a client uses: circuit-id/private-state/provider types, ledger reads, the vault's flush helpers and the EVM constants, all browser-safe. Plus simulator unit tests. Its runtime dependencies are the SDK (`@sig-net/midnight`, `@sig-net/midnight-signer`) plus the three Midnight packages the generated module, the provider types and the flush helpers import (`@midnight-ntwrk/compact-runtime`, `@midnight-ntwrk/midnight-js`, `@midnight-ntwrk/midnight-js-protocol`). |
| [`deploy/`](deploy/) | Deploying and post-deploy initialisation: the split base-deploy-plus-maintenance-adds, the deployer-gated `initialise`, and the configuration those resolve, as typed functions taking an environment map plus thin CLI entrypoints over them, so a hand-run deploy and the e2e setup execute identical code. Also the Node half of the vault's client surface those flows and the integration tests share: the compiled-contract binding over the contract package's compiler output, and the midnight-js provider set built around a wallet. Everything here needs Node, which is why it is not in the contract package. |
| [`integration-tests/`](integration-tests/) | The executable documentation: typed in-process flow functions (`src/flows/`) driving every runtime step above, the setup pipeline that deploys the whole stack, and the e2e specs. The EVM leg runs against a Sepolia fork, so the flows use real USDC (and Aave's USDC for the lending flows) dealt to the derived accounts with anvil cheatcodes, and swaps buy real EURC. |

## Running it

Everything runs from the repo root against the local docker stack (Midnight
node, indexer, proof server, anvil forking Sepolia, a TRE Tron dev chain,
fakenet MPC responder).
The anvil service forks Sepolia so the real Uniswap V3 deployment and real
USDC are present, so `SEPOLIA_FORK_RPC_URL` MUST be in `.env` before the
stack comes up. Use an archive-capable RPC (one serving state at old blocks,
such as `https://sepolia.gateway.tenderly.co`): the fakenet locates the block
that consumed a replaced nonce by bisecting the account nonce over chain
history, and a pruned RPC fails that read, so the admin-replace-nonce spec
never sees its unviable attestation. The fakenet responder's compose service
sits behind the `fakenet` profile, so a plain `docker compose up -d` does not
start it: the test setup starts it itself mid-run once the hand-off values are
in `.env`. Beyond `SEPOLIA_FORK_RPC_URL` the setup pipeline fills `.env`
itself, recording everything it deploys so that later runs reuse the same
contracts.

```sh
corepack enable
yarn install
cp .env.example .env                # then set SEPOLIA_FORK_RPC_URL to an archive Sepolia RPC
compact update 0.36.0               # Exact version required.
yarn compile:erc20-vault            # no zk keys: the first e2e run generates them itself (~10 min)
docker compose up -d                # node, indexer, proof server, anvil forking
                                    # Sepolia (NOT the fakenet responder: it is
                                    # behind the `fakenet` profile, the test setup
                                    # starts it mid-run)
yarn test:erc20-vault:e2e           # the full e2e suite, serially, bail on first failure
```

To bring the same stack up WITHOUT running the suite (a local development
environment for a client, or for hand-driving the flows), run the setup
pipeline on its own after `docker compose up -d`:

```sh
yarn setup-local:erc20-vault        # deploy signet + vault, initialise, allow EVM_ALLOWED_TOKENS + TRON_ALLOWED_TOKENS, pair the Tron lend tokens, persist to .env
```

It runs the suite's own setup steps in-process, then the deploy package's
`initialise`, then allows every ERC20 `EVM_ALLOWED_TOKENS` lists (each with
the fees `VAULT_TOKEN_FEES` or the flat `VAULT_FEE_*` variables set, see
[Deploying](#deploying)), and appends
every value it generated to `.env` under the names the suite reads: the role
wallet seeds, `MPC_ROOT_KEY`, `MPC_SECP256K1_PUBKEY`, both contract addresses,
`MPC_RESPONSE_KEY`, the derived EVM addresses, `EVM_CHAIN_ID`,
`ERC20_ADDRESS`, `EVM_ALLOWED_TOKENS`, `VAULT_DEPLOYER_SECRET_KEY` and
`MAINTENANCE_SIGNING_KEY`. Append-only: a value already in `.env` is left
alone, and one that differs from the run's is an error. A following
`yarn test:erc20-vault:e2e` reuses the stack with every setup step skipping.

Offline checks that need no stack and no proving keys beyond `yarn compile`:

```sh
yarn compile:erc20-vault            # generate src/managed (skip-zk)
yarn build                          # typecheck everything
yarn test:erc20-vault               # contract, deploy and integration-tests unit tests (e2e files skip offline)
```

Beware: rerunning plain `yarn compile` (or `yarn compile:erc20-vault`) after
a deploy regenerates `src/managed` WITHOUT proving keys, deleting the zk keys
directory the e2e suite proves with, so `yarn compile:erc20-vault:zk` is
required again before the next e2e run.

**TIP:** If you are using Claude Code you can ask it to run these tests for
you using this [skill](../../.claude/skills/e2e/SKILL.md). It knows the whole
operational runbook (rerun vs redeploy modes, the fakenet responder hand-off,
failure recovery) and will drive it for you.

### The wallet sync cache

A wallet opened fresh scans the whole chain, which takes several minutes per
wallet on a deployed network. Every wallet the e2e suite and the deploy
scripts open (the root and role wallets of the setup, each spec's session
wallets, the deployer of every deploy script) keeps a cache file of its synced
state, restores from it on the next run, and only catches up from where it
left off. A restored wallet on preprod is synced in seconds.

- **Location.** The cache files live in the repository root, one per wallet,
  named `.wallet-cache-<networkId>-<label>-<fingerprint>.json`. The label is
  the wallet's role (`root`, `deployer`, `user`, `bearer`, `mpc responder`,
  `stranger`, `false claimer`, `recipient`) and the fingerprint comes from the
  wallet's unshielded address, so two seeds used under one label keep separate
  files. `.wallet-cache-*` is gitignored.
- **Setting a path.** A wallet's cache path can be set with an environment
  variable named after its label: upper case, every run of other characters
  as `_`, then `_WALLET_CACHE_PATH` (`DEPLOYER_WALLET_CACHE_PATH`,
  `USER_WALLET_CACHE_PATH`, `MPC_RESPONDER_WALLET_CACHE_PATH`). A relative
  path resolves against the repository root.
- **Integrity.** Every file carries a SHA-256 digest over all of its other
  fields, every wallet snapshot included, and is refused when the digest is
  missing or does not match, so a truncated, partly written or hand-edited
  file is never trusted. A missing, empty or unknown field is refused too.
- **Validation.** Beyond its digest, a cache is used only when it was written
  for the same network (by the file and by each wallet snapshot), the same
  seed (its addresses, the public keys inside every wallet snapshot and the
  owner of every unshielded UTXO) and the same DUST history setting, when its
  unshielded UTXOs agree with its transaction history, when it sits on the
  same chain (the indexer still reports its genesis block and the last block
  it recorded, which a wiped local stack or a reset network does not, and no
  wallet's sync cursor is past the chain's newest transaction or ledger
  event), and when the wallet SDK can restore every part of it.
- **A refusal.** An invalid cache at the default location is deleted and the
  wallet syncs from scratch, logging the reason on one line. An invalid cache
  at a path set through the variable stops the run with an error naming the
  variable, the path and the reason, and keeps the file: delete it or unset
  the variable. An indexer that cannot be reached is an error, never a reason
  to delete a cache.
- **Writing.** A running wallet rewrites its cache every ten seconds when its
  state changed, once when its first sync completes and when it stops, each
  time through a temporary file renamed into place, so an interrupted run
  resumes from at most ten seconds back.
- **Contents.** The file holds no seed and no secret key, only the wallet
  SDK's serialised state and the wallet's public addresses. It does reveal the
  wallet's balances and transaction history, so it is written readable by its
  owner only and is never committed. Delete the files to force every wallet to
  sync from scratch.

### Running the Tron specs

The `tron-*` specs run against the `tron` compose service, a TRE dev chain on
`http://127.0.0.1:9090`, and skip unless `TRON_RPC_URL` is set. The service
sits behind the `tron` profile: start it with
`docker compose --profile tron up -d`. The fakenet
image the compose file pins signs and attests Tron requests. Set the Tron node
in `.env`:

```sh
TRON_RPC_URL=http://127.0.0.1:9090
```

Then run the suite as usual. The setup deploys two test TRC-20s on TRE: a
normal one, and a USDT-like one that returns false on a successful transfer.
It sets the USDT-like one as `TRON_USDT_ADDRESS`, and deploys
[`TestErc4626`](integration-tests/contracts/TestErc4626.sol) over it as
`TRON_LEND_SHARE_TOKEN`: an OpenZeppelin 5 ERC-4626 with a decimals offset of
12, so 18-decimal shares over a 6-decimal asset, as jUSDTv2 over Tron USDT. It
defaults `TRON_TOKEN_FACTORS` to factor 10^12 for the share token,
`TRON_LEND_UNDERLYING` to the USDT-like token and `TRON_LEND_MIN_SUPPLY` to one
token, names all three tokens in `TRON_ALLOWED_TOKENS`, derives the vault's and the user's
Tron accounts, funds the user's with TRX and both TRC-20s and the vault's with
TRX from TRE's first prefunded account (private key `0x00…01`, or
`TRON_FUNDER_PRIVATE_KEY`).
`initialise` seals the Tron start height from `TRON_RPC_URL`, and
`tron-deposit-e2e` checks it is above zero, so initialise the vault with
`TRON_RPC_URL` set (`happy-day-e2e` or `yarn setup-local:erc20-vault` does).
After that one Tron spec runs on its own:

```sh
yarn test:erc20-vault:e2e tests/tron-deposit-e2e.test.ts
yarn test:erc20-vault:e2e tests/tron-withdraw-e2e.test.ts
yarn test:erc20-vault:e2e tests/tron-lend-e2e.test.ts
```

### Running against the real Sepolia network

By default the EVM leg runs on the local anvil chain from `docker-compose.yaml`,
which forks Sepolia. To point the suite at the real Sepolia network, only the
EVM side changes: the Midnight stack and the fakenet MPC responder stay local.
Minimal changes, all in `.env`:

```sh
# Both must point at the SAME chain: the tests' endpoint and the responder's
# container-side twin (an Infura/Alchemy/etc. Sepolia RPC URL works for both):
EVM_RPC_URL=https://sepolia.infura.io/v3/<your-key>
FAKENET_EVM_RPC_URL=https://sepolia.infura.io/v3/<your-key>

# Optional: the token the deposit flow moves. Defaults to real Sepolia USDC
# (0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238).
#ERC20_ADDRESS=0x...
```

Then recreate the responder so it re-reads `.env`
(`docker compose --profile fakenet up -d --force-recreate fakenet`) and run the
suite as usual. The chain id (11155111) is resolved from the RPC automatically
and sealed into the vault contract at initialise.

What does NOT happen automatically on a real chain, by design:

- **No auto-funding.** The flows spend from two EVM accounts *derived from the
  vault contract's address*, so you only learn them mid-run, when setup prints
  `EVM_VAULT_ADDRESS` / `EVM_USER_ADDRESS` with funding hints (the user account needs >= 0.01 ETH for gas and >= 0.1 USDC, and the
  vault account needs ETH for the gas of every transaction it signs). Fund them when printed, either
  across two runs (first run derives + prints, second run tests), or in one
  attended run with `STEP_THROUGH` (below).
- **The token is real Sepolia USDC by default.** Set `ERC20_ADDRESS` only to
  move a different ERC20 that has code on Sepolia. Nothing is dealt on a real
  chain, so you fund the user account with the token yourself.
- A redeploy of the vault contract derives **new** accounts, and any you already
  funded do not move with it.

### Running against the real MPC on a deployed network

Point the Midnight side at a deployed network the SDK publishes values for
(Preview) and drop the fakenet: the real Signature Network MPC
listens to the signet signer the SDK publishes for that network, and signs
and attests the requests it admits from any vault sealed to it. The minimal
`.env`, with Preview as the example network, is:

```sh
NETWORK_ID=preview         # any deployed network the SDK publishes values for
ROOT_SEED=                 # funded via the network's faucet (the first run prints the address and URL)
MAINTENANCE_SIGNING_KEY=   # 32 bytes of hex, required on any deployed network
EVM_RPC_URL=               # a REAL Sepolia RPC; must serve debug_traceTransaction unless mpc-cache below
# Optional: read every attestation's output bytes from the MPC's output cache
# (the one the SDK publishes for the network) instead of recomputing them
# from the trace.
#RESPOND_OUTPUT_SOURCE=mpc-cache
```

What differs from the local loop:

- **No signet deploy.** The setup takes the signet signer address the SDK
  publishes for the network (a set `MIDNIGHT_SIGNER_CONTRACT_ADDRESS` must
  agree with it), and the responder address it publishes beside it.
- **No `MPC_ROOT_KEY`.** The MPC root public key the SDK publishes for the
  network names the real MPC, every derived account starts from it, and the
  fakenet hand-off steps skip on their own. A set `MPC_SECP256K1_PUBKEY` must
  agree with it, in any spelling (NEAR `secp256k1:<base58>` or SEC1 hex): the
  run canonicalises it to `0x04…` uncompressed SEC1 hex. A held root key on a
  deployed network means the opposite: a fakenet you run against that network.
- **The real Sepolia network, not a fork.** The MPC reaches Sepolia through its
  own RPC, so a local anvil is invisible to it. With no anvil there is no
  dealing either: the setup prints the derived accounts and what to fund by
  hand, and `STEP_THROUGH=1` (below) lets one attended run fund them and
  continue.
- **A tracing RPC, unless you read the output cache.** Under the default
  `evm-node` source, `EVM_RPC_URL` must serve `debug_traceTransaction` on
  every network (the attestation polls recover
  each execution output by tracing the mined transaction, the method the MPC
  itself observes with), and under `evm-node` the setup refuses an endpoint
  without it before anything is deployed. The local anvil serves it, and
  hosted Sepolia endpoints often gate it behind a paid tier.
- **Optionally, the MPC's output cache.** An MPC configured with output
  storage uploads the exact bytes it attests for each request to a public
  bucket before it posts the attestation. `RESPOND_OUTPUT_SOURCE=mpc-cache`
  makes every attestation poll download those bytes from the cache the SDK
  publishes for the network (`getMpcOutputCacheUrl`), or from
  `MPC_OUTPUT_CACHE_URL` when set (the cache's URL down to the MPC's object
  prefix, the poll appending `/<network>/<signet address>/<request id>.bin`),
  instead of recomputing them from the trace. The same check (the bytes
  against the attested width and hash, the signature against the vault's
  response key) selects them, and the setup accepts a non-tracing
  `EVM_RPC_URL`.
- **Five specs sign as the vault and are fakenet-only:**
  `deposit-withdrawal-failure-refund`, `deposit-claimant-not-caller`,
  `false-claimer`, `supply-refund-e2e` and `redeem-refund-e2e` drain the
  vault's EVM account with a vault key re-derived from `MPC_ROOT_KEY`
  ([`integration-tests/src/fakenet-vault-account.ts`](integration-tests/src/fakenet-vault-account.ts)),
  which only a fakenet run holds.

Bring up only the `proof-server` service of the compose file (the node, indexer
and anvil are not used), then start with one deposit round trip rather than
the whole spec:

```sh
STEP_THROUGH=1 yarn test:erc20-vault:e2e tests/happy-day-e2e.test.ts -t "initialise|[dD]eposit|sweep"
```

The `-t` filter keeps the happy-day spec's initialise and deposit tests
(deposit, sweep signature, broadcast, attestation, `completeDeposit`) and skips
its withdraw tests. Drop it for the full spec. Setup first synchronises the role wallets.
Wallets with NIGHT or spendable DUST skip the root transfer. Each actual transaction
checks its estimated DUST fee, including balancing, before submission. Existing NIGHT
can generate the missing DUST after registration.

Only empty wallets require root funding. An unfunded root stops the run only when a
transfer is required and prints its NIGHT address and faucet URL. Transfers divide
root's NIGHT by weight across empty roles: three shares for the deployer and one
for each other role. Root retains one share. `FUND_CHILD_NIGHT` can specify each
transfer in NIGHT base units. Setup generates the zk keys, deploys the vault
and carries on into the spec, where the first signature poll is the first
exchange with the real MPC. The vault's address is appended to `.env` the
moment its base deploy is submitted, so a run that dies during the circuit
installs resumes them on the next run.

### Watching a run step by step: `STEP_THROUGH=1`

```sh
STEP_THROUGH=1 yarn test:erc20-vault:e2e tests/happy-day-e2e.test.ts
```

pauses before every setup step and every test (after the first) until you press
Enter, and each pause names the step about to run. Recommended for seeing
exactly how the sign-bidirectional flow unfolds, and **specifically recommended
on Sepolia with Infura**: you can fund the derived accounts the moment they are
printed (completing everything in one run), watch each transaction confirm on
Etherscan before releasing the next leg, and avoid bursts against Infura rate
limits. Attended runs only: it waits on stdin forever, so never set it in CI or
an unattended/backgrounded run.

## Deploying

The contract has 51 circuits and their verifier keys do not fit in one block, so
a deploy is two phases:

1. The base transaction registers the whole ledger state and ONE small circuit.
2. Every remaining circuit is added afterwards, one maintenance update each.

The order matters and is not symmetric. Ledger state cannot be added after
deploy, so the base transaction must carry the final ledger declarations even
for circuits it does not register yet. Circuits can be added at any time.

[`deploy/src/deploy-vault.ts`](deploy/src/deploy-vault.ts) performs both phases
and is the only implementation. It is a typed function taking an environment
map. `yarn deploy:erc20-vault`, `yarn deploy-initialise:erc20-vault` and the
e2e setup pipeline all run it in-process, and `yarn resume-deploy:erc20-vault`
runs its companion `resumeVaultDeploy`, so the multistage deploy a remote
network needs is exercised on every local e2e run.

```sh
# local, against the docker stack
yarn deploy:erc20-vault

# a remote network (Preview): deploy, run the deployer-gated initialise,
# then allow the ERC20s EVM_ALLOWED_TOKENS lists and the TRC-20s
# TRON_ALLOWED_TOKENS lists, and record the Tron lend pair the TRON_LEND_*
# variables name, if any. Set TRON_USDT_ADDRESS to the network's Tron USDT
# first (preprod and mainnet default to theirs): initialise seals it once.
yarn deploy-initialise:erc20-vault

# initialise a vault that already exists (recovers a run whose deploy landed
# but whose initialise did not: initialise is one-shot and idempotent)
yarn initialise:erc20-vault

# list every TRC-20 TRON_ALLOWED_TOKENS lists (base58 or 20-byte hex) for
# Tron deposits, withdrawals and lending, each with the fees VAULT_TOKEN_FEES or
# the flat VAULT_FEE_* variables give it, in the token's coin units, and the
# factor TRON_TOKEN_FACTORS gives it (1 when unnamed). A listing and its factor
# are permanent: a run naming another factor for a listed token fails
yarn add-allowed-tron-tokens:erc20-vault

# pair the listed TRON_LEND_UNDERLYING with its listed ERC-4626
# TRON_LEND_SHARE_TOKEN, with TRON_LEND_MIN_SUPPLY (underlying coin units) as
# the smallest supply. TRON_TOKEN_FACTORS must name the share token at its
# listed factor. One-shot: a vault already holding the pair is left alone
yarn set-tron-lend-pair:erc20-vault

# allow every ERC20 EVM_ALLOWED_TOKENS lists that the vault does not allow
# yet: deposits and swaps accept only allowed ERC20s, so run this whenever
# the list grows. The vault never removes a token.
yarn add-allowed-tokens:erc20-vault

# reprice each allowed ERC20 VAULT_TOKEN_FEES names to the fees it gives, in
# that token's base units, skipping tokens already at them: the call a
# scheduled job makes after recomputing each token's fees from current gas and
# token prices (see design proposal 001's residual risk)
yarn set-token-fees:erc20-vault

# reprice each listed TRC-20 TRON_ALLOWED_TOKENS lists that VAULT_TOKEN_FEES
# prices, in that token's coin units, keeping its factor
yarn set-tron-token-fees:erc20-vault

# reset the gas settings of the transactions the vault's own accounts sign:
# each of VAULT_MAX_FEE_PER_GAS, VAULT_MAX_PRIORITY_FEE_PER_GAS (wei),
# VAULT_GAS_LIMIT_WITHDRAW / _APPROVE / _SWAP / _SUPPLY / _REDEEM and
# VAULT_TRON_FEE_LIMIT_WITHDRAW / _APPROVE / _SWAP / _SUPPLY / _REDEEM (sun) replaces
# one setting, an unset one keeps the vault's current value, and a vault
# already at those settings is left alone. Requests in flight keep the gas
# they started with.
yarn set-gas-params:erc20-vault

# install the circuits a split deploy left missing (recovers a run that died
# after its base deploy landed, named by MIDNIGHT_VAULT_CONTRACT_ADDRESS, and
# is a no-op on a vault with every circuit). It does not initialise: run
# `yarn initialise:erc20-vault` after it. The e2e setup runs this itself
# whenever the address is set.
yarn resume-deploy:erc20-vault
```

All ten read the repo-root `.env` overlaid with the real environment, the same
way the e2e setup does, so one set of variables drives every path. They refuse to
run when that `.env` names a different `NETWORK_ID` than the run targets and
still supplies a network-scoped value (a signet address, an MPC key): those are
sealed into the contract permanently, and a local-chain value on a remote network
produces a vault that can never work.

On a deployed network a deploy needs four variables, plus
`VAULT_DEPLOYER_SECRET_KEY` (32 bytes of hex, kept) when `DEPLOYER_SEED` is
not itself 32 bytes of hex:

```sh
NETWORK_ID=preview         # any deployed network the SDK publishes values for
DEPLOYER_SEED=             # pays the fees, funded via the network's faucet
MAINTENANCE_SIGNING_KEY=   # 32 bytes of hex, kept (see below)
EVM_RPC_URL=               # the EVM chain the vault operates on
```

Everything else is derived: the signet signer and the MPC root public key
are the ones `@sig-net/midnight` publishes for the network, and the chain id is
read from `EVM_RPC_URL`. The fees come from two variables. `VAULT_TOKEN_FEES`
is a JSON object mapping an ERC20 address to its `withdraw`, `swap`, `supply`
and `redeem` fees, each an integer in THAT token's base units (a 6-decimal
USDC and an 8-decimal WBTC need different figures for the same value), and
prices the stata pair at `initialise`, any ERC20 `EVM_ALLOWED_TOKENS` lists,
and whatever `yarn set-token-fees:erc20-vault` reprices. Every token the map leaves out takes the flat `VAULT_FEE_WITHDRAW`,
`VAULT_FEE_SWAP`, `VAULT_FEE_SUPPLY` and `VAULT_FEE_REDEEM` values, which a
deployed network requires whenever a token needs them (the local stack alone
defaults each to 1000). `VAULT_FEE_RECIPIENT_COIN_PUBLIC_KEY` with
`VAULT_FEE_RECIPIENT_ENCRYPTION_PUBLIC_KEY` name the wallet the fee coins are
minted to, the deployer wallet's own shielded keys when unset. Reprice a token
afterwards through the map and `yarn set-token-fees:erc20-vault`, and move the
recipient with the deployer's `setFeeRecipient` circuit. `MIDNIGHT_SIGNER_CONTRACT_ADDRESS`,
`MPC_SECP256K1_PUBKEY` and `EVM_CHAIN_ID` remain as overrides, and a set value
must agree with the published one or with what the chain reports. The local
stack publishes nothing, so there the e2e setup deploys a signet signer and a
responder and mints a fakenet key, and hands them over through those same
variables and `MIDNIGHT_RESPONDER_CONTRACT_ADDRESS`.

`BASE_DEPLOY_CIRCUITS` names the circuit that goes in the base transaction.
`buildDeployTransactionDeferring` returns the contract address plus the deferred
list, and each deferred circuit is then added at the next maintenance-authority
counter, waiting for the counter to advance between updates.

### MAINTENANCE_SIGNING_KEY

The base deploy retains a maintenance authority, and this variable is its
signing key. Every circuit added after the base transaction is signed by it.

Set it to a 32-byte hex key you keep: it is the only way to add or replace a
circuit later, so a deploy to any network other than the local standalone chain
REQUIRES it and fails fast when it is unset. On the local chain, which is
throwaway, an unset key makes the deploy generate an ephemeral one and print it,
so a `yarn resume-deploy:erc20-vault` after a failed maintenance add can export
it. The e2e setup and `yarn setup-local:erc20-vault` generate it before the
deploy and print it. Only `setup-local` writes it to `.env`, and only when its
whole run succeeds. If a run dies during the circuit installs, export the
printed key as `MAINTENANCE_SIGNING_KEY` before the next run, or the resume
refuses to start.

### Deploying from CI

The manually dispatched
[`erc20-vault-deploy` workflow](../../.github/workflows/erc20-vault-deploy.yml)
runs that same `yarn deploy-initialise:erc20-vault` against a chosen network at
a chosen `erc20-vault-v*` release tag. Each network is a GitHub environment of
the same name carrying the per-network secrets and variables (the workflow's
header comment lists them), and a run whose deploy installed every circuit
opens a PR recording the new address in the contract package's per-network
table, served to consumers by `getVaultContractAddress` (when the initialise
failed after that point, the PR says to run it by hand before merging).

## The e2e suite

Twenty-three e2e specs run serially in a pinned order (`FILE_ORDER` in
[`integration-tests/vitest.config.ts`](integration-tests/vitest.config.ts)).
The nine `tron-*` specs run only when `TRON_RPC_URL` is set, and skip otherwise.
`happy-day-e2e` runs first because it initialises the vault, and allows the
ERC20s, that the later flows build on, and `approve-e2e` runs before the swap and lending specs
because it grants the allowances they draw on.
Each spec is rerun-tolerant against kept contract addresses and prints resume
ids in banners as it goes, for recovering a run that died mid-flow.

| Spec | Tests | What it proves | Resume var(s) |
|---|---|---|---|
| `happy-day-e2e` | 15 | Initialise and allow the suites' ERC20s, then a full deposit round trip and a full withdraw round trip, every leg asserted (incl. the MPC-convention reads a responder does) | `DEPOSIT_REQUEST_ID` / `WITHDRAW_REQUEST_ID` |
| `allowed-tokens-e2e` | 7 | Deposits and swaps refuse an ERC20 the vault does not allow, only the deployer can allow one, once allowed the ledger holds it, and only the deployer reprices the fees of tokens it allows | none |
| `deposit-withdrawal-failure-refund` | 9 | A withdrawal whose EVM transfer reverts is attested failed, and `completeWithdraw` re-mints the burned vault tokens | `FAILURE_REFUND_DEPOSIT_REQUEST_ID` / `FAILURE_REFUND_WITHDRAW_REQUEST_ID` |
| `deposit-claimant-not-caller` | 6 | `completeDeposit` can direct the mint to a different wallet's coin public key, discovered from chain data alone | `DEPOSIT_CLAIMANT_NOT_CALLER_DEPOSIT_REQUEST_ID` |
| `false-claimer` | 6 | A deposit recorded for identity A is NOT claimable by identity B, even with the valid MPC attestation | `FALSE_CLAIMER_DEPOSIT_REQUEST_ID` |
| `bearer-transfer` | 10 | Shielded vault tokens are bearer assets: a second wallet that receives them in a plain transfer withdraws them | `BEARER_TRANSFER_DEPOSIT_REQUEST_ID` / `BEARER_TRANSFER_WITHDRAW_REQUEST_ID` |
| `approve-e2e` | 14 | The deployer's router and stata approvals run end to end, and the vault's account then grants each spender `unlimitedAllowance()` | `APPROVE_ROUTER_REQUEST_ID` / `APPROVE_STATA_REQUEST_ID` |
| `swap-e2e` | 8 | A swap mints the exact `amountOut` bought plus the unspent input as change | `SWAP_E2E_DEPOSIT_REQUEST_ID` / `SWAP_E2E_SWAP_REQUEST_ID` |
| `supply-redeem-e2e` | 13 | A supply mints the attested shares, and redeeming them mints the attested underlying | `SUPPLY_DEPOSIT_REQUEST_ID` / `SUPPLY_REQUEST_ID` / `REDEEM_REQUEST_ID` |
| `supply-refund-e2e` | 9 | A supply whose wrapper deposit reverts re-mints the burned underlying | `SUPPLY_REFUND_DEPOSIT_REQUEST_ID` / `SUPPLY_REFUND_SUPPLY_REQUEST_ID` |
| `swap-refund-e2e` | 8 | A swap that reverts on its input cap re-mints the burned `amountInMaximum` | `SWAP_REFUND_DEPOSIT_REQUEST_ID` / `SWAP_REFUND_SWAP_REQUEST_ID` |
| `redeem-refund-e2e` | 10 | A redeem whose wrapper redeem reverts re-mints the burned shares | `REDEEM_REFUND_DEPOSIT_REQUEST_ID` / `REDEEM_REFUND_SUPPLY_REQUEST_ID` / `REDEEM_REFUND_REDEEM_REQUEST_ID` |
| `admin-replace-nonce-e2e` | 12 | The deployer replaces an unbroadcast withdrawal's nonce with a self-transfer, and the withdrawal, attested unviable, re-mints its burned vault tokens | `REPLACE_NONCE_DEPOSIT_REQUEST_ID` / `REPLACE_NONCE_WITHDRAW_REQUEST_ID` / `REPLACE_NONCE_REPLACEMENT_REQUEST_ID` |
| `tron-allowed-tokens-e2e` | 3 | Tron deposits refuse a TRC-20 the vault does not allow, only the deployer can allow one, and once allowed the ledger holds it in the Tron map only | none |
| `tron-deposit-e2e` | 7 | A full Tron deposit round trip: the MPC signs the Tron transaction with the user's derived key, the transfer executes on Tron, the MPC attests it returned true, and `completeTronDeposit` mints the Tron vault token | `TRON_DEPOSIT_REQUEST_ID` |
| `tron-deposit-usdt-e2e` | 2 | A deposit of the token sealed as `tronUsdtAddress`, whose transfer returns false on success, is attested and still mints | `TRON_USDT_DEPOSIT_REQUEST_ID` |
| `tron-deposit-failure-e2e` | 1 | A Tron transfer that reverts is attested failed and closes the request with no mint | `TRON_FAILURE_DEPOSIT_REQUEST_ID` |
| `tron-deposit-expiry-e2e` | 1 | A signed Tron deposit left unbroadcast past its expiration is attested unviable and closes with no mint | `TRON_EXPIRY_DEPOSIT_REQUEST_ID` |
| `tron-deposit-claimant-not-caller` | 1 | `completeTronDeposit` can direct the mint to a different wallet's coin public key | `TRON_CLAIMANT_NOT_CALLER_DEPOSIT_REQUEST_ID` |
| `tron-false-claimer` | 3 | A Tron deposit recorded for identity A is NOT claimable by identity B, and the rightful identity then claims it | `TRON_FALSE_CLAIMER_DEPOSIT_REQUEST_ID` |
| `tron-withdraw-e2e` | 4 | A full Tron withdraw round trip pays the recipient on Tron and keeps the burn, and a signed withdrawal left unbroadcast past its expiration is attested unviable and `completeTronWithdraw` re-mints the amount, fee kept (it waits out a 10 minute window) | none |
| `tron-swap-e2e` | 10 | The vault's Tron account approves the SunSwap V3 router and swaps on it: a Tron deposit funds the swap, the MPC signs both vault transactions, the swap executes on a real SunSwap pool, and `completeTronSwap` mints the exact `amountOut` bought plus the unspent input as change. A second swap buys the USDT-like token | `TRON_SWAP_E2E_DEPOSIT_REQUEST_ID` / `TRON_SWAP_E2E_APPROVE_REQUEST_ID` / `TRON_SWAP_E2E_SWAP_REQUEST_ID` |
| `tron-lend-e2e` | 7 | The deployer lists the test ERC-4626 with factor 10^12, pairs it with the USDT-like TRC-20 and approves it; a supply mints the attested shares (above `2^64` share base units) floored to coin units, a withdrawal of share coins moves `units·10^12` shares on Tron, a redeem after donated yield mints more than the redeemed shares' principal, and a signed supply left unbroadcast past its expiration is attested unviable and `completeTronSupply` re-mints the amount, fee kept (it waits out a 10 minute window) | none |
| `concurrent-flush-e2e` | 10 | Two wallets race to flush the same items: the user's transactions never fail, the losing flush is retried, and a lone canary deposit afterwards shows the stack is healthy. Runs last, as its concurrent load is the most likely to strain the local stack | `CONCURRENT_FLUSH_DEPOSIT_REQUEST_ID` / `CONCURRENT_FLUSH_CANARY_REQUEST_ID` |

176 tests total across these specs (137 in the fourteen EVM specs, 39 in the
ten Tron specs). The nine offline specs (62 tests, no stack needed) are not
pinned and run after them, so a full run reports 238. The
suite runs against a Sepolia fork, and the setup pipeline
verifies that the Uniswap router and the stataUSDC wrapper are deployed on it
before any spec runs, so a fork missing either fails the run at setup with an
error naming the missing contract. A fresh deployment adds the setup
pipeline's deploys (a few minutes) to a rerun against kept contract addresses
(a populated `.env`), and a cold clone adds the ~10 minute zk key generation.
The heaviest proofs peak above 12 GiB in the proof server, so give the docker
VM 16 GB.

### Test run recovery

The proof server being OOM-killed mid-run is routine on a 16 GB Docker VM and
not a defect. Docker restarts it by itself (`restart: 'unless-stopped'`), the
client retries a refused proof connection twice (after 5 s, then 10 s), and
every flow file restarts the proof server before it starts when it does not
answer, and again after it ends, so a kill usually costs only seconds. When
the retries run out, a spec fails with `connect ECONNREFUSED 127.0.0.1:6300`
(confirm the kill with
`docker inspect midnight-proof-server --format '{{.State.OOMKilled}}'`).
You do not need to start over. Every on-chain step that already completed
stays completed, and each spec prints its request ids in banners as it goes.

To recover:

1. `docker restart midnight-proof-server`, if Docker has not already
   brought it back
2. Rerun the same spec file, passing the request id it printed via the spec's
   resume env var (see the table above) so that it resumes the pending
   request, not a fresh deposit:

   ```sh
   DEPOSIT_REQUEST_ID=<id from the banner> \
     yarn test:erc20-vault:e2e tests/happy-day-e2e.test.ts
   ```

The flows are rerun-tolerant: already-mined EVM broadcasts skip through
idempotently and already-claimed or settled requests are skipped cleanly. If
the spec died on the proving call itself and printed no request-id banner
then there is nothing to resume. Rerun the spec plain and it spends a fresh
deposit. On the rerun the interrupted proof is the first one served by a
fresh proof server, so the rest of the file fits in the remaining headroom.

One corner case: if the proof server died while the fakenet responder was
posting a response, that request strands unresponded (its signature or
attestation poll then times out even though the responder logged the request).
Recover with
`docker compose --profile fakenet restart fakenet` (its startup backfill
re-posts the missing responses), then rerun with the resume var as above.

**TIP:** If you are using Claude Code you can ask it to run the suite for you
using this [skill](../../.claude/skills/e2e/SKILL.md). It will handle the
proof server restarts and resume vars between failures for you.

# Vault Operator Guidelines

The operator is the vault's deployer. [The vault's circuits](#the-vaults-circuits)
lists every deployer-only circuit. This section covers the Tron start height
`initialise` seals and the two duties that need ongoing care: fee setting and
token whitelisting. The operator's choices decide
three things:

- that an attacker cannot drain the vault's EVM account by making it pay more
  gas than the fees collect
- that each vault coin stays backed by one base unit of its ERC20 on the vault's
  EVM account
- that a deposit or a settlement does not leave funds locked

The vault is a reference implementation. The limitations below apply to its
code as written. A vault built from it can support more tokens if it changes
that code.

## Seeding the Tron Start Height

`initialise` takes `tronHeight` from the operator and does not check it (see
[setup step 4](#setup-step-4-pin-the-derived-addresses-and-the-response-key)).
It must not be above the latest block of the Tron network the MPC watches. A
Tron answer at or below the height a request recorded at its flush settles as
unviable, whatever the MPC signed: a withdrawal, supply or redeem is refunded
and a deposit does not mint. While the start
height is above the chain's height, every answer is at or below it, so a
withdrawal that paid out on Tron is refunded as well, and a deposit does not
mint.

The deploy tooling reads the height from `TRON_RPC_URL`. Point it at the Tron
network the MPC watches, or set `TRON_START_HEIGHT` to a height on that
network.

## Fee Setting

The vault's EVM account signs each withdraw, swap, supply and redeem
transaction and pays its gas in ETH. `setGasParams` sets the EIP-1559 fields
of those transactions: `maxFeePerGas`, `maxPriorityFeePerGas`, and a gas limit
for each action. One transaction costs the vault at most its gas limit times
`maxFeePerGas`.

The operator must keep enough ETH in the vault's EVM account to pay this gas.
The fees do not refill it: they go to the fee recipient, a wallet that the
operator sets with `setFeeRecipient`.

The user pays for this with a fee in the token itself. `setTokenFees` sets a
flat fee for each action, in the token's base units, and the vault mints it to
the fee recipient as a vault coin. A request keeps the fee and the gas settings
it was started with.

Each fee must stay above the action's worst-case gas cost, converted to the
token. The fee is fixed, but the gas price, the ETH price and the token price
change. So compute each fee again on a schedule, and after each `setGasParams`
change:

```sh
# reprice the fees VAULT_TOKEN_FEES names
yarn set-token-fees:erc20-vault
```

Tron works the same way with TRX. The vault's Tron account pays each
withdraw, approve, supply and redeem up to the action's fee limit (see
[Tron withdrawals](#tron-withdrawals)), so keep enough TRX, or staked energy,
in it. A TRC-20's fees are in its coin units, not its base units: for jUSDTv2
(factor 10^12) a fee of 1 is 10^12 share base units, about 10^-6 USDT.
`yarn set-tron-token-fees:erc20-vault` reprices the TRC-20s
`TRON_ALLOWED_TOKENS` lists that `VAULT_TOKEN_FEES` prices, and keeps each
one's factor.

[Residual Risk](docs/design-proposals/001-take-fees-on-vault-operations/README.md#residual-risk)
in design proposal 001 explains how a fee drifts below the cost.

## Whitelisting

Every user action works only with allowed tokens: deposit and swap check the
token directly, and withdraw, swap, supply and redeem look up its fees, which
fails for a token that is not allowed. So the operator must allow each token
that users can use in the vault:

```sh
# allow every ERC20 EVM_ALLOWED_TOKENS lists that the vault does not allow yet
yarn add-allowed-tokens:erc20-vault
```

**WARNING:** Make sure that a token obeys every limitation below before you
allow it. No circuit removes a token, so an allowed token stays allowed for
the life of the vault.

### Limitations

Consider these warnings when whitelisting assets.

#### Do not allow fee-on-transfer ERC20s

A fee-on-transfer token keeps part of each transfer, so the receiver gets less
than the amount sent. The vault mints the amount that the request names. It
does not check the amount that its EVM account receives.

For example, a token keeps 5% of each transfer. A user deposits 10,000 tokens,
the vault's EVM account receives 9,500, and the vault mints 10,000 vault coins.
The vault now holds less than the vault coins it issued, so the last users to
withdraw cannot get all their tokens back.

To support such a token, a vault can store the token's transfer fee in its
`allowedTokens` entry, next to its fees, and mint the amount requested minus
that fee. If the token changes its fee, the operator must update the entry
before the next deposit.

#### Allow only ERC20s that return a bool

The vault calls `transfer` and `approve` on the token. Its requests declare a
`bool` output schema for these calls, and the vault mints or refunds on the
decoded value. Some tokens, such as USDT on Ethereum, declare these functions
with no return value. The return data then does not match the declared schema,
and the MPC attests a request only when the two match (see
[Output Recovery and Serialisation](https://github.com/sig-net/midnight-integration/blob/v0.25.1/README.md#output-recovery-and-serialisation)).
So with this vault as written, allow only tokens whose `transfer` and `approve`
return a `bool`. If the operator allows a token with no return value without
the handling below, its transfers run on Ethereum but never get an attestation.
The vault then cannot mint or refund, and the funds stay locked.

To support a token with no return value, a vault can mark the token in its
`allowedTokens` entry and declare an empty output schema for its requests. The
MPC then attests `executed` with an empty output, or `failed` if the call
reverted, and the vault settles on the attested kind.

#### The same limits apply to TRC-20s

Tron deposits use the same `transfer` call and the same `bool` output schema.
So before you allow a TRC-20 with `yarn add-allowed-tron-tokens:erc20-vault`,
make sure that it takes no fee on transfer and that its `transfer` returns a
`bool`. A fee-on-transfer TRC-20 makes the vault mint more than its Tron
account receives. A TRC-20 with no return value never gets an attestation, so
its deposits stay locked.

USDT on Tron is the one exception that the vault handles: its `transfer`
returns `false` on success. The vault mints a USDT deposit on `false`, but
only for the address that `initialise` sealed as `tronUsdtAddress`. Do not
allow a USDT whose address differs from the sealed one.

A TRC-20's factor is fixed at listing, and `addAllowedTronToken` refuses to
list a token twice: changing the factor would reprice every coin already
minted. So set `TRON_TOKEN_FACTORS` before the first listing: factor 10^s for
a token whose coins should count in units of 10^s base units (10^12 for the
18-decimal jUSDTv2, giving 6-decimal coins), and 1 for every other token.

## Choosing the Supply and Redeem Pair

Supply and redeem use one pair of tokens: the `stataUnderlying` and `stataToken`
that the operator passes to `initialise`. Supply deposits the first into Aave
and gets back the second. Redeem does the opposite. This pair is fixed for the
life of the vault.

Choose a pair whose total supply, in base units, stays below `2^64`. The amount
that a supply or redeem gets back is known only after it runs on Ethereum. If
that amount reaches `2^64`, the request can never settle, and its funds stay
locked. 6-decimal tokens such as USDC are inside the limit, but 18-decimal
tokens such as WETH and DAI are not.

Deposit, withdraw and swap do not have this limit. Their amounts are known at
start, and the vault rejects any amount at or above `2^64` before it sends the
request.

On Tron the pair is the one `setTronLendPair` records, both listed TRC-20s,
and the factors carry the limit: the shares or assets a request gets back
reach the circuit as base units, and only their quotient by the minted token's
factor must stay below `2^64` (see [Supported tokens](#supported-tokens)).

The vault trusts the Tron share token as it trusts the stata pair on
Ethereum: no cap bounds what its Tron account holds in it. For JustLend V2's
USDT vault (`TXejU9jmd1ooQyY3Zmpo15yN7MjSFYUESg`, jUSDTv2), that trust
accepts these facts (on-chain reads, 2026-11-25):

- It is an upgradable proxy whose admin, `TZJVQuU3CJqBScwoxhRtkxQ7JjsNNrpEag`,
  is one key: that key can replace the code that holds the vault's USDT.
- Its source is not verified on Tronscan, for the proxy or the implementation.
- It takes a 10% performance fee on yield.
- It has no Nile deployment, so the preprod network has no such pair.

# Releasing to npm

One package publishes to npm, and it is the whole published surface of the
erc20-vault example:

| Package | Directory | What a consumer gets |
| ------- | --------- | -------------------- |
| `@sig-net/midnight-examples-erc20-vault-contract` | [`contract/`](contract/) | The contract's export surface, its compiled `managed/` assets minus the prover keys (the generated module, the binary zkir, the verifier keys, the integrity manifest, and the signet callee's generated module), the `.compact` source, and the `erc20-vault-zk-assets` bin that regenerates the prover keys (see [Regenerating the zk assets](#regenerating-the-zk-assets)) |

The deploy package and [`packages/lib`](../../packages/lib/) it runs on stay
private: they are consumed only inside this workspace, by the entrypoints and
the integration tests.

## Cutting a release

Tags are per-example, so future examples release independently under their own
prefix. The tag carries the example name, the npm version does not:

| Tag | npm version | npm dist-tag |
| --- | ----------- | ------------ |
| `erc20-vault-v1.2.3` | `1.2.3` | `latest` |
| `erc20-vault-v1.2.3-rc.4` | `1.2.3-rc.4` | `rc` |

1. Set the contract package to the release version. The publish refuses to
   run unless it already reads exactly the tag's version:

   ```sh
   yarn workspace @sig-net/midnight-examples-erc20-vault-contract version 1.2.3
   ```

2. Commit the bump, then tag it and push the tag:

   ```sh
   git tag erc20-vault-v1.2.3 && git push origin erc20-vault-v1.2.3
   ```

3. The tag starts the
   [`erc20-vault-publish`](../../.github/workflows/erc20-vault-publish.yml)
   workflow under the `npm-publish` environment. Give that environment
   required reviewers in the repository settings and nothing reaches npm
   until someone approves the run.

4. The workflow refuses any ref that is not an `erc20-vault-vX.Y.Z` or
   `erc20-vault-vX.Y.Z-rc.N` tag, and a stable tag must point at a commit on
   `main` (prerelease tags may come from any branch). It reinstalls from the
   committed lockfile, compiles the contract **with** zk keys so the shipped
   manifest hashes them, runs format/lint/build/test, checks the tarball
   (no prover key, and the `.compact` source, the bin, the manifest and the
   signet callee's module present), then publishes with npm provenance. A
   version already on npm is skipped, so a re-run resumes rather than errors.

## A note on package size

The package ships the verifier keys of the vault's 51 circuits, which also go
on-chain, and publishes their prover keys nowhere: the package packs to well
under a megabyte, and the workflow logs the packed and unpacked size before it
publishes anything.

Keygen is deterministic under the pinned toolchain: two independent
`compact compile` runs of the same source with the same compiler release
produce byte-identical keys, so the `compiler/contract-manifest.json` the
package ships, which pins every artefact's size and sha256, is enough for a
consumer to regenerate the keys and prove they are the published ones.

Inside this workspace, `buildVaultProviders` reads the vault's keys from the
contract package's own `managed/` output on every network, so a hand-run
deploy, or an e2e rerun against a kept vault address, needs
`yarn compile:erc20-vault:zk` first, and says so if the keys are missing. A
first e2e run generates the keys itself.

## Regenerating the zk assets

An app that proves in the browser serves the artefacts from its own origin:
its `public/` directory in development, a bucket behind its own domain in
production. The package's bin lays that origin out. Install the package and
the [pinned compact toolchain](../../README.md#prerequisites), then run:

```sh
erc20-vault-zk-assets public
```

It compiles the shipped `src/erc20-vault.compact` with the pinned compiler
(about ten minutes), refuses anything that does not match the shipped
manifest, and writes:

```
public/keys/<circuit>.prover, <circuit>.verifier    the vault's 51 circuits
public/zkir/<circuit>.bzkir
public/compiler/contract-manifest.json, contract-info.json
public/signet/{keys,zkir,compiler}/...              the signet callee, copied from @sig-net/midnight-signer
```

A rerun verifies what is there and skips a tree that already matches.
`--force` rebuilds it. A `keys/`, `zkir/` or `compiler/` already under the
output that the tool did not write (no `compiler/contract-manifest.json` beside
it) is refused, and `--force` is also what replaces it. `--signet-only` copies
the callee's tree without the toolchain, `--vault-only` skips the copy. The run
ends by printing each tree's `compiler/contract-manifest.json` sha256.

Point [`@midnight-ntwrk/midnight-js-fetch-zk-config-provider`](https://www.npmjs.com/package/@midnight-ntwrk/midnight-js-fetch-zk-config-provider)
at `5.0.0-beta.6`, the version matching the rest of this stack, at the origin
(`/` for the vault and `/signet` for the callee in the layout above). It reads
the same `keys/<id>.prover`, `keys/<id>.verifier`, `zkir/<id>.bzkir` and
`compiler/contract-manifest.json` paths the Node provider does. Pass the
printed sha256 as `expectedManifestHash` in its integrity options: that pins
the served manifest to a hash the app controls, rather than trusting whatever
manifest the origin hands back alongside the artefacts it certifies.

For production, upload the four directories to the object store the app's
origin points at, and upload again after every release: the manifest hash
changes with the contract.
