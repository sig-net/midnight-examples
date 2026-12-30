# 002: Implementation architecture of the unshielded Zcash vault

This proposal designs the contract of a Midnight vault that holds transparent ZEC on the Zcash
chain and issues shielded vault ZEC coins on Midnight against it. A user deposits ZEC and
receives vault coins, and later surrenders vault coins to have ZEC paid to a Zcash address.
The Sig Network Distributed MPC signs every Zcash transaction the vault asks for, and attests
what became of it.

It implements [001: Unshielded Zcash](../001-unshielded-zcash/README.md), which set out what
changes from the ERC20 and Tron vaults, and it can be read without 001. The problems found in
001 while this design was worked out, each with the requirement it gives rise to and whether
it is solved, are in [Design issues and solutions](design-issues.md).

The protocol every vault on this repository shares, a request the MPC signs and an attestation
of its outcome, is the
[Sign Bidirectional Protocol Flow](../../../../../README.md#sign-bidirectional-protocol-flow)
of the repository README. The contract this design follows wherever Zcash allows is the
[ERC20 vault](../../../../erc20-vault/contract/src/erc20-vault.compact).

## What a UTXO is

Zcash holds transparent ZEC the way Bitcoin does: there are no account balances, only
**unspent transaction outputs** (UTXOs). Every transaction spends some earlier outputs whole
(its inputs) and creates new ones (its outputs), each output a value locked to an address. An
address owns the UTXOs locked to it, and its balance is their sum.

- A UTXO is named by its **outpoint** (the `txid` of the transaction that created it and its
  position `vout` among that transaction's outputs), written `(txid, vout)`.
- A transaction names each UTXO it spends, and a UTXO can be spent once. The difference
  between the inputs and the outputs is the **miner fee**.
- A transaction carries an **expiry height**: it is valid in a block at or below that height
  and never after it ([ZIP-203](https://zips.z.cash/zip-0203)).
- In the version 5 transaction format the `txid` commits to everything except the
  signatures ([ZIP-244](https://zips.z.cash/zip-0244)). The `txid` of a vault transaction is
  therefore known as soon as the transaction is built, before the MPC signs it.

The vault's ZEC is a set of UTXOs locked to the vault's own address. To pay out, the vault
must choose which of them to spend, and two payouts must never choose the same one. That
choice is what this design is about.

## The actor map

![Actor map](actor-map.drawio.png)

Seven actors take part.

- **User.** Holds a Midnight wallet, a Zcash wallet, a secret key and a private deposit
  counter `cnt`. The secret key never leaves the user's machine: circuits read it through the
  witness `callerSecretKey`.
- **Vault dApp/Relayer.** Anyone running the vault's off-chain code. It flushes the withdraw
  queue, which means it calls the circuit that pays the oldest open withdraw from UTXOs of the
  vault. It picks up the MPC's signatures and attestations, broadcasts the signed transactions
  to Zcash and records each attestation on the vault. It is trusted with nothing: every value
  it passes is checked in a circuit.
- **Zcash Vault Contract**, **Sig Network Signer Contract** and **Sig Network Responder
  Contract**, all three on Midnight. The vault holds the ledger fields and the six circuits of
  this proposal. The signer receives the vault's notification that a request awaits a
  signature. The responder carries the MPC's signatures and attestations.
- **Sig Network Distributed MPC.** Reads each request from the vault, signs it with a key
  derived for the vault, and attests its outcome once the Zcash chain has settled it.
- **Zcash Blockchain.** Holds the user's deposit address, the vault's own address and the
  destination address of a withdraw.

Anyone may call `flushZcashWithdraw` and `recordAttestation`: they take no secret, and every
value they are given is checked. Any user may call `startZcashDeposit` and
`startZcashWithdraw`, which bind the request to the caller's own secret key. Only the owner
of a request may call `completeZcashDeposit` or `completeZcashWithdraw`: each needs the secret
key whose ownership commitment the start recorded.

Twelve lines connect them: the user starts and completes deposits and withdraws on the vault,
and pays ZEC to the deposit address. The relayer flushes the withdraw queue. The vault
notifies the MPC through the signer, and the MPC reads the request from the vault. The MPC
posts the signature, then the attestation, to the responder, where the relayer picks both up.
The relayer broadcasts the signed transaction to Zcash and records the attestation on the
vault.

Three keys are derived from the MPC's root key and the vault, shown as dashed lines. The MPC
derives the key of the user's **deposit address** with the path
`zcashUserCommitment(sk, vault, cnt)`, so every deposit has an address of its own and two
deposits of one user are unrelated on chain. The path hashes the fixed domain tag
`"zcash-vault:user:"` with `sk`, `vault` and `cnt`. The MPC already keys every derivation by
the calling contract, and the tag keeps this hash apart from any other hash of the same secret
key, the ownership commitment `zcashOwnershipCommitment` with its tag `"zcash-vault:owner:"`
included. It derives the key of the **vault's own address** with the fixed path `"vault"`. Its
**response key**, pinned in the vault as `mpcResponseKey`, signs every attestation the vault
accepts. The actor map draws each key as a `keyDerivation(...)` box with one input per line,
whose first line names the MPC key version and the purpose: `2:bidirectional` marks version 2
of a key that signs Zcash transactions, and `2:attestation` marks version 2 of the response
key, which takes no path.

## The vault's UTXO set

The vault records the UTXOs of its own address in two maps, and a UTXO is never in both.

| Ledger field | Holds |
| --- | --- |
| `zcashAvailableUtxos` | `(txid, vout) -> value`: the UTXOs the vault owns and may spend |
| `zcashReservedUtxos` | `requestId -> (inIndex, UTXOs, sum)`: the UTXOs a withdraw has taken and not yet settled, with the withdraw that took them |

A vault UTXO `(txid, vout)` lives through these states:

| State | Ledger field | Moved there by | Description |
| --- | --- | --- | --- |
| **Unknown** | none | a sweep or a payout that creates it | The transaction that pays the vault has been built, and perhaps mined, but no attestation of it is recorded. |
| **Available** | `zcashAvailableUtxos` | the attestation of an executed deposit or withdraw, or of an unviable withdraw | The vault owns the UTXO and a flush may choose it. An executed deposit adds the sweep's output, an executed withdraw adds the payout's change, and an unviable withdraw returns the UTXOs it had reserved. |
| **Reserved** | `zcashReservedUtxos` | a flush that serves a withdraw | The UTXO is an input of that withdraw's payout and is held under its request id until the payout's verdict is recorded. |
| **Spent** | none | the attestation of an executed withdraw | The payout spent the UTXO and its reservation is removed. |

These states are what the two maps hold, and no field of the contract records them: a
request has too few states for a state machine to earn its place.

The vault learns a `txid` from the relayer, which knows it once the transaction is built. The
MPC's attestation signs a hash of the `txid`, and the vault records a UTXO only when the
`txid` it is given matches that hash.

### Where the vault's outputs sit

The vault never sees the Zcash transaction itself, only its `txid` and its verdict, so it can
record an output as its own only when it knows in advance at which position `vout` that output
sits. The circuits that build the vault's two transactions therefore fix their layout:

| Transaction | Output 0 | Output 1 |
| --- | --- | --- |
| The sweep of a deposit | `amount`, to the vault's own address | none |
| The payout of a withdraw | the amount less the miner fee, to the destination | the change, to the vault's own address, when the reserved UTXOs are worth more than the amount |

An executed deposit therefore puts `(txid, 0)` in `zcashAvailableUtxos`, and an executed
withdraw with change puts `(txid, 1)` there.

No output of either transaction is **dust**, an output worth less than three times the fee of
spending it, which zcashd
([`CTxOut::GetDustThreshold`](https://github.com/zcash/zcash/blob/558f686599586f55def3db86955d74d3be44605e/src/primitives/transaction.cpp#L67-L81))
refuses to relay. The deployer sets the floor as `zcashDustThreshold`: a deposit's amount is
at least it, a withdraw's amount exceeds the largest miner fee by at least it, and the flush
refuses UTXOs whose change is above zero and below it. Issue 13 of
[Design issues and solutions](design-issues.md#13-an-output-too-small-for-nodes-to-relay)
says why.

**Example.** A user deposits 1.0 ZEC, and the sweep's `txid` is `t1`. Its attestation puts
`(t1, 0) -> 1.0` in `zcashAvailableUtxos`: the UTXO is available. A withdraw of 0.4 ZEC
reaches the head of the queue, and its flush chooses `(t1, 0)` and moves it to
`zcashReservedUtxos`: the UTXO is reserved. The payout, with `txid` `t2`, pays 0.4 ZEC less
the miner fee to the destination at output 0 and the 0.6 ZEC of change to the vault at output
1. Its attestation of `executed` removes the reservation, so `(t1, 0)` is spent, and puts
`(t2, 1) -> 0.6` in `zcashAvailableUtxos`. Had it attested `unviable`, `(t1, 0)` would have
returned to `zcashAvailableUtxos` and `t2` would have created nothing.

## The height

Every request ends with exactly one verdict, and the expiry height is what makes that
possible. The MPC attests one of two:

- **`executed`**: mined in a block at or below its expiry height, with enough confirmations.
- **`unviable`**: the expiry height has passed, with enough confirmations, and it was not
  mined. Nothing was spent.

The Signet verdicts include a third, `failed`, which
[001](../001-unshielded-zcash/README.md#change-3-smaller-changes) finds a transparent Zcash
transaction never receives. The vault itself records `unviable` in two cases: for an
attestation decided before the request was sent, and for a withdraw it closes before sending
it, both below.

The user chooses the expiry height when a deposit or a withdraw starts. Any height above zero
and up to 499 999 999 is accepted: zero would mean the transaction never expires
([ZIP-203](https://zips.z.cash/zip-0203)), and a bound below the maximum is still
[open](#what-is-still-open). ZIP-203 names 40 blocks as the default expiry delta from Blossom
and recommends 120 blocks from NU7, which is the margin a wallet would add to the current
height.

An attestation carries a Zcash block height: for `executed` the height of the block that
holds the transaction, and for `unviable` the height at which the verdict was decided
([What the vault requires of the MPC](#what-the-vault-requires-of-the-mpc)). The vault keeps
the highest height it has seen in `lastSeen`, a `NumberedSet<RequestId>` as in the ERC20
vault ([Contention handling](../../../../erc20-vault/docs/contention-handling.md)):

- A request is stamped when it is sent, with `insertWithoutAdvancing`: its id is numbered with
  the height the vault has seen, and the height stays.
- `recordAttestation` records an attestation at or below the request's stamp as `unviable`,
  and raises the height with `raiseTo`. Such an attestation was decided before the request was
  sent, so it is the verdict of an earlier sending of the same request id, one the vault has
  already recorded.
- A withdraw's stamp is removed by `recordAttestation`, on either verdict, so an identical
  withdraw whose payout is the same transaction can be flushed after it
  ([issue 14](design-issues.md#14-an-unfinished-withdraw-blocks-an-identical-one)). A
  deposit's stamp is removed by `completeZcashDeposit`: until then it is what refuses the
  identical deposit started again over a recorded verdict.
- `insertWithoutAdvancing` and `raiseTo` change the counter without reading it, so two
  requests or two attestations never contend for it.
- No circuit reads the counter, and the flush is no exception.

The last point is a choice, and at first sight a strange one: the flush serves a withdraw
whose expiry height the vault has already seen pass. A flush that compared the expiry height
with the counter would read it, and a transaction fails when a value it read changed before
it landed ([Contention handling](../../../../erc20-vault/docs/contention-handling.md)). Every
attestation raises the counter, those of deposits included, so a steady stream of
attestations could make every flush fail, and the queue would stop while the vault was busy.
With no read, no attestation contends with the flush.

The cost is one wasted round for an expired withdraw. The MPC signs its payout, which can no
longer be mined, and attests it `unviable` at once
([What the vault requires of the MPC](#what-the-vault-requires-of-the-mpc)). Its UTXOs then
return to `zcashAvailableUtxos` and its amount is re-minted to the user. The cursor has moved
on at the flush, so the withdraws behind it wait for that round only when the UTXOs it holds
are the ones they need. Queueing attestations behind the flush would also remove the
contention, but every attestation would then wait for a flush.

## The deposit

A deposit takes three transactions on Midnight, and none of them waits in the withdraw queue.
Nothing in it competes for the vault's UTXOs: the deposit spends the user's own UTXOs, and the
one it creates for the vault has an outpoint no other operation writes.

![Deposit flow](deposit.drawio.png)

As illustrated, the flow comprises 7 steps:

- **1.** pay ZEC to a fresh deposit address
  - The user's wallet takes the next value of its deposit counter `cnt` and computes the
    deposit address the MPC will derive for it. The counter is private: it lives in the
    wallet, which reuses a value only to retry a deposit that failed or to sweep what an
    earlier deposit left at the address.
  - The user pays ZEC to that address from their Zcash wallet, in one or more UTXOs, and notes
    each one's outpoint and value.
  - A sweep takes at most 8 UTXOs. An address that holds more is emptied by further deposits
    started with the same counter, each naming the UTXOs it sweeps, and each its own request.
- **2.** startZcashDeposit(...) builds the sweep, stamps the request and notifies the MPC
  - [startZcashDeposit](#startzcashdeposit) computes the path from the user's secret key, the
    vault and `cnt`, and builds the **sweep**: every named UTXO of the deposit address in, one
    output of `amount`, at least the dust floor `zcashDustThreshold`, to the vault's own
    address at position 0, and the expiry height. The rest of the UTXOs' value is the miner
    fee, which the user chooses.
  - It computes the request id, refuses one that is already open, stamps it in `lastSeen` and
    records the request and its amount in `zcashDepositRequests`, with the ownership
    commitment that makes completing the deposit depositor-only.
  - It notifies the MPC through the signer.
- **3.** the MPC reads the request and signs the sweep with the deposit address's key
  - The MPC reads the request from the vault, derives the deposit address's key from the
    path, signs each input and posts the signatures to the responder.
  - The relayer picks the signatures up from the responder.
- **4.** broadcast the sweep to the Zcash chain
  - The relayer attaches the signatures and broadcasts the sweep. Its `txid` was fixed when it
    was built.
- **5.** the MPC attests the sweep's verdict
  - Once the sweep is mined and confirmed, or its expiry height has passed and it was not
    mined, the MPC posts an attestation of the verdict, its block height and a hash of the
    `txid` to the responder.
  - The relayer picks the attestation, a `RespondBidirectionalEvent`, up from the responder.
- **6.** recordAttestation(...) records the verdict and the vault's new UTXO
  - Anyone may call [recordAttestation](#recordattestation) with the attestation and the
    `txid`. It verifies the MPC's signature with `mpcResponseKey`, records the verdict on the
    request (`unviable` when the attestation is stale) and raises the height.
  - On `executed` it checks the `txid` against the attested hash and puts `(txid, 0)` with the
    deposit's amount in `zcashAvailableUtxos`, at the position
    [where the vault's outputs sit](#where-the-vaults-outputs-sit). The vault owns the UTXO from here, whether or
    not the user ever completes.
- **7.** completeZcashDeposit(...) settles the request and mints
  - [completeZcashDeposit](#completezcashdeposit) proves the caller holds the secret key of the
    ownership commitment, requires a recorded verdict and removes the request's entries.
  - On `executed` it mints `amount` vault ZEC coins to the recipient the user names. On
    `unviable` it mints nothing, and this request swept nothing. The deposit address keeps
    every UTXO no sweep has spent, and the user can sweep them with the same counter and a
    new expiry height. A deposit started again over a sweep the vault had already recorded
    as `executed` also ends here, with nothing left to sweep
    ([issue 15](design-issues.md#15-an-identical-deposit-started-again-mints-twice)).

## The withdraw

A withdraw takes four transactions on Midnight. Its start fixes who is paid and how much, but
not which vault UTXOs pay: those are chosen when the withdraw reaches the head of the
[withdraw queue](#the-withdraw-queue-and-its-ordered-flush) and is flushed.

![Withdraw flow](withdraw.drawio.png)

As illustrated, the flow comprises 7 steps:

- **1.** startZcashWithdraw(...) burns the vault coin and takes a place in the queue
  - The user picks a random 32-byte `inIndex` and a fresh transparent address of their own
    wallet as the destination, and surrenders a vault ZEC coin worth the amount plus the
    vault's withdraw fee.
  - The amount must exceed the [ZIP-317](https://zips.z.cash/zip-0317) miner fee of the
    largest payout a flush can build, 8 inputs and two outputs, by at least the dust floor
    `zcashDustThreshold`, so every flush of it can pay its fee and leave a destination output
    that is not dust, whichever UTXOs are chosen.
  - [startZcashWithdraw](#startzcashwithdraw) burns the coin, mints the withdraw fee to the
    fee recipient, records the destination, amount and expiry height under `inIndex` in
    `zcashWithdrawRequests` with the ownership commitment, and takes the next place in
    `zcashWithdrawQueue`.
- **2.** flushZcashWithdraw(...) serves the head of the queue, closing it when it can no longer be paid and reserving its UTXOs otherwise
  - Anyone may call [flushZcashWithdraw](#flushzcashwithdraw) with the `inIndex` at the head
    and a choice of available UTXOs. It refuses any withdraw but the one at the place the
    cursor `zcashNextWithdraw` names, and moves the cursor on.
  - **Closed.** When the withdraw's amount no longer exceeds the miner fee of the largest
    payout under the fee settings in force by the dust floor, a payout might not cover its fee
    or might leave a dust output. The flush then records the withdraw as `unviable`, reserves
    nothing and sends nothing, and the flow goes to step 7.
  - **Served.** Otherwise it checks the chosen UTXOs: each is available, together they cover
    the amount, none is superfluous, and their change is zero or at least the dust floor. It
    moves them from `zcashAvailableUtxos` to `zcashReservedUtxos` and builds the **payout**:
    the amount less the ZIP-317 miner fee for that many inputs to the destination at output
    0, the change to the vault's own address at output 1.
  - The flush reads no height, so it serves a withdraw whose expiry height has passed as any
    other ([The height](#the-height) says why). Its payout cannot be mined, the MPC attests
    it `unviable` in step 5, and steps 6 and 7 return its UTXOs and re-mint its amount.
  - It computes the request id, stamps it in `lastSeen`, records it on the withdraw and
    notifies the MPC through the signer.
- **3.** the MPC reads the request and signs the payout with the vault's key
  - The MPC reads the request from the vault, derives the vault's own key, signs each input
    and posts the signatures to the responder.
  - The relayer picks the signatures up from the responder.
- **4.** broadcast the payout to the Zcash chain
  - The relayer attaches the signatures and broadcasts the payout.
- **5.** the MPC attests the payout's verdict
  - As for the deposit: the MPC attests the verdict, its block height and a hash of the
    `txid`, and the relayer picks the attestation up from the responder.
  - A payout whose expiry height has already passed when the MPC reads it is attested
    `unviable` at once, as
    [What the vault requires of the MPC](#what-the-vault-requires-of-the-mpc) sets out.
- **6.** recordAttestation(...) releases the reservation and records the change
  - [recordAttestation](#recordattestation) verifies the MPC's signature with
    `mpcResponseKey`, finds the withdraw through its reservation, records the verdict on it
    (`unviable` when the attestation is stale), removes the reservation and the request's
    stamp in `lastSeen`, and raises the height.
  - On `executed` the reserved UTXOs are spent, and the change `(txid, 1)` goes into
    `zcashAvailableUtxos`, at the position
    [where the vault's outputs sit](#where-the-vaults-outputs-sit). On `unviable` nothing was spent, and the reserved UTXOs go back to
    `zcashAvailableUtxos`.
  - The change and the released UTXOs are written as the attestation is recorded, never
    through the queue, so the head of the queue never waits on something queued behind it.
  - The stamp goes on both verdicts, so a later withdraw whose payout is the same
    transaction is not refused as already open
    ([issue 14](design-issues.md#14-an-unfinished-withdraw-blocks-an-identical-one)).
- **7.** completeZcashWithdraw(...) settles the withdraw and re-mints when it was unviable
  - [completeZcashWithdraw](#completezcashwithdraw) proves ownership of `inIndex`, requires a
    verdict, and removes the withdraw from `zcashWithdrawRequests` and its place in the
    queue.
  - On `unviable` it re-mints the amount to the user. The withdraw fee is kept on every
    verdict.

The miner fee comes out of the payout because it is paid in ZEC: if the vault paid it, the
ZEC the vault holds would fall below the vault coins in circulation.

## The withdraw queue and its ordered flush

Withdraws compete for the vault's UTXOs, so they are served one at a time, in the order they
started.

- `zcashWithdrawQueue` is a `NumberedSet` of the `inIndex` of every open withdraw. A start
  calls `insert`, which numbers the withdraw with the next place and advances the counter
  without reading it, so two starts that land in the same block both succeed and take
  different places.
- `zcashNextWithdraw` is the cursor: the place the next flush must serve. A flush is given
  one withdraw, asserts that its place is the cursor, and advances the cursor. The caller of
  the flush picks the UTXOs, but never which withdraw is served next.
- Only withdraws queue. A deposit, the change of a withdraw and the release of a reservation
  each write a key no other operation writes, and are written as their attestation is
  recorded. A single queue for everything would deadlock: the head would wait for change
  whose attestation is queued behind it.

The diagram below has two users race. The vault holds two UTXOs, `u1` of 4 ZEC and `u2` of
1 ZEC. Alice withdraws 3 ZEC and Bob 2 ZEC, and both start in the same block.

![FIFO flush with two users racing](fifo-flush.drawio.png)

As illustrated, the flow comprises 6 steps:

- **1.** Alice's startZcashWithdraw(...) takes place 0 in the queue
  - [startZcashWithdraw](#startzcashwithdraw) numbers Alice's withdraw with place 0.
  - Both starts land in the same block, in either order, and neither reads the queue's
    counter, so neither fails. Alice's landed first.
  - Available: `u1` 4, `u2` 1. Reserved: none.
- **2.** Bob's startZcashWithdraw(...) takes place 1 in the queue
  - [startZcashWithdraw](#startzcashwithdraw) numbers Bob's withdraw with place 1.
  - Available: `u1` 4, `u2` 1. Reserved: none.
- **3.** a flushZcashWithdraw(...) of Bob's withdraw is refused while the cursor names place 0
  - [flushZcashWithdraw](#flushzcashwithdraw) serves only the place the cursor names, so no
    caller can serve Bob before Alice.
  - Available: `u1` 4, `u2` 1. Reserved: none.
- **4.** flushZcashWithdraw(...) serves Alice with `u1` and moves the cursor to place 1
  - [flushZcashWithdraw](#flushzcashwithdraw) is given Alice's withdraw, which holds the
    place the cursor names.
  - `u2` alone does not cover 3 ZEC, and `u1` with `u2` holds a superfluous input, so `u1`
    alone is the one choice the flush accepts. Alice's payout leaves 1 ZEC of change.
  - Available: `u2` 1. Reserved: Alice's request, `u1` 4.
  - Bob's withdraw is now the head, and the 1 ZEC available does not cover it, so a flush of
    it fails until more is available.
- **5.** recordAttestation(...) settles Alice's payout and makes her change available
  - Between steps 4 and 5 the MPC signs Alice's payout, the relayer broadcasts it and the MPC
    attests it executed, as in the [withdraw](#the-withdraw).
  - [recordAttestation](#recordattestation) removes the reservation and records the change
    `cA` at output 1 of Alice's payout. It does not wait on the queue.
  - Available: `u2` 1, `cA` 1. Reserved: none.
- **6.** flushZcashWithdraw(...) serves Bob with `u2` and Alice's change
  - [flushZcashWithdraw](#flushzcashwithdraw) is given Bob's withdraw, now at the place the
    cursor names.
  - Together they cover 2 ZEC exactly and neither is superfluous.
  - Available: none. Reserved: Bob's request, `u2` 1 and `cA` 1.

## The simplified Compact

The blocks below are simplified Compact. They leave out `disclose`, casts and the exact Signet
library calls, write a struct updated in place with `...`, and name the helpers whose shape is
the ERC20 vault's (building and identifying the signing event, notifying the MPC,
verifying an attestation) without writing them out. Their names are the proposal's.

### Ledger

```compact
// Configuration, set by the deployer.
export ledger mpcResponseKey: Secp256k1Point;
// The vault's own address, derived from the path "vault".
export ledger zcashVaultPkh: Bytes<20>;
export ledger zcashWithdrawFee: Uint<64>;        // the vault's fee on a withdraw, in zatoshis
export ledger zcashMarginalFee: Uint<64>;        // ZIP-317 marginal_fee, in zatoshis
export ledger zcashStandardInputSize: Uint<64>;  // ZIP-317 p2pkh_standard_input_size, in bytes
export ledger zcashDustThreshold: Uint<64>;      // the smallest output value nodes relay, in zatoshis

// The UTXO set.
export ledger zcashAvailableUtxos: Map<ZcashOutpoint, Uint<64>>;
export ledger zcashReservedUtxos: Map<RequestId, ZcashReservation>;

// Every sent request, numbered with the highest attested Zcash height when it was sent,
// and the counter is that height.
export ledger lastSeen: NumberedSet<RequestId>;

// Every open withdraw's inIndex, numbered with its place, and the place the flush serves next.
export ledger zcashWithdrawQueue: NumberedSet<Bytes<32>>;
export ledger zcashNextWithdraw: Counter;

// The two request maps, which the MPC reads.
export ledger zcashDepositRequests: Map<RequestId, ZcashDepositRequest>;
export ledger zcashWithdrawRequests: Map<Bytes<32>, ZcashWithdrawRequest>;

witness callerSecretKey(): Bytes<32>;
```

### Types

```compact
export struct ZcashOutpoint { txid: Bytes<32>; vout: Uint<32>; }
export struct ZcashUtxo { outpoint: ZcashOutpoint; value: Uint<64>; }
export struct ZcashOutput { pkh: Bytes<20>; value: Uint<64>; }

// A transaction spends at most 8 inputs: a circuit's vectors have a fixed length, and 8 is
// this proposal's placeholder.
export struct ZcashReservation {
  inIndex: Bytes<32>;
  utxos: Vector<8, Maybe<ZcashUtxo>>;
  sum: Uint<64>;
}

export struct ZcashDepositRequest {
  event: SignBidirectionalEvent;
  amount: Uint<64>;
  commitment: Bytes<32>;         // zcashOwnershipCommitment(sk, requestId)
  verdict: Maybe<OutputKind>;
}

export struct ZcashWithdrawRequest {
  destPkh: Bytes<20>;
  amount: Uint<64>;
  expiryHeight: Uint<32>;
  commitment: Bytes<32>;         // zcashOwnershipCommitment(sk, inIndex)
  requestId: Maybe<RequestId>;
  event: Maybe<SignBidirectionalEvent>;
  verdict: Maybe<OutputKind>;
}
```

In the built contract the signing event sits in the Signet event map the MPC reads, beside
the request's other fields. The proposal keeps it in the request entry so that each operation
has one map.

### Commitments and the miner fee

```compact
// The MPC derivation path of the deposit address of counter value cnt in this vault.
export pure circuit zcashUserCommitment(
  sk: Bytes<32>,
  vault: ContractAddress,
  cnt: Uint<64>
): Bytes<32> {
  return upgradeFromTransient(transientHash(sk, vault.bytes, cnt, pad(32, "zcash-vault:user:")));
}

// Pins who may complete a request: key is a deposit's requestId or a withdraw's inIndex.
export pure circuit zcashOwnershipCommitment(sk: Bytes<32>, key: Bytes<32>): Bytes<32> {
  return upgradeFromTransient(transientHash(sk, key, pad(32, "zcash-vault:owner:")));
}

// ZIP-317 conventional fee of a transparent transaction with P2PKH inputs and outputs.
circuit zcashConventionalFee(inputs: Uint<8>, outputs: Uint<8>): Uint<64> {
  const inputActions = ceilDiv(inputs * zcashP2pkhInputSize(), zcashStandardInputSize);
  const outputActions = ceilDiv(outputs * 34, 34);  // p2pkh_standard_output_size
  return zcashMarginalFee * max(2, max(inputActions, outputActions));  // grace_actions = 2
}
```

The fee is the formula of [ZIP-317](https://zips.z.cash/zip-0317). Its revisions change two
constants: the marginal fee is 5000 zatoshis before Revision 2 and 1000 from it, and the
standard input size is 150 bytes before Revision 3 and 160 from it. Both are therefore
settings the deployer sets, `zcashMarginalFee` and `zcashStandardInputSize`, so the vault
follows the rule in force without a new contract. `zcashP2pkhInputSize()` is the largest size
of a signed P2PKH input, the size the fee must cover before the signatures exist.

### startZcashDeposit

```compact
export circuit startZcashDeposit(
  utxos: Vector<8, Maybe<ZcashUtxo>>,  // the UTXOs of the deposit address this sweep takes
  amount: Uint<64>,
  expiryHeight: Uint<32>,
  cnt: Uint<64>                        // private
): RequestId {
  assert(amount >= zcashDustThreshold, "The amount is dust");
  assert(expiryHeight > 0 && expiryHeight <= 499999999, "Expiry height out of range");
  assert(sumOf(utxos) > amount, "The UTXOs must pay the amount and a miner fee");

  const path = zcashUserCommitment(callerSecretKey(), kernel.self(), cnt);
  const sweep = zcashTransparentTx(
    utxos,
    [ZcashOutput { pkh: zcashVaultPkh, value: amount }],
    expiryHeight
  );
  const event = zcashSignEvent(path, sweep);
  const requestId = zcashRequestId(event);

  assert(!lastSeen.member(requestId), "Request already open");
  lastSeen.insertWithoutAdvancing(requestId);
  zcashDepositRequests.insert(requestId, ZcashDepositRequest {
    event: event,
    amount: amount,
    commitment: zcashOwnershipCommitment(callerSecretKey(), requestId),
    verdict: none,
  });
  signetSigner.signBidirectional(requestId, zcashNotification(zcashDepositRequests));
  return requestId;
}
```

### recordAttestation

```compact
// Permissionless. txid is ignored unless the verdict is executed.
export circuit recordAttestation(attestation: RespondBidirectionalEvent, txid: Bytes<32>): [] {
  assert(verifyAttestation(attestation, mpcResponseKey), "Invalid attestation signature");
  const requestId = attestation.requestId;
  assert(lastSeen.member(requestId), "Request not sent");

  // At or below the stamp, the attestation was decided before this sending of the request id.
  const stale = attestation.blockHeight <= lastSeen.lookup(requestId);
  const verdict = stale ? OutputKind.unviable : attestation.outputKind;
  const executed = verdict == OutputKind.executed;
  if (executed) {
    assert(attestedOutputHash(txid) == attestation.outputHash, "Wrong txid");
  }

  if (zcashDepositRequests.member(requestId)) {
    const deposit = zcashDepositRequests.lookup(requestId);
    assert(deposit.verdict.is_none, "Attestation already recorded");
    zcashDepositRequests.insert(
      requestId,
      ZcashDepositRequest { ...deposit, verdict: some(verdict) }
    );
    if (executed) {
      zcashAvailableUtxos.insert(ZcashOutpoint { txid: txid, vout: 0 }, deposit.amount);
    }
  } else {
    const reservation = zcashReservedUtxos.lookup(requestId);
    zcashReservedUtxos.remove(requestId);
    // On either verdict, so that an identical payout can be flushed again.
    lastSeen.remove(requestId);
    const withdraw = zcashWithdrawRequests.lookup(reservation.inIndex);
    zcashWithdrawRequests.insert(
      reservation.inIndex,
      ZcashWithdrawRequest { ...withdraw, verdict: some(verdict) }
    );
    if (executed) {
      if (reservation.sum > withdraw.amount) {
        zcashAvailableUtxos.insert(
          ZcashOutpoint { txid: txid, vout: 1 },
          reservation.sum - withdraw.amount
        );
      }
    } else {
      for (const u of reservation.utxos) {
        if (u.is_some) { zcashAvailableUtxos.insert(u.value.outpoint, u.value.value); }
      }
    }
  }

  lastSeen.raiseTo(attestation.blockHeight);
}
```

### completeZcashDeposit

```compact
export circuit completeZcashDeposit(
  requestId: RequestId,
  mintNonce: Bytes<32>,  // random, or the minted coin links to the deposit
  recipient: Either<ZswapCoinPublicKey, ContractAddress>
): [] {
  assert(zcashDepositRequests.member(requestId), "Request not started");
  const deposit = zcashDepositRequests.lookup(requestId);
  assert(
    deposit.commitment == zcashOwnershipCommitment(callerSecretKey(), requestId),
    "Not the depositor"
  );
  assert(deposit.verdict.is_some, "Attestation not recorded");

  zcashDepositRequests.remove(requestId);
  lastSeen.remove(requestId);
  if (deposit.verdict.value == OutputKind.executed) {
    mintShieldedToken(zcashVaultTokenDomainSeparator(), deposit.amount, mintNonce, recipient);
  }
}
```

### startZcashWithdraw

```compact
export circuit startZcashWithdraw(
  inIndex: Bytes<32>,      // random, or the withdraw links to its complete
  destPkh: Bytes<20>,
  amount: Uint<64>,
  expiryHeight: Uint<32>,
  coin: ShieldedCoinInfo
): [] {
  assert(destPkh != 0, "Destination cannot be zero");
  // The fee of the largest payout a flush can build: 8 inputs, the destination and the change.
  assert(
    amount >= zcashConventionalFee(8, 2) + zcashDustThreshold,
    "The amount does not cover the largest miner fee and the dust floor"
  );
  assert(expiryHeight > 0 && expiryHeight <= 499999999, "Expiry height out of range");
  assert(!zcashWithdrawQueue.member(inIndex), "Index already in use");

  assert(
    coin.color == tokenType(zcashVaultTokenDomainSeparator(), kernel.self()),
    "Not a vault ZEC coin"
  );
  assert(coin.value == amount + zcashWithdrawFee, "Coin value must equal the amount plus the fee");
  // Burns the coin and mints the fee, as the ERC20 vault's takeFee.
  takeFee(coin, zcashWithdrawFee);

  zcashWithdrawRequests.insert(inIndex, ZcashWithdrawRequest {
    destPkh: destPkh,
    amount: amount,
    expiryHeight: expiryHeight,
    commitment: zcashOwnershipCommitment(callerSecretKey(), inIndex),
    requestId: none,
    event: none,
    verdict: none,
  });
  zcashWithdrawQueue.insert(inIndex);
}
```

### flushZcashWithdraw

```compact
// Permissionless: the caller chooses the UTXOs, the queue chooses the withdraw.
export circuit flushZcashWithdraw(inIndex: Bytes<32>, utxos: Vector<8, Maybe<ZcashUtxo>>): [] {
  assert(zcashWithdrawQueue.member(inIndex), "Withdraw not queued");
  assert(
    zcashWithdrawQueue.lookup(inIndex) == zcashNextWithdraw.read(),
    "Not the head of the queue"
  );
  zcashNextWithdraw.increment(1);
  const withdraw = zcashWithdrawRequests.lookup(inIndex);

  // A head past its expiry height is served too: reading the lastSeen counter here would make
  // every attestation contend with the flush.
  // The fee settings may have risen since the start, so its check is made again here.
  const tooSmall = withdraw.amount < zcashConventionalFee(8, 2) + zcashDustThreshold;
  if (tooSmall) {
    zcashWithdrawRequests.insert(
      inIndex,
      ZcashWithdrawRequest { ...withdraw, verdict: some(OutputKind.unviable) }
    );
    return;
  }

  // Removing each UTXO as it is checked also refuses one named twice.
  for (const u of utxos) {
    if (u.is_some) {
      assert(zcashAvailableUtxos.member(u.value.outpoint), "UTXO not available");
      assert(zcashAvailableUtxos.lookup(u.value.outpoint) == u.value.value, "Wrong UTXO value");
      zcashAvailableUtxos.remove(u.value.outpoint);
    }
  }
  const sum = sumOf(utxos);
  assert(sum >= withdraw.amount, "The UTXOs do not cover the amount");
  for (const u of utxos) {
    if (u.is_some) { assert(sum - u.value.value < withdraw.amount, "Superfluous input"); }
  }

  const change = sum - withdraw.amount;
  assert(change == 0 || change >= zcashDustThreshold, "The change is dust");
  // The destination's output is at least the dust floor, as tooSmall is false.
  const minerFee = zcashConventionalFee(countOf(utxos), change > 0 ? 2 : 1);
  const payout = zcashTransparentTx(
    utxos,
    [
      ZcashOutput { pkh: withdraw.destPkh, value: withdraw.amount - minerFee },  // output 0
      ZcashOutput { pkh: zcashVaultPkh, value: change },  // output 1, left out when zero
    ],
    withdraw.expiryHeight
  );
  const event = zcashSignEvent(pad(32, "vault"), payout);
  const requestId = zcashRequestId(event);

  assert(!lastSeen.member(requestId), "Request already open");
  lastSeen.insertWithoutAdvancing(requestId);
  zcashReservedUtxos.insert(
    requestId,
    ZcashReservation { inIndex: inIndex, utxos: utxos, sum: sum }
  );
  zcashWithdrawRequests.insert(
    inIndex,
    ZcashWithdrawRequest { ...withdraw, requestId: some(requestId), event: some(event) }
  );
  signetSigner.signBidirectional(requestId, zcashNotification(zcashWithdrawRequests));
}
```

### completeZcashWithdraw

```compact
export circuit completeZcashWithdraw(
  inIndex: Bytes<32>,
  mintNonce: Bytes<32>  // random, or the re-minted coin links to the withdraw
): [] {
  assert(zcashWithdrawRequests.member(inIndex), "Withdraw not started");
  const withdraw = zcashWithdrawRequests.lookup(inIndex);
  assert(
    withdraw.commitment == zcashOwnershipCommitment(callerSecretKey(), inIndex),
    "Not the withdrawer"
  );
  assert(withdraw.verdict.is_some, "Withdraw not settled");

  zcashWithdrawRequests.remove(inIndex);
  zcashWithdrawQueue.remove(inIndex);
  // Of the two verdicts only executed paid the destination.
  if (withdraw.verdict.value != OutputKind.executed) {
    mintShieldedToken(
      zcashVaultTokenDomainSeparator(),
      withdraw.amount,
      mintNonce,
      left(ownPublicKey())
    );
  }
}
```

## What the vault requires of the MPC

The vault trusts the Sig Network Distributed MPC for two things: signing the Zcash
transactions it asks for, and attesting what became of each. This section is the input to the
MPC's build. Each requirement names what the MPC is given and what it must produce, so that its
builders can test it without the vault.

Signing:

- **A request is read from the vault.** A deposit's sweep is read from
  `zcashDepositRequests` and a withdraw's payout from `zcashWithdrawRequests`, each under its
  request id. The request holds a version 5 transparent transaction, whole: its inputs, its
  outputs and its expiry height.
- **Several inputs, under one derived key.** A transaction spends from 1 to 8 P2PKH inputs,
  and every input of one transaction is locked to the same address. The MPC derives one key
  from the request's path, `zcashUserCommitment(sk, vault, cnt)` for a sweep and `"vault"` for
  a payout, with the key version and purpose `2:bidirectional`, and signs every input with it.
  Given a transaction of 8 inputs, it returns 8 signatures, each valid for its input under
  [ZIP-244](https://zips.z.cash/zip-0244).
- **The transaction is signed as it was read.** The MPC changes no input, output or expiry
  height, so the `txid` the vault computed is the `txid` of the transaction it signed.

Attesting:

- **One verdict per request, `executed` or `unviable`.** The MPC attests each request it has
  read, and never both verdicts for one request id.
- **A request id sent a second time.** Once the vault has recorded a verdict, it can send the
  same request id again: an identical withdraw flushed with the same UTXOs after the record,
  or an identical deposit started again after its complete. The transaction is the one
  already attested, and the vault records the second sending `unviable` whatever the MPC
  does. The first attestation, submitted again, is stale, as its record raised the height the
  new stamp takes to its own height,
  an `executed` attested again carries the height of the same block and is stale too, and an
  `unviable` attested again is `unviable`. The MPC may therefore attest the second sending
  again or leave it to the first attestation.
- **`executed`**: the transaction is mined in a block at or below its expiry height, and
  that block has the confirmations the MPC waits for.
- **`unviable` at expiry**: the chain has passed the expiry height by those confirmations and
  the transaction is not mined. Under [ZIP-203](https://zips.z.cash/zip-0203) a transaction
  of expiry height N is valid in block N and in no block after it.
- **`unviable` at once for a request already expired**: when the MPC reads a request whose
  expiry height is at or below the height of the latest block, the transaction can never be
  mined, and the MPC attests it `unviable` without waiting, as the Tron integration does. The
  vault [serves such a withdraw](#the-height) and relies on this to return its UTXOs quickly.
- **`unviable` when an input is spent elsewhere**: once any input of the transaction is spent
  by another transaction, confirmed, the transaction can never be mined, and the MPC attests
  it `unviable` without waiting for its expiry height. The
  [deployer replacement](#what-is-still-open) relies on this.
- **What the attestation signs.** The request id, the verdict, the attested height, and the
  hash of the `txid` that `attestedOutputHash` computes, signed with the response key
  `mpcResponseKey`, version and purpose `2:attestation`.
- **The attested height.** An `executed` verdict is attested at the height of the
  block that holds the transaction, whenever the MPC attests it. An `unviable` verdict is attested at
  the height of the latest block when it was decided. The vault records an attestation at or
  below the request's stamp in `lastSeen` as `unviable`. A request started again after the
  vault recorded its transaction as `executed`, as an identical deposit can be, is then
  stamped at or above the height of that transaction's block, and closes as `unviable` with
  nothing minted
  ([issue 15](design-issues.md#15-an-identical-deposit-started-again-mints-twice)). The ERC20
  vault rests on the same rule
  ([Contention handling](../../../../erc20-vault/docs/contention-handling.md)).

## What is still open

Each of these is a requirement this proposal states and does not yet meet. The problem behind
each, and the candidates, are in [Design issues and solutions](design-issues.md).

- **A bound on the expiry height.** Any height up to 499 999 999 is accepted for now, by the
  contract and by the MPC. A reservation should end in bounded time.
- **The vault's Zcash clock.** The vault learns the Zcash height only from attestations, so
  on a quiet vault the height it holds falls behind the chain. No rule of this proposal
  compares an expiry height with it, but a bound on the expiry height would.
- **A deployer replacement.** The deployer has no way to free a reservation whose payout will
  never be mined. The likely form spends one of its UTXOs back to the vault, and needs the MPC
  to attest the original request `unviable` once one of its inputs is spent elsewhere, as
  [What the vault requires of the MPC](#what-the-vault-requires-of-the-mpc) states.
- **Consolidation.** The vault can hold enough ZEC for the head of the queue and still be
  unable to serve it, when no 8 of its UTXOs cover the amount, or when every choice that
  covers it holds a superfluous input or leaves change below the dust floor. With UTXOs of 5,
  3 and 2 ZEC and a head of 5 ZEC less 10 zatoshis, the vault holds 10 ZEC and no flush of the
  head succeeds under a floor of 54 zatoshis: 5 alone and 3 with 2 each leave 10 zatoshis of
  change, and every other choice
  holds a superfluous input. Merging UTXOs is then a need, and every withdraw behind the head
  waits until it is met.

**Batching of withdraws** is open too, as a design still to be made. One Zcash payout would
serve several withdraws, with an output for each, so a payout would no longer hold whole UTXOs
for one withdraw until that withdraw's attestation. It needs a design of its own, above all
for the expiry height the withdraws of one payout would share.

The strategy by which a relayer chooses UTXOs for a flush, and the number of confirmations
the MPC waits for, stay the open questions of
[001](../001-unshielded-zcash/README.md#6-open-questions).
