# Tron Vault

This example bridges TRC-20 tokens from Tron into shielded tokens on Midnight,
through a Midnight contract (the vault) whose Tron transactions the Signet MPC
network signs and executes. Vault coins go back to Tron as a withdraw, buy
another listed token on SunSwap V3 as a swap, or go into an ERC-4626 share token
on Tron as a lend.

> ## ⚠️ CAUTION ⚠️
>
> This example application is for educational and experimental purposes.
> Expect rapid iteration.
> **Use at your own risk.**

## What it does

### Configuration

The deployer deploys the vault and runs the one-shot `initialise`: the vault's
Tron address, the MPC response key and its key version, the starting Tron
height, the USDT address and the fee recipient's keys. The vault is on MPC
key version 2: `initialise` admits that version alone. It writes default Tron fee limits for the vault's
own transactions, which `setFeeLimits` replaces.
`addAllowedToken` lists each token once, with its factor (base units per coin
unit) and its fees for withdraw, swap, supply and redeem in coin units.
`setTokenFees` reprices a listed token, and `setFeeRecipient` moves the fees to
another recipient. `setSwapRouter` pins, once, the SunSwap V3 router every swap
calls: until it is set, swaps and router approvals are refused.
`startApprove` lets the vault's own Tron account grant one of two pinned
spenders an unlimited allowance over a listed token: the lend share token over
the lend underlying, which a supply needs, or the swap router over any listed
token, which a swap selling it needs. It runs the request cycle below and burns
no coin. Every one of these is deployer-gated.

### The request cycle

Every action runs the same steps, keyed by the request id its start circuit
computes and returns. A Tron transaction has no nonce, so the whole request is
known when it starts.
`start<Action>` builds the transaction the MPC will sign and stores it under its
request id. `flushQueue` moves the request into the queue's output buffer,
recording the last Tron height the vault has seen, and `send<Action>` notifies
the MPC. The client broadcasts the signed transaction on Tron, and
`queueAttestation` records the MPC's signed verdict, which the next flush folds
in. Finally `complete<Action>` settles the request.
An identical request is refused while the first is in flight, and the client
retries with a fresh timestamp.

### Deposit

`startDeposit` builds the transfer the MPC signs from the depositor's own
derived Tron account into the vault's. `completeDeposit` mints the matching
vault coins when the transfer succeeded: Tron executed it and it returned true,
or the token is USDT, whose executed transfer succeeds whatever it returned.

### Withdraw

`startWithdraw` burns a vault coin worth the amount plus the withdraw fee, mints
the fee to the fee recipient, and builds a transfer from the vault's Tron
account to the destination. `completeWithdraw` re-mints the amount to the caller
unless the transfer succeeded, by the same rule as a deposit.

### Swap

`startSwap` burns a coin of the input token worth the maximum input plus the
swap fee, mints the fee to the fee recipient, and builds an exact-output
single-pool swap on the router: it buys exactly the output amount for at most
the maximum input, into the vault's own Tron account. Amounts are in coin units
of their token. `sendSwap` notifies the MPC. When the swap executed,
`completeSwap` mints the output amount of the output token and, as change, the
unspent input floored to coin units of the input token. When it failed or was
unviable, it re-mints the whole maximum input. The fee is kept either way.

### Lend

`setLendPair` pairs a listed underlying with its listed ERC-4626 share token,
once, with the smallest supply it admits. Once `startApprove` has granted the
share token its allowance, the vault's own Tron account holds the shares:

- `startSupply` burns an underlying coin, mints the supply fee to the fee
  recipient and deposits the amount into the share token. `completeSupply` mints
  the attested shares, floored to share coin units, or re-mints the amount when
  the transaction failed or was unviable.
- `startRedeem` burns a share coin, mints the redeem fee to the fee recipient
  and redeems the shares. `completeRedeem` mints the attested underlying,
  floored to coin units, or re-mints the shares when the transaction failed or
  was unviable.

`completeDeposit` mints to the recipient it is given, else the caller, and every
other complete mints to its caller. The contract is
[`contract/src/tron-vault.compact`](contract/src/tron-vault.compact).

## Package layout

