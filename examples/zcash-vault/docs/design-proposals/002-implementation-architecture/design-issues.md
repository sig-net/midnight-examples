# Design issues and solutions

The problems found in [001: Unshielded Zcash](../001-unshielded-zcash/README.md) while its
implementation architecture was worked out, and those found in the solutions of this proposal,
each with the requirement it gives rise to and where its solution stands.

A status of **design** means this proposal adopts the solution. A status of **open** means
the requirement stands and the solution is still to be chosen.

| # | Issue | Summary | Status |
|---|---|---|---|
| 1 | [The winner of the race to flush chooses who is served](#1-the-winner-of-the-race-to-flush-chooses-who-is-served) | Whoever lands a flush can keep landing them, and in 001 picks which withdraws are served. | design |
| 2 | [A reserved transaction that can never be mined](#2-a-reserved-transaction-that-can-never-be-mined) | Many small inputs push a fee fixed at the start below the relay minimum. | design |
| 3 | [A withdraw can reserve more than it needs](#3-a-withdraw-can-reserve-more-than-it-needs) | The flush sets no upper limit, so a small withdraw can reserve every UTXO. | design |
| 4 | [A withdraw at the head of the queue that is already dead](#4-a-withdraw-at-the-head-of-the-queue-that-is-already-dead) | An expired head reserves UTXOs for a payout that can never be mined. | design |
| 5 | [The height does not need the flush](#5-the-height-does-not-need-the-flush) | Every request and attestation passes through the flush only to update `zcashLastSeen`. | design |
| 6 | [The expiry height has no upper bound](#6-the-expiry-height-has-no-upper-bound) | An unmined payout keeps its UTXOs reserved until an expiry of up to 499 999 999. | open |
| 7 | [The vault has no Zcash clock while it is idle](#7-the-vault-has-no-zcash-clock-while-it-is-idle) | The vault learns the height only from attestations, so a quiet vault falls behind. | open |
| 8 | [No recovery path for a stuck reservation](#8-no-recovery-path-for-a-stuck-reservation) | 001 gives the deployer no way to free the UTXOs of an unmined transaction. | open |
| 9 | [No choice of UTXOs pays the head though the vault holds enough](#9-no-choice-of-utxos-pays-the-head-though-the-vault-holds-enough) | No choice of the vault's UTXOs that the flush accepts pays the head, so the queue waits. | open |
| 10 | [A withdraw too small to pay its miner fee](#10-a-withdraw-too-small-to-pay-its-miner-fee) | An amount that does not exceed its payout's fee never passes the flush and stops the queue. | design |
| 11 | [Smaller corrections to 001](#11-smaller-corrections-to-001) | Argument orders, the `txid`'s timing, output order, the fee formula and editorial slips in 001. | design |
| 12 | [Every attestation contends with the flush](#12-every-attestation-contends-with-the-flush) | A flush that read the height would fail whenever an attestation raised it. | design |
| 13 | [An output too small for nodes to relay](#13-an-output-too-small-for-nodes-to-relay) | Nodes refuse a transaction with a dust output, so a payout with one stays reserved until its expiry. | design |
| 14 | [An unfinished withdraw blocks an identical one](#14-an-unfinished-withdraw-blocks-an-identical-one) | An unviable withdraw never completed keeps its request id, so an identical withdraw cannot be flushed. | design |
| 15 | [An identical deposit started again mints twice](#15-an-identical-deposit-started-again-mints-twice) | Attested at the latest block, a sweep already mined passes the new stamp and mints again. | design |

There is also one design that was tried and rejected:
[a single queue for every UTXO operation](#rejected-a-single-queue-for-every-utxo-operation).

Batching of withdraws is open as well, and carries no number because it is a design still to
be made. One Zcash payout would serve several withdraws, with an output for each, so a payout
would no longer hold whole UTXOs for one withdraw until that withdraw's attestation. It needs
a design of its own, above all for the expiry height the withdraws of one payout would share.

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
In 001 a withdraw that Bob leaves off his lists therefore goes unserved for as long as he
keeps winning.

**Requirement.** Withdraws are served in the order they were started, whoever wins the race
to flush.

**Solution.** `startZcashWithdraw` numbers each withdraw with its place in the queue
`zcashWithdrawQueue`, a `NumberedSet`, with `insert`, which reads no counter, so two starts
never contend. The cursor `zcashNextWithdraw` holds the place to serve next.
`flushZcashWithdraw` is given one withdraw and asserts that it holds exactly that place. The
flush has no list to choose from, and the order is first in, first out.

The caller still chooses the UTXOs that pay the head, so winning the race buys that choice
alone. It is bounded by [issue 3](#3-a-withdraw-can-reserve-more-than-it-needs): no chosen
UTXO may be superfluous. Whether any choice the flush accepts pays the head at all is
[issue 9](#9-no-choice-of-utxos-pays-the-head-though-the-vault-holds-enough).

Only withdraws queue. A deposit, the change of a withdraw and the release of a reservation
each write a key that no other operation writes, so they never compete and are written as
their attestation is recorded. Transparent Zcash has no contracts to call, so a withdraw is
the only action a user asks the vault's own key to sign.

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

**Solution.** The miner fee is the marginal fee times the larger of 2 and the number of
actions, computed at the flush from the inputs it was given. An action is roughly one input or
one output, and the count is whichever of the two is larger
([the formula](README.md#commitments-and-the-miner-fee)). The fee is therefore dynamic: it is
the fee of the payout the flush builds, taken from that payout, and the withdraw's amount always
covers it, as [issue 10](#10-a-withdraw-too-small-to-pay-its-miner-fee) sets out. The
revisions of ZIP-317 change two of its constants, the marginal fee and the standard input size,
so both are settings the deployer sets (`zcashMarginalFee` and `zcashStandardInputSize`), never
numbers fixed in a circuit.

The caller keeps one influence on the fee: more inputs mean more actions, and the larger fee
costs the withdrawer, because it comes out of what the destination receives. That cost is
bounded, as a payout takes at most eight inputs and
[issue 3](#3-a-withdraw-can-reserve-more-than-it-needs) refuses an input the amount does not
need.

## 3. A withdraw can reserve more than it needs

**Problem.** The flush of 001 checks that each chosen UTXO is available and that their sum
covers the amount. It sets no upper limit. A caller can reserve every UTXO of the vault for a
small withdraw, and no other withdraw can be served until that one settles.

**Requirement.** A withdraw reserves no more UTXOs than it needs.

**Solution.** The flush refuses a superfluous input: for every chosen UTXO, the sum without
it must fall below the amount.

## 4. A withdraw at the head of the queue that is already dead

**Problem.** With an ordered queue, the withdraw at the head is the only one that can be
served. If its expiry height has already passed, serving it reserves UTXOs for a transaction
that can never be mined, and a withdraw behind it that needs those UTXOs waits for that to be
attested.

**Requirement.** A withdraw that can no longer execute holds up the queue for no longer than
one round of the MPC.

**Solution.** The flush serves a head whose expiry height has passed as any other, because it
reads no height ([issue 12](#12-every-attestation-contends-with-the-flush)). The cursor moves
on at the flush, and the MPC attests a request already expired `unviable` at once
([What the vault requires of the MPC](README.md#what-the-vault-requires-of-the-mpc)), which
returns its UTXOs and refunds the withdraw. The flush closes, with a refund, a head whose
amount no longer exceeds the fee of the largest payout under the fee settings in force by
the dust floor (issues 10 and 13): it reserves nothing and the cursor moves on.

## 5. The height does not need the flush

**Problem.** In 001 the highest Zcash height the vault has seen (`zcashLastSeen`) is a plain
value that the flush reads and writes, so every request and every attestation passes through
the flush for its sake.

**Requirement.** Only operations that compete for the vault's UTXOs wait for a flush.

**Solution.** The height is the counter of `lastSeen`, a `NumberedSet`, as in the ERC20 and
Tron vaults.
A request is stamped with `insertWithoutAdvancing` and an attestation raises the counter with
`raiseTo`, and neither reads the counter in the circuit. The flush exists for the UTXO queue
alone, and reads no height either
([issue 12](#12-every-attestation-contends-with-the-flush)).

## 6. The expiry height has no upper bound

**Problem.** `startZcashWithdraw` in 001 accepts any expiry height up to 499 999 999. A
transaction that is not mined keeps its UTXOs reserved until that height. With issue 2 solved
this needs a transaction that is valid and still not mined, which today's rules do not
produce, but a change of the network's fee rules could.

**Requirement.** A reservation ends in bounded time.

**Status: open.** For now the contract and the MPC accept any expiry height. A bound needs a
clock, which is issue 7.

## 7. The vault has no Zcash clock while it is idle

**Problem.** The vault learns the Zcash height only from attestations. With no attestation
arriving, the height it holds falls behind the chain. A rule that compares an expiry height
with the vault's height, such as any bound for issue 6, is therefore late on a quiet vault,
and an upper bound of the form "the vault's height plus a window" would refuse honest
withdraws.

**Requirement.** The vault's view of the Zcash height keeps up with the chain closely enough
for the rules that read it.

**Status: open.** Candidates: an attestation of the height alone from the MPC, or a
deployer circuit that raises the height.

## 8. No recovery path for a stuck reservation

**Problem.** If a reserved transaction is never mined and its expiry is far away, 001 gives
the deployer no way to free its UTXOs.

**Requirement.** The deployer can free a reservation whose transaction will not be mined.

**Status: open.** The ERC20 vault has the same need for a stuck nonce and meets it with
`startReplaceNonce`. The Zcash form would be a deployer transaction that spends one of the
reserved UTXOs back to the vault. It needs the MPC to attest the original request `unviable`
once one of its inputs is spent by another transaction, as
[What the vault requires of the MPC](README.md#what-the-vault-requires-of-the-mpc) states.

## 9. No choice of UTXOs pays the head though the vault holds enough

**Problem.** The vault can hold enough ZEC for the withdraw at the head and still be unable to
serve it, because no choice of its UTXOs passes the flush. Two rules cause it:

- A transaction takes a limited number of inputs, so when the vault's ZEC is split over many
  small UTXOs, no allowed number of them covers the amount.
- The flush refuses a superfluous input
  ([issue 3](#3-a-withdraw-can-reserve-more-than-it-needs)) and change below the dust floor
  ([issue 13](#13-an-output-too-small-for-nodes-to-relay)). With
  UTXOs of 5, 3 and 2 ZEC, a head of 5 ZEC less 10 zatoshis and a floor of 54 zatoshis, the
  vault holds 10 ZEC and no choice passes: 5 alone and 3 with 2 each leave 10 zatoshis of
  change, and every other choice holds a superfluous input.

In an ordered queue every later withdraw then waits.

**Requirement.** The withdraw at the head can be served whenever the vault holds its amount.

**Status: open.** This makes consolidation, question Q7 of 001, a need and not an
optimisation.

## 10. A withdraw too small to pay its miner fee

**Problem.** The miner fee of a payout grows with the number of inputs the flush is given, and
this proposal's solution to [issue 2](#2-a-reserved-transaction-that-can-never-be-mined) takes
that fee from the payout. A withdraw whose amount does not exceed that fee can never pass the
flush. At the head of an ordered queue it stops every withdraw behind it until its expiry
height, which can be far away, at the price of one withdraw fee.

**Requirement.** The flush can pay the miner fee of every withdraw it must serve, whichever
UTXOs it is given.

**Solution.** `startZcashWithdraw` requires the amount to exceed the conventional fee of the
largest payout a flush can build, `zcashConventionalFee(8, 2)`: the most inputs a transaction
takes, the destination and the change. The limit does not depend on the inputs a flusher
picks. The deployer can raise the fee settings after a withdraw starts, so the flush closes,
with a refund, a head whose amount no longer exceeds that fee under the settings in force.
[Issue 13](#13-an-output-too-small-for-nodes-to-relay) raises both limits by the dust floor.

## 11. Smaller corrections to 001

- **The ownership commitment has two argument orders.** The deposit computes
  `H(sk, "vault:request:", requestId)` and the withdraw `H(sk, inIndex, "vault:request:")`.
  This proposal uses one order for both, `zcashOwnershipCommitment(sk, key)`.
- **The deposit path has two argument orders.** 001 writes
  `H(sk, "zcash-vault:user:", vault, cnt)` under its change 1 and
  `H(sk, vault, cnt, "zcash-vault:user:")` in its expanded flow. This proposal uses the
  second, `zcashUserCommitment(sk, vault, cnt)`.
- **When the `txid` is known.** 001 says the `txid` is known once the relayer has broadcast
  the transaction. Under ZIP-244 the `txid` of a version 5 transaction does not cover the
  signatures, so it is known as soon as the transaction is built.
- **The order of the payout's outputs.** 001 leaves it open, and this proposal fixes it,
  because the vault records its outputs by position:
  [Where the vault's outputs sit](README.md#where-the-vaults-outputs-sit).
- **The fee formula.** 001 states the minimum fee as `5 000 x max(2, inputs, outputs)`, which
  is ZIP-317 before its Revision 2, with one logical action per input and per output.
- **The complete needs no output.** Once the `txid` is checked where the UTXO is recorded,
  the complete circuits read only the verdict.
- **Editorial.** Step 6 of the deposit repeats a fragment of its checks, the numbering skips
  3f, Q3 and Q5, and the sentence that announces the companion document lacks its verb.

## 12. Every attestation contends with the flush

**Problem.** A flush that closed a head whose expiry height had passed would compare that
height with the counter of `lastSeen`, and so read it. A transaction fails when a value it
read changed before it landed, and every attestation raises the counter with `raiseTo`, those
of deposits included. A flush would then fail whenever an attestation landed between its
proof and its landing, and a steady stream of attestations could starve the flush, so that no
withdraw is served while the vault is busy.

**Requirement.** No attestation contends with the flush.

**Solution.** The flush reads no height. A head whose expiry height has passed is served,
its payout is signed and cannot be mined, the MPC attests it `unviable`, and its UTXOs return
to `zcashAvailableUtxos` (issue 4). The cost is one wasted round for an expired withdraw.
Queueing attestations behind the flush would also end the contention, but would make every
attestation wait for a flush.

## 13. An output too small for nodes to relay

**Problem.** A zcashd node refuses a transaction that creates an output worth less than three
times the fee of spending it, at a fixed rate per byte. Such an output is called **dust**: it
costs more to spend than it is worth to keep. A transaction with one is not standard, and on
Mainnet and Testnet zcashd
[keeps it out of its mempool](https://github.com/zcash/zcash/blob/558f686599586f55def3db86955d74d3be44605e/src/main.cpp#L1868-L1871), so it is never relayed and never
mined. zcashd sets the floor in
[`CTxOut::GetDustThreshold`](https://github.com/zcash/zcash/blob/558f686599586f55def3db86955d74d3be44605e/src/primitives/transaction.cpp#L67-L81)
and refuses a transaction with an output below it with the reason `dust` in
[`IsStandardTx`](https://github.com/zcash/zcash/blob/558f686599586f55def3db86955d74d3be44605e/src/policy/policy.cpp#L58-L126).
For a P2PKH output its comment works the floor out as 54 zatoshis. Whether other Zcash nodes,
Zebra among them, apply the same floor was not established.

A payout has two outputs, and nothing in issues 2, 3 and 10 keeps either from being dust. A
destination output of the amount less the miner fee can be a few zatoshis, and so can the
change. Either makes the payout one that is never relayed, so its UTXOs stay reserved until
its expiry height, against the requirement of
[issue 2](#2-a-reserved-transaction-that-can-never-be-mined). A sweep whose one output is
dust is never relayed either, and its deposit can only expire.

**Requirement.** No output of a transaction the vault builds is dust.

**Solution.** The floor is a setting the deployer sets, `zcashDustThreshold`, because it is a
node's policy and not a consensus rule, and zcashd
[expects to change it](https://github.com/zcash/zcash/blob/558f686599586f55def3db86955d74d3be44605e/src/policy/policy.h#L79-L88).

- `startZcashDeposit` requires the amount to be at least the floor, so the sweep's output and
  the vault's new UTXO are never dust.
- `startZcashWithdraw` requires the amount to exceed the fee of the largest payout,
  `zcashConventionalFee(8, 2)`, by at least the floor, so the destination output is never
  dust whichever UTXOs the flush is given. The flush makes the same check again under the
  settings in force, and closes with a refund a head that fails it, as issue 10 does.
- The flush refuses a choice of UTXOs whose change is above zero and below the floor. The
  caller picks another set. Folding such change into the miner fee would also give a payout
  that relays, but the vault would lose those zatoshis each time and its ZEC would fall below
  the vault coins in circulation.

The cost is that the head can wait although the vault holds enough, for as long as every
choice that covers it holds a superfluous input or leaves change below the floor. With UTXOs
of 5, 3 and 2 ZEC and a head of 5 ZEC less 10 zatoshis, no choice passes the flush, and a
new UTXO ends the wait only when it makes a choice whose change is zero or at least the floor.
This is a case of
[issue 9](#9-no-choice-of-utxos-pays-the-head-though-the-vault-holds-enough).

## 14. An unfinished withdraw blocks an identical one

**Problem.** A withdraw's request id is computed from its payout, and the payout is fixed by
the UTXOs the flush chooses, the destination, the amount and the expiry height. Two withdraws
with the same destination, amount and expiry height, flushed with the same UTXOs, therefore
have the same payout and the same request id. While the stamp stays until
`completeZcashWithdraw`, they can block the queue:

1. Withdraw A reaches the head of the queue. The flush reserves the vault's UTXO `(t1, 0)`
   for its payout and stamps the payout's request id `r` in `lastSeen`.
2. A's payout is never mined: its expiry height passes. The MPC attests it `unviable`, and
   `recordAttestation` returns `(t1, 0)` to `zcashAvailableUtxos`.
3. A's owner never calls `completeZcashWithdraw`. Nothing obliges them to, so `r` stays in
   `lastSeen`.
4. Withdraw B, with A's destination, amount and expiry height, reaches the head, and
   `(t1, 0)` is the only choice of UTXOs the flush accepts for it. Its payout is A's payout,
   its request id is `r`, and every flush of it fails with `Request already open`.
5. Only a flush moves the cursor past the head, so every withdraw behind B waits for as long
   as A stays open.

**Requirement.** A withdraw's recorded verdict frees its request id, whether or not its owner
completes it.

**Solution.** `recordAttestation` removes a withdraw's stamp from `lastSeen` in the
transaction that records its verdict, on both verdicts, a stale attestation counting as
`unviable`. The id can open again only in one case, and that case is safe:

- On `executed` the reserved UTXOs are spent and leave the vault's UTXO set, so no flush can
  build the same payout again.
- On `unviable` the same UTXOs return, and B can be flushed under `r`. The record that
  removed A's stamp raised the height to A's attested height in the same transaction, so B's
  stamp is at or above it. A's attestation submitted again for B is stale and records B as
  `unviable`: B's UTXOs return, B is re-minted at its complete, and nothing is paid twice.
  B's payout is A's transaction, which that verdict already closed.

`completeZcashWithdraw` must not remove the stamp as well as the record. Once B is flushed,
`r` in `lastSeen` is B's stamp: A's complete would remove it, and B's attestation would then
fail with `Request not sent` and leave its UTXOs reserved for good.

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
transaction, and an `unviable` verdict at the height at which it was decided. In step 4 the
attestation is then at height `h`, at or below the new stamp, so it is recorded stale and
`unviable`: nothing is inserted and nothing is minted. The first attestation, submitted again
for the new request, is at the same height `h` and is stale too. The rule never makes the
first attestation of a request stale: the transaction is signed only after its request is
stamped, so the block that holds it is above every height the vault had recorded by then.

The ERC20 vault rests on the same rule
([Contention handling](../../../../erc20-vault/docs/contention-handling.md)), and it leaves
whole the check that every attestation passes against its request's stamp. No circuit
changes.

## Rejected: a single queue for every UTXO operation

One ordered queue that held withdraw reservations and attestations alike was considered,
because the UTXO set would then be the result of replaying one queue. It deadlocks. A
withdraw reserves a large UTXO and its change returns when its attestation is served. The
next withdraw reaches the head and needs that change. The attestation that brings the change
is queued behind it, so each waits for the other.
