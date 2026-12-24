# Midnight Contracts Calling Foreign Chains with Sig Network

> **Night Mode for other blockchains.** Midnight contracts act on foreign chains through the Sig Network MPC, bringing Midnight's privacy to applications already deployed elsewhere. The examples are two vaults: one holds, swaps and lends ERC20 tokens on an EVM chain, the other TRC-20 tokens on Tron.

This project is built on the Midnight Network.

This monorepo holds experimental example contracts for Midnight. They use the Sig Network [Distributed MPC](https://github.com/sig-net/mpc) to execute arbitrary transactions on foreign blockchains, through the [Sign Bidirectional Protocol Flow](#sign-bidirectional-protocol-flow).

The examples demonstrate how to integrate using the following packages:
- [`@sig-net/midnight`](https://www.npmjs.com/package/@sig-net/midnight): the
  client-agnostic protocol library (the shared Compact modules, state readers,
  event decoders, request feed and crypto helpers).
- [`@sig-net/midnight-signer`](https://www.npmjs.com/package/@sig-net/midnight-signer):
  the Signet signer contract an integrating contract notifies of each request.
- [`@sig-net/midnight-responder`](https://www.npmjs.com/package/@sig-net/midnight-responder):
  the Signet responder contract the MPC posts its responses through.
- [`@sig-net/midnight-contract-deploy`](https://www.npmjs.com/package/@sig-net/midnight-contract-deploy):
  deploy tooling for those contracts plus generic Midnight deploy and wallet
  plumbing. Used here by the test harness to deploy the signet signer and the
  responder for the local e2e stack.

## Reading Guide
- Start by reading the [Sign Bidirectional Protocol Flow](#sign-bidirectional-protocol-flow) to understand the fundamentals of the cross chain protocol.
- Then go through the [Integrator Guide](#integrator-guide) to see how to wire your own applications with Sig Network to make cross chain calls.
- Or jump straight into complete [Examples](#examples) to see applications of the protocol.
- Read [DECISIONS.md](DECISIONS.md) for the decisions behind the request machinery of both vaults, and why each was made.

If you are looking for the parts of the Sig Network stack that these examples are built upon, visit:
- [Midnight Integration Protocol and SDK Repository](https://github.com/sig-net/midnight-integration)
- [Sig Network Distributed MPC Repository](https://github.com/sig-net/mpc)

# Examples

Each example is a directory under [`examples/`](examples/) holding up to three packages, split by what the code is: `contract` (required), plus `deploy` and `integration-tests` as warranted.

The examples are what integrators read and copy. Shared repo-private plumbing lives under [`packages/`](packages/): `lib` holds the runtime helpers the examples import (wallets, providers, transaction build and submit), and `test-harness` the test-only utilities behind the e2e suites (stack bring-up, wallet funding, the setup pipeline).

> ## ⚠️ CAUTION ⚠️
>
> These are example applications for educational and experimental purposes.
> Use at your own risk and expect rapid iteration.

| Example | What it demonstrates | Flow walkthroughs |
|---|---|---|
| [ERC20 Vault](examples/erc20-vault/README.md) | A Midnight vault holding, swapping (Uniswap) and lending (Aave) ERC20 tokens on an EVM chain. | [deposit](examples/erc20-vault/docs/deposit/deposit.md), [withdraw](examples/erc20-vault/docs/withdraw/withdraw.md), [swap](examples/erc20-vault/docs/swap/swap.md), [supply](examples/erc20-vault/docs/supply/supply.md), [redeem](examples/erc20-vault/docs/redeem/redeem.md) |
| [Tron Vault](examples/tron-vault/README.md) | A Midnight vault holding, swapping (SunSwap V3) and lending (an ERC-4626 share token) TRC-20 tokens on Tron. | |

# Sign Bidirectional Protocol Flow

This Sig Network Protocol Flow brings foreign blockchain assets and functionality to contracts on Midnight. Contracts record signature requests that the Sig Network MPC signs. dApps relay signed transactions to foreign chains and the MPC attests their execution outcomes back to Midnight. Then contracts complete cross chain interactions with in-circuit validation of the MPC foreign execution attestation.

The protocol is best understood in 5 steps:

![The sign bidirectional protocol flow: five steps between a dApp, contracts on Midnight, the Sig Network MPC and a foreign blockchain](./docs/sign-bidirectional-flow.drawio.png)

1. A user interacts with a dApp, which starts a cross chain interaction by calling a circuit on a contract on Midnight that has integrated with Sig Network.
2. The MPC network, watching for events on the Signer contract, picks up the emitted **SignBidirectionalEvent** (which carries the **SignBidirectionalEventNotification**) and honours the signature request it points to.
3. The integrating dApp, watching for events on the Responder contract, picks up the emitted **SignatureRespondedEvent** and relays the fully signed transaction to the foreign chain.
4. The MPC network observes the outcome of the signed transaction in final blocks of the foreign blockchain and posts an attestation thereof back to Midnight.
5. The integrating dApp collects the execution output and its attestation and submits both back to the integrating contract, completing the cross chain interaction.

Consult the [protocol documentation in the Midnight integration repository](https://github.com/sig-net/midnight-integration/blob/main/README.md#sign-bidirectional-protocol-flow) for a more detailed description of the protocol including:

- MPC key derivation and signing
- MPC discovery and verification of the Sign Bidirectional Event signature requests
- MPC & Client foreign transaction execution output recovery (including failed transaction flow)
- MPC foreign transaction execution attestation
- Handling foreign transaction execution failure

# Integrator Guide

Integrating a contract on Midnight with the Sig Network MPC requires 4 once-off setup
steps and 5 per-request runtime steps.

Setup entails:
1. Installing `@sig-net/midnight` into your project.
2. Importing the Signet Compact module into your contract.
3. Declaring the required protocol state in your ledger: the `SignBidirectionalEventMapV1` your requests live in, the `SignetSigner` reference your circuits invoke via cross contract call to notify the MPC of requests, the `mpcResponseKey` your circuits verify attestations against, and `lastSeen`, a `NumberedSet` whose counter is the highest target-chain height the contract has accepted and which numbers each request with that height when the MPC is asked to sign it, so that an attestation from a block at or below a request's number is recognised as stale.
4. Setting the contract's own `mpcResponseKey` with an initialisation circuit call after deploy (its derivation takes the contract's address as input, which exists only once the contract is deployed).

At runtime you integrate the [Sign Bidirectional Protocol Flow above](#sign-bidirectional-protocol-flow):
- **Steps 1** and **5** are circuits on your contract.
- **Steps 2** and **4** are performed by the MPC. **Step 3**, and the watching for the MPC's posts from steps 2 and 4, are off-chain client/dApp/relayer code built on the readers and helpers in `@sig-net/midnight`.

Consult the [Integrator Guide documentation](https://github.com/sig-net/midnight-integration/blob/main/README.md#integrator-guide) in the Midnight integration repository for a more detailed description of how to integrate.

# Contributor Guide

First install the [Prerequisites](#prerequisites), then get set up for contributing by getting both test layers green: the offline unit tests, then the end to end integration suites.

Every change must also pass the linter and the formatter, which CI enforces on every pull request. One ESLint flat config (`eslint.config.js`) and one Prettier config (`.prettierrc.json`) at the repo root cover all packages, so there is nothing to configure per package. In VS Code, install the two recommended extensions the editor offers on first open (`dbaeumer.vscode-eslint` and `esbenp.prettier-vscode`) and both run on save.

## Compiling, Building and Running Unit Tests

Packages can be compiled (with or without generating zk keys), built and unit tested either independently or together. Only contract packages have a compile step, and only they have a zk compile option. Unit tests run offline against a simulated Midnight runtime, so zk keys are not needed before running them.

From the root of the repository:

```sh
# Install all dependencies for all workspace members once to start.
# Run this from the repository root.
yarn install

## --- Compile, build or test: All packages (whole workspace, from repository root) ---

# Quick compile: all packages (checks syntax and generates circuits)
# Runs the compact compiler for each package without generating zk keys (compiler output in the package's src/managed/)
yarn compile

# Longer compile: all packages that require zk keys (checks syntax, generates circuits and zk keys)
# Runs the compact compiler with zk keys for each package that has a :zk option (compiler output in the package's src/managed/)
yarn compile:zk

# Test: all packages (offline unit tests, typechecking is 'yarn build')
# Requires 'yarn compile' to have been run (zk keys not required for unit testing).
yarn test

# Build: all packages (typecheck)
# Requires 'yarn compile' to have been run (packages typecheck against the
# compiler's generated src/managed/ output, no zk keys required).
yarn build

## --- Linting and formatting: All packages (whole workspace, from repository root) ---

# Check formatting (Prettier). Needs nothing compiled.
yarn format:check
yarn format        # rewrite files in place

# Lint (ESLint + typescript-eslint, type-aware).
# Requires 'yarn compile': the rules read the generated src/managed/ types,
# the same reason 'yarn build' needs it.
yarn lint
yarn lint:fix      # apply every autofix

## --- Check, compile, build or test a single example independently ---

# An example's CI job runs its format:check:, compile: and lint: scripts in that
# order. The format and lint scripts cover the example, packages/ and the root
# files, never another example's folder.

# The erc20-vault example (contract + deploy + integration-tests packages):
yarn format:check:erc20-vault  # needs nothing compiled
yarn compile:erc20-vault
yarn lint:erc20-vault          # requires 'yarn compile:erc20-vault'
yarn compile:erc20-vault:zk  # generates the vault contract's zk keys
yarn test:erc20-vault        # requires at least 'yarn compile:erc20-vault'
yarn build:erc20-vault       # requires 'yarn compile:erc20-vault'

# The erc20-vault example can also be deployed and initialised. Unlike the
# offline commands above, these need a full local stack running and a
# populated .env: see the 'Integration Tests' section below for that setup.
yarn deploy:erc20-vault             # deploy a vault, requires 'yarn compile:erc20-vault:zk'
yarn deploy-initialise:erc20-vault  # deploy + the deployer-gated initialise and allowed ERC20s (remote networks)
yarn initialise:erc20-vault         # initialise an already-deployed vault (recovers a half-done run)
yarn add-allowed-tokens:erc20-vault # allow the ERC20s EVM_ALLOWED_TOKENS lists on an initialised vault

# The tron-vault example (contract + deploy + integration-tests packages):
yarn format:check:tron-vault   # needs nothing compiled
yarn compile:tron-vault
yarn lint:tron-vault           # requires 'yarn compile:tron-vault'
yarn compile:tron-vault:zk   # generates the vault contract's zk keys
yarn test:tron-vault         # requires at least 'yarn compile:tron-vault'
yarn build:tron-vault        # requires 'yarn compile:tron-vault'

# The tron-vault example can also be deployed and configured. Like the
# erc20-vault deploy commands, these need a full local stack running and a
# populated .env: see the 'Integration Tests' section below for that setup.
# The Tron Vault README's 'Deploying' section covers each one.
yarn setup-local:tron-vault        # the e2e setup plus the configure on the local stack, values appended to .env
yarn deploy:tron-vault             # deploy a vault, requires 'yarn compile:tron-vault:zk'
yarn deploy-initialise:tron-vault  # deploy + every configure command, all inputs checked first (remote networks)
yarn resume-deploy:tron-vault      # install the circuits a failed deploy left missing on MIDNIGHT_VAULT_CONTRACT_ADDRESS
yarn record-contract-address:tron-vault --network <id> --address <hex>  # record a deployed address in the contract package
yarn initialise:tron-vault         # the deployer-gated one-shot initialise of a deployed vault
yarn add-allowed-tokens:tron-vault # list the TRC-20s TRON_ALLOWED_TOKENS names on an initialised vault
yarn set-token-fees:tron-vault     # reprice a listed token
yarn set-fee-recipient:tron-vault  # move the fees to another recipient
yarn set-fee-limits:tron-vault     # replace the Tron fee limits of the vault's own transactions
yarn set-lend-pair:tron-vault      # pair a listed underlying with its ERC-4626 share token, once
yarn set-swap-router:tron-vault    # pin the SunSwap V3 router, once
```

Scripts targeting a particular example carry that example's directory name in full (e.g. `compile:erc20-vault`, `compile:tron-vault`), so each example's scripts form one family named after it, and every example has the `format:check:`, `compile:` and `lint:` scripts its CI job calls. The task prefix decides which of the example's packages run: `test:` and `build:` fan out over every package the example has, `compile:` reaches only its contract package, `format:check:` and `lint:` reach every file outside the other examples' folders, and the deploy and configuration tasks (`deploy:`, `initialise:`, `set-token-fees:` and the like) only its deploy package.

## Integration Tests

The e2e integration test suites need a local stack of services. Plain `docker compose up -d` from the root of the repository starts the Midnight services alone (node, indexer and proof server). Each example adds the chain it targets through its Compose profile, and its test setup starts the fakenet MPC responder itself.

With an example's stack running, its e2e suite runs from the root:

```sh
# --- The erc20-vault example ---
# Its stack forks Sepolia: first populate a minimal .env at the repository root
# with at least SEPOLIA_FORK_RPC_URL, an archive-capable Sepolia RPC (see .env.example).
docker compose --profile evm up -d                     # Midnight plus the local EVM chain
# The first run's setup pipeline generates the vault's zk proving keys itself
# (~10 min), so there is no need to run 'yarn compile:erc20-vault:zk' first.
yarn test:erc20-vault:e2e                              # every spec in the suite but the race
yarn test:erc20-vault:e2e tests/happy-day-e2e.test.ts  # one spec file
# The race spec runs by hand alone, after happy-day (about 50 min): CI and
# 'yarn test:erc20-vault:e2e' leave it out.
yarn test:erc20-vault:e2e:race                         # happy-day, then the race

# --- The tron-vault example ---
docker compose --profile tron up -d                    # Midnight plus the local Tron dev chain
# The setup pipeline generates the vault's zk proving keys itself and reads
# SunSwap's bytecode from Nile, so a clean run needs Nile reachable.
# Its CI runs every spec, each in its own parallel job after the arrange specs it needs.
yarn test:tron-vault:e2e                               # every spec in the suite
yarn test:tron-vault:e2e tests/happy-day-e2e.test.ts   # one spec file
```

For more detail on each example and on running its e2e suite, see its README: the [ERC20 Vault README](examples/erc20-vault/README.md) (a fresh-clone walkthrough, expected timings and failure recovery) and the [Tron Vault README](examples/tron-vault/README.md).

# Prerequisites

| Prerequisite | Version | Check With | Where to Get It |
| ------- | ------| ------  |----------- |
| Node | ≥ 22 | `node --version` | [nodejs.org](https://nodejs.org) or your version manager (nvm, fnm, …) |
| Yarn 4 (via Corepack) | 4.x | `corepack enable && yarn --version` | Corepack ships with Node. The repo's `packageManager` field pins the Yarn version |
| Compact toolchain | compiler 0.38.0-rc.1 | `compact compile --version` → `0.38.0-rc.1` | Install the `compact` launcher per [Midnight's docs](https://docs.midnight.network/), then the compiler as [Installing the Compact compiler](#installing-the-compact-compiler) shows |
| A docker environment | any recent engine | `docker --version` | [Docker Desktop](https://www.docker.com/products/docker-desktop/) (macOS/Windows) or your distro's engine, with **≥ 16 GB RAM allocated** (see note) |
| Docker Compose v2 | ≥ 2.x | `docker compose version` | Included with Docker Desktop, plugin package on Linux |

**NOTE:** the compiler is part of the pinned ledger-9 matched set (compiler,
node, indexer, proof server). Compile your own contracts with exactly that
release: the Compact runtime accepts a cross-contract callee only when its
compiled verifier keys match the keys deployed on chain.

**NOTE:** the Midnight proof server is quite heavy. Allocate at least 16 GB of
RAM to your docker environment, otherwise expect to restart the tests multiple
times as the proof server hangs.

## Installing the Compact compiler

The `compact` launcher 0.5.3 does not list compactc 0.38.0-rc.1, so `compact update 0.38.0-rc.1` on its own fails with `Couldn't find version 0.38.0-rc.1`. Unpack the release archive where the launcher keeps its versions, and `compact update` then makes it the default. Set `COMPACTC_TARGET` to your platform's archive suffix: `x86_64-unknown-linux-musl`, `aarch64-unknown-linux-musl`, `x86_64-darwin` or `aarch64-darwin` (the archives are on the [LFDT-Minokawa/compact releases](https://github.com/LFDT-Minokawa/compact/releases/tag/compactc-v0.38.0-rc.1) page):

```sh
COMPACTC_TARGET=x86_64-unknown-linux-musl
COMPACTC_DIR="${COMPACT_DIRECTORY:-$HOME/.compact}/versions/0.38.0-rc.1/$COMPACTC_TARGET"
mkdir -p "$COMPACTC_DIR"
curl -fsSL -o compactc.zip "https://github.com/LFDT-Minokawa/compact/releases/download/compactc-v0.38.0-rc.1/compactc_v0.38.0-rc.1_$COMPACTC_TARGET.zip"
unzip -qo compactc.zip -d "$COMPACTC_DIR"
rm compactc.zip
compact update 0.38.0-rc.1
compact compile --version
```

The last line prints `0.38.0-rc.1 (cdf873dcc 2026-12-11)`. Never run a bare `compact update`: it installs the latest stable compiler, whatever it is, and the compile scripts use the launcher's default.
