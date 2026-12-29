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

Every action runs three Midnight transactions, keyed by the request id its
start circuit computes and returns. A Tron transaction has no nonce, so the
whole request is known when it starts.

1. `start<Action>` builds the transaction the MPC will sign, stores it under
   its request id with the caller's ownership commitment in `requests`,
   numbers the request in `lastSeen` and notifies the MPC. `lastSeen` is a
   `NumberedSet`: its counter is the highest Tron height the vault has seen,
   the start height `initialise` sealed or the highest height any recorded
   attestation carried, and a start numbers its request with that height
   without raising it.
2. The client broadcasts the signed transaction on Tron, and anyone submits the
   MPC's signed verdict with `recordAttestation`. It verifies the signature
   against `mpcResponseKey`, stores the verdict in `attestations` and raises
   the counter of `lastSeen` to the verdict's block height when that is
   higher. A verdict at or
   below the request's number is stale and is recorded as unviable (see
   [`docs/withdraw.md`](docs/withdraw.md#a-stale-attestation-settles-as-unviable)).
3. `complete<Action>` checks that its caller started the request, settles it on
   the recorded verdict, and removes every entry the request left: its key in
   `requests`, `attestations` and `lastSeen`, its event and its settle view.

An identical request is refused while the first is in flight, and the client
retries with a fresh timestamp.

Requests of different users run side by side. Each user circuit reads only
the entries keyed by its own request id and the configuration, and touches the
counter of `lastSeen` only through operations its proof does not commit to, so
two transactions built against one ledger state do not conflict on a counter.
Each still declares its gas against the state it was built on. In the simulator,
every pair that
[`contract/tests/replay.test.ts`](contract/tests/replay.test.ts) replays
(starts, attestations and completes) lands within the gas it declared, on an
empty vault and with 40 other requests open. That is a simulator result, not a
node's: a live local node refused the second of two raced ERC20
`recordAttestation` transactions that the ERC20 simulator passed (see
[contention handling](../erc20-vault/docs/contention-handling.md)). Two starts
of one request conflict, and only the first lands.
[`contract/tests/clean-up.test.ts`](contract/tests/clean-up.test.ts) shows that
a complete leaves no key of its request on every verdict.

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
of their token. When the swap executed,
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
| [`contract/`](contract/) | The Compact contract, its witnesses and the browser-safe client surface (ledger reads, the vault's Tron address and derivation path, the ledger path of each action's events), with simulator unit tests. |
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
| `set-lend-pair` | `TRON_LEND_UNDERLYING`, `TRON_LEND_SHARE_TOKEN`, `TRON_LEND_MIN_SUPPLY`, and `TRON_RPC_URL`, which it asks for the share token's `asset()`. It refuses the pair, before any wallet opens, unless `asset()` returns the underlying, and on preprod and mainnet unless the node proves its Tron chain (see the Tron node under [Operator](#operator)). |
| `set-swap-router` | The network's known router (Nile on preprod, mainnet on mainnet), which a different `TRON_SUNSWAP_ROUTER` is refused against. Elsewhere `TRON_SUNSWAP_ROUTER`, and nothing is set when it is unset. |
| `deploy-initialise` | What `deploy` and every configure entrypoint above read, together. See [Deploying](#deploying). |
| `resume-deploy` | `MIDNIGHT_VAULT_CONTRACT_ADDRESS` and `MAINTENANCE_SIGNING_KEY`. See [Finishing a run that failed half way](#finishing-a-run-that-failed-half-way). |
| `record-contract-address` | Its `--network` and `--address` arguments. See [Recording the address](#recording-the-address). |

## Deploying

Every deploy command runs from the repository root. All but
`record-contract-address` read the repository root's `.env` with the shell's
environment over it, and refuse to run when
that `.env` belongs to another network (its `NETWORK_ID`, the local network
when it sets none) and still supplies
`MIDNIGHT_SIGNER_CONTRACT_ADDRESS` or `MPC_SECP256K1_PUBKEY` the shell does not
override. Both are sealed into the vault for good.

### Deploy and configure in one command

```sh
yarn compile:tron-vault:zk          # the deploy seals the verifier keys
yarn deploy-initialise:tron-vault
```

`deploy-initialise` deploys a fresh vault and configures it in one run. It
needs:

- the vault's zk keys, from `yarn compile:tron-vault:zk` in the same checkout.
- a proof server at `MIDNIGHT_NODE_PROOF_SERVER_URL`, and the network's node
  and indexer (`NETWORK_ID` and the endpoints `.env.example` describes).
- `DEPLOYER_SEED`, the wallet that pays every fee, funded with NIGHT.
- `VAULT_DEPLOYER_SECRET_KEY`, the identity sealed as the vault's `deployer`,
  the only one `initialise` and every configure command accepts. Unset, the
  `DEPLOYER_SEED` bytes serve, which must then be 32 bytes of hex. Keep it.
- `MAINTENANCE_SIGNING_KEY` on any network but the local one (see
  [The maintenance key](#the-maintenance-key)).
- `TRON_RPC_URL`, or `TRON_START_HEIGHT`, and the configure inputs of the
  entrypoint table above. A run that names a lend pair needs `TRON_RPC_URL`
  whatever the start height.

It works in this order:

1. It resolves every input that holds before the vault exists, with the
   resolvers the configure commands use: the MPC root public key, the Tron
   start height (read from `TRON_RPC_URL` when `TRON_START_HEIGHT` is unset),
   the USDT address, the fee recipient, the token listings and their factors,
   the token fees, the fee limits, the lend pair and the swap router. A missing
   or malformed one stops the run before any transaction, with an error that
   names its variable. So does a known USDT in `TRON_ALLOWED_TOKENS` while the
   sealed USDT is the zero address, and a token in `VAULT_TOKEN_FEES` or the
   lend pair that `TRON_ALLOWED_TOKENS` leaves out, a `TRON_USDT_ADDRESS` or
   `TRON_SUNSWAP_ROUTER` on preprod or mainnet that differs from the
   network's known one, a `TRON_RPC_URL` on preprod or mainnet that is not a
   node of the network's Tron chain (see the Tron node under [Operator](#operator)),
   and a lend share token whose `asset()`, read from `TRON_RPC_URL`, is not
   the lend underlying. The `initialise` of step 5
   seals the values this step resolved, the start height included.
2. It refuses to run while `MIDNIGHT_VAULT_CONTRACT_ADDRESS`,
   `TRON_VAULT_ADDRESS` or `MPC_RESPONSE_KEY` is set, in the shell or in
   `.env`: each derives from a vault address, so it belongs to a previous
   vault. Unset them, or run `yarn initialise:tron-vault` on the vault they
   name.
3. On a deployed network it prints the deployer wallet's NIGHT address to fund.
4. It checks the zk keys and deploys the vault in two parts: a base deploy
   carrying the `initialise` circuit, then maintenance updates installing the
   other circuits in batches sized to stay well inside one block
   (`MAINTENANCE_BATCH_KEY_BYTES`, see [Deploying from CI](#deploying-from-ci)),
   each signed by `MAINTENANCE_SIGNING_KEY`. It prints the settings it
   runs with, the deployer's balance and the fee budget, waits up to 20 minutes
   for the fees to be spendable, and prints
   `deployed tron-vault base at <address>` once the base deploy is submitted
   and `deployed tron-vault at <address> (all <n> circuits installed)` at the
   end.
5. It configures the vault through the flow of each configure command, in this
   order: `initialise`, `add-allowed-tokens`, `set-token-fees`,
   `set-fee-recipient`, `set-fee-limits`, `set-lend-pair`, `set-swap-router`.
   A flow with nothing to do, such as `set-lend-pair` without the
   `TRON_LEND_*` keys, leaves the vault as it is.

A run that ends well prints a `DONE` banner with the line
`MIDNIGHT_VAULT_CONTRACT_ADDRESS=<address>`.

### The maintenance key

The vault is too large to register every circuit in one block, so the base
deploy registers one and the rest arrive as maintenance updates. The key that
signs them, `MAINTENANCE_SIGNING_KEY` (32 bytes of hex, `0x` optional), becomes
the contract's sealed maintenance authority: the only way to add or replace a
circuit later. A deploy to any network but the local standalone one refuses to
start without it. Keep it.

On the local chain an unset key makes the deploy generate one into a copy of
its environment and print it before the base deploy:

```text
generated an ephemeral MAINTENANCE_SIGNING_KEY for the local split deploy: <64 hex>
  (export it as MAINTENANCE_SIGNING_KEY to `yarn resume-deploy:tron-vault` if a maintenance add fails)
```

Nothing writes that key to `.env`: copy it from the output if the run might
need a resume.

### Finishing a run that failed half way

Never rerun `deploy-initialise` after it printed
`deployed tron-vault base at <address>`: the base deploy is live, and a second
run deploys a second contract. Which commands finish it depends on the last
address line the run printed.

When it printed `deployed tron-vault base at <address>` but not
`deployed tron-vault at <address> (...)`, circuits are missing. From a checkout
of the same commit, after `yarn compile:tron-vault:zk`, with the same
environment:

```sh
export MIDNIGHT_VAULT_CONTRACT_ADDRESS=<address>
export MAINTENANCE_SIGNING_KEY=<the key the deploy signed with>
yarn resume-deploy:tron-vault
```

`resume-deploy` reads the live contract, prints how many circuits it holds and
which are missing, and installs them by maintenance updates, batched the same
way and paid by `DEPLOYER_SEED`. It checks every verifier key it installs against the
compiled contract module, so a checkout whose keys come from another compile
fails before any update, and so does a module compiled without its zk keys or
a `MAINTENANCE_SIGNING_KEY` that is not the authority the contract sealed. A
vault with every circuit installed is left as it
is, and needs no maintenance key. It ends with
`resumed tron-vault at <address> (all <n> circuits installed)`. It installs
circuits only: run the configure commands after it.

When it printed `deployed tron-vault at <address> (...)`, every circuit is
installed and a configure step failed. With `MIDNIGHT_VAULT_CONTRACT_ADDRESS`
set to that address, run the configure commands in the order
`deploy-initialise` runs them:

```sh
export MIDNIGHT_VAULT_CONTRACT_ADDRESS=<address>
yarn initialise:tron-vault
yarn add-allowed-tokens:tron-vault
yarn set-token-fees:tron-vault
yarn set-fee-recipient:tron-vault
yarn set-fee-limits:tron-vault
yarn set-lend-pair:tron-vault
yarn set-swap-router:tron-vault
```

Each of them skips a value the vault already holds: `set-token-fees` leaves a
token whose fees are unchanged, and `set-fee-limits` submits nothing when the
limits match the vault's.

### Recording the address

```sh
yarn record-contract-address:tron-vault --network <preview|preprod|mainnet> --address <64 hex>
```

The contract package serves each deployed network's vault address through
`getVaultContractAddress`, from the table in
[`contract/src/vault-addresses.ts`](contract/src/vault-addresses.ts), where an
empty string means no vault is published. `record-contract-address` rewrites
the row of one network and writes the file only once the rewrite succeeded. It
needs no network, and prints the file it wrote and the row before and after:

```text
recorded the preview tron-vault contract address in <path>/vault-addresses.ts
  [MidnightNetwork.Preview]: "" -> [MidnightNetwork.Preview]: "<64 hex>"
```

The local network has no row: `--network undeployed` is refused.

### Deploying from CI

The manually dispatched
[`tron-vault-deploy` workflow](../../.github/workflows/tron-vault-deploy.yml)
runs `yarn deploy-initialise:tron-vault` on one Midnight network, from the
checkout of a release tag. Its inputs are `network`
(`preview`, `preprod` or `mainnet`) and `tag`, a `tron-vault-vX.Y.Z` or
`tron-vault-vX.Y.Z-rc.N` tag. Mainnet takes a stable tag only, and a stable tag
must point at a commit on `main`.

The deploy job installs the Compact toolchain, generates the zk keys, starts a
proof server on the runner and runs the deploy. Its step summary gives the
address and whether the configure ended well, and when it did not, the
configure commands above with that address. A run that failed or was cancelled
after
`deployed tron-vault base at <address>` repeats that address in its step
summary with the resume and the configure commands: never dispatch again then,
since that deploys a second contract. Once every circuit is installed, a
second job opens a pull request into `dev` that records the address with
`record-contract-address`, a failed configure included, and its description
then says what is still to be run. A pull request the workflow opens triggers
no checks until it is closed and reopened or pushed to.

Before the first dispatch, create a GitHub environment named after each
network the workflow is to deploy to, carrying:

| Kind | Name | What it is |
|---|---|---|
| secret | `DEPLOYER_SEED` | The wallet paying the fees, funded with NIGHT. |
| secret | `VAULT_DEPLOYER_SECRET_KEY` | The identity sealed as `deployer`. Optional when `DEPLOYER_SEED` is 32 bytes of hex. |
| secret | `MAINTENANCE_SIGNING_KEY` | The maintenance authority (see [The maintenance key](#the-maintenance-key)). |
| secret | `TRON_RPC_URL` | A Tron node's HTTP API, whose latest block is the start height and which answers the lend share token's `asset()`. On preprod and mainnet its block 0 must be the network's Tron genesis block. Required unless `TRON_START_HEIGHT` is set and no lend pair is named. |
| secret | `BLOCKFROST_PROJECT_ID` | Preprod and mainnet only, unless both `MIDNIGHT_NODE_URL` and `MIDNIGHT_NODE_INDEXER_URL` are set. |
| variable | `MAINTENANCE_BATCH_KEY_BYTES` | Optional: the verifier-key bytes one maintenance update carries, 16000 when unset (a third of the 50,000 bytes a block may write under every network's genesis ledger parameters). Set it lower where the network's live limit is lower: an update over the limit fails its fee estimate, before the deploy submits anything. |
| variable | `TRON_ALLOWED_TOKENS`, `TRON_TOKEN_FACTORS`, `VAULT_TOKEN_FEES`, `VAULT_FEE_*` | The listings and their fees. A deployed network has no default fee. |
| variable | `TRON_LEND_UNDERLYING`, `TRON_LEND_SHARE_TOKEN`, `TRON_LEND_MIN_SUPPLY` | The lend pair: all three or none. The share token's `asset()` must return the underlying. |
| variable | `TRON_START_HEIGHT`, `TRON_USDT_ADDRESS`, `TRON_SUNSWAP_ROUTER`, `VAULT_TRON_FEE_LIMIT_*`, `VAULT_FEE_RECIPIENT_*` | Optional, each with the default the sections above give. On preprod and mainnet a `TRON_USDT_ADDRESS` or `TRON_SUNSWAP_ROUTER` other than the network's known one is refused. |
| variable | `MIDNIGHT_SIGNER_CONTRACT_ADDRESS`, `MPC_SECP256K1_PUBKEY`, `MIDNIGHT_NODE_URL`, `MIDNIGHT_NODE_INDEXER_URL` | Optional: the SDK's published values for the network serve when unset. |

The workflow file's header comment gives each one with an example value. An
unset or blank variable reads as unset.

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

The start height. `initialise` raises the counter of `lastSeen` to a Tron
height it does not check, and every start numbers its request with that
counter until a recorded attestation raises it further. The deploy tooling
takes `TRON_START_HEIGHT`, else the latest block `TRON_RPC_URL` reports, and
refuses to run with neither. The height must not be above the latest block of
the Tron network the MPC watches. `recordAttestation` records an attestation at
or below its request's number as unviable whatever the MPC signed, and no
circuit lowers the counter.
While the start height is above the chain, every withdraw, swap, supply and
redeem is refunded even when it executed on Tron, and no deposit mints.
Point `TRON_RPC_URL` at the network the MPC watches, or set `TRON_START_HEIGHT`
to a height on it.

The Tron node. On preprod and mainnet every command that reads `TRON_RPC_URL`
(for the start height or the lend share token's `asset()`) first asks the node
for its block 0, and stops before any wallet opens unless that block's id is
the genesis block of the network's Tron chain:

| Network | Tron chain | Genesis block id |
|---|---|---|
| preprod | Nile | `0000000000000000d698d4192c56cb6be724a558448e2684802de4d6cd8690dc` |
| mainnet | Tron mainnet | `00000000000000001ebf88508a03865c71d452e25f4d51194196a1d22b6653dc` |

So a node of another chain cannot vouch for a start height or a share token
there. The local network and preview ask the node nothing.

The USDT address. Tron USDT's `transfer` returns false on success.
`initialise` seals a USDT address as `usdtAddress`, which no circuit
changes. On mainnet it is the known USDT `TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t`
and on preprod Nile's `TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf`: there
`TRON_USDT_ADDRESS` may be unset or name that same address, in base58 or hex,
and any other value, the zero address included, stops the run. On any other
network it is `TRON_USDT_ADDRESS`, else the zero address.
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
tokens listed, the share token at the factor `TRON_TOKEN_FACTORS` names, and
the share token's `asset()`, read from `TRON_RPC_URL`, to return the
underlying: jUSDTv2's returns USDT.
Then `startApprove` with the `lendShareToken` spender grants the share token
its allowance over USDT, and supplies can start.

### Client

- Every request names Tron's solidified head as its reference block
  (`getSolidifiedTronReferenceBlock` in `@sig-net/midnight`), that block's
  timestamp as its `timestamp`, and a window of one hour, both set by
  `tronRequestTimeWindow` in `@sig-net/midnight`: Tron judges the `expiration`
  against its own chain time. A transaction naming a block the
  chain does not hold can never land, and the MPC attests it unviable only
  once its window has closed. The `timestamp` and `expiration` are public, so a window of another
  length sets a client's requests apart from the others.
- A client that builds its own requests sets the window with
  `tronRequestTimeWindow(reference.timestamp, durationMs)` too, as
  [`vault-request.ts`](integration-tests/src/flows/vault-request.ts) and
  [`start-deposit.ts`](integration-tests/src/flows/start-deposit.ts) do. The
  vault admits any `expiration` after the `timestamp`, and the MPC attests an
  unlanded transaction unviable only once finalised Tron time has passed its
  `expiration`, while a Tron node drops one whose `expiration` is more than 24
  hours past its head block. A longer window therefore gives a transaction that
  cannot land and a request that stays open, with any coin it burned, until
  the window closes: the helper refuses such a duration.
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
  what it mints to coin units. See [Truncation](#truncation),
  [`docs/swap.md`](docs/swap.md) and [`docs/lend.md`](docs/lend.md).
- Fees and fee limits are fixed figures. A token's fees are in its coin units
  and the fee limits in sun, so a change in the price of a token, of TRX or of
  energy leaves them wrong until the deployer resets them.

## Truncation

Midnight mints a shielded coin through a `Uint<64>` value, while a Tron token
counts its balances in 256 bits and often to 18 decimals. The vault bridges
the two by truncation: it lists each token with a factor and counts its coins
in units of that many base units. That supports tokens of any number of
decimals, at the cost of a small loss of precision in some operations. This
section says which operations, how much, and how an operator keeps it
negligible.

A 64-bit coin holds only 18.4 whole tokens of an 18-decimal token counted in
base units. A token's factor is what widens the range: one coin unit counts
that many base units, so the coin is the token truncated to fewer decimals.

Deposits and withdrawals move whole coin units and lose nothing. Truncation
happens where Tron decides an amount: the change of a swap, the shares of a
supply and the underlying of a redeem are each minted floored to coin units.
The remainder, always less than one coin unit, stays in the vault's Tron
account for good: no coin stands for it, so no circuit ever pays it out, to the
user or to the operator.

How much that is depends on the factor the operator lists the token at:

| Token | Factor | One coin unit | Lost per floored mint | A coin holds up to |
| --- | --- | --- | --- | --- |
| USDT, 6 decimals | 1 | 0.000001 USDT | nothing | 18.4 trillion USDT |
| jUSDTv2, 18 decimals | 10^12 | 0.000001 jUSDTv2 | under 0.000001 jUSDTv2 | 18.4 trillion jUSDTv2 |
| jUSDTv2, 18 decimals | 10^18 | 1 jUSDTv2 | under 1 jUSDTv2 | far more than exists |

The first two rows are the configuration the operator section works through: a
user who supplies, redeems or swaps loses less than a millionth of a token each
time, whatever the size of the request. The third shows a factor set too high,
where the same actions lose up to a whole token. The rule for an operator is a
factor that leaves the coin at least six decimals, and the factor is fixed at
listing, since changing it would reprice every coin already minted.

## Linkability

The vault's coins are shielded, but every request is public: its token, its
amount, its window and, for a deposit, the depositor's path. What a client
reuses or repeats across requests is what an observer can link.

### Secret keys

A deposit's request names its path, `userCommitment(sk, vault)`, and the Tron
transfer comes from the account derived at that path. Every deposit one secret
key makes in one vault therefore shows the same path and the same Tron account.

- **Use a new secret key for each deposit** when deposits must not be linked to
  each other. Each key has its own derived Tron account, which the depositor
  funds with the TRC-20 and with TRX before the deposit. That funding is public
  on Tron, so accounts funded from one source are linked there whatever the
  keys. Keep each key until its deposit has completed: only the identity that
  started a request can complete it.
- **One secret key can serve several vaults.** `userCommitment` hashes the
  secret key with the vault's own contract address, so one key gives a
  different path, and a different Tron account, in every deployed vault, and
  an observer cannot tell that two vaults' deposits share a key. The deployer's
  identity, `deployerCommitment(sk)`, is sealed before the vault has an address
  and binds none, so a deployer key reused for two vaults shows the same
  commitment in both: use a new deployer key for each deployment to avoid that.

The integration tests take the key from `VAULT_USER_SECRET_KEY`, or from
`USER_SEED` when it is unset.

### Coins

`startWithdraw` receives a coin worth exactly the amount plus the withdraw fee,
and that coin's nonce, colour and value are public, as are the amount and the
Tron destination in the request. `completeDeposit` mints a coin whose value is
the deposit's public amount.

- **Amounts link a deposit to a withdrawal.** A withdrawal of what one deposit
  minted, less the fee, points at that deposit. A wallet that holds several
  vault coins and withdraws amounts that match no single deposit, at other
  times, gives an observer less to go on.
- **The withdrawn coin is made for the call.** The flow in
  [`integration-tests/src/flows/start-withdraw.ts`](integration-tests/src/flows/start-withdraw.ts)
  names a coin with a fresh random nonce, and the wallet pays for it from the
  vault coins it holds. Never give a withdrawal a nonce that has been public
  before.
- **A named recipient is public.** `completeDeposit` discloses the recipient it
  is given, so deposits completed to one named coin public key are linked by
  it.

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

The seven specs run in a fixed order, one at a time, on the one vault the setup
deploys. The happy-day spec runs first and configures that vault. Each spec
after it deposits the coins it spends and relies only on what the happy-day
spec leaves on the vault. Within a spec the tests run in source order, and most
build on the test before them.
Three arrange specs, which run right after the happy-day spec and deposit
nothing, set up that state without the happy-day spec, through the same flows: `arrange-initialise-e2e.test.ts` (the initialise, the listings, the
lend pair and the router), `arrange-share-approval-e2e.test.ts` and
`arrange-router-approval-e2e.test.ts` (the vault's two approvals). After the
happy-day spec they change nothing.

`happy-day-e2e.test.ts`:

- `initialise` seals the vault's Tron address, the MPC response key and the
  Tron start height.
- The deployer lists the two test TRC-20s, the plain one at factor 1000, and
  the share token at factor 10^12.
- The deployer pairs the USDT-like test TRC-20 with the share token.
- The deployer pins the SunSwap V3 router the setup deployed.
- A funding preflight finds the deposit in the user's Tron account and the fee
  limits in the vault's.
- A deposit of the USDT-like token: `startDeposit` records the request under
  the user's derivation path, the MPC signs the Tron transaction with the
  user's derived Tron key, the broadcast transfer pays the vault's Tron
  account, the MPC attests that the transfer executed and returned false, and
  after `recordAttestation` `completeDeposit` mints the vault coin to the
  user's wallet and consumes the request.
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
- R4, while that window runs out: a swap whose maximum input the pool cannot
  fill reverts on the router, is attested failed and re-mints the whole maximum,
  fee kept.
- R1 to R3: the withdraw, the supply and the redeem, left unbroadcast past their
  window, are each attested unviable and re-mint the amount, the underlying and
  the shares, fee kept.

`deposit-refund-e2e.test.ts`:

- R5: a deposit of more than the Tron account holds reverts on Tron, is attested
  failed and mints nothing.
- R6: a deposit of the plain test TRC-20 left unbroadcast past its window is
  attested unviable, the Tron node refuses its late broadcast, the user's Tron
  account keeps its tokens and `completeDeposit` mints nothing.

`authorisation-e2e.test.ts`:

- A second identity's `completeDeposit` of another's attested deposit is
  refused, and the depositor completes it.
- A second identity's `completeWithdraw` of another's withdraw attested unviable
  is refused, and the withdrawer is refunded.
- A deposit completed to a recipient that is not the caller mints to the
  recipient's wallet.
- `startDeposit` of a TRC-20 the vault never listed is refused by the vault.
- A second identity's `addAllowedToken` is refused, and the token stays
  unlisted.

`plain-token-e2e.test.ts`, on the plain test TRC-20, whose `transfer` returns
true:

- A deposit mints its coin units.
- The vault's Tron account approves the swap router for the plain token.
- A swap selling the plain token signs its maximum times 1000 and mints the
  change, floored to coin units.
- A withdraw delivers its units times 1000 to a fresh Tron address.

`share-coin-e2e.test.ts`, on the share coins of the lend share token:

- A deposit and a completed supply give the wallet share coins.
- A withdraw of share coins moves its units times 10^12 share base units from
  the vault's Tron account to a fresh Tron address.
- After underlying is donated to the share token, a redeem of fewer shares than
  the supply minted mints more underlying than the supply paid in.

`in-flight-e2e.test.ts`:

- A deposit of the USDT-like token covers two withdrawals and their fees.
- `startWithdraw` refuses the same request in the same window while it is in
  flight, and accepts it one millisecond later.
- Both accepted withdrawals execute, complete and pay the recipient twice.

A spec file runs alone when its path follows the command, and the setup still
runs first. On a fresh stack that is the happy-day spec, or a later spec after
the arrange specs it relies on (each gate shard in
`.github/workflows/tron-vault-test.yaml` lists them); on a stack where the
happy-day spec has passed, a later spec runs alone:

```sh
yarn test:tron-vault:e2e tests/happy-day-e2e.test.ts
yarn test:tron-vault:e2e tests/arrange-initialise-e2e.test.ts tests/authorisation-e2e.test.ts
yarn test:tron-vault:e2e tests/authorisation-e2e.test.ts   # after happy-day passed
```

The `tron-vault-test` CI workflow runs every spec on each pull request it
triggers on, each spec in its own job on a fresh stack, after the arrange specs
it relies on. The whole
suite runs locally, with `yarn test:tron-vault:e2e`, and in CI on a manual
dispatch with `full-suite`.

Against a deployed network, the setup reads the Midnight tip before the first
request and starts every scan of the signet signer's notifications and the
signet responder's responses there, so the shared contracts' long event history
is skipped. A run that resumes a request with `TRON_DEPOSIT_REQUEST_ID` scans
from the first event, since that request's events can sit below the tip, unless
`MIDNIGHT_SIGNET_EVENTS_FROM_BLOCK` names a block at or before that request's.
A value set by hand always wins.

A happy-day run that died after its deposit was started resumes when
`TRON_DEPOSIT_REQUEST_ID` is set to the id the `deposit <id> started.` banner
printed and the happy-day spec runs again as above, with no test filter. A
blank `TRON_DEPOSIT_REQUEST_ID` counts as unset, and one that is not a 32-byte
hex request id fails the deposit test. The run skips `startDeposit` and takes the request
through every later stage: the MPC's signature, the broadcast, the attestation
and `completeDeposit`. A transfer already in a solidified block is not
broadcast again. On a resumed request the broadcast test still requires the
receipt to succeed, and skips the checks that the transfer landed in this run
and paid the vault's Tron account `DEPOSIT_AMOUNT` after this run read its
balance, since the earlier run may have broadcast it. Two cases cannot be
resumed, and need a fresh deposit with `TRON_DEPOSIT_REQUEST_ID` unset:

- A transfer that was never broadcast and whose window (`DEPOSIT_WINDOW_MS`,
  one hour from its timestamp) has passed: the Tron node refuses it with
  `TRANSACTION_EXPIRATION_ERROR` and the broadcast test fails.
- A deposit that `completeDeposit` already consumed: its request has left the
  vault's ledger, so the signature test fails to read it.

### A local vault without the suite

```sh
docker compose --profile tron up -d
yarn setup-local:tron-vault
```

`setup-local` runs the e2e setup's steps outside vitest, so it needs what they
need: the stack running and Nile reachable. It deploys the signer, the
responder, the vault and the Tron test contracts as the e2e setup does, then
configures the vault with the flows `deploy-initialise` runs: `initialise`, the
listings, the fees, the fee recipient, the fee limits, the lend pair and the
router. It prints the outcome of each but the fee limits.

It leaves in `.env`:

- the role wallet seeds it generated, `MPC_SECP256K1_PUBKEY`, and on a
  fakenet run `MPC_ROOT_KEY` and the signer and responder addresses, which the
  setup steps append as they go.
- `MIDNIGHT_VAULT_CONTRACT_ADDRESS`, appended once every circuit is installed.
- at the end, each value of the run that `.env` lacks: `TRON_RPC_URL`,
  `VAULT_DEPLOYER_SECRET_KEY`, `MPC_RESPONSE_KEY`, `TRON_USDT_ADDRESS`,
  `TRON_LEND_SHARE_TOKEN`, `TRC20_ADDRESS`, `TRON_LEND_UNDERLYING`,
  `TRON_LEND_MIN_SUPPLY`, `TRON_TOKEN_FACTORS`, `TRON_ALLOWED_TOKENS`,
  `TRON_SUNSWAP_ROUTER`, `TRON_VAULT_ADDRESS` and `TRON_USER_ADDRESS`.

It only appends. A value `.env` holds differently from the run's stops it with
an error naming the key, and a run that finds every value in `.env` already
appends nothing. `MAINTENANCE_SIGNING_KEY` is not among them: the deploy prints
the ephemeral key it generates (see [The maintenance key](#the-maintenance-key)).
A following `yarn test:tron-vault:e2e` reads the same `.env`, and its
happy-day spec accepts a vault already configured.

## Releasing to npm

One package publishes to npm, and it is the whole published surface of this
example: `@sig-net/midnight-examples-tron-vault-contract`, from
[`contract/`](contract/). It ships the contract's export surface, the
`.compact` source and the compiled `managed/` assets minus the prover keys:
the generated module, the zkir, the verifier keys, the integrity manifest and
the signet signer's generated module. The deploy package stays private.

A release is a tag, `tron-vault-vX.Y.Z` (npm dist-tag `latest`) or
`tron-vault-vX.Y.Z-rc.N` (dist-tag `rc`):

1. Set the contract package to the release version, and commit it. The publish
   refuses to run unless the package reads exactly the tag's version:

   ```sh
   yarn workspace @sig-net/midnight-examples-tron-vault-contract version 1.2.3
   ```

2. Tag that commit and push the tag. A stable tag must point at a commit on
   `main`, and a prerelease tag may come from any branch.
3. The tag starts the
   [`tron-vault-publish`](../../.github/workflows/tron-vault-publish.yml)
   workflow under the `npm-publish` environment, which waits for an approval.
   It compiles the contract with its zk keys, so that the shipped manifest
   hashes them, runs the format, lint, build and unit checks, checks the
   tarball, and publishes with npm provenance. A version already on npm is
   skipped.

The prover keys are published nowhere. Keygen is deterministic under the
[pinned compact toolchain](../../README.md#prerequisites), so a consumer
compiles the shipped `src/tron-vault.compact` with it and checks the result
against the shipped `compiler/contract-manifest.json`, which pins every
artefact's size and sha256.
