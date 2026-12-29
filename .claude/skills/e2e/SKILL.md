---
name: e2e
description: Run the erc20-vault example's e2e suite (examples/erc20-vault/integration-tests)
  against the local docker stack, from a fresh clone to a green suite, reruns
  against kept contract addresses, or clean redeploys after a circuit change,
  including the fakenet MPC responder hand-off. Use whenever running,
  re-running, or re-deploying the example e2e stack.
---

# e2e: run the erc20-vault example suite

This runbook is plain markdown on purpose: any agent or human can follow it,
not just Claude Code. It assumes NOTHING beyond a clone of this repository.
Follow the quickstart top to bottom and a bare checkout ends at a green
suite (303 tests: sixteen e2e specs carrying 130, plus eleven offline
specs carrying 173). The race spec (`race-e2e`, 10 tests) is not part of
`yarn test:erc20-vault:e2e` and runs by hand, see the ground rules. The
pipeline itself (globalSetup steps + flow test
files) lives in `examples/erc20-vault/integration-tests/`. Setup (compile,
deploy, key and address derivation, responder hand-off) runs in vitest
globalSetup before ANY flow file (including single-file runs), and flow files
run one at a time in the order pinned by that package's `vitest.config.ts`.

## Fresh-clone quickstart (zero to green)

Run everything from the repo root, in this order:

```sh
corepack enable                # yarn 4 via the packageManager field
yarn install                   # NEVER from inside a member package
compact update 0.38.0          # the pinned compiler: see the toolchain note
yarn compile                   # run before the e2e
docker compose --profile evm up -d   # node :9944, indexer :8088, proof server :6300, anvil :8545
yarn test:erc20-vault:e2e > e2e-run.log 2>&1 &        # BACKGROUND it, watch the log
```

The first run's setup pipeline performs the ~10-minute zk keygen itself (its
skip conditions, a deployed contract address in `.env` or CI's
`TRUST_PREBUILT_ZK_KEYS` cache contract, never hold on a fresh clone), so do
NOT run `yarn compile:erc20-vault:zk` separately first: the setup recompiles
regardless and you pay keygen twice. On a 16 GB machine one of CI's gate
shards (happy-day plus up to three specs, keygen and fresh deploys included)
takes 17–21 minutes from stack start, and the whole suite takes longer.

**Toolchain note:** the compiler is pinned to 0.38.0 and the launcher to
`compact-v0.6.0` (in `.github/actions/example-setup/action.yml` and
`AGENTS.md`). A bare `compact update` installs whatever stable is latest, which
drifts from the pin and changes every compiled key. `compact update 0.38.0`
installs the pin as the root README's "Installing the Compact compiler" shows.
If `compact` itself is missing, use the `Install the compact toolchain` step of
`.github/actions/example-setup/action.yml`: it fetches the launcher installer
and the compactc archive by exact URL with a sha256 check, unpacks the archive
into the launcher's `versions/0.38.0`, then runs `compact update 0.38.0` and
`compact compile --version`.

