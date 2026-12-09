# Tron Vault

This example bridges TRC-20 tokens from Tron into shielded tokens on Midnight,
through a Midnight contract (the vault) whose Tron transactions the Signet MPC
network signs and executes.

> ## ⚠️ CAUTION ⚠️
>
> This example application is for educational and experimental purposes.
> Expect rapid iteration.
> **Use at your own risk.**

## What it does

The deployer deploys the vault, runs the one-shot `initialise` (the vault's
Tron address, the MPC response key, the starting Tron height and the USDT
address) and lists each token a deposit may use with `addAllowedToken`.

A deposit moves a depositor's TRC-20 tokens into the vault's Tron account and
mints the matching vault coins on Midnight.
A Tron transaction has no nonce, so the whole request is known when it starts:
`startDeposit` builds the transfer the MPC will sign from the depositor's own
derived account, computes its request id, and stores the request under that id.
From then on the request id is the only key.
`flushQueue` moves the request into the queue's output buffer, recording the
last Tron height the vault has seen, and `sendDeposit` notifies the MPC.
The client broadcasts the signed transaction on Tron, and `queueAttestation`
records the MPC's signed verdict, which the next flush folds in.
Finally `completeDeposit`, proven by the depositor alone, mints the coins when
the transfer executed and succeeded.
An identical request (same token, amount, transaction fields and depositor) is
refused while the first is in flight, and the client retries with a fresh
timestamp.

The contract is [`contract/src/tron-vault.compact`](contract/src/tron-vault.compact).

## Package layout

| Package | What it is |
|---|---|
| [`contract/`](contract/) | The Compact contract, its witnesses and the browser-safe client surface (ledger reads, the queue's flush helpers, the ledger path of the deposit events), with simulator unit tests. |
| [`deploy/`](deploy/) | Deploying the vault, `initialise` and listing allowed tokens, as typed functions taking an environment map with thin CLI entrypoints over them, plus the Node binding and provider set the tests share. |
| [`integration-tests/`](integration-tests/) | The flows of a deposit (`src/flows/`), the setup pipeline that deploys the whole stack, and the happy-day e2e spec. |

## What it leaves out

Withdrawing from the vault, lending, and fees: this example holds
initialisation and deposit alone.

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

The e2e spec runs against the local Docker stack: a Midnight node, indexer and
proof server, and a Tron dev chain, with no EVM chain.

```sh
docker compose --profile tron up -d
yarn test:tron-vault:e2e
```

The fakenet MPC responder sits behind the `fakenet` profile: the test setup
starts it itself once its hand-off values are in `.env`.
The setup also compiles the contract with proving keys, deploys the signer,
the responder, the vault and a test TRC-20, and funds the depositor's derived
Tron account. It appends the wallet seeds, the MPC root key and its public key,
and the addresses of the signer, the responder and the vault to `.env`, so that
a later run reuses the same contracts. The test TRC-20 stays out of `.env`, and
a later run on a kept stack deploys it again.
