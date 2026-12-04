# ERC20 Vault, flushless

> ⚠️ **CAUTION:** an example for educational and experimental purposes, built on an
> unreleased compiler feature. Use at your own risk and expect rapid iteration.

A minimal copy of the [ERC20 Vault](../erc20-vault/README.md) with deposit and withdraw only,
and no flush step. It shows how the `NumberedSet` ledger ADT of
[LFDT-Minokawa/compact pull request 954](https://github.com/LFDT-Minokawa/compact/pull/954)
lets transactions proved against the same ledger state land one after another, where the
ERC20 Vault has to funnel every change to its shared values through `flushQueue`.

## The two shared values

Every vault request shares two values with every other request: the vault EVM account's next
nonce, which each withdrawal signs at, and the highest EVM block height the vault has seen
attested, which bounds the attestations a request accepts. A circuit that reads such a value
pins it in its proof, so the proof fails if another transaction changes the value first. The
ERC20 Vault keeps both values in ledger cells and lets only `flushQueue` touch them.

This vault keeps each value as the counter of a `NumberedSet`. Its circuits insert into, raise
and decrement those counters but never read them, and the ledger applies those operations to
whatever state it finds when the transaction lands:

| Value | Ledger field | Written by |
|---|---|---|
| The vault EVM account's next nonce | `vaultNonces` | `startWithdraw` numbers its request index with the counter (`insert`), which also advances it. `sendWithdraw` signs at that number (`lookup`). |
| The highest attested EVM height | `lastSeen` | Each send numbers its request id with the counter (`insert`, then `decrement(1)` to take back the advance). `queueAttestation` raises the counter to the attested height (`raiseTo`) and accepts only attestations above the request's number. |

A key's number never changes while the key is in the set, so reading it (`lookup`, `member`)
conflicts with nothing.

## What the tests show

- The contract package's simulator tests replay one transaction's public transcript onto the
  state another left, as the ledger does: two withdrawal starts take consecutive nonces in
  landing order, a send records the highest height at the moment it lands, and attestations
  raise the height to their maximum in either order. Making `startWithdraw` read
  `vaultNonces.read()` makes the replay fail.
- The e2e suite runs two wallets (the `user` and `bearer` role wallets) through a deposit and a
  withdrawal each on the local stack. The deposit starts, the sends, the attestations and the
  withdrawal starts are each built for both wallets against one ledger state and landed in
  turn, so the second of each pair lands on a ledger the first has already changed.

What `NumberedSet` does not cover: the ledger fixes a call's gas by measuring its transcript
against the state it was built on, and the cost of a write depends on the shape of the map it
changes. Two deposit completes built against one state therefore fail on the local chain (the
second runs out of gas in its fallible segment), and so does a pair of sends while the vault
holds other open deposits. The contract package's "gas declared against the shared state"
tests pin this, and the e2e suite lands its completes each built after the previous one.

## The compiler

`NumberedSet` is not in a released compiler. The pull request's own compiler targets
compact-runtime 0.22, which no published midnight-js places on a ledger era, and its change is
compiler-only, so this example compiles with compactc 0.36.0 (the release this repository
pins) with the pull request's compiler changes applied from
[`numbered-set-on-compactc-0.36.0.patch`](contract/scripts/numbered-set-on-compactc-0.36.0.patch).
The example then runs on compact-runtime 0.21.0 like the rest of the workspace.

[`contract/scripts/compactc.sh`](contract/scripts/compactc.sh) builds that compiler, and the
zkir-v3 of the same tag it needs for proving keys, with [Nix](https://nixos.org) on first use
and caches them under `~/.cache/erc20-vault-flushless`. Set `NUMBERED_SET_COMPACTC` to use a
compactc of your own instead. Nix needs no other configuration: the script enables flakes for
its own calls.

## Running it

From the repository root, after `yarn install`:

```sh
yarn compile:erc20-vault-flushless   # no zk keys: enough for build and the simulator tests
yarn test:erc20-vault-flushless      # simulator tests (the e2e spec skips offline)
yarn test:erc20-vault-flushless:e2e  # the e2e suite against the local stack (generates zk keys first)
```

The e2e suite needs the local stack of the [ERC20 Vault](../erc20-vault/README.md) and reads
the same repository-root `.env`, under the same names, so one `.env` holds one vault at a
time: `MIDNIGHT_VAULT_CONTRACT_ADDRESS` names either this example's vault or the ERC20
Vault's.

The deploy package's entrypoints deploy and initialise a vault outside the suite:

```sh
yarn deploy-initialise:erc20-vault-flushless  # deploy, then the deployer-gated initialise
yarn initialise:erc20-vault-flushless         # initialise a deployed vault (recovers a half-done run)
```

Both read `EVM_RPC_URL` (or `EVM_CHAIN_ID`) for the chain the vault signs for.

## Layout

| Package | What it holds |
|---|---|
| [`contract/`](contract/) | The Compact contract, its witnesses, ledger reads and simulator tests. |
| [`deploy/`](deploy/) | The split deploy and the deployer-gated `initialise`, as typed functions with thin entrypoints. |
| [`integration-tests/`](integration-tests/) | The flows (`src/flows/`), the setup pipeline and the e2e spec. |