| Package | What it is |
|---|---|
| [`contract/`](contract/) | The Compact contract, its witnesses and the browser-safe client surface (ledger reads, the queue's flush helpers, the ledger path of each action's events), with simulator unit tests. |
| [`deploy/`](deploy/) | The deployer's flows as typed functions taking an environment map, with thin CLI entrypoints over them, plus the Node binding and provider set the tests share. |
| [`integration-tests/`](integration-tests/) | The flows of every action (`src/flows/`), the setup pipeline that deploys the whole stack, and the e2e specs. |

The deploy entrypoints, each a root script named `<entrypoint>:tron-vault`:

| Entrypoint | What it reads |
|---|---|
| `deploy` | The deployer wallet. |
| `initialise` | The vault's Tron address, the USDT address and the fee recipient (`VAULT_FEE_RECIPIENT_COIN_PUBLIC_KEY`, `VAULT_FEE_RECIPIENT_ENCRYPTION_PUBLIC_KEY`), the deployer wallet's own keys when unset. |
| `add-allowed-tokens` | The tokens, their factors and their fees (`VAULT_TOKEN_FEES`, else `VAULT_FEE_WITHDRAW`, `VAULT_FEE_SWAP`, `VAULT_FEE_SUPPLY`, `VAULT_FEE_REDEEM`, which default to 1000 on the local network only). |
| `set-token-fees` | Each listed token `VAULT_TOKEN_FEES` names. |
| `set-fee-recipient` | The two fee recipient keys. |
| `set-fee-limits` | The five `VAULT_TRON_FEE_LIMIT_*`, an unset one keeping the vault's value. |
| `set-lend-pair` | `TRON_LEND_UNDERLYING`, `TRON_LEND_SHARE_TOKEN`, `TRON_LEND_MIN_SUPPLY`. |
| `set-swap-router` | `TRON_SUNSWAP_ROUTER`, else the network's known router (Nile on preprod, mainnet on mainnet). It sets nothing when neither exists. |

## Operating the vault

### Operator

The vault's own Tron account, the address `initialise` seals as
`vaultTronAddress`, signs and pays every withdraw, approve, swap, supply and
redeem. Fund it with TRX, which Tron burns for the energy and bandwidth a call
uses, or stake TRX for energy and bandwidth.
Each transaction may burn at most its action's fee limit, in sun (1 TRX is
1,000,000 sun). A request copies the limit at its start, so `setFeeLimits`
changes it for later starts only. `initialise` writes these limits:

| Action | Fee limit from `initialise` |
|---|---|
| withdraw | 100 TRX |
| approve | 50 TRX |
| swap | 300 TRX |
| supply | 150 TRX |
| redeem | 150 TRX |

Mainnet simulations at 100 sun per unit of energy used about 34k energy for a
USDT approve, 397k for a deposit into JustLend V2's USDT vault and 395k for a
redeem from it: the limits leave room for Tron's dynamic energy penalty to rise.
The `set-fee-limits` entrypoint replaces the limit of each
`VAULT_TRON_FEE_LIMIT_*` that is set, in sun, and keeps the others.
Keep every limit within Tron's own ceiling, the chain parameter
`getMaxFeeLimit`, 15,000 TRX on mainnet when this was written: the vault checks
only that a limit is positive and fits Tron's int64.
A call that exhausts its limit fails on Tron and its request settles as
failed, which refunds a withdraw, swap, supply or redeem, but the TRX the call
burned stays burned.

The start height. `initialise` seals a Tron height as the vault's first
`lastSeen` and does not check it. The deploy tooling takes `TRON_START_HEIGHT`,
else the latest block `TRON_RPC_URL` reports, and refuses to run with neither.
The height must not be above the latest block of the Tron network the MPC
watches. An attestation at or below the `lastSeen` a request's flush recorded
settles as unviable whatever the MPC signed, and no circuit lowers `lastSeen`.
While the start height is above the chain, every withdraw, swap, supply and
redeem is refunded even when it executed on Tron, and no deposit mints.
Point `TRON_RPC_URL` at the network the MPC watches, or set `TRON_START_HEIGHT`
to a height on it.