One value MUST be in `.env` before the stack comes up: `SEPOLIA_FORK_RPC_URL`
(an ARCHIVE Sepolia RPC, e.g. `https://sepolia.gateway.tenderly.co`). The
compose anvil forks Sepolia from it so the real Uniswap V3 deployment and real
USDC are present. Without it anvil is a bare chain and the suites fail dealing
tokens. Archive matters for `admin-replace-nonce-e2e`: the fakenet locates the
block that consumed the replaced nonce by bisecting the account nonce over chain
history, and a pruned RPC (publicnode) fails that read with "state at block #N
is pruned", so the unviable attestation never posts and the spec times out.
(`SEPOLIA_FORK_BLOCK` is optional: pin a block for determinism.) Everything else the setup pipeline creates:
it appends the generated wallet seeds (root + the deployer/user/mpc
responder/bearer roles, funded from root), the MPC public key it derives from
the root key (`MPC_SECP256K1_PUBKEY`) and the fakenet hand-off values
(`MPC_ROOT_KEY`, `MIDNIGHT_SIGNER_CONTRACT_ADDRESS`, `MIDNIGHT_RESPONDER_CONTRACT_ADDRESS`) plus prints a ready-to-paste
block with everything else it deployed/derived. Appends are append-only:
existing lines are never modified, and a value that conflicts with the shell
environment is a hard error, not an overwrite. On the Sepolia-forked anvil
(chain id 11155111) a fresh DEPLOY runs green in ONE pass: the derived accounts
are dealt ETH + real USDC via anvil cheatcodes, and the setup starts the fakenet
responder itself mid-run. The FLOW files are another matter: on a
16 GB Docker VM expect the proof server to be OOM-killed at some proving leg
partway through the flow files. Docker restarts it and the flows retry the
proof, so the suite normally carries on. If the retries run out (see "Reading
failures"), recover per the playbook.

After the run, add the lines of the setup's printed `.env` block that `.env`
does not hold yet (the setup appends both contract addresses itself) so the
next run is a fast rerun against kept contracts.
`MIDNIGHT_VAULT_CONTRACT_ADDRESS` is already there: the setup appends it the
moment the vault's base deploy is submitted, and a rerun with it
set resumes the circuit installs the previous run left missing (a no-op on a
vault with every circuit).

## Modes

- **`/e2e`** (default): rerun against the addresses already in `.env`.
  Setup steps log `SKIPPED: …` and run no compiles or deploys.
- **`/e2e redeploy`**: a circuit changed (any `.compact` edit that alters a
  circuit, struct layout, or the request-id hash domain): comment out
  `MIDNIGHT_VAULT_CONTRACT_ADDRESS`, `MIDNIGHT_SIGNER_CONTRACT_ADDRESS`,
  `MIDNIGHT_RESPONDER_CONTRACT_ADDRESS`,
  `MPC_RESPONSE_KEY`, `EVM_VAULT_ADDRESS`, `EVM_USER_ADDRESS`
  in `.env`, then rerun. `MPC_RESPONSE_KEY`, `EVM_VAULT_ADDRESS` and
  `EVM_USER_ADDRESS` all derive from the vault's contract address, so a stale
  one left set stops the run with a mismatch error rather than being used.
  The whole redeploy completes in ONE run: setup re-compiles (zk keygen,
  ~10 min, background the run), redeploys, re-derives, re-funds, and
  `--force-recreate`s the responder automatically. Afterwards, update `.env`
  with the freshly printed values and delete the commented-out lines.
  (The derived EVM accounts move on a redeploy: `EVM_VAULT_ADDRESS` and
  `EVM_USER_ADDRESS` are epsilon-derived from the vault contract address,
  but on the local chain the new accounts are simply funded by setup,
  nothing needs sweeping.)

## Ground rules (violating these wastes 10+ minutes per mistake)

- Run the suite from the repo root: `yarn test:erc20-vault:e2e` (the whole
  suite but the race spec) or `yarn test:erc20-vault:e2e tests/<spec-file>`
  for one spec (the setup pipeline still runs first, and extra args pass
  through to vitest).
- **The race spec runs by hand only**: `yarn test:erc20-vault:e2e:race` runs
  `happy-day-e2e` then `race-e2e`, about 50 minutes from stack start (opening
  its 40 other withdrawals takes about 33 of them). Neither CI nor
  `yarn test:erc20-vault:e2e` runs it. On a live local node it fails at its
  attestation race: the node refuses the second raced `recordAttestation` at
  pre-dispatch with `ran out of gas budget`, while both raced starts and both
  raced sends land. That failure is the measured result, not a broken stack.
- **Background any run that may zk-compile or deploy** (fresh clone,
  redeploy): `> logfile 2>&1 &`, then watch the log. Never sit on a
  foreground call with a short timeout: keygen alone is ~10 minutes.
- **Never set `STEP_THROUGH=1` in an unattended run**: it waits for Enter on
  the terminal (`/dev/tty`) between setup steps and between tests, so a
  background run stops there and a run without a terminal fails.
- The suite is `vitest --bail 1` and the spec files run serially in a pinned
  order: it stops at the first failure.
- Expected per-spec test counts, in run order: `happy-day-e2e` **15**,
  `arrange-initialise-e2e` **1**,
  `allowed-tokens-e2e` **7**, `deposit-withdrawal-failure-refund` **9**,
  `deposit-claimant-not-caller` **6**, `false-claimer` **6**,
  `bearer-transfer` **10**, `approve-e2e` **14**,
  `arrange-router-approval-e2e` **1**, `arrange-stata-approval-e2e` **1**,
  `swap-e2e` **8**,
  `supply-redeem-e2e` **13**, `supply-refund-e2e` **9**,
  `swap-refund-e2e` **8**, `redeem-refund-e2e` **10**,
  `admin-replace-nonce-e2e` **12**, then the eleven unpinned offline specs
  (**173**) last. 303 total. `race-e2e` **10** runs last in its own script,
  after `happy-day-e2e`. The three
  `arrange-*` specs are what a CI shard runs instead of happy-day or approve.
  After those in a full run they find the vault initialised and the
  allowances granted, and skip their round trips. The setup
  pipeline verifies Uniswap and the stataUSDC wrapper are deployed on the fork,
  so a fork missing either fails the run at setup rather than mid-spec.
- **Wallets are role wallets funded from ROOT at setup.** The setup's
  wallet steps resolve/generate `ROOT_SEED` plus the role seeds
  (`DEPLOYER_SEED`, `USER_SEED`, `MPC_RESPONDER_SEED`, `BEARER_SEED`),
  persist generated ones to `.env` (append-only), and fund each role from
  root with dust-registered NIGHT (on the local chain root is the genesis
  mint wallet, so this is fully automatic, and on a deployed network the
  first run stops printing root's NIGHT address to faucet-fund). Roles are
  provisioned by runtime NIGHT funding: on the node 2.0.0-rc.4 line a runtime
  NIGHT transfer or registration does not brick a wallet's dust spend proofs
  (error 170). Receive-only test wallets (`…42`, `…43`) need no funding at all.
- Every test from the first signature poll onward needs the **fakenet MPC
  responder running** with the CURRENT contract addresses. See the next
  section. A signature/attestation poll timing out while earlier contract
  calls passed almost always means the responder is down or watching stale
  addresses.
- Give the Docker VM **16 GB**: a single completeDeposit/settle proof peaks above
  12 GiB inside the proof server (see the OOM playbook below).
- On a 16 GB VM, **restarting the proof server between spec files is the
  DEFAULT cadence, not just OOM recovery**: the OOM consistently hits a
  proving leg once the same server instance has already served several
  proofs (observed on completeDeposit legs).
  For an attended run: `yarn test:erc20-vault:e2e tests/<spec-file>` per
  file in the pinned order, `docker restart midnight-proof-server` between
  files (only while the responder log is quiet, see the responder-killed
  bullet under "Reading failures"). An unattended full-suite invocation is
  fine too: just expect to apply the OOM playbook when it interrupts.

## The fakenet responder

The `fakenet` compose service (`ghcr.io/sig-net/fakenet`, version pinned in
`docker-compose.yaml`, built from
sig-net/solana-signet-program, Midnight-only via `DISABLE_SOLANA`) is the MPC
stand-in: it polls the signet signer's emitted notification events via the
indexer, signs EVM transactions with keys derived from `MPC_ROOT_KEY`, and
posts responses to the signet responder through the proof server.

- **Managed by setup (default):** the setup's hand-off steps append
  `MPC_ROOT_KEY`, `MIDNIGHT_SIGNER_CONTRACT_ADDRESS` and
  `MIDNIGHT_RESPONDER_CONTRACT_ADDRESS` to `.env` and run
  `docker compose --profile fakenet up -d fakenet`, with `--force-recreate`
  exactly when values newly landed in `.env` (recreate re-reads `.env` AND
  resets the responder's container-local LevelDB state). A running responder
  with current values is left untouched.
- **The service is profiled**, as is `evm` (profile `evm`): a plain
  `docker compose up -d` starts neither. A plain `docker compose down`
  removes every service of the project, both of these included.
- **Healthy startup check:** `docker logs fakenet-responder` prints
  `MidnightMonitor: polling signet signer events at <signet address>`.
  Verify the address matches your `.env`.
- **Responder development:** set `FAKENET_MANAGED=0` so setup leaves the
  responder (and `.env`) alone, and run it yourself (`yarn response` in a
  solana-signet-program checkout, with the current signet address and root
  key in its config).
  Then a poll timeout is YOUR restart to do.
- **Prover/verifier parity is by construction here:** the signet signer is
  always deployed from the published `@sig-net/midnight-signer`, the same
  package the fakenet image proves with. Parity only breaks when a yarn link
  against a local protocol checkout is active AND that checkout's signet
  signer diverges from the published package. In that case bind-mount the
  checkout's `signet-signer/src/managed` over the responder's keys in the
  `fakenet` compose service. While a link is active, run the suite under
  `NODE_OPTIONS=--experimental-transform-types`: the published deploy package
  imports the linked SDK's TypeScript source natively through Node.

## Running against the real MPC (a deployed network)

The vault README's "Running against the real MPC on a deployed network"
section is the runbook, the same on every deployed network (preview, preprod,
mainnet). The setup pipeline switches modes on `MPC_ROOT_KEY`
(`mpcKind` in the test harness): absent on a deployed network, the run faces a
real MPC named by `MPC_SECP256K1_PUBKEY` (NEAR `secp256k1:<base58>` or SEC1
hex, canonicalised to `0x04…`, the SDK's published key filling it in when
unset), takes the signet signer the SDK publishes for the network instead
of deploying one, skips the fakenet hand-off on its own, and skips anvil dealing on a
non-anvil `EVM_RPC_URL` (fund the printed derived accounts by hand, `STEP_THROUGH=1`).
Execution outputs come from `debug_traceTransaction` on `EVM_RPC_URL` on every
network, and under `RESPOND_OUTPUT_SOURCE=evm-node` (the default) the setup
step "verify EVM_RPC_URL serves debug_traceTransaction" refuses an endpoint
without it. Every attestation poll can instead download the attested
bytes from the MPC's output cache, and the setup then skips that check:
`RESPOND_OUTPUT_SOURCE=mpc-cache`, reading the cache the SDK publishes for the
network (`getMpcOutputCacheUrl` in `@sig-net/midnight`) unless
`MPC_OUTPUT_CACHE_URL` overrides it (the cache's URL down to the MPC's object
prefix; the poll appends `/<network>/<signet address>/<request id>.bin`). On
the local stack no cache is published, so set
`MPC_OUTPUT_CACHE_URL=http://127.0.0.1:3040/v1/fakenet`, the compose fakenet's
simulation. Five specs sign as the vault
and are fakenet-only (`deposit-withdrawal-failure-refund`,
`deposit-claimant-not-caller`, `false-claimer`, `supply-refund-e2e`,
`redeem-refund-e2e`): they re-derive the vault key from `MPC_ROOT_KEY`. The
other nine never sign as the vault. Start only the
`proof-server` compose service for such a run, and start with one deposit
round trip, not the whole spec:
`STEP_THROUGH=1 yarn test:erc20-vault:e2e tests/happy-day-e2e.test.ts -t "initialise|[dD]eposit|sweep"`
(vitest's `-t` is a case-sensitive regex over the full test title; this one
keeps happy-day's 8 initialise + deposit tests and skips its 7 withdraw tests).

## Reading failures

- **`connect ECONNREFUSED 127.0.0.1:6300` mid-settle**, after
  `proof server …: connection lost on attempt N, retrying` warnings: the proof
  server was OOM-killed and was not back before the third attempt (Docker
  restarts it on its own, `restart: 'unless-stopped'`). The settle
  proofs peak above 12 GiB, so a 16 GB Docker VM is marginal. Once the
  server answers again, rerun the SAME spec file,
  resuming its pending request via its resume var so it does not spend
  another deposit:
  `<RESUME_VAR>=<id> yarn test:erc20-vault:e2e tests/<spec-file>`.
  Resume vars (each spec prints its ids in banners as it goes):
  - `happy-day-e2e`: `ERC20_DEPOSIT_REQUEST_ID` / `ERC20_WITHDRAW_REQUEST_ID`
  - `deposit-withdrawal-failure-refund`:
    `ERC20_FAILURE_REFUND_DEPOSIT_REQUEST_ID` / `ERC20_FAILURE_REFUND_WITHDRAW_REQUEST_ID`
  - `deposit-claimant-not-caller`:
    `ERC20_DEPOSIT_CLAIMANT_NOT_CALLER_DEPOSIT_REQUEST_ID`
  - `false-claimer`: `ERC20_FALSE_CLAIMER_DEPOSIT_REQUEST_ID`
  - `bearer-transfer`: `ERC20_BEARER_TRANSFER_DEPOSIT_REQUEST_ID` /
    `ERC20_BEARER_TRANSFER_WITHDRAW_REQUEST_ID`
  - `approve-e2e`: `ERC20_APPROVE_ROUTER_REQUEST_ID` / `ERC20_APPROVE_STATA_REQUEST_ID`
  - `swap-e2e`: `ERC20_SWAP_E2E_DEPOSIT_REQUEST_ID` / `ERC20_SWAP_E2E_SWAP_REQUEST_ID`
  - `supply-redeem-e2e`: `ERC20_SUPPLY_DEPOSIT_REQUEST_ID` / `ERC20_SUPPLY_REQUEST_ID` /
    `ERC20_REDEEM_REQUEST_ID`
  - `supply-refund-e2e`: `ERC20_SUPPLY_REFUND_DEPOSIT_REQUEST_ID` /
    `ERC20_SUPPLY_REFUND_SUPPLY_REQUEST_ID`
  - `swap-refund-e2e`: `ERC20_SWAP_REFUND_DEPOSIT_REQUEST_ID` / `ERC20_SWAP_REFUND_SWAP_REQUEST_ID`
  - `redeem-refund-e2e`: `ERC20_REDEEM_REFUND_DEPOSIT_REQUEST_ID` /
    `ERC20_REDEEM_REFUND_SUPPLY_REQUEST_ID` / `ERC20_REDEEM_REFUND_REDEEM_REQUEST_ID`
  - `admin-replace-nonce-e2e`: `ERC20_REPLACE_NONCE_DEPOSIT_REQUEST_ID` /
    `ERC20_REPLACE_NONCE_WITHDRAW_REQUEST_ID` / `ERC20_REPLACE_NONCE_REPLACEMENT_REQUEST_ID`
  - `race-e2e` takes no resume variable: rerun it whole with
    `yarn test:erc20-vault:e2e:race`.

  `broadcastEvm` is idempotent, so already-mined transfers skip through, and
  every spec skips already-claimed/settled requests cleanly. Expect the OOM
  (when it comes) at a proving leg once the same server instance has served
  several proofs, most often the COMPLETE-DEPOSIT (by the time it proves, the
  server has already done the startDeposit proof, the responder's two posts,
  and the recordAttestation proof),
  but a file's first startDeposit prove can also be the victim when proofs
  before the file exhausted the server (the setup's, or earlier spec files'
  with `SKIP_PROOF_SERVER_RESTART` set, as the flow hooks otherwise restart
  the server after every file). If the prove itself failed (all three attempts
  lost the connection, the spec failed at a `callTx.…` with `/prove …
  ECONNREFUSED` and printed NO request-id banner), there is nothing to
  resume: rerun the spec plain (it spends a fresh deposit). On the resumed/rerun invocation the interrupted
  proof is the FIRST on a fresh server and the rest of the file fits in the
  remaining headroom.
- **A signature poll timing out on a request the responder NEVER logged as
  "New request"**, while the responder container is up and its log shows no
  errors (an idle poll loop, or only re-answers of OLD requests): the signet's
  event history has outgrown a single indexer page and the responder's
  request discovery is starved — it reads the event registry through
  `@sig-net/midnight`'s `querySignetEvents`, and SDK versions up to
  0.20.0-rc.1 issue ONE un-paged `queryContractEvents` call, which the
  indexer provider caps at 100 events. Every notification past event #100 is
  then invisible to a responder image built on those SDKs, and every response
  past #100 is equally invisible to a test suite pinning them. This only
  applies when a fakenet image before 0.17.0 (or an SDK before 0.21.0-rc.1,
  the first version that paginates the read) is in play — with the compose
  file's pins, both sides page and a full registry is harmless. Confirm by
  counting (the threshold is 100):
  ```bash
  curl -s http://127.0.0.1:8088/api/v4/graphql -H 'Content-Type: application/json' \
    -d '{"query":"query { contractEvents(filter: { contractAddress: \"<MIDNIGHT_SIGNER_CONTRACT_ADDRESS>\" }, limit: 1000) { id } }"}'
  ```
  Responder restarts do NOT help (the same first page is re-read, and each
  re-answered old request emits MORE events, pushing live traffic further past
  the horizon). Recover by moving to the paginating pins, or on a stack that
  must keep an old image, by tearing the whole stack down and redeploying
  (`docker compose --profile evm --profile fakenet down && docker compose --profile evm up -d`, then the
  redeploy flow above) so the registry starts empty, keeping redeploy
  campaigns short of ~30 requests. Every fresh vault deploy leaves its
  requests in the shared registry forever, so frequent redeploys against one
  long-lived stack are what fill the page.
- **A signature poll timing out on a request the responder DID log as "New
  request"**, with `respond(0x…) … FAILED` + a proof-server
  transport error in `docker logs fakenet-responder`: the responder proves
  its posts through the SAME proof server (:6300), and a proof-server
  restart during its post kills the post. The responder retries: it finds
  the failed request again on its next poll, signs it again and posts again.
  Once the post lands, rerun the spec with its resume var. Corollary: restart
  the proof server only while the responder's log is quiet. "quiet" means
  no in-flight post (every `[timing] respond…(0x…) started...` line has its
  `took Ns`/`FAILED after Ns` twin), NOT an unchanged log: the idle poll loop
  writes every few seconds.
- **`No test files found, exiting with code 1`** from vitest: usually a
  globalSetup THROW, not a test-discovery problem: the real error is the
  `Unhandled Error` block below it. Read that first.
- **`Failed Proof Server response … /check … 400`** with
  `Inputs did not match alignment` in the proof-server docker logs: a
  circuit/runtime encoding disagreement. Known cause: a 1-variant enum in a
  hashed struct (`bytes(0)` atom: the compiler allocates one
  field element, the ledger parses zero). Keep every enum in hashed structs
  at ≥ 2 variants (`TxParamType` carries a `reserved` padding variant for
  exactly this).
- **Preflight `expected 0 to be greater than or equal to …`**: a derived EVM
  account is unfunded. On the local stack that usually means the anvil
  container restarted (its chain is in-memory). Rerun: the setup deals ETH +
  real USDC to the derived accounts on the fork on every run.
- **`vault is already initialised`** on a kept address is informational: the
  test still asserts state and passes.
- **`Insufficient funds: … Dust`** from a deploy/call: the wallet's NIGHT
  has not generated spendable DUST yet, and the deploy plumbing's own retry of the
  balancing step normally absorbs this. If it surfaces in
  a flow, rerun (dust accrues on its own).
- **`1010: Invalid Transaction: Custom error: 170`** (`InvalidDustSpendProof`)
  on every submit, from every wallet: the "dust-poison" failure mode a
  runtime NIGHT movement can cause. It does not reproduce on the 2.0.0-rc.4
  node line, where the setup's root-funding transfers are routine. If it does
  surface, reset the stack
  (`docker compose --profile evm --profile fakenet down && docker compose --profile evm up -d`),
  comment out the contract-address vars in `.env`, and redeploy. The full
  node error table lives at
  https://docs.midnight.network/nodes/error-codes.
