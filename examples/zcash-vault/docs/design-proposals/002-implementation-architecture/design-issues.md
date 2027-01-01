# Design issues and solutions

The problems found in [001: Unshielded Zcash](../001-unshielded-zcash/README.md) while its
implementation architecture was worked out, and those found in the solutions of this proposal,
each with the requirement it gives rise to and where its solution stands.

Each issue has one of four statuses:

- **design**: this proposal adopts the solution, and the requirement holds.
- **open**: the requirement stands and the solution is still to be chosen.
- **not addressed in this version**: the requirement stands, and this version accepts the
  problem as a known limitation and seeks no solution to it. The README lists each under
  [Known limitations](README.md#known-limitations).
- **removed**: the problem cannot arise in the design of this proposal. The issue keeps its
  number, because its number is part of its anchor.

| # | Issue | Summary | Status |
|---|---|---|---|
| 1 | [The winner of the race to flush chooses who is served](#1-the-winner-of-the-race-to-flush-chooses-who-is-served) | Whoever lands a flush can keep landing them, and picks which withdraws are served. | not addressed in this version |
| 2 | [A reserved transaction that can never be mined](#2-a-reserved-transaction-that-can-never-be-mined) | Many small inputs push a fee fixed at the start below the [relay](zcash-background-knowledge.md#terms) minimum. | design |
| 3 | [A withdraw can reserve more than it needs](#3-a-withdraw-can-reserve-more-than-it-needs) | The flush sets no upper limit, so a small withdraw can reserve every UTXO. | design |
| 4 | [A withdraw already dead when it is flushed](#4-a-withdraw-already-dead-when-it-is-flushed) | A withdraw whose own [expiry height](zcash-background-knowledge.md#terms) has passed reserves UTXOs for a payout that can never be mined. | removed |
| 5 | [The height does not need the flush](#5-the-height-does-not-need-the-flush) | Every request and attestation passes through the flush only to update `zcashLastSeen`. | design |
| 6 | [The expiry height has no upper bound](#6-the-expiry-height-has-no-upper-bound) | An unmined payout keeps its UTXOs reserved until an expiry of up to 499 999 999. | design |
| 7 | [The vault has no Zcash clock while it is idle](#7-the-vault-has-no-zcash-clock-while-it-is-idle) | The vault learns the height only from attestations, so a quiet vault falls behind. | open |
| 8 | [No recovery path for a stuck reservation](#8-no-recovery-path-for-a-stuck-reservation) | 001 gives the deployer no way to free the UTXOs of an unmined transaction. | open |
| 9 | [No choice of UTXOs serves a withdraw though the vault holds enough](#9-no-choice-of-utxos-serves-a-withdraw-though-the-vault-holds-enough) | No choice of the vault's UTXOs that the flush accepts serves the withdraw, so it waits. | open |
| 10 | [A miner fee that grows with the inputs the flusher picks](#10-a-miner-fee-that-grows-with-the-inputs-the-flusher-picks) | The fee is known only at the flush, and someone must be able to pay it whichever UTXOs are picked. | design |
| 11 | [Smaller corrections to 001](#11-smaller-corrections-to-001) | Argument orders, the [`txid`](zcash-background-knowledge.md#terms)'s timing, output order, the fee formula and editorial slips in 001. | design |
| 12 | [Every attestation contends with the flush](#12-every-attestation-contends-with-the-flush) | A flush that read the height would fail whenever an attestation raised it. | design |
| 13 | [An output too small for nodes to relay](#13-an-output-too-small-for-nodes-to-relay) | Nodes refuse a transaction with a dust output, so a payout with one stays reserved until its expiry. | design |
| 14 | [An unfinished withdraw blocks an identical one](#14-an-unfinished-withdraw-blocks-an-identical-one) | An unviable batch whose withdraws are never completed keeps its request id, so an identical batch cannot be flushed. | design |
| 15 | [An identical deposit started again mints twice](#15-an-identical-deposit-started-again-mints-twice) | Attested at the latest block, a sweep already mined passes the new stamp and mints again. | design |
| 16 | [No promise of service](#16-no-promise-of-service) | Nothing obliges any flusher to serve a given pending withdraw, and its owner cannot cancel it. | not addressed in this version |
| 17 | [A batch dead on arrival from a stale flush height](#17-a-batch-dead-on-arrival-from-a-stale-flush-height) | On a quiet vault the flush height falls behind, and a batch flushed from it has expired before it is signed. | not addressed in this version |
| 18 | [The vault fee kept on an unviable batch](#18-the-vault-fee-kept-on-an-unviable-batch) | The owner of a withdraw whose batch is unviable has the amount and the contribution back, and pays the vault fee for nothing. | not addressed in this version |
| 19 | [A payment sent straight to the vault's address](#19-a-payment-sent-straight-to-the-vaults-address) | [ZEC](zcash-background-knowledge.md#terms) paid to the vault's address by any transaction but a sweep or a payout is never recorded and cannot be spent. | not addressed in this version |
| 20 | [A request sent on the wrong side of a network upgrade's switch](#20-a-request-sent-on-the-wrong-side-of-a-network-upgrades-switch) | A batch or a deposit whose branch id is outside the MPC's accepted set is promised no verdict, so the batch's UTXOs stay reserved. | not addressed in this version |

There is also one design that was tried and rejected:
[a single queue for every UTXO operation](#rejected-a-single-queue-for-every-utxo-operation).

## 1. The winner of the race to flush chooses who is served

**Problem.** In 001 anyone may call `flushQueue`, and its caller passes the list of requests
to flush. A flush is proved against the ledger state it reads, and it fails when another flush
changes that state before it lands. Whoever lands a flush therefore knows the next state
first, can prove the next flush before anyone else, and so can keep landing flushes. With the
list in the caller's hands, winning that proving race means choosing which withdraws are
served and in which order: a withdraw started later can be served before an earlier one.

Letting anyone flush does not protect a slower prover. Making a proof takes time, and each
time a faster caller's flush lands first, the slower caller's proof no longer matches the
ledger and is void. Say Alice and Bob both flush, and Bob proves faster: each proof Alice
finishes arrives after one of Bob's flushes has changed the state, so only Bob's flushes land.
A withdraw that Bob leaves off his lists therefore goes unserved for as long as he keeps
winning.

This proposal's `flushZcashWithdraw` takes the list from its caller as 001's flush does, and
its flushes still contend: two that name the same withdraw or UTXO, two that pass the gate on
time, since each reads and writes `zcashLastFlushTime`, and a flush that raises
`zcashFlushHeight` with every other, since every flush reads it. A flusher raises it only when
it is [stale](README.md#a-stale-flush-height). The race is
therefore the same: [The proving race](README.md#the-proving-race) works it through.

**Requirement.** Withdraws are served in the order they were started, whoever wins the race
to flush.

**Status: not addressed in this version.** Serving withdraws in order is outside this version.
What the winner gains is bounded by the flush's assertions: it cannot pay a withdraw less than
its amount, pay anyone else, or reserve a superfluous UTXO
([issue 3](#3-a-withdraw-can-reserve-more-than-it-needs)). What it holds is the choice of who
is served, when, in which batches and from which UTXOs.

The flush gate mitigates the race for small batches only. A batch of fewer than `zcashBatchMin`
withdraws passes on time alone, so the winner can flush one at most once per `zcashFlushGap`
less `zcashFlushTolerance`, and cannot pick pending withdraws off one or two at a time in quick
succession. A batch of `zcashBatchMin` withdraws or more passes at any time, and against such
batches the gate does nothing. The mitigation has a price and not a limit: a caller short of
`zcashBatchMin` pending withdraws can start withdraws of its own to make up the number, each
costing it the vault fee and the [miner fee](zcash-background-knowledge.md#terms) contribution
and paying its amount back to it, and its batch then passes at any time. A withdraw the winner
never serves is [issue 16](#16-no-promise-of-service).

Only withdraws are batched. A deposit, the [change](zcash-background-knowledge.md#terms) of a
batch and the release of a reservation each write a key that no other operation writes, so they
never compete and are written as their attestation is recorded.
[Transparent](zcash-background-knowledge.md#terms) Zcash has no contracts to call, so a withdraw
is the only action a user asks the vault's own key to sign.

## 2. A reserved transaction that can never be mined

**Problem.** In 001 the miner fee of a withdraw (`zcashMinerFee`) is fixed when the withdraw
starts, and the UTXOs it spends are chosen later, at the flush, by whoever calls it. The
minimum fee the network relays grows with the number of inputs, as 001 states under its
question Q4. A caller who picks many small UTXOs pushes the fee below that minimum. The
transaction is then never mined, and its UTXOs stay reserved until its expiry height.

A transaction that can be mined does not have this problem. Its signature is public, so
anyone can broadcast it, and its attestation releases or spends the reservation.

**Requirement.** Every transaction that reserves UTXOs of the vault can be mined.

A deposit sweep reserves nothing of the vault, and a fee too low for it only lets the sweep
expire, at the depositor's own cost, so it needs no floor.

**Solution.** The miner fee of a batch's payout is the [marginal
fee](zcash-background-knowledge.md#terms) times the larger of 2 and the number of actions,
computed at the flush from the inputs it was given and the outputs it builds, one per withdraw
and the change. An action is roughly one input or one output, and the count is whichever of the
two is larger ([the formula](README.md#commitments-and-the-miner-fee)). The fee is therefore the
fee of the payout the flush builds, and the flush asserts that the batch's miner fee
contributions cover it, as [issue
10](#10-a-miner-fee-that-grows-with-the-inputs-the-flusher-picks) sets out. The
[revisions](zcash-background-knowledge.md#terms) of ZIP-317 change two of its constants, the
marginal fee and the standard input size, so both are settings the deployer sets
(`zcashMarginalFee` and `zcashStandardInputSize`), never numbers fixed in a circuit.

The caller keeps one influence on the fee: more inputs mean more actions. The contributions
bound it, since the flush refuses a payout whose fee they do not cover, and so do the limit of
eight inputs a payout takes and [issue 3](#3-a-withdraw-can-reserve-more-than-it-needs), which
refuses an input the batch does not need.

## 3. A withdraw can reserve more than it needs

**Problem.** The flush of 001 checks that each chosen UTXO is available and that their sum
covers the amount. It sets no upper limit. A caller can reserve every UTXO of the vault for a
small withdraw, and no other withdraw can be served until that one settles.

**Requirement.** A batch reserves no more UTXOs than it needs.

**Solution.** The flush refuses a superfluous input: for every chosen UTXO, the sum without
it must fall below the batch's amounts plus the miner fee of a payout without it. Batches that
share no UTXO may be open together, so a UTXO a batch does not need is left for another batch.

## 4. A withdraw already dead when it is flushed

**Problem.** In 001 each withdraw carries the expiry height its user chose at the start, and a
flush can serve one whose expiry height has already passed. It then reserves UTXOs for a
transaction that can never be mined, and a withdraw that needs those UTXOs waits for that
transaction to be attested.

**Requirement.** A withdraw that can no longer execute holds up others for no longer than one
round of the MPC.

**Status: removed.** A withdraw of this proposal carries no expiry height. It holds no UTXO
while it is pending, and the vault sets the expiry height of the payout that serves it at the
flush, from the flush height
([The height](README.md#the-height)). A batch whose payout has expired before the MPC reads it
can still be flushed, from a stale flush height. The MPC attests it `unviable` at its expiry
height once the block at that height is final, and its UTXOs return, so the requirement
holds. A batch flushed from a flush height at least the window and 71 blocks behind the
chain is outside the MPC's promise today, and its UTXOs stay reserved
([What the vault requires of the MPC](README.md#what-the-vault-requires-of-the-mpc)). The cost
to its withdraws is [issue 17](#17-a-batch-dead-on-arrival-from-a-stale-flush-height).

## 5. The height does not need the flush

**Problem.** In 001 the highest Zcash height the vault has seen (`zcashLastSeen`) is a plain
value that the flush reads and writes, so every request and every attestation passes through
the flush for its sake.

**Requirement.** Only operations that compete for the vault's UTXOs wait for a flush.

**Solution.** The height is the counter of `lastSeen`, a `NumberedSet`, as in the ERC20 and
Tron vaults.
A request is stamped with `insertWithoutAdvancing` and an attestation raises the counter with
`raiseTo`, and neither reads the counter in the circuit. The flush exists for the UTXO set
alone, and reads no value an attestation changes
([issue 12](#12-every-attestation-contends-with-the-flush)).

## 6. The expiry height has no upper bound

**Problem.** `startZcashWithdraw` in 001 accepts any expiry height up to 499 999 999. A
transaction that is not mined keeps its UTXOs reserved until that height. With issue 2 solved
this needs a transaction that is valid and still not mined, which today's rules do not
produce, but a change of the network's fee rules could.

**Requirement.** A reservation ends in bounded time.

**Solution.** The vault sets the expiry height of a batch's payout to
`zcashFlushHeight + zcashExpiryWindow`, where the deployer sets the window in blocks and the
flush height is an attested height ([The height](README.md#the-height)). A payout therefore
expires within the window of a height the chain has reached, and its reservation ends one
round of the MPC after that. A batch flushed from a flush height at least the window and 71
blocks behind the chain is the exception while the MPC does not promise it a verdict
([issue 17](#17-a-batch-dead-on-arrival-from-a-stale-flush-height)).

A deposit's expiry height stays the user's choice, up to 499 999 999. A sweep reserves no
UTXO of the vault, so this requirement does not bind it, and a bound on it is listed under
[What is still open](README.md#what-is-still-open).

## 7. The vault has no Zcash clock while it is idle

**Problem.** The vault learns the Zcash height only from attestations. With no attestation
arriving, the height it holds falls behind the chain. A rule that compares an expiry height
with the vault's height is therefore late on a quiet vault. The flush height is such a rule:
a payout's expiry height is the flush height plus a window, so on a quiet vault a batch can
expire before it is signed ([issue 17](#17-a-batch-dead-on-arrival-from-a-stale-flush-height)).

**Requirement.** The vault's view of the Zcash height keeps up with the chain closely enough
for the rules that read it.

**Status: open.** Candidates: an attestation of the height alone from the MPC, or a
deployer circuit that raises the height.

## 8. No recovery path for a stuck reservation

**Problem.** If a reserved transaction is never mined and its expiry is not yet reached, 001
gives the deployer no way to free its UTXOs.

**Requirement.** The deployer can free a reservation whose transaction will not be mined.

**Status: open.** The ERC20 vault has the same need for a stuck nonce and meets it with
`startReplaceNonce`. The Zcash form would be a deployer transaction that spends one of the
reserved UTXOs back to the vault. It needs the MPC to attest the original request `unviable`
once one of its inputs is spent by the replacement, which the MPC's specification promises
only for a replacement that is a request of the vault's key. It also leaves a spent UTXO
recorded as available: on `unviable`, `recordAttestation` returns every UTXO the batch
reserved, the spent one included, as [What is still open](README.md#what-is-still-open) sets
out. The
expiry window ([issue 6](#6-the-expiry-height-has-no-upper-bound)) bounds how long such a
reservation lasts, and the replacement would end it sooner.

## 9. No choice of UTXOs serves a withdraw though the vault holds enough

**Problem.** The vault can hold enough ZEC for a pending
withdraw and still be unable to serve it, because no choice of its UTXOs passes the flush. Three
rules cause it:

- A transaction takes a limited number of inputs, so when the vault's ZEC is split over many
  small UTXOs, no allowed number of them covers the amount.
- The flush refuses a superfluous input ([issue
  3](#3-a-withdraw-can-reserve-more-than-it-needs)) and change below the dust floor ([issue
  13](#13-an-output-too-small-for-nodes-to-relay)). With UTXOs of 5, 3 and 2 ZEC, a withdraw
  flushed alone whose amount and miner fee come to 5 ZEC less 10
  [zatoshis](zcash-background-knowledge.md#terms), and a floor of 54 zatoshis, the vault holds
  10 ZEC and no choice passes. Five choices cover the amount: 5 alone and 3 with 2 each leave
  10 zatoshis of change, and 5 with 3, 5 with 2 and all three each hold a superfluous input.
- The flush requires the batch's miner fee contributions to cover the fee of its inputs
  ([issue 10](#10-a-miner-fee-that-grows-with-the-inputs-the-flusher-picks)), so a batch
  spends only as many inputs as its contributions pay for, and a small batch may pay for fewer
  than its amounts need
  ([Off-chain coin selection](README.md#off-chain-coin-selection)).

A flusher may serve the withdraw in a batch with others whose amounts take up the change, or
leave it pending and serve other withdraws, so it holds up no other withdraw. When no such
batch exists, it waits.

**Requirement.** A pending withdraw can be served whenever the vault holds its amount.

**Status: open.** This makes consolidation, question Q7 of 001, a need and not an
optimisation. This version has no consolidation circuit, and
[Consolidation](README.md#consolidation) sets out the challenges of one.

## 10. A miner fee that grows with the inputs the flusher picks

**Problem.** The miner fee of a payout grows with the number of inputs the flush is given
([issue 2](#2-a-reserved-transaction-that-can-never-be-mined)), and those inputs are chosen by
the flusher, after every withdraw of the batch has started. Whoever pays the fee must be able
to pay it whichever UTXOs the flusher picks. Taken from a withdraw's amount, it would leave a
withdraw whose amount does not exceed it unable to pass any flush. Paid by the vault from its
own holdings, it would bring the ZEC the vault holds below the vault coins in circulation.

**Requirement.** The flush can pay the miner fee of every batch it builds, whichever UTXOs it
is given, from what the batch's withdraws paid.

**Solution.** `startZcashWithdraw` takes a flat contribution to the batch's miner fee,
`zcashMinerFeeContribution`, set by the deployer, beside the vault fee, and records it on the
withdraw. The flush asserts that the contributions of the batch cover the
[ZIP-317](https://zips.z.cash/zip-0317) fee of the payout it builds. The change is what the
UTXOs hold beyond the amounts and the fee, so what the contributions hold beyond the fee stays
in the vault as ZEC that no vault coin backs: the vault stays covered, and no circuit pays
that surplus out. The destination receives the amount whole, so no amount
is too small for its fee: the floor on an amount is the dust floor alone
([issue 13](#13-an-output-too-small-for-nodes-to-relay)). The contributions cap the inputs a
batch can take, as [Off-chain coin selection](README.md#off-chain-coin-selection) works out.

The deployer can raise the fee of a payout after a withdraw starts, by raising
`zcashMarginalFee` or lowering `zcashStandardInputSize` with `setZcashRelayPolicy`. A new
`zcashMinerFeeContribution`, set with `setZcashFees`, binds only the withdraws that start
after it ([The administrative circuits](README.md#the-administrative-circuits)). A withdraw
whose recorded contribution no longer pays its share is then served only in a batch whose
other contributions make up the difference, and otherwise stays pending
([issue 16](#16-no-promise-of-service)).

## 11. Smaller corrections to 001

- **The ownership commitment has two argument orders.** The deposit computes
  `H(sk, "vault:request:", requestId)` and the withdraw `H(sk, inIndex, "vault:request:")`.
  This proposal uses one order for both, `zcashOwnershipCommitment(sk, key)`.
- **The deposit path has two argument orders.** 001 writes
  `H(sk, "zcash-vault:user:", vault, cnt)` under its change 1 and
  `H(sk, vault, cnt, "zcash-vault:user:")` in its expanded flow. This proposal uses the
  second, `zcashUserCommitment(sk, vault, cnt)`.
- **When the `txid` is known.** 001 says the `txid` is known once the relayer has broadcast the
  transaction. Under ZIP-244 the `txid` of a [version 5](zcash-background-knowledge.md#terms)
  transaction does not cover the signatures, so it is known as soon as the transaction is built.
- **The order of the payout's outputs.** 001 leaves it open, and this proposal fixes it,
  because the vault records its outputs by position:
  [Vault UTXO output indices](README.md#vault-utxo-output-indices).
- **The fee formula.** 001 states the minimum fee as `5 000 x max(2, inputs, outputs)`, which is
  ZIP-317 before its Revision 2, with one [logical action](zcash-background-knowledge.md#terms)
  per input and per output.
- **The complete needs no output.** Once the `txid` is checked where the UTXO is recorded,
  the complete circuits read only the verdict.
- **Editorial.** Step 6 of the deposit repeats a fragment of its checks, the numbering skips
  3f, Q3 and Q5, and the sentence that announces the companion document lacks its verb.

## 12. Every attestation contends with the flush

**Problem.** The flush sets the expiry height of the payout it builds, and so needs a Zcash
height. A flush that read the counter of `lastSeen` for it would contend with every
attestation. A transaction fails when a value it read changed before it landed, and every
attestation raises the counter with `raiseTo`, those of deposits included. A flush would then
fail whenever an attestation landed between its proof and its landing, and a steady stream of
attestations could starve the flush, so that no withdraw is served while the vault is busy.

**Requirement.** No attestation contends with the flush.

**Solution.** The flush reads no value an attestation changes. It takes its height from
`zcashFlushHeight`, which only `flushZcashWithdraw` writes, and raises that to the height
recorded in `zcashAttestedHeights` under a request id the flusher names. `recordAttestation`
writes each entry of that map once and never changes it
([The height](README.md#the-height)). The cost is a flush height that lags the chain on a
quiet vault ([issue 17](#17-a-batch-dead-on-arrival-from-a-stale-flush-height)). Queueing
attestations behind the flush would also end the contention, but would make every attestation
wait for a flush.

Flushes still contend with each other. Every flush reads `zcashFlushHeight`, and a flush
given `heightFrom` writes it when the height named is greater. A flusher names one only when
the flush height is [stale](README.md#a-stale-flush-height). A flush that passes the gate on
time reads and writes `zcashLastFlushTime`, and two flushes that name the same withdraw or UTXO
contend on its entry: that is the race of
[issue 1](#1-the-winner-of-the-race-to-flush-chooses-who-is-served).

## 13. An output too small for nodes to relay

**Problem.** A [zcashd](zcash-background-knowledge.md#terms) node refuses a transaction that
creates an output worth less than three times the fee of spending it, at a fixed rate per byte.
Such an output is called **dust**: it costs more to spend than it is worth to keep. A
transaction with one is not standard, and on [Mainnet](zcash-background-knowledge.md#terms) and
[Testnet](zcash-background-knowledge.md#terms) zcashd [keeps it out of its
mempool](https://github.com/zcash/zcash/blob/558f686599586f55def3db86955d74d3be44605e/src/main.cpp#L1868-L1871),
so it is never relayed and never mined. zcashd sets the floor in
[`CTxOut::GetDustThreshold`](https://github.com/zcash/zcash/blob/558f686599586f55def3db86955d74d3be44605e/src/primitives/transaction.cpp#L67-L81)
and refuses a transaction with an output below it with the reason `dust` in
[`IsStandardTx`](https://github.com/zcash/zcash/blob/558f686599586f55def3db86955d74d3be44605e/src/policy/policy.cpp#L58-L126).
For a [P2PKH](zcash-background-knowledge.md#terms) output its comment works the floor out as 54
zatoshis. zcashd has reached its end of support, and whether
[Zebra](zcash-background-knowledge.md#terms), which succeeds it, applies the same floor is
unverified.

A payout has one output per withdraw of its batch and the change, and nothing in issues 2, 3
and 10 keeps any of them from being dust. A withdraw's amount can be a few zatoshis, and so
can the change. Either makes the payout one that is never relayed, so its UTXOs stay reserved
until its expiry height, against the requirement of
[issue 2](#2-a-reserved-transaction-that-can-never-be-mined). A sweep whose one output is
dust is never relayed either, and its deposit can only expire.

**Requirement.** No output of a transaction the vault builds is dust.

**Solution.** The floor is a setting the deployer sets, `zcashDustThreshold`, because it is a
node's policy and not a [consensus rule](zcash-background-knowledge.md#terms), and zcashd
[expects to change it](https://github.com/zcash/zcash/blob/558f686599586f55def3db86955d74d3be44605e/src/policy/policy.h#L79-L88).

- `startZcashDeposit` requires the amount to be at least the floor, so the sweep's output and
  the vault's new UTXO are never dust.
- `startZcashWithdraw` requires the amount to be at least the floor. The destination receives
  the amount whole ([issue 10](#10-a-miner-fee-that-grows-with-the-inputs-the-flusher-picks)),
  so its output is never dust whichever UTXOs the flush is given.
- The flush refuses a choice of UTXOs whose change is above zero and below the floor, and a
  refused flush reserves nothing and takes no UTXO out of `zcashAvailableUtxos`. The flusher
  picks other UTXOs or another set of withdraws. Folding such change into the miner fee would
  also give a payout that relays, but the vault would lose those zatoshis each time and its
  ZEC would fall below the vault coins in circulation.

The cost is that a withdraw can wait although the vault holds enough, for as long as every
choice that covers it holds a superfluous input or leaves change below the floor, and no other
pending withdraw can join its batch to take up that change. This is a case of
[issue 9](#9-no-choice-of-utxos-serves-a-withdraw-though-the-vault-holds-enough).

## 14. An unfinished withdraw blocks an identical one

**Problem.** A batch's request id is computed from its payout, and the payout is fixed by the
UTXOs the flush chooses, the destinations and amounts of its withdraws in their order, and the
expiry height, which is the flush height plus the window. Two batches with the same
destinations and amounts, flushed with the same UTXOs from the same flush height, therefore
have the same payout and the same request id. Were the stamp to stay until the batch's
withdraws were completed, the second could never be flushed:

1. A batch serves withdraw A. The flush reserves the vault's UTXO `(t1, 0)` for its payout
   and stamps the payout's request id `r` in `lastSeen`.
2. The payout is never mined: its expiry height passes. The MPC attests it `unviable`, and
   `recordAttestation` returns `(t1, 0)` to `zcashAvailableUtxos`.
3. A's owner never calls `completeZcashWithdraw`. Nothing obliges them to, so `r` would stay
   in `lastSeen`.
4. Withdraw B, with A's destination and amount, is flushed alone with `(t1, 0)` before the
   flush height moves. Its payout is A's payout, its request id is `r`, and the flush fails
   with `Request already open`.

**Requirement.** A batch's recorded verdict frees its request id, whether or not the owners of
its withdraws complete them.

**Solution.** `recordAttestation` removes a batch's stamp from `lastSeen` in the transaction
that records its verdict, on both verdicts, a stale attestation counting as `unviable`. The id
can open again only in one case, and that case is safe:

- On `executed` the reserved UTXOs are spent and leave the vault's UTXO set, so no flush can
  build the same payout again.
- On `unviable` the same UTXOs return, and B's batch can be flushed under `r`. The record that
  removed the stamp of A's batch raised the height to its attested height in the same
  transaction, so the stamp of B's batch is at or above it. That attestation submitted again
  for B's batch is stale and records it `unviable`: its UTXOs return, B's owner has the amount
  and the contribution back at the complete, and nothing is paid twice. B's payout is the
  transaction of A's batch, which that verdict already closed.

`completeZcashWithdraw` must not remove the stamp. Once B's batch is flushed, `r` in
`lastSeen` is its stamp: A's complete would remove it, and the attestation of B's batch would
then fail with `Request not sent` and leave its UTXOs reserved for good.

A deposit keeps its stamp until `completeZcashDeposit`. The stamp is the deposit's only guard
against the same request being started again over a recorded verdict: removed at the record,
it would let the depositor start the identical deposit again and overwrite an `executed`
verdict in `zcashDepositRequests` before the mint.

## 15. An identical deposit started again mints twice

**Problem.** An MPC that attested at the height of the latest block when the verdict was
decided would let a depositor mint twice from one sweep:

1. The depositor's sweep is mined in the block at height `h`. The MPC attests it `executed`,
   and `recordAttestation` puts `(txid, 0)` in `zcashAvailableUtxos` and raises the height to
   at least `h`.
2. `completeZcashDeposit` mints the amount and removes the request from
   `zcashDepositRequests` and from `lastSeen`.
3. The depositor calls `startZcashDeposit` again with the same UTXOs, amount, expiry height
   and counter. The sweep is the same, so the request id is the same. It is no longer in
   `lastSeen`, so the start is accepted and stamped at the height the vault has seen, at
   least `h`.
4. The sweep is already mined, so the MPC attests it `executed` at the height of its latest
   block, which is above the new stamp. `recordAttestation` accepts it and inserts
   `(txid, 0)` again, a UTXO the vault may have spent since in a payout.
5. `completeZcashDeposit` mints the amount a second time.

**Requirement.** An attestation of a transaction the vault has already recorded is never
accepted for a request started again.

**Solution.** The MPC attests an `executed` verdict at the height of the block that holds the
transaction, and an `unviable` verdict at expiry at the expiry height. In step 4 the
attestation is then at height `h`, at or below the new stamp, so it is recorded stale and
`unviable`: nothing is inserted and nothing is minted. The first attestation, submitted again
for the new request, is at the same height `h` and is stale too. The rule never makes the
first `executed` attestation of a request stale: the transaction is signed only after its
request is stamped, so the block that holds it is above every height the vault had recorded by
then. A first `unviable` at or below the stamp, as that of a batch flushed from a stale flush
height can be, is recorded `unviable` as it stands.

The ERC20 vault rests on the same rule
([Contention handling](../../../../erc20-vault/docs/contention-handling.md)), and it leaves
whole the check that every attestation passes against its request's stamp. No circuit
changes.

## 16. No promise of service

**Problem.** `flushZcashWithdraw` serves whichever pending withdraws its caller names, and
nothing obliges anyone to name a given one. A withdraw that no flusher serves stays pending
for as long as that lasts, and the winner of the race of
[issue 1](#1-the-winner-of-the-race-to-flush-chooses-who-is-served) can leave a withdraw out
of every batch it lands. The owner has burnt the vault coin at the start, and no circuit
cancels a pending withdraw, so its value is held in the input buffer until a batch serves it.

**Requirement.** Every pending withdraw is served in bounded time, or its owner can have its
value back.

**Status: not addressed in this version.** The owner may flush the withdraw alone, which
passes the gate on time once `zcashFlushGap` has passed since `zcashLastFlushTime`, the `now`
of the last flush on time. A batch of `zcashBatchMin` withdraws or more leaves that time as
it is, so full batches never move later the time at which the gate admits the owner's lone
flush. A full batch that raises `zcashFlushHeight`, as a flusher does when it is stale,
still writes a value every flush reads, and so voids a lone flush proved before it landed
([The proving race](README.md#the-proving-race)). Another flush on time that lands first moves
the gate, and the owner's flush is subject to the race as any other. A lone flush pays only
for the inputs its one contribution covers
([The batch flush](README.md#the-batch-flush)), so a withdraw that needs more waits for a
batch with others. The owner can also start withdraws of its own to make up `zcashBatchMin`,
at the vault fee and the contribution of each
([issue 1](#1-the-winner-of-the-race-to-flush-chooses-who-is-served)). The README lists this
under [Known limitations](README.md#known-limitations).

## 17. A batch dead on arrival from a stale flush height

**Problem.** A batch's payout expires at `zcashFlushHeight + zcashExpiryWindow`, and the flush
height rises only to the height of an attestation the vault has recorded
([The height](README.md#the-height)). On a quiet vault no recent attestation exists to name,
the flush height falls behind the chain
([issue 7](#7-the-vault-has-no-zcash-clock-while-it-is-idle)), and a batch flushed from it can
have expired before the MPC reads it. When the block at its expiry height becomes final after
the batch is flushed, the MPC attests it `unviable` at that height, its UTXOs return to
`zcashAvailableUtxos`, and each of its owners has the amount and the contribution back and
must start the withdraw again. The flush cannot see this coming, because it knows no height
fresher than the attestations recorded. A flusher may also name no attestation, or an old one,
and so flush a batch dead on arrival whenever the height the vault holds is stale.

That attestation is at `zcashFlushHeight + zcashExpiryWindow`, so a flush that names it raises
the flush height by one window. A batch flushed from a flush height at least the window and 71
blocks behind the chain fares worse: the block at its expiry height was final before the
request was made, the MPC does not promise it a verdict today, and its UTXOs stay reserved
([What the vault requires of the MPC](README.md#what-the-vault-requires-of-the-mpc)). A flush
height already two windows behind the chain is past that bound, since a window exceeds 72
blocks, so it cannot be caught up by naming a dead batch's attestation.

Any caller can open such a batch. The flush is open to anyone and `heightFrom` is optional
([flushZcashWithdraw](README.md#flushzcashwithdraw)), and the flush height is raised only when
it is stale, so it can sit close to a window behind the chain: 71 more blocks, about 30
minutes, with no flush that raises it put it at the bound. A caller who then flushes without
naming an attestation opens a batch with no verdict promised, which keeps up to 8 UTXOs
reserved and up to 16 withdraws from being completed while
[issue 8](#8-no-recovery-path-for-a-stuck-reservation) is open. The first flush after
`initialise` is the plainest case, since `zcashFlushHeight` is zero until a flush raises it
([initialise](README.md#initialise)). The operator's activity keeps a recent attestation there
to name, and stops no caller who names none.

**Requirement.** Every batch the vault flushes can be mined.

**Status: not addressed in this version.** The flush height falls behind on a quiet vault
because of [issue 7](#7-the-vault-has-no-zcash-clock-while-it-is-idle), which is open, and
nothing in this version stops a caller from flushing the batch with no verdict promised. A good
operator keeps activity going on a quiet vault, so that a recent attestation is always there
to name when the flush height is stale. A longer window survives a quieter
vault and holds the UTXOs of a payout that is never mined for longer, as
[The height](README.md#the-height) works through. Each dead batch costs its owners the vault
fee ([issue 18](#18-the-vault-fee-kept-on-an-unviable-batch)). The README lists this under
[Known limitations](README.md#known-limitations).

## 18. The vault fee kept on an unviable batch

**Problem.** `startZcashWithdraw` mints the vault fee `zcashWithdrawFee` to the fee recipient
when the withdraw starts. When its batch is unviable, `completeZcashWithdraw` mints the amount
and the miner fee contribution back to the owner and keeps the vault fee. A batch can be
unviable through no act of its owners, dead on arrival from a stale flush height
([issue 17](#17-a-batch-dead-on-arrival-from-a-stale-flush-height)) among the causes, and each
owner who starts the withdraw again pays the vault fee again.

**Requirement.** A withdraw whose batch is unviable costs its owner no vault fee.

**Status: not addressed in this version.** The fee recipient holds the fee from the start, so
the complete has nothing to return it from. The README lists this under
[Known limitations](README.md#known-limitations).

## 19. A payment sent straight to the vault's address

**Problem.** The vault records a UTXO at its own address, `zcashVaultPkh`, only when
`recordAttestation` records the `executed` verdict of a transaction the vault built: the
sweep of a deposit at output 0, or the change of a batch's payout at output n
([Vault UTXO output indices](README.md#vault-utxo-output-indices)). Anyone can pay ZEC to that
address in a transaction of their own. No request covers that transaction, so no attestation
of it is ever recorded, and its UTXO stays out of `zcashAvailableUtxos`. The flush spends only
UTXOs in `zcashAvailableUtxos`, so the payment is never spent, and its sender is minted no
vault ZEC.

**Requirement.** ZEC paid to the vault's address can be recovered or credited.

**Status: not addressed in this version.** A user deposits through a deposit address of their
own and `startZcashDeposit`, as [The deposit](README.md#the-deposit) sets out. The README
lists this under [Known limitations](README.md#known-limitations).

## 20. A request sent on the wrong side of a network upgrade's switch

**Problem.** At a network upgrade the MPC switches admission from the outgoing consensus branch
id to the new one at a coordinated height of Midnight, and the deployer calls
`setZcashConsensusBranchId` with the new id at the height of that switch
([A network upgrade](README.md#a-network-upgrade)). A request takes its branch id from the
setting `zcashConsensusBranchId` when it is made. A batch flushed or a deposit started after
the switch and before a late call carries the outgoing id, and one made after an early call
and before the switch carries the new id. Either is outside the MPC's accepted set. The MPC promises nothing for a request it does not admit
([What the vault requires of the MPC](README.md#what-the-vault-requires-of-the-mpc)), so no
verdict of it may ever be attested. Until one is, the batch's UTXOs stay reserved and its
withdraws cannot be completed, and the deposit cannot be completed.

**Requirement.** Every request the vault sends at a network upgrade is admitted by the MPC, or
is given a verdict.

**Status: not addressed in this version.** The deployer's call at the height of the switch
keeps the setting on the right side of it, and the operator holds flushes from the switch until
the activation, but nothing in the vault refuses a request on the wrong side. A batch left
without a verdict keeps its UTXOs reserved while
[issue 8](#8-no-recovery-path-for-a-stuck-reservation) is open. The README lists this under
[Known limitations](README.md#known-limitations).

## Rejected: a single queue for every UTXO operation

One ordered queue that held withdraw reservations and attestations alike was considered,
because the UTXO set would then be the result of replaying one queue. It deadlocks. A
withdraw reserves a large UTXO and its change returns when its attestation is served. The
next withdraw reaches the head and needs that change. The attestation that brings the change
is queued behind it, so each waits for the other.