The USDT address. Tron USDT's `transfer` returns false on success.
`initialise` seals `TRON_USDT_ADDRESS` as `usdtAddress`, which no circuit
changes. Unset, it is the network's known USDT:
`TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t` on mainnet, Nile's
`TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf` on preprod, and the zero address elsewhere.
The vault reads an executed transfer of that token as a success whatever it
returned, and needs true from every other TRC-20. So list USDT only in a vault
sealed with its address. In any other vault an executed USDT withdrawal is
refunded although the tokens left, and a USDT deposit is taken without a mint.
The `initialise` and `add-allowed-tokens` entrypoints refuse a known USDT in
`TRON_ALLOWED_TOKENS` while the sealed address is the zero address.

What not to list. A listing is permanent: no circuit removes a token, and
`addAllowedToken` refuses one already listed, so its factor never changes.
List only a TRC-20 that:

- takes no fee on transfer. `completeDeposit` mints the amount the request
  named, not what arrived, so the vault would mint more than its Tron account
  received.
- returns a bool from `transfer`, true on success, or is the sealed USDT. The
  complete circuits read the attested output as one bool.

Factors and fees. `TRON_TOKEN_FACTORS` gives a token its factor before its
first listing: one coin unit counts that many base units, and an unnamed token
gets 1. A token's fees, from `VAULT_TOKEN_FEES` or the flat `VAULT_FEE_*`
values, are in its coin units, not its base units. For jUSDTv2, whose 18
decimals take factor 10^12, a fee of 1 is 10^12 base units, 10^-6 jUSDTv2.
`setTokenFees` reprices a token, and an open request keeps the fee it started
with.

A worked lend configuration, on mainnet. JustLend V2's USDT vault
(`TXejU9jmd1ooQyY3Zmpo15yN7MjSFYUESg`, jUSDTv2) is an ERC-4626 share token over
USDT. USDT has 6 decimals and jUSDTv2 18, so USDT lists at factor 1 and jUSDTv2
at 10^12, which gives both 6-decimal coins. These values price each action at
one whole coin of each token and admit supplies from 1 USDT, as `.env` lines:

```dotenv
NETWORK_ID=mainnet
TRON_ALLOWED_TOKENS=TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t,TXejU9jmd1ooQyY3Zmpo15yN7MjSFYUESg
TRON_TOKEN_FACTORS={"TXejU9jmd1ooQyY3Zmpo15yN7MjSFYUESg":"1000000000000"}
VAULT_TOKEN_FEES={"TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t":{"withdraw":"1000000","swap":"1000000","supply":"1000000","redeem":"1000000"},"TXejU9jmd1ooQyY3Zmpo15yN7MjSFYUESg":{"withdraw":"1000000","swap":"1000000","supply":"1000000","redeem":"1000000"}}
TRON_LEND_UNDERLYING=TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t
TRON_LEND_SHARE_TOKEN=TXejU9jmd1ooQyY3Zmpo15yN7MjSFYUESg
TRON_LEND_MIN_SUPPLY=1000000
```

Run the `add-allowed-tokens` entrypoint, then `set-lend-pair`, which needs both
tokens listed and the share token at the factor `TRON_TOKEN_FACTORS` names.
Then `startApprove` with the `lendShareToken` spender grants the share token
its allowance over USDT, and supplies can start.

### Client

- Every request names Tron's solidified head as its reference block
  (`getSolidifiedTronReferenceBlock` in `@sig-net/midnight`), the current time
  as its `timestamp`, and a window of one hour. A transaction naming a block the
  chain does not hold can never land, and the MPC attests it unviable only
  once its window has closed. The `timestamp` and `expiration` are public, so a window of another
  length sets a client's requests apart from the others.
- A start whose request is already in flight is refused with `Identical request
  in flight`. The flows in
  [`integration-tests/src/flows/`](integration-tests/src/flows/) that start a
  withdraw, swap, approve, supply or redeem in a window of their own start again
  with the `timestamp` one millisecond on, up to five starts in all. The deposit
  flow starts once.
