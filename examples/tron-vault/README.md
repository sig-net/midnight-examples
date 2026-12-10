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
Tron address, the MPC response key, the starting Tron height, the USDT address
and the fee recipient's keys. It writes default Tron fee limits for the vault's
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

The e2e specs run against the local Docker stack: a Midnight node, indexer and
proof server, and a Tron dev chain, with no EVM chain.

```sh
docker compose --profile tron up -d
yarn test:tron-vault:e2e
```

The fakenet MPC responder sits behind the `fakenet` profile: the test setup
starts it itself once its hand-off values are in `.env`.
The setup also compiles the contract with proving keys and deploys the signer,
the responder and the vault. On Tron it deploys a USDT-like test TRC-20, whose
`transfer` returns false and which `initialise` seals as the USDT address, a
test ERC-4626 share token over it, a second, plain test TRC-20, and SunSwap V3
with a pool of the two test TRC-20s. SunSwap's creation bytecode is read from
Nile and checked against pinned hashes, so a clean run needs Nile reachable.
The setup defaults the listing of the three tokens, the lend pair and the router
in the environment, funds the depositor's derived Tron account with TRX and both
test TRC-20s, and funds the vault's own with TRX.
It appends the wallet seeds, the MPC root key and its public key, and the
addresses of the signer, the responder and the vault to `.env`, so that a later
run reuses the same contracts.

The happy-day spec, `happy-day-e2e.test.ts`, runs first. It initialises the
vault, lists the tokens, sets the lend pair and the router, then deposits,
approves the share token, supplies, redeems every share coin, approves the
router, swaps part of the redeemed coins for the plain token, and withdraws the
USDT-like token to a fresh Tron address, reading that address's TRC-20 balance
on Tron. The bought token is not withdrawn.

Four specs follow it, in this order, each depositing the coins it spends on the
vault the happy-day spec leaves:

- `refund-e2e.test.ts`: a withdraw, a supply and a redeem left unbroadcast past
  their window are refunded, a swap whose maximum input is too small reverts on
  the router and re-mints that input, and a deposit of more than the Tron
  account holds mints nothing.
- `authorisation-e2e.test.ts`: a second identity is refused the completion of
  another's deposit and withdraw, and a deposit claimed to a recipient other
  than the caller lands in that recipient's wallet.
- `plain-token-e2e.test.ts`: the plain token, at factor 1000, is deposited,
  sold in a swap and withdrawn.
- `in-flight-e2e.test.ts`: a request identical to one in flight is refused at
  its start and accepted with a fresh timestamp.
