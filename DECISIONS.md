# Decisions

The decisions behind the request machinery of both vaults, each with its reason. The contracts
are [erc20-vault.compact](examples/erc20-vault/contract/src/erc20-vault.compact) and
[tron-vault.compact](examples/tron-vault/contract/src/tron-vault.compact), and the code
outranks this page wherever the two differ.

## Two `NumberedSet` counters, read by no circuit

**Decision.** Each vault tracks its last seen height in one `lastSeen: NumberedSet<RequestId>`.
Its counter is the highest foreign block height (EVM or Tron) that `initialise` was given or any
recorded attestation carried, and each sent request id is numbered with the counter's value
when it was sent. Beside it, the ERC20 vault tracks its EVM account's nonce in
`vaultNonces: NumberedSet<Uint<64>>`: each open vault-signed request's inIndex, numbered with
the nonce it signs at, under a counter that is the account's next nonce. Nothing else is shared
between requests.

**Why.** `insert`, `insertWithoutAdvancing` and `raiseTo` change a counter without reading it
in the circuit, so the ledger applies them to whatever state the transaction lands on. A key's
number never changes while the key is in the set, so a circuit's `lookup` and `member` of its
own request's key conflict with nothing. A start takes its nonce with `vaultNonces.insert`, a
request is stamped with `lastSeen.insertWithoutAdvancing` and an attestation raises the height
with `lastSeen.raiseTo`, so two transactions built against one ledger state never conflict on a
counter. What they can still run into is gas, as the race below shows.

## The stamp leaves the counter where it is

**Decision.** A request is stamped with `lastSeen.insertWithoutAdvancing(requestId)`, in
`recordSentRequest` of the ERC20 vault and `recordRequest` of the Tron vault. The stamp refuses
a request id `lastSeen` holds (`Request already sent` in the ERC20 vault, and in the Tron vault
`Identical request in flight` on the action's own event map, which holds a request exactly as
long as `lastSeen` does).

**Why.** The request takes the highest attested height as its number and the counter stays.
The MPC signs only after the stamp lands, so a real attestation comes from a strictly higher
block. `recordAttestation` raises the counter in the same transaction that records it, and a
request closes only once its attestation is recorded, so an identical second request (the same
request id) is stamped no lower than the first one's attestation, and a replay of that
attestation is stale against it. `insertWithoutAdvancing` is the operation compactc
0.38.0-rc.1 releases for exactly this: one ledger operation, where an insert followed by a
decrement would take two.

## Start and send apart for a vault-signed ERC20 action, folded everywhere else

**Decision.** In the ERC20 vault a withdraw, swap, supply, redeem and approve run four
transactions: the start (`vaultNonces.insert(inIndex)` under a caller-chosen inIndex), the
send (`sendWithdraw`, `sendSwap`, `sendSupply`, `sendRedeem`, `sendApprove`), which builds the
request at `vaultNonces.lookup(inIndex)`, stamps it and notifies the MPC,
`recordAttestation` and the complete. A deposit (`startDeposit`) and a nonce replacement
(`startReplaceNonce`) fold the send into the start: three transactions, keyed by request id
throughout. Every action of the Tron vault folds the same way, the swap included: start,
`recordAttestation`, complete, with no send circuit.