- A depositor funds their own derived Tron account, the MPC key at their
  `userCommitment` path, with the TRC-20 they deposit and with TRX for the
  transfer's fee limit, which they set in the transaction (100 TRX in the
  example flow).
- Before a redeem, a client asks the share token
  `previewRedeem(shares × factor)` and does not start one that returns less
  than one underlying coin unit: the vault sets no minimum redeem, and that
  redeem would burn the shares and mint a coin worth nothing.
- Only the identity that started a request can complete it, and the complete
  is the only way a request ends: keep the secret key until it has run.

## Known limitations

- The share token is trusted. No cap bounds what the vault's Tron account holds
  in it, and a supply or redeem mints what the MPC attests the share token
  returned, so every share coin is worth what the share token makes it. See
  [`docs/lend.md`](docs/lend.md).
- Approvals are unlimited. `startApprove` grants a pinned spender, the lend
  share token or the swap router, an allowance of 2^128 - 1 base units, so a
  compromised spender can move all the vault's Tron balance of the approved
  token. See [`docs/lend.md`](docs/lend.md) and [`docs/swap.md`](docs/swap.md).
- A start height above the chain, or a USDT address other than the token
  listed, refunds transfers that executed and takes deposits without a mint,
  as the operator section says. Both are sealed at `initialise` and no circuit
  corrects them. See
  [`docs/deposit.md`](docs/deposit.md).
- A request the MPC never answers stays open, its coin burned: no circuit
  cancels a request. See [`docs/withdraw.md`](docs/withdraw.md).
- A far expiration holds a request open. The MPC attests a transaction that
  never landed as unviable at the first solidified block at or past its
  expiration, so a withdrawal whose window ends far ahead is refunded only then.
  See [`docs/withdraw.md`](docs/withdraw.md).
- A copy of a withdrawal's start delays the original. Anyone can repeat a
  public `startWithdraw` under a coin of their own, and the original's start is
  then refused while the copy is in flight. Each copy costs the copier a coin
  and its fee, and a copy that lands pays the destination the original named. See
  [`docs/withdraw.md`](docs/withdraw.md).
- A repeated request loses its fee. A start that repeats a completed request's
  fields exactly, its `timestamp` included, is accepted, but its only answer is
  the earlier one, so it settles as unviable: the amount is refunded and the fee
  kept. A fresh `timestamp` for every request avoids it. See
  [`docs/withdraw.md`](docs/withdraw.md).
- A swap keeps its fee and floors its change, and a supply or redeem floors
  what it mints to coin units. See [`docs/swap.md`](docs/swap.md) and
  [`docs/lend.md`](docs/lend.md).
- Fees and fee limits are fixed figures. A token's fees are in its coin units
  and the fee limits in sun, so a change in the price of a token, of TRX or of
  energy leaves them wrong until the deployer resets them.

## Running it

Everything runs from the repository root, with the prerequisites of the root
README installed.
The offline checks need no stack:

```sh
corepack enable
yarn install
yarn compile:tron-vault   # generate src/managed (no proving keys)
yarn build:tron-vault     # typecheck the three packages
yarn test:tron-vault      # contract, deploy and integration-tests unit tests
```

### The e2e

The e2e specs run against the local Docker stack: a Midnight node, indexer and
proof server, and a Tron dev chain, with no EVM chain.
From the root of this repository:

```sh
docker compose --profile tron up -d
yarn test:tron-vault:e2e
```

The fakenet MPC responder sits behind the `fakenet` profile: the test setup
starts it itself once its hand-off values are in `.env`, and leaves a running
responder untouched until those values change.
`docker inspect -f '{{.Config.Image}}' fakenet-responder` prints the image it
runs.
The setup also compiles the contract with proving keys and deploys the signer,
the responder and the vault. On Tron it deploys a USDT-like test TRC-20, whose
`transfer` returns false and which `initialise` seals as the USDT address, a
test ERC-4626 share token over it, a second, plain test TRC-20, and SunSwap V3
with a pool of the two test TRC-20s. SunSwap's creation bytecode is read from
Nile and checked against pinned hashes, so a clean run needs Nile reachable.
The setup defaults the listing of the three tokens, the lend pair and the router
in the environment, funds the depositor's derived Tron account with TRX and both
test TRC-20s, and funds the vault's own with TRX.
It appends to `.env` the wallet seeds, the MPC root key and its public key, the
addresses of the signer, the responder and the vault, and each Tron contract it
deployed (`TRON_USDT_ADDRESS`, `TRON_LEND_SHARE_TOKEN`, `TRC20_ADDRESS`,
`TRON_SUNSWAP_ROUTER`), so that a later run on the same stack reuses the same
contracts.

