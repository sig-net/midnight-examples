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

### The vendored SDK

`@sig-net/midnight` and `@sig-net/midnight-contract-deploy` at `0.27.0-rc.9`
resolve to the tarballs under `vendor/sig-net/`, through the root
`package.json`'s `resolutions`. They are a build of sig-net/midnight-integration
that differs from the published `0.27.0-rc.9`. `@sig-net/midnight-signer`,
`@sig-net/midnight-responder` and `@sig-net/midnight-serde` come from npm at
`0.27.0-rc.9`.
A published SDK version that carries this build replaces the tarballs in one
commit: delete `vendor/sig-net/` and the three `resolutions` entries that name it, move every
manifest that names `0.27.0-rc.9` to the published version, and run
`yarn install` to rewrite `yarn.lock`.

### The e2e

The e2e specs run against the local Docker stack: a Midnight node, indexer and
proof server, and a Tron dev chain, with no EVM chain.
They need a fakenet image that signs at key version 2, which the image
`docker-compose.yaml` defaults to does not. Until one is published,
build it from the root of a checkout of the `bernard/tron-key-v2` branch of
sig-net/solana-signet-program, and pass it as `FAKENET_IMAGE`, which
`docker-compose.yaml` reads:

```sh
docker build -f fakenet-signer/Dockerfile -t fakenet-local:tron-key-v2 .
```

Then, from the root of this repository:

```sh
export FAKENET_IMAGE=fakenet-local:tron-key-v2
docker compose --profile tron up -d
yarn test:tron-vault:e2e
```

The fakenet MPC responder sits behind the `fakenet` profile: the test setup
starts it itself once its hand-off values are in `.env`, and leaves a running
responder untouched until those values change.
`docker inspect -f '{{.Config.Image}}' fakenet-responder` prints the image it
runs.
The `tron-vault-test` CI job waits on both: a published SDK version that carries
the vendored build, and a published fakenet image that signs at key version 2.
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