**Why.** A vault-signed action signs at a nonce that is fixed only when its start lands, and
its request id covers that nonce, so the start cannot compute the request id without reading
the counter. Its send is permissionless, so a started request can always be sent and no nonce
`vaultNonces` hands out stays unsigned for want of its owner. A deposit knows its nonce when
the start is proved (the depositor's own), a nonce replacement reads it from the replaced
request's event, and a Tron transaction carries a reference block and a validity window where
an EVM transaction carries an account nonce, so none of them needs a value fixed only when a
transaction lands, and one transaction fewer per action is the gain.

The fold costs proving time. The folded Tron `startSwap` is a circuit of k=17 (69,959 rows). On the proof server `midnightntwrk/proof-server:9.0.2` on a 12-core, 16 GiB
machine it proved in about 7.4 s, against about 3.8 s for a start of the swap at k=16 and
1.2 s for a send at k=14 when the two are apart. That cost is accepted, and the proving time is
open to optimisation.

## A stale attestation is recorded as unviable

**Decision.** `recordAttestation` treats an attestation whose block height is at or below its
request's number in `lastSeen` as stale, and records it with the kind `unviable`, whatever kind
it was signed with. The ERC20 vault records it with the empty output (length 0 and the hash of
`Bytes<0>`). The Tron vault keeps the attestation's own length and hash.

**Why.** A stale attestation cannot be the answer to this request (see the stamp above), so
the request moved nothing on the foreign chain, and recording it closes the request: its
complete refunds the requester and removes every key it held. In the ERC20 vault
`completeReplaceNonce` checks the empty output on an unviable verdict, so a stale attestation
of an executed replacement kept with its two-byte output would leave that request open for
good. No Tron complete reads the output on an unviable verdict. One consequence follows: the
start height given to `initialise` decides which attestations are stale, so it is a value
funds depend on.

## Every key leaves with its request

**Decision.** No entry that maps a request to a nonce or a height outlives its request. The
circuit that closes a request (`settleRequest`, which every complete calls) removes its keys
from `lastSeen`, the request map (`sentRequests` in the ERC20 vault, `requests` in the Tron
vault), `attestations` and, for a vault-signed ERC20 request, `vaultNonces`, and the action's
complete removes its event and its args or settle view. The two counters stay: one number each
for the life of the contract.

**Why.** Tracking that lives forever grows the ledger with every request ever made. A request
closes only through its complete, which needs a recorded attestation, and a request whose
transaction never runs still gets one: on Tron at the end of its validity window, in the ERC20 vault through the deployer's
nonce replacement for a vault-signed request and through a later transaction of the
depositor's account at the same nonce for a deposit. A deposit that is never mined and never
superseded stays open, as the vault has no cancel circuit. The `clean-up.test.ts` of each
contract package runs every action on every verdict (executed, failed, unviable, stale) and
ends with every set and map empty.

## The attested output at its whole width

**Decision.** The MPC attests the whole Midnight-serialised output, its two version bytes
included, and a complete passes those bytes unchanged to `deserialize<T, N>`. Every
`serializedOutput` parameter and every `verifyAttestedOutputV1<N>` width is the raw size plus
two. A call that returns nothing (the ERC20 vault's nonce replacement) attests exactly
`[0, 0]`, and a failed or unviable outcome attests an empty output, so `completeReplaceNonce`
checks `verifyAttestedOutputV1<2>` on an executed verdict and `verifyAttestedOutputV1<0>` on
the others.

**Why.** compactc 0.38.0-rc.1 refuses `serialize` and `deserialize` at a width under the raw
size plus two, and the attestation's hash covers the bytes as the MPC serialised them, so the
contract checks exactly what was signed, with no reshaping on either side.

## Two ownership commitments in the ERC20 vault

**Decision.** A vault-signed request pins `indexOwnershipCommitment(inIndex, sk)` at its start,
and a deposit or a nonce replacement pins `requestOwnershipCommitment(requestId, sk)`. The
complete proves the first when the sent request carries an inIndex and the second when it does
not. The Tron vault has one, `ownershipCommitment(requestId, sk)`, as every Tron request knows
its id at start. Both are kept apart from `userCommitment`.

**Why.** A vault-signed start cannot know its request id, and a folded request has no inIndex,
so each kind binds its ownership to the one key it has. Keeping either apart from
`userCommitment` means a request's ownership never links to its depositor identity.

## A fresh deploy, and no recorded addresses

**Decision.** Both vaults are deployed afresh, with nothing migrated, and the preview and
preprod entries of each `vault-addresses.ts` are empty.

**Why.** Both ledger layouts and circuit sets change, and with them the verifier keys, the
ledger paths and the notification paths the contracts pass to the signer, so a client of this code cannot read a
vault of another layout. The examples are prereleases, so a redeploy is the whole cost. Only
the fakenet (image 0.48.0) attests the whole-width serialisation: the MPC that serves preview
and preprod does not, so these contracts run against the local stack only, and an address
recorded for either network would name a vault these clients cannot use.

## The race spec runs by hand

**Decision.** The ERC20 suite's
[race-e2e.test.ts](examples/erc20-vault/integration-tests/tests/race-e2e.test.ts) opens 40
withdrawals and leaves them open, then has the user wallet and the bearer wallet build two
withdrawals against one ledger state at the start, at the send and at the attestation, and
requires both of each pair to land. It is in neither CI nor `yarn test:erc20-vault:e2e`, and
runs by hand with `yarn test:erc20-vault:e2e:race` (happy-day, then the race). The Tron vault
shows the same property through its simulator replay tests and has no e2e race.

**Why.** Two raced transactions never conflict on a counter, but each declares its gas against
the state it was built on, and the first of the pair changes that state. Whether the second
lands within its declared gas depends on how full the vault is, and a spec that fails often is
kept out of CI. What was measured:

- ERC20 simulator ([replay.test.ts](examples/erc20-vault/contract/tests/replay.test.ts), the
  describe `gas declared against the state a transaction was built on`): on an empty vault the
  second of every raced pair runs out of its declared gas but for an attestation above the
  first's. With 40 other withdrawals open the second attestation, in either order, and the
  second complete land, and a second start, send or deposit start does not.
- ERC20 on a live local node, with 40 withdrawals open, in one run: both raced starts land,
  both raced sends land, and the node refuses the second of the two raced `recordAttestation`
  transactions at pre-dispatch with `ran out of gas budget`. The node landed the second start
  and send the simulator runs out of gas, and refused the second attestation the simulator
  lands, so the simulator's table is no proof of what a node accepts. A flow raises a refused transaction as an error, and the
  caller must build and submit it again against the new state.
- Tron simulator ([replay.test.ts](examples/tron-vault/contract/tests/replay.test.ts)): every
  replayed pair lands within its declared gas, on an empty vault and with other requests open.

The full account is in
[contention-handling.md](examples/erc20-vault/docs/contention-handling.md).

## The formal analysis stays at its release tag

**Decision.** The ERC20 vault's [formal analysis](examples/erc20-vault/docs/formal-analysis/)
is unchanged by the `NumberedSet` design.

**Why.** It analyses the contract at a release tag and names the latest release in
`macros.tex`, and the `NumberedSet` design is not released yet. It moves with a release.