The five specs run in a fixed order, one at a time, on the one vault the setup
deploys. The happy-day spec runs first and configures that vault. Each spec
after it deposits the coins it spends and relies only on what the happy-day
spec leaves on the vault. Within a spec the tests run in source order, each building on the last.

`happy-day-e2e.test.ts`:

- `initialise` seals the vault's Tron address, the MPC response key and the
  Tron start height.
- The deployer lists the two test TRC-20s, the plain one at factor 1000, and
  the share token at factor 10^12.
- The deployer pairs the USDT-like test TRC-20 with the share token.
- The deployer pins the SunSwap V3 router the setup deployed.
- A funding preflight finds the deposit in the user's Tron account and the fee
  limits in the vault's.
- A deposit of the USDT-like token: `startDeposit` and `sendDeposit` record the
  request under the user's derivation path, the MPC signs the Tron transaction
  with the user's derived Tron key, the broadcast transfer pays the vault's Tron
  account, the MPC attests that the transfer executed and returned false, and
  `completeDeposit` mints the vault coin to the user's wallet and consumes the
  request.
- The vault's Tron account grants the share token `unlimitedAllowance()`.
- A supply mints the attested shares, floored to share coin units.
- A redeem spends every share coin and mints the attested assets.
- The vault's Tron account grants the swap router `unlimitedAllowance()`.
- A swap buys the plain token with redeemed coins and mints the change.
- A withdraw moves the USDT-like token from the vault's Tron account to a fresh
  Tron address and keeps the burn, and that address then holds the withdrawn
  TRC-20.

`refund-e2e.test.ts`:

- A deposit and a completed supply give the wallet the coins and share coins
  the refunds surrender.
- A withdraw, a supply and a redeem start under a 10-minute window, burn their
  coins and fees, and the MPC signs each.
- R1 to R3: the withdraw, the supply and the redeem, left unbroadcast past their
  window, are each attested unviable and re-mint the amount, the underlying and
  the shares, fee kept.
- R4: a swap whose maximum input the pool cannot fill reverts on the router, is
  attested failed and re-mints the whole maximum, fee kept.
- R5: a deposit of more than the Tron account holds reverts on Tron, is attested
  failed and mints nothing.

`authorisation-e2e.test.ts`:

- A second identity's `completeDeposit` of another's attested deposit is
  refused, and the depositor completes it.
- A second identity's `completeWithdraw` of another's withdraw attested unviable
  is refused, and the withdrawer is refunded.
- A deposit completed to a recipient that is not the caller mints to the
  recipient's wallet.

`plain-token-e2e.test.ts`, on the plain test TRC-20, whose `transfer` returns
true:

- A deposit mints its coin units.
- The vault's Tron account approves the swap router for the plain token.
- A swap selling the plain token signs its maximum times 1000 and mints the
  change, floored to coin units.
- A withdraw delivers its units times 1000 to a fresh Tron address.

`in-flight-e2e.test.ts`:

- A deposit of the USDT-like token covers two withdrawals and their fees.
- `startWithdraw` refuses the same request in the same window while it is in
  flight, and accepts it one millisecond later.
- Both accepted withdrawals execute, complete and pay the recipient twice.

A spec file runs alone when its path follows the command, and the setup still
runs first. On a fresh stack that is the happy-day spec. A later spec runs alone
on a stack where the happy-day spec has passed:

```sh
yarn test:tron-vault:e2e tests/happy-day-e2e.test.ts
yarn test:tron-vault:e2e tests/refund-e2e.test.ts
```

The `tron-vault-test` CI job runs the happy-day spec alone. The whole suite runs
locally, with `yarn test:tron-vault:e2e`.
