# Design issues and solutions

The problems found in [001: Unshielded Zcash](../001-unshielded-zcash/README.md) while its
implementation architecture was worked out, and those found in the solutions of this proposal,
each with the requirement it gives rise to and where its solution stands.

A status of **design** means this proposal adopts the solution. A status of **open** means
the requirement stands and the solution is still to be chosen.

| # | Issue | Summary | Status |
|---|---|---|---|
| 1 | [The flush serves requests in any order](#1-the-flush-serves-requests-in-any-order) | The flush's caller picks which withdraw is served and which UTXOs it gets. | design |
| 2 | [A reserved transaction that can never be mined](#2-a-reserved-transaction-that-can-never-be-mined) | Many small inputs push a fee fixed at the start below the relay minimum. | design |
| 3 | [A withdraw can reserve more than it needs](#3-a-withdraw-can-reserve-more-than-it-needs) | The flush sets no upper limit, so a small withdraw can reserve every UTXO. | design |
| 4 | [A withdraw at the head of the queue that is already dead](#4-a-withdraw-at-the-head-of-the-queue-that-is-already-dead) | An expired head reserves UTXOs for a payout that can never be mined. | design |
| 5 | [The height does not need the flush](#5-the-height-does-not-need-the-flush) | Every request and attestation passes through the flush only to update `zcashLastSeen`. | design |
| 6 | [The expiry height has no upper bound](#6-the-expiry-height-has-no-upper-bound) | An unmined payout keeps its UTXOs reserved until an expiry of up to 499 999 999. | open |
| 7 | [The vault has no Zcash clock while it is idle](#7-the-vault-has-no-zcash-clock-while-it-is-idle) | The vault learns the height only from attestations, so a quiet vault falls behind. | open |
| 8 | [No recovery path for a stuck reservation](#8-no-recovery-path-for-a-stuck-reservation) | 001 gives the deployer no way to free the UTXOs of an unmined transaction. | open |
| 9 | [Funds split over too many UTXOs block the queue](#9-funds-split-over-too-many-utxos-block-the-queue) | No allowed number of the vault's UTXOs covers the head's amount, so the queue waits. | open |
| 10 | [A withdraw too small to pay its miner fee](#10-a-withdraw-too-small-to-pay-its-miner-fee) | An amount that does not exceed its payout's fee never passes the flush and stops the queue. | design |
| 11 | [Smaller corrections to 001](#11-smaller-corrections-to-001) | Argument orders, the `txid`'s timing, output order, the fee formula and editorial slips in 001. | design |
| 12 | [Every attestation contends with the flush](#12-every-attestation-contends-with-the-flush) | A flush that read the height would fail whenever an attestation raised it. | design |

There is also one design that was tried and rejected:
[a single queue for every UTXO operation](#rejected-a-single-queue-for-every-utxo-operation).

## 1. The flush serves requests in any order

**Problem.** In 001 the caller of `flushQueue` passes the list of requests to flush. The
caller therefore decides which withdraw is served first, and which UTXOs each one gets. A
withdraw started later can be served before an earlier one, and an earlier one can be left
waiting for as long as callers choose.

**Requirement.** Withdraws are served in the order they were started.

**Solution.** `startZcashWithdraw` numbers each withdraw with its place in the queue
`zcashWithdrawQueue`, a `NumberedSet`, with `insert`, which reads no counter, so two starts
never contend. The cursor `zcashNextWithdraw` holds the place to serve next.
`flushZcashWithdraw` is given one withdraw and asserts that it holds exactly that place. The
flush has no list to choose from, and the order is first in, first out.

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

**Solution.** The flush computes the minimum fee of ZIP-317 for the number of inputs it was
given and takes that fee from the payout. The withdraw's amount always covers it, as issue 10
sets out. The revisions of
ZIP-317 change two of its constants, the marginal fee and the standard input size, so both are
settings the deployer sets (`zcashMarginalFee` and `zcashStandardInputSize`), never numbers
fixed in a circuit.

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
amount no longer exceeds the fee of the largest payout under the fee settings in force
(issue 10): it reserves nothing and the cursor moves on.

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

## 9. Funds split over too many UTXOs block the queue

**Problem.** A transaction takes a limited number of inputs. The vault can hold enough ZEC
for the withdraw at the head and still be unable to serve it, because no allowed number of
its UTXOs covers the amount. In an ordered queue every later withdraw then waits.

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

## Rejected: a single queue for every UTXO operation

One ordered queue that held withdraw reservations and attestations alike was considered,
because the UTXO set would then be the result of replaying one queue. It deadlocks. A
withdraw reserves a large UTXO and its change returns when its attestation is served. The
next withdraw reaches the head and needs that change. The attestation that brings the change
is queued behind it, so each waits for the other.
