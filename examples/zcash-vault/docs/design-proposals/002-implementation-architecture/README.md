# 002: Implementation architecture of the unshielded Zcash vault

This proposal designs the contract of a Midnight vault that holds
[transparent](zcash-background-knowledge.md#terms) [ZEC](zcash-background-knowledge.md#terms) on
the Zcash chain and issues shielded vault ZEC coins on Midnight against it. A user deposits ZEC
and receives vault coins, and later surrenders vault coins to have ZEC paid to a Zcash address.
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

To follow this proposal you need the Zcash concepts set out in
[Zcash background knowledge](zcash-background-knowledge.md), beside this README: the UTXO as an
input, as an output and on chain, the expiry height and the fee. Read it first. Its
[table of terms](zcash-background-knowledge.md#terms) explains each Zcash word used here, such
as ZIP, a Zcash Improvement Proposal.

The proposal reads in this order:

- [The actor map](#the-actor-map), [the vault's UTXO set](#the-vaults-utxo-set) and [the
  height](#the-height): what the vault holds and how it learns of the Zcash chain.
- [The deposit](#the-deposit), [the withdraw](#the-withdraw) and [the batch
  flush](#the-batch-flush): the three flows, each a numbered step list beside its diagram.
- [The proving race](#the-proving-race), [why the flush gate's time can be
  trusted](#why-the-flush-gates-time-can-be-trusted), [off-chain coin
  selection](#off-chain-coin-selection) and [consolidation](#consolidation): how a batch is
  chosen and what that choice cannot prevent.
- [The simplified Compact](#the-simplified-compact), [the administrative
  circuits](#the-administrative-circuits) and [what the vault requires of the
  MPC](#what-the-vault-requires-of-the-mpc): the ledger, the circuits, the settings and the
  MPC's part.
- [What is left to tune](#what-is-left-to-tune), [known limitations](#known-limitations) and
  [what is still open](#what-is-still-open).

## The actor map

![Actor map](actor-map.drawio.png)

Eight actors take part.

- **User.** Holds a Midnight wallet, a Zcash wallet, a secret key and a private deposit
  counter `cnt`. The secret key never leaves the user's machine: circuits read it through the
  witness `callerSecretKey`.
- **Vault dApp/Relayer.** Anyone running the vault's off-chain code. It flushes withdraws,
  which means it calls the circuit that pays a batch of pending withdraws from UTXOs of the
  vault. It picks up the MPC's signatures and attestations, broadcasts the signed transactions
  to Zcash and records each attestation on the vault. It is trusted with nothing: every value
  it passes is checked in a circuit.
- **Deployer.** Deploys the vault, which seals the commitment of the deployer's secret key,
  and alone calls the administrative circuits: `initialise` once, then the setters that change
  a setting ([The administrative circuits](#the-administrative-circuits)).
- **Zcash Vault Contract**, **Sig Network Signer Contract** and **Sig Network Responder
  Contract**, all three on Midnight. The vault holds the ledger fields and the thirteen circuits
  of this proposal. The signer receives the vault's notification that a request awaits a
  signature. The responder carries the MPC's signatures and attestations.
- **Sig Network Distributed MPC.** Reads each request from the vault, signs it with a key
  derived for the vault, and attests its outcome once the Zcash chain has settled it.
- **Zcash Blockchain.** Holds the user's deposit address, the vault's own address and the
  destination address of a withdraw.

The vault has thirteen circuits:

| Circuit | Description | Authentication |
| --- | --- | --- |
| [startZcashDeposit](#startzcashdeposit) | Starts a deposit: builds the sweep of the user's UTXOs at the deposit address to the vault's own address, and sends it to the MPC to sign. | Any user. The request is bound to the caller's secret key, whose ownership commitment it records. |
| [recordAttestation](#recordattestation) | Records the MPC's verdict on a deposit or a batch, and on `executed` the UTXO the transaction creates for the vault. | Anyone. The attestation must verify against `mpcResponseKey`. |
| [completeZcashDeposit](#completezcashdeposit) | Settles a deposit once its verdict is recorded, and on `executed` mints vault ZEC coins to the recipient the user names. | The depositor alone: the caller's secret key must match the ownership commitment the start recorded. |
| [startZcashWithdraw](#startzcashwithdraw) | Starts a withdraw: burns a vault ZEC coin, takes the vault fee and records the withdraw, pending. | Any holder of a vault ZEC coin worth the amount, the vault fee and the [miner fee](zcash-background-knowledge.md#terms) contribution. The withdraw is bound to the caller's secret key, whose ownership commitment it records. |
| [flushZcashWithdraw](#flushzcashwithdraw) | Pays a batch of pending withdraws: reserves the UTXOs of the vault it is given, builds the payout and sends it to the MPC to sign. | Anyone. The flush gate limits how often a batch smaller than `zcashBatchMin` passes. |
| [completeZcashWithdraw](#completezcashwithdraw) | Settles a withdraw once its verdict is recorded, and on `unviable` mints the amount and the miner fee contribution back. | The withdrawer alone: the caller's secret key must match the ownership commitment the start recorded. |
| [initialise](#initialise) | Sets, once, the MPC's response key, the vault's own address and every setting. | The deployer alone, through `requireDeployer()`. |
| [setZcashFees](#the-setters) | Sets the vault fee and the miner fee contribution a withdraw pays. | The deployer alone, through `requireDeployer()`. |
| [setZcashFeeRecipient](#the-setters) | Sets the fee recipient: the coin public key the vault fee is minted to, and the encryption public key a client makes the fee coin's ciphertext for. | The deployer alone, through `requireDeployer()`. |
| [setZcashRelayPolicy](#the-setters) | Sets the two ZIP-317 constants of the miner fee and the dust floor. | The deployer alone, through `requireDeployer()`. |
| [setZcashFlushGate](#the-setters) | Sets the batch size, the time gap and its tolerance of the flush gate. | The deployer alone, through `requireDeployer()`. |
| [setZcashExpiryWindow](#the-setters) | Sets the expiry window of a batch's payout. | The deployer alone, through `requireDeployer()`. |
| [setZcashConsensusBranchId](#the-setters) | Sets the consensus branch id of every transaction the vault builds. | The deployer alone, through `requireDeployer()`. |

The circuits open to anyone take no secret, and every value they are given is checked.

Thirteen lines connect them: the deployer initialises the vault and changes its settings. The
user starts and completes deposits and withdraws on the vault, and pays ZEC to the deposit
address. The relayer flushes batches of withdraws. The vault notifies the MPC through the
signer, and the MPC reads the request from the vault. The MPC posts the signature, then the
attestation, to the responder, where the relayer picks both up. The relayer broadcasts the
signed transaction to Zcash and records the attestation on the vault.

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

The vault's ZEC is a set of UTXOs locked to the vault's own address. To pay out, the vault
must choose which of them to spend, and two payouts must never choose the same one. That
choice is what this design is about.

The vault records the UTXOs owned by its own Zcash address in one of two maps:

| Ledger field | Holds |
| --- | --- |
| `zcashAvailableUtxos` | `(txid, vout) -> value`: the UTXOs the vault owns and may spend |
| `zcashReservedUtxos` | `requestId -> (UTXOs, sum)`: the UTXOs a batch of withdraws has taken and not yet settled, under the batch's request id |

A vault UTXO [`(txid, vout)`](zcash-background-knowledge.md#terms) lives through these states:

| State | Ledger field | Moved there by | Description |
| --- | --- | --- | --- |
| **Unknown** | none | a sweep or a payout that creates it | The transaction that pays the vault has been built, and perhaps mined, but no attestation of it is recorded. A payment sent straight to the vault's address is never attested, so its UTXO stays unknown and the vault cannot spend it ([issue 19](design-issues.md#19-a-payment-sent-straight-to-the-vaults-address)). |
| **Available** | `zcashAvailableUtxos` | the attestation of an executed deposit or batch, or of an unviable batch | The UTXO is at the vault's own address, `zcashVaultPkh`, and the vault has recorded it, so a flush may choose it. An executed deposit adds the sweep's output, an executed batch adds the payout's [change](zcash-background-knowledge.md#terms), and an unviable batch returns the UTXOs it had reserved. Only the payout of its own batch spends a reserved UTXO, so each one an unviable batch returns is unspent, which a [deployer replacement](#what-is-still-open) would break. |
| **Reserved** | `zcashReservedUtxos` | a flush that opens a batch | The UTXO is an input of that batch's payout and is held under its request id until the payout's verdict is recorded. |
| **Spent** | none | the attestation of an executed batch | The payout spent the UTXO and its reservation is removed. |

These states are what the two maps hold, and no field of the contract records them.

The vault never computes a Zcash `txid`. It needs one only to name the UTXOs a transaction creates
for it, and it learns it from the relayer, which knows it once the transaction is built. The
MPC's attestation signs a hash of the `txid`, and the vault records a UTXO only when the
`txid` it is given matches that hash.

### Vault UTXO output indices

The vault never sees the Zcash transaction itself, only its `txid` and its verdict, so it can
record an output as its own only when it knows in advance at which position `vout` that output
sits. The circuits that build the vault's two transactions therefore fix their layout:

| Transaction | Outputs 0 to n - 1 | Output n |
| --- | --- | --- |
| The sweep of a deposit (n = 1) | output 0: `amount`, to the vault's own address | none |
| The payout of a batch of n withdraws | output j: the amount of the batch's j-th withdraw, whole, to its destination | the change, to the vault's own address, when the reserved UTXOs are worth more than the amounts and the miner fee |

An executed deposit therefore puts `(txid, 0)` in `zcashAvailableUtxos`, and an executed
batch of n withdraws with change puts `(txid, n)` there. Two withdraws of one batch may name
the same destination: each still has an output of its own.

Three circuits validate the outputs against the dust floor `zcashDustThreshold`, a setting the
deployer sets:

- `startZcashDeposit` asserts that the deposit's amount, the sweep's one output, is at least
  the floor.
- `startZcashWithdraw` asserts that the withdraw's amount, paid whole at its output, is at
  least the floor.
- `flushZcashWithdraw` asserts that the batch's change is zero or at least the floor.

An output below the floor is **dust**, and a transaction with a dust output is never
[relayed](zcash-background-knowledge.md#terms), so its UTXOs would stay reserved until its
expiry ([issue 13](design-issues.md#13-an-output-too-small-for-nodes-to-relay)).

**Example.** A user deposits 1.0 ZEC, then Alice withdraws 0.4 ZEC and Bob 0.3 ZEC:

- The deposit's sweep, with `txid` `t1`, pays 1.0 ZEC to the vault at output 0.
- The sweep's attestation of `executed` puts `(t1, 0) -> 1.0` in `zcashAvailableUtxos`.
- A flush serves Alice and Bob in one batch, chooses `(t1, 0)` and moves it to
  `zcashReservedUtxos`.
- The payout, with `txid` `t2`, pays 0.4 ZEC to Alice's destination at output 0, 0.3 ZEC to
  Bob's at output 1, and the change of 0.3 ZEC less the miner fee to the vault at output 2.
- The payout's attestation of `executed` removes the reservation and puts `(t2, 2)` with the
  change in `zcashAvailableUtxos`.

| Event | UTXO | State it leaves the UTXO in |
| --- | --- | --- |
| The sweep `t1` is built | `(t1, 0)` | Unknown |
| The sweep's attestation of `executed` | `(t1, 0)` | Available, worth 1.0 ZEC |
| The flush of Alice's and Bob's batch | `(t1, 0)` | Reserved under the batch's request id |
| The payout `t2` is built | `(t2, 2)` | Unknown |
| The payout's attestation of `executed` | `(t1, 0)` | Spent |
| The payout's attestation of `executed` | `(t2, 2)` | Available, worth the change |

Had the payout been attested `unviable`, `(t1, 0)` would have returned to
`zcashAvailableUtxos` and `t2` would have created nothing.

## The height

The height of this section is a Zcash block height, which the vault uses in three ways: as a
transaction's [expiry height](zcash-background-knowledge.md#terms), as the height the vault
has seen, and as the flush height a batch's payout expires from.

### The verdicts the MPC attests

Every request ends with exactly one verdict, and the expiry height is what makes that
possible. The MPC attests one of two:

- **`executed`**: mined in a block at or below its expiry height, once that block is
  [final](zcash-background-knowledge.md#terms).
- **`unviable`**: the block at the expiry height is final, and the transaction was not mined
  in it or below it, or another transaction that spends one of its inputs was mined first, in
  a final block. The transaction spent nothing.

The MPC's specification holds a transparent transaction final at 72
[confirmations](zcash-background-knowledge.md#terms) from NU7, about 30 minutes
([bidirectional-zcash.md, Finality](https://github.com/sig-net/mpc/blob/d9e82268caf47a47b0f1b0f6b79e9069898a848f/doc/bidirectional-zcash.md#3-finality)).
A block has 72 confirmations once 71 more blocks follow it.

The Signet verdicts include a third, `failed`, however, as determined in
[001](../001-unshielded-zcash/README.md#change-3-smaller-changes), this outcome can never be
received for a transparent Zcash transaction. The vault itself records `unviable` for an attestation decided
before the request was sent, as [the height the vault has seen](#the-height-the-vault-has-seen)
sets out.

### Expiry by block height on Zcash

An expiry height of zero means the transaction never expires
([ZIP-203](https://zips.z.cash/zip-0203)), and the largest is 499 999 999. ZIP-203 names 40
blocks as the default [expiry delta](zcash-background-knowledge.md#terms) from
[Blossom](zcash-background-knowledge.md#terms) and recommends 120 blocks from
[NU7](zcash-background-knowledge.md#terms), which is the margin a wallet would add to the
current height.

### Choosing the expiry height

The user chooses the expiry height of a deposit's sweep when the deposit starts. Any height
above zero and up to 499 999 999 is accepted: zero would mean the transaction never expires,
and a bound below the maximum is still [open](#what-is-still-open). The vault sets the expiry
height of a batch's payout itself, from [the flush height](#the-flush-height).

### The height the vault has seen

An attestation carries a Zcash block height: for `executed` the height of the block that
holds the transaction, and for `unviable` the transaction's expiry height or, when another
transaction spent one of its inputs first, the height of the block that holds that transaction
([What the vault requires of the MPC](#what-the-vault-requires-of-the-mpc)). The vault keeps
the highest height it has seen in `lastSeen`, a `NumberedSet<RequestId>` as in the ERC20
vault ([Contention handling](../../../../erc20-vault/docs/contention-handling.md)):

- A request is stamped when it is sent, with `insertWithoutAdvancing`: its id is numbered with
  the height the vault has seen, and the height stays.
- `recordAttestation` records an attestation at or below the request's stamp as `unviable`,
  and raises the height with `raiseTo`. Such an attestation was decided before the request was
  sent, so it is the verdict of an earlier sending of the same request id, one the vault has
  already recorded, or the `unviable` of a batch whose expiry height was at or below the
  height the vault had seen when it was flushed, which is recorded `unviable` all the same.
- A batch's stamp is removed by `recordAttestation`, on either verdict, so an identical batch
  whose payout is the same transaction can be flushed after it
  ([issue 14](design-issues.md#14-an-unfinished-withdraw-blocks-an-identical-one)). A
  deposit's stamp is removed by `completeZcashDeposit`: until then it is what refuses the
  identical deposit started again over a recorded verdict.
- `insertWithoutAdvancing` and `raiseTo` change the counter without reading it, so two
  requests or two attestations never contend for it.
- No circuit reads the counter, and the flush is no exception.

### The flush height

A batch's payout expires at `zcashFlushHeight + zcashExpiryWindow`. The deployer sets the
window in blocks. The flush height is a Zcash height the vault holds for the flush alone, and
only `flushZcashWithdraw` writes it:

- `recordAttestation` writes the height of every attestation it records into
  `zcashAttestedHeights`, under the request's id, once. A deposit's attestation counts as much
  as a batch's.
- A flusher may name one of those request ids (`heightFrom`). The flush writes
  `zcashFlushHeight` only when the height recorded under it is greater, and raises it to that
  height. A flusher names one only when the flush height is
  [stale](#a-stale-flush-height).

A flush that read the `lastSeen` counter, or any value every attestation writes, would fail
whenever an attestation landed before it, since a transaction fails when a value it read
changed before it landed
([Contention handling](../../../../erc20-vault/docs/contention-handling.md)). A steady stream
of attestations could then make every flush fail. An entry of `zcashAttestedHeights` is
written once and never changed, so no attestation contends with a flush that reads it.

### The expiry window

The window is a trade between two costs, at Zcash's
[block target spacing](zcash-background-knowledge.md#terms) of one block every 25 seconds from NU7
([ZIP-218](https://zips.z.cash/zip-0218#abstract)).

The window must exceed 72 blocks. The MPC attests a verdict only once the block it names is
final, at 72 confirmations, so the freshest flush height a flusher can name is at least 71
blocks below the chain when the flush lands. A window of 72 blocks or fewer therefore leaves a
payout one block at most, and ZIP-203's default delta of 40 blocks leaves it none. Take a flush
height of 1 000 000, freshly attested:

| Window | Expiry height | The payout's life after a fresh flush height | A batch is dead on arrival once the chain has reached |
| --- | --- | --- | --- |
| 120 blocks | 1 000 120 | 49 blocks at most, 20 minutes 25 seconds | 1 000 120, 50 minutes after the block at the flush height |
| 240 blocks | 1 000 240 | 169 blocks at most, 1 hour 10 minutes 25 seconds | 1 000 240, 1 hour 40 minutes after the block at the flush height |

With the window of 120 blocks and the chain at 1 000 080 when the flush lands, the payout has
40 blocks, 16 minutes 40 seconds, to be mined. With the chain at 1 000 125 the payout has
expired before the MPC reads it. A longer window survives a quieter vault, and holds the UTXOs
of a payout that is never mined for longer.

### A stale flush height

The flush height is **stale** when the chain has passed it by so much that a payout flushed
from it would have too little of its window left to be mined. A flusher sees this off the
chain, by comparing the chain's height with `zcashFlushHeight + zcashExpiryWindow`, and only
then names `heightFrom`: a flush that raises the flush height voids every other flush proved
against the old one ([The proving race](#the-proving-race)).

Once the chain has reached `zcashFlushHeight + zcashExpiryWindow`, a batch flushed from the
flush height is **dead on arrival**. The flush cannot see this coming, because it knows no
height fresher than the attestations recorded. When the block at the expiry height becomes
final after the batch is flushed, the MPC attests the batch `unviable` at its expiry height
([What the vault requires of the MPC](#what-the-vault-requires-of-the-mpc)), its UTXOs return
to `zcashAvailableUtxos`, and each of its owners claims the amount and the miner fee
contribution back. That attestation is at `zcashFlushHeight + zcashExpiryWindow`, so a flush
that names it raises the flush height by one window. A flush height already two windows behind
the chain cannot be caught up this way: it is more than the window and 71 blocks behind, since
a window exceeds 72 blocks, and a batch flushed from it is the case below.

A batch flushed from a height at least the window and 71 blocks behind the chain is worse
off. The block at its expiry height was final before the batch was flushed, the MPC does not
promise it a verdict today, and its UTXOs stay reserved
([What the vault requires of the MPC](#what-the-vault-requires-of-the-mpc)). A good operator
therefore keeps activity going on a quiet vault, so that a recent attestation is always there
to name.

## The deposit

A deposit takes three transactions on Midnight, and none of them takes part in a batch. Nothing
in it competes for the vault's UTXOs: the deposit spends the user's own UTXOs, and the one it
creates for the vault has an [outpoint](zcash-background-knowledge.md#terms) no other operation
writes.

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
    mined, or another sweep that spends one of its UTXOs is mined and confirmed first, the MPC
    posts an attestation of the verdict, its block height and a hash of the `txid` to the
    responder.
  - The relayer picks the attestation, a `RespondBidirectionalEvent`, up from the responder.
- **6.** recordAttestation(...) records the verdict and the vault's new UTXO
  - Anyone may call [recordAttestation](#recordattestation) with the attestation and the
    `txid`. It verifies the MPC's signature with `mpcResponseKey`, records the verdict on the
    request (`unviable` when the attestation is stale), records the attested height in
    `zcashAttestedHeights` and raises the height.
  - On `executed` it checks the `txid` against the attested hash and puts `(txid, 0)` with the
    deposit's amount in `zcashAvailableUtxos`, at the index
    [Vault UTXO output indices](#vault-utxo-output-indices) fixes. The vault owns the UTXO from
    here, whether or not the user ever completes.
- **7.** completeZcashDeposit(...) settles the request and mints
  - [completeZcashDeposit](#completezcashdeposit) proves the caller holds the secret key of the
    ownership commitment, requires a recorded verdict and removes the request's entries.
  - On `executed` it mints `amount` vault ZEC coins to the recipient the user names. On
    `unviable` it mints nothing, and this request swept nothing. Of two deposits of one counter
    open together whose sweeps name one UTXO, one at most is mined, and the other is recorded
    `unviable` at the height of the block that holds the one mined. The deposit address keeps
    every UTXO no sweep has spent, and the user can sweep them with the same counter and a new
    expiry height. A deposit started again over a sweep the vault had already recorded
    as `executed` also ends here, with nothing left to sweep
    ([issue 15](design-issues.md#15-an-identical-deposit-started-again-mints-twice)).

## The withdraw

A withdraw takes four transactions on Midnight. Its start fixes who is paid and how much, but
not which vault UTXOs pay, nor which other withdraws share the payout: those are chosen when a
[batch flush](#the-batch-flush) serves it.

![Withdraw flow](withdraw.drawio.png)

As illustrated, the flow comprises 7 steps:

- **1.** startZcashWithdraw(...) burns the vault coin, takes the fees and enters the input buffer
  - The user picks a random 32-byte `inIndex` and a fresh transparent address of their own
    wallet as the destination, and surrenders a vault ZEC coin worth the amount plus two flat
    amounts the deployer sets: the vault's withdraw fee `zcashWithdrawFee` and the
    contribution to the batch's miner fee `zcashMinerFeeContribution`.
  - The amount must be at least the dust floor `zcashDustThreshold`. The destination receives
    the amount whole, so that floor is all a non-dust output needs.
  - [startZcashWithdraw](#startzcashwithdraw) burns the coin, mints the withdraw fee to the
    fee recipient `zcashFeeRecipientCoinPublicKey`, and records the destination, the amount, the
    contribution it paid and the ownership commitment under `inIndex` in
    `zcashWithdrawRequests`, the **input buffer**.
    The withdraw is pending: no batch serves it yet.
- **2.** flushZcashWithdraw(...) serves the withdraw in a batch
  - Anyone may call [flushZcashWithdraw](#flushzcashwithdraw) with any set of pending
    `inIndex` values and a choice of available UTXOs. [The batch flush](#the-batch-flush)
    sets out the gate it passes and the checks it makes.
  - It reserves the UTXOs, builds the **payout** with one output per withdraw of the batch
    and then the change, records the batch under one request id with its indexes in
    `zcashWithdrawBatches`, writes that request id on each withdraw, and notifies the MPC
    through the signer.
- **3.** the MPC reads the request and signs the payout with the vault's key
  - The MPC reads the batch from the vault, derives the vault's own key, signs each input
    and posts the signatures to the responder.
  - The relayer picks the signatures up from the responder.
- **4.** broadcast the payout to the Zcash chain
  - The relayer attaches the signatures and broadcasts the payout.
- **5.** the MPC attests the payout's verdict
  - As for the deposit: the MPC attests the verdict, its block height and a hash of the
    `txid`, and the relayer picks the attestation up from the responder.
  - A payout whose expiry height has already passed when the MPC reads it is attested
    `unviable` at its expiry height when the block at that height becomes final after the
    flush, as [What the vault requires of the MPC](#what-the-vault-requires-of-the-mpc) sets
    out. A batch flushed once that block was final has no verdict promised
    ([A stale flush height](#a-stale-flush-height)).
- **6.** recordAttestation(...) settles the batch, releases its reservation and records the change
  - [recordAttestation](#recordattestation) verifies the MPC's signature with
    `mpcResponseKey`, finds the batch under the request id, records the verdict on every
    withdraw of the batch (`unviable` when the attestation is stale), removes the batch, its
    reservation and its stamp in `lastSeen`, records the attested height in
    `zcashAttestedHeights` and raises the height.
  - On `executed` the reserved UTXOs are spent, and the change `(txid, n)` of a batch of n
    withdraws goes into `zcashAvailableUtxos`, at the index
    [Vault UTXO output indices](#vault-utxo-output-indices) fixes. On `unviable` nothing was
    spent, and the reserved UTXOs go back to `zcashAvailableUtxos`.
  - The stamp goes on both verdicts, so a later batch whose payout is the same transaction is
    not refused as already open
    ([issue 14](design-issues.md#14-an-unfinished-withdraw-blocks-an-identical-one)).
- **7.** completeZcashWithdraw(...) settles the withdraw and returns the amount and the
  contribution when it was unviable
  - [completeZcashWithdraw](#completezcashwithdraw) proves ownership of `inIndex`, requires a
    verdict, and removes the withdraw from `zcashWithdrawRequests`.
  - On `unviable` it mints the amount and the miner fee contribution back to the owner. The
    withdraw fee is kept on every verdict: the fee recipient has held it since step 1.

The miner fee is paid in ZEC from the reserved UTXOs, and the contributions the withdraws
burnt at their start pay for it: if the vault paid it from its own holdings, the ZEC the vault
holds would fall below the vault coins in circulation.

## The batch flush

A flush serves any set of pending withdraws with one payout, in no order: a withdraw that
started later can be served before one that started earlier. Anyone may call it, and it
asserts that the call passes the **gate**:

- the batch holds at least `zcashBatchMin` withdraws, or
- the batch holds fewer, and passes **on time**: the caller's time `now` is at least
  `zcashFlushGap` seconds after `zcashLastFlushTime`, the `now` of the last flush on time.

The circuit takes `now` on every call, but for a batch of `zcashBatchMin` withdraws or more
the flush reads no `now`, and neither reads nor writes `zcashLastFlushTime`. A flush on time
writes its `now` there. The circuit cannot read the
block time, only compare a value with it, so `now` is the caller's. A flush on time asserts
`blockTimeGte(now)` and `blockTimeLt(now + zcashFlushTolerance)`: `now` is at most the block
time and less than `zcashFlushTolerance` seconds before it, so a caller shifts it by the
tolerance at most. The gate is therefore a rate limit with slack, and two flushes on time are
at least the gap less the tolerance apart, as
[Why the flush gate's time can be trusted](#why-the-flush-gates-time-can-be-trusted) works
through.

Every flush reads `zcashFlushHeight`, and writes it only when it is given `heightFrom` with a
greater height.
[The proving race](#the-proving-race) sets out which flushes contend over these values. Batches
run side by side: a batch is open from its flush until its attestation is recorded, and
batches that share no UTXO may be open together, since the flush moves every UTXO it takes
out of `zcashAvailableUtxos`.

The flush asserts what makes the payout valid and what keeps the vault whole:

- Each named withdraw is pending, and none is named twice.
- Each chosen UTXO is available at its recorded value, and none is named twice.
- The UTXOs cover the amounts and the miner fee, and none is superfluous: without any one of
  them they would not cover the amounts and the miner fee of a payout without it.
- The batch's contributions cover the [ZIP-317](https://zips.z.cash/zip-0317) fee of the
  payout, for the inputs given, one output per withdraw and the change.
- The change is zero or at least the dust floor. A choice whose change is dust fails the
  flush, which then reserves nothing and takes no UTXO out of `zcashAvailableUtxos`, and
  nothing is folded into the miner fee: the flusher can pick other UTXOs or another set of
  withdraws.

The change is what the UTXOs hold beyond the amounts and the miner fee, and the contributions
do not enter it. What the contributions hold beyond the fee stays in the vault: the withdraws
burnt vault coins for their amounts and contributions, and the payout spends ZEC for the
amounts and the fee, so the vault keeps ZEC that no vault coin backs. The vault stays covered,
and no circuit pays that surplus out.

A withdraw that no flush serves stays pending, and the vault promises no service. Its owner
can flush it alone on time, once the gap has passed since the last flush on time, and has the
amount and the contribution back through `completeZcashWithdraw` if that batch is unviable
([Known limitations](#known-limitations)). A lone flush pays for the inputs its one
contribution covers: under the settings of
[Off-chain coin selection](#off-chain-coin-selection) 2 UTXOs at most, and none when
`zcashMinerFeeContribution` is below twice `zcashMarginalFee`, a relation between two
deployer settings that no circuit enforces. A
withdraw that needs more inputs is served only in a batch with others. Which UTXOs a flusher
names is worked out off the chain, as [Off-chain coin selection](#off-chain-coin-selection)
sets out.

The diagram below serves three withdraws in two batches. The vault holds two UTXOs, `u1` of 4
ZEC and `u2` of 1 ZEC. The deployer has set `zcashBatchMin` to 2, `zcashFlushGap` to 600 seconds
and `zcashMinerFeeContribution` to 10 000 [zatoshis](zcash-background-knowledge.md#terms)
(0.0001 ZEC), and the [marginal fee](zcash-background-knowledge.md#terms) is 5 000 zatoshis,
so a payout of one input and k outputs pays 5 000 x max(2, k) zatoshis. The marginal fee is an
example setting here: ZIP-317's [Revision 2](zcash-background-knowledge.md#terms) lowers it to
1 000 zatoshis from [Mainnet](zcash-background-knowledge.md#terms) height 3 590 000. The last
flush on time was two minutes ago. Alice withdraws 3 ZEC, Bob 0.5 ZEC and Carol 0.5 ZEC, in
that order.

![Batch flush with two batches side by side](batch-flush.drawio.png)

As illustrated, the flow comprises 7 steps:

- **1.** Alice's startZcashWithdraw(...) enters the input buffer
  - [startZcashWithdraw](#startzcashwithdraw) records Alice's withdraw of 3 ZEC under her
    `inIndex`, pending.
  - Available: `u1` 4, `u2` 1. Reserved: none.
- **2.** Bob's startZcashWithdraw(...) enters the input buffer
  - [startZcashWithdraw](#startzcashwithdraw) records Bob's withdraw of 0.5 ZEC, pending.
  - Available: `u1` 4, `u2` 1. Reserved: none.
- **3.** Carol's startZcashWithdraw(...) enters the input buffer
  - [startZcashWithdraw](#startzcashwithdraw) records Carol's withdraw of 0.5 ZEC, pending.
  - Available: `u1` 4, `u2` 1. Reserved: none.
- **4.** a flushZcashWithdraw(...) of Bob's withdraw alone is refused by the gate
  - [flushZcashWithdraw](#flushzcashwithdraw) is given one withdraw, fewer than
    `zcashBatchMin`, and two minutes have passed since the last flush on time, fewer than
    `zcashFlushGap`.
  - Available: `u1` 4, `u2` 1. Reserved: none.
- **5.** flushZcashWithdraw(...) serves Alice and Carol in batch A with `u1`
  - [flushZcashWithdraw](#flushzcashwithdraw) is given two withdraws, so it passes the gate
    on their number. The flush reads no `now` for it and leaves `zcashLastFlushTime` as it is.
  - The payout pays 3 ZEC to Alice at output 0 and 0.5 ZEC to Carol at output 1. Its fee is
    15 000 zatoshis for three outputs, within the 20 000 the two contributions hold, and the
    change of 0.49985 ZEC goes to the vault at output 2. The 5 000 zatoshis the contributions
    hold beyond the fee stay in the vault.
  - The flush height is [stale](#a-stale-flush-height), so the flusher names the request id
    of the latest attestation as `heightFrom`. Its height is greater, so the flush raises
    `zcashFlushHeight` to it, and the payout expires `zcashExpiryWindow` blocks after it.
  - Available: `u2` 1. Reserved: batch A, `u1` 4.
- **6.** flushZcashWithdraw(...) serves Bob in batch B with `u2` once the gap has passed
  - Ten minutes after the last flush on time, [flushZcashWithdraw](#flushzcashwithdraw) is
    given Bob's withdraw alone and passes the gate on time. It writes its `now` to
    `zcashLastFlushTime`.
  - The payout pays 0.5 ZEC to Bob at output 0, its fee of 10 000 zatoshis for two outputs is
    exactly his contribution, and the change of 0.4999 ZEC goes to the vault at output 1.
  - Batch B shares no UTXO with batch A, and both are open side by side.
  - Available: none. Reserved: batch A, `u1` 4, and batch B, `u2` 1.
- **7.** recordAttestation(...) settles batch A and makes its change available
  - Between steps 5 and 7 the MPC signs batch A's payout, the relayer broadcasts it and the
    MPC attests it executed, as in the [withdraw](#the-withdraw).
  - [recordAttestation](#recordattestation) records `executed` on Alice's and Carol's
    withdraws, removes the batch and its reservation, and records the change `cA` at output 2
    of batch A's payout. Batch B is unaffected.
  - Available: `cA` 0.49985. Reserved: batch B, `u2` 1.

## The proving race

![The proving race](proving-race.drawio.png)

A Midnight transaction is proved on its caller's machine, before it is submitted, against the
ledger state the caller has seen. The proof fixes every ledger value the circuit reads, and
the transaction fails when one of them has changed by the time it lands
([Contention handling](../../../../erc20-vault/docs/contention-handling.md)). Of two flushes
proved against the same state, the second to land fails when the first wrote a value it read:

- **A shared withdraw or UTXO.** Each flush reads the entries of the withdraws and the UTXOs it
  names, and writes them.
- **The flush height.** Every flush reads `zcashFlushHeight`, and a flush that raises it
  writes it, so such a flush contends with every other flush. A flusher raises it only when
  it is [stale](#a-stale-flush-height), so most flushes leave it as it is.
- **The time of the last flush on time.** A flush on time reads and writes
  `zcashLastFlushTime`, so two flushes on time contend. A batch of `zcashBatchMin` withdraws or
  more reads and writes neither.

Two batches of `zcashBatchMin` withdraws or more, neither raising the flush height, that share no
withdraw and no UTXO, therefore read no value of the vault's ledger that the other writes,
since entries under different keys of one map never conflict. The proof of a flush that fails
is void, and its caller must read the new state and prove again.

The problem therefore lies in what a Compact transaction is, a proof over the state it read,
and not in a rule of the vault that a better rule would remove. Proving takes time, and a
caller can start it only once it knows the state to prove against. The caller whose flush has
just been built knows the state that flush leaves before anyone else does, because it chose
every value the flush writes. It can prove its next flush against that state while the other
callers wait to see it on the chain, and land first again. Each flush it lands first voids
every other flush that names one of its withdraws or UTXOs, every other flush on time when its
own is on time, and every other flush when it raises the flush height. For as long as it keeps
this up, it chooses which pending withdraws are served, in which batches and from which UTXOs,
and the other callers serve only what it leaves them.

What the winner gains is bounded by the flush's assertions. It cannot pay a withdraw less than
its amount, pay anyone else, or reserve a superfluous UTXO
([The batch flush](#the-batch-flush)). What it holds is the choice of who is served and when.

The gate mitigates the race for small batches only. A batch below `zcashBatchMin` passes on
time alone, so the winner can flush one at most once per gap less the tolerance, and cannot
pick pending withdraws off one or two at a time in quick succession. The gate does nothing
against full batches: a batch of `zcashBatchMin` withdraws or more passes at any time, and the
winner may flush such batches one after another, choosing the withdraws of each.

The gate's mitigation has a price and not a limit. A caller short of `zcashBatchMin` pending
withdraws can start withdraws of its own to make up the number, each costing it the vault fee
and the miner fee contribution and paying its amount back to it, and its batch then passes at
any time.

A flusher pays no vault fee. Each withdrawer pays the vault fee `zcashWithdrawFee` and the
miner fee contribution `zcashMinerFeeContribution` at `startZcashWithdraw`, whoever later
flushes the withdraw. Winning the race costs the winner its own proving and the Midnight fees
of its own transactions, and a caller who loses has spent its proving on a void transaction.

This version does not address the race. Serving withdraws in the order they started would, and
ordering is outside this version: [Known limitations](#known-limitations) lists the race, and
[issue 1](design-issues.md#1-the-winner-of-the-race-to-flush-chooses-who-is-served) states the
problem and its requirement.

## Why the flush gate's time can be trusted

![Timeline of the flush gate](flush-gate.drawio.png)

A circuit cannot read the block time. Compact offers comparisons with it instead, and a
flush on time asserts two of them on the caller's `now`:

- `blockTimeGte(now)`: the block time is at or after `now`, so `now` is never ahead of the
  block.
- `blockTimeLt(now + zcashFlushTolerance)`: the block time is before `now` plus the tolerance,
  so `now` is less than `zcashFlushTolerance` seconds behind the block.

The caller chooses `now`, and the comparisons are made against the time of the block that
applies the transaction, so `now` lies in a window of the tolerance that ends at the block
time: after the block time less the tolerance, and at or before the block time. A `now`
outside that window fails the flush. That the comparisons behave on a chain as their names say
is assumed: both compile with Compact 0.38.0, and neither has been run on a chain.

The gate compares `now` with `zcashLastFlushTime`, the `now` of the last flush on time, which
only a flush on time writes. A flush passes on time when `now` is at least
`zcashLastFlushTime + zcashFlushGap`. Since `now` is never ahead of its block, and the last
flush on time had a `now` less than the tolerance behind its own block, a flush that passes on
time lands in a block more than the gap less the tolerance after the block of the last flush
on time. The gate is a rate limit with slack: the real gap between two flushes on time is at
least `zcashFlushGap - zcashFlushTolerance`, and it is not a clock, since no flush learns the
time itself, only that its `now` lies in the window.

**Example.** The deployer sets `zcashFlushGap` to 600 seconds and `zcashFlushTolerance` to
120 seconds, values chosen for the example.

- **Flush A**, a flush on time, lands in a block of time 10:00:00. Its `now` must be after
  09:58:00 and at or before 10:00:00: a `now` of 10:00:05 fails `blockTimeGte`, and a `now`
  of 09:58:00 fails `blockTimeLt`. Its caller passes 09:58:30, which the flush writes to
  `zcashLastFlushTime`.
- **The next flush on time** needs a `now` of at least 09:58:30 plus 600 seconds, 10:08:30.
  Its `now` is never ahead of its block, so it lands in a block of time 10:08:30 or later,
  8 minutes 30 seconds after flush A's block.
- **The slack.** Had flush A's caller passed a `now` just after 09:58:00, the earliest block
  of the next flush on time would be just after 10:08:00, 8 minutes after flush A's block.
  That is the gap less the tolerance, and no choice of `now` brings it closer.
- **A late transaction.** A caller who reads its clock at 10:08:30, passes it as `now` and
  lands in a block of 10:10:45 fails `blockTimeLt`, since 10:08:30 is 135 seconds behind that
  block. It must prove again with a fresher `now`.

The tolerance therefore trades two things. A larger tolerance leaves a flusher longer to prove
and land its transaction after it fixes `now`, and lets the real gap fall further below
`zcashFlushGap`. A batch of `zcashBatchMin` withdraws or more passes on its number alone: the
flush reads no `now` for it and leaves `zcashLastFlushTime` as it is, so full batches landing
between two flushes on time never move later the time at which the gate admits the second.

## Off-chain coin selection

A flusher names the UTXOs of a payout itself. The flush checks the choice and never makes it,
so choosing is the work of the vault's off-chain code, which any flusher runs before it
proves. The selection takes:

- the available UTXOs and their values, read from `zcashAvailableUtxos`. A UTXO a batch has
  reserved is not there, so two batches never choose the same one.
- the pending withdraws the flusher has chosen to serve, read from `zcashWithdrawRequests`:
  the amount and the miner fee contribution of each.
- the settings the flush checks against: `zcashMarginalFee`, `zcashStandardInputSize`,
  `zcashDustThreshold`, and the limits of 8 UTXOs and 16 withdraws a flush takes.

It must meet these requirements:

- **As many UTXOs as the flush allows.** Every payout spends its inputs into one change
  output, so a payout of many inputs merges them, which keeps the vault's UTXOs from splitting
  into ever smaller ones ([Consolidation](#consolidation)). The flush bounds how many: no input
  may be superfluous, and the contributions must cover the
  [ZIP-317](https://zips.z.cash/zip-0317) fee of every input. The selection therefore prefers
  several smaller UTXOs to one large one, wherever every one of them is still needed.
- **Never above the limits.** At most 8 UTXOs and 16 withdraws, and a choice the flush would
  refuse is never proposed: each UTXO needed, the amounts and the fee covered, the fee within
  the contributions, and change of zero or at least the dust floor.
- **A clear answer when the chosen withdraws cannot all be served.** When no choice of UTXOs
  serves the whole set, the selection says so and says why: no 8 UTXOs cover the amounts and
  the fee, the contributions cannot pay the fee of the inputs needed, or every covering choice
  leaves dust change. The flusher then drops a withdraw from the set or waits for change to
  return, and is never left proving a flush that fails.

The contributions cap the input count. With the contribution of 10 000 zatoshis and the
marginal fee of 5 000 zatoshis of [the batch flush](#the-batch-flush)'s example, and a signed
input that fits the standard input size, so that each input is one
[logical action](zcash-background-knowledge.md#terms), a batch of n withdraws holds
10 000 x n zatoshis and pays 5 000 x max(2, k, n + 1) for k inputs. Its k is then at most
2 x n: a withdraw flushed alone may spend 2 UTXOs, and a batch of 4 the full 8. With the
marginal fee of 1 000 zatoshis that ZIP-317 sets from Revision 2, from Mainnet height
3 590 000, the same contribution pays for 8 inputs in any batch.

### Candidate libraries

Two npm packages could carry the selection, and neither knows Zcash:

| Package | Verified | Not verified |
| --- | --- | --- |
| `coinselect` 3.1.13 | It is on npm at that version, from the repository `bitcoinjs/coinselect`, described as "A transaction input selection module for bitcoin." | That its fee model can be made to follow ZIP-317, and that it offers a strategy that spends as many inputs as allowed. |
| `@scure/btc-signer` 2.5.0 | It is on npm at that version, from the repository `paulmillr/scure-btc-signer`, described as "Audited & minimal library for Bitcoin. Handle transactions, Schnorr, Taproot, UTXO & PSBT". | The same two points, and whether its UTXO selection can be used apart from the Bitcoin transactions it builds. |

The selection's rules are the flush's assertions, so whichever library is used, the vault's
code checks its answer against those rules before the flusher proves.

## Consolidation

This version has no consolidation circuit. Payouts merge UTXOs as a side effect, through
[the selection](#off-chain-coin-selection), and nothing else does.

The need comes from the input limit. The vault can hold enough ZEC for a set of withdraws and
still be unable to serve them, when no 8 of its UTXOs cover the amounts, or when every choice
that covers them holds a superfluous input or leaves change below the dust floor. Merging
UTXOs is then the way out.

A consolidation would be a transaction of the vault's own, reserved and attested as a payout
is: up to 8 of its UTXOs in, one output to the vault's own address, and no withdraw served. A
circuit that builds it faces these challenges, the first of them unsolved:

- **The miner fee.** Nobody pays it. A payout's fee is paid by the contributions of the
  withdraws it serves, and a consolidation serves none. If the vault paid it from its own
  holdings, the ZEC it holds would fall below the vault coins in circulation.
- **Who may call it, and how often.** Each consolidation reserves UTXOs until its attestation
  is recorded, so a caller who consolidated at will could keep the vault's UTXOs out of the
  flushes' reach. It needs a gate of its own.
- **Contention with the flush.** It takes UTXOs from `zcashAvailableUtxos` as a flush does, so
  the two compete for the same UTXOs, and the proving race extends to it.
- **Its own limits.** One consolidation merges at most 8 UTXOs, its output must be at least
  the dust floor, and its circuit adds to the contract's size.

## The simplified Compact

The blocks below are simplified Compact. They leave out `disclose`, casts, the exact Signet
library calls and the assert that the vault is initialised, which each of the thirteen circuits
but `initialise` makes first, as in the ERC20 vault. They write a struct updated in place with
`...`, and name helpers without writing them out: those whose shape is the ERC20 vault's
(building and identifying the signing event, notifying the MPC, verifying an attestation) and
the plumbing over vectors and transactions (`sumOf`, `countOf`, `zcashBatchOutputs`,
`zcashOutputValue`). Their names are the proposal's.

### Ledger

```compact
// The commitment of the deployer's secret key, sealed at deploy.
sealed ledger deployer: Bytes<32>;
export ledger initialised: Boolean;

// Configuration, written by the administrative circuits.
export ledger mpcResponseKey: Secp256k1Point;
// The vault's own address, derived from the path "vault".
export ledger zcashVaultPkh: Bytes<20>;
export ledger zcashWithdrawFee: Uint<64>;           // the vault's fee on a withdraw, in zatoshis
export ledger zcashMinerFeeContribution: Uint<64>;  // a withdraw's share of its batch's miner fee, in zatoshis
// The fee recipient: the vault fee is minted to the coin public key, and a client attaches the
// ciphertext that lets the recipient's wallet find the coin under the encryption public key.
export ledger zcashFeeRecipientCoinPublicKey: ZswapCoinPublicKey;
export ledger zcashFeeRecipientEncryptionPublicKey: Bytes<32>;
export ledger zcashMarginalFee: Uint<64>;           // ZIP-317 marginal_fee, in zatoshis
export ledger zcashStandardInputSize: Uint<64>;     // ZIP-317 p2pkh_standard_input_size, in bytes
export ledger zcashDustThreshold: Uint<64>;         // the smallest output value nodes relay, in zatoshis
export ledger zcashBatchMin: Uint<8>;               // a batch this large passes the gate at any time
export ledger zcashFlushGap: Uint<64>;              // seconds after the last flush on time when any batch passes
export ledger zcashFlushTolerance: Uint<64>;        // seconds a flusher's now may lag the block time
export ledger zcashExpiryWindow: Uint<32>;          // blocks from the flush height to a payout's expiry
export ledger zcashConsensusBranchId: Uint<32>;     // the consensus branch id of every transaction the vault builds

// The UTXO set.
export ledger zcashAvailableUtxos: Map<ZcashOutpoint, Uint<64>>;
export ledger zcashReservedUtxos: Map<RequestId, ZcashReservation>;

// Every sent request, numbered with the highest attested Zcash height when it was sent,
// and the counter is that height.
export ledger lastSeen: NumberedSet<RequestId>;
// The height of every recorded attestation, written once.
export ledger zcashAttestedHeights: Map<RequestId, Uint<32>>;

// The deposits, which the MPC reads.
export ledger zcashDepositRequests: Map<RequestId, ZcashDepositRequest>;
// The input buffer: every withdraw from its start to its complete.
export ledger zcashWithdrawRequests: Map<Bytes<32>, ZcashWithdrawRequest>;
// The open batches, which the MPC reads.
export ledger zcashWithdrawBatches: Map<RequestId, ZcashWithdrawBatch>;

// Written by flushZcashWithdraw alone.
export ledger zcashFlushHeight: Uint<32>;
export ledger zcashLastFlushTime: Uint<64>;

witness callerSecretKey(): Bytes<32>;
```

### Types

```compact
export struct ZcashOutpoint { txid: Bytes<32>; vout: Uint<32>; }
export struct ZcashUtxo { outpoint: ZcashOutpoint; value: Uint<64>; }
export struct ZcashOutput { pkh: Bytes<20>; value: Uint<64>; }

// A payout spends at most 8 inputs and serves at most 16 withdraws: a circuit's vectors have a
// fixed length, and both are this proposal's placeholders.
export struct ZcashReservation {
  utxos: Vector<8, Maybe<ZcashUtxo>>;
  sum: Uint<64>;
}

export struct ZcashWithdrawBatch {
  event: SignBidirectionalEvent;
  inIndexes: Vector<16, Maybe<Bytes<32>>>;  // the j-th present index is paid at output j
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
  minerFeeContribution: Uint<64>;
  commitment: Bytes<32>;         // zcashOwnershipCommitment(sk, inIndex)
  requestId: Maybe<RequestId>;   // the batch that serves it, none while pending
  verdict: Maybe<OutputKind>;
}
```

In the built contract the signing event sits in the Signet event map the MPC reads, beside
the request's other fields. The proposal keeps it in the deposit's entry and in the batch's,
so that each operation has one map.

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
standard input size is 150 bytes before Revision 3 and 160 from it. Both are therefore settings,
`zcashMarginalFee` and `zcashStandardInputSize`, which the deployer changes with
[`setZcashRelayPolicy`](#the-setters) when a revision takes effect, so the vault follows the
rule in force without a new contract. `zcashP2pkhInputSize()` is the largest size of a signed
[P2PKH](zcash-background-knowledge.md#terms) input, the size the fee must cover before the
signatures exist.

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
    zcashConsensusBranchId,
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

  // At or below the stamp, the attestation is of an earlier sending of the request id, or unviable.
  const stale = attestation.blockHeight <= lastSeen.lookup(requestId);
  const verdict = stale ? OutputKind.unviable : attestation.outputKind;
  const executed = verdict == OutputKind.executed;
  if (executed) {
    assert(attestedOutputHash(txid) == attestation.outputHash, "Wrong txid");
  }

  // An entry a flush has read must never change under it.
  if (!zcashAttestedHeights.member(requestId)) {
    zcashAttestedHeights.insert(requestId, attestation.blockHeight);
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
    const batch = zcashWithdrawBatches.lookup(requestId);
    const reservation = zcashReservedUtxos.lookup(requestId);
    zcashWithdrawBatches.remove(requestId);
    zcashReservedUtxos.remove(requestId);
    // On either verdict, so that an identical payout can be flushed again.
    lastSeen.remove(requestId);
    for (const i of batch.inIndexes) {
      if (i.is_some) {
        const withdraw = zcashWithdrawRequests.lookup(i.value);
        zcashWithdrawRequests.insert(
          i.value,
          ZcashWithdrawRequest { ...withdraw, verdict: some(verdict) }
        );
      }
    }
    if (executed) {
      const n = countOf(batch.inIndexes);
      // Zero when the payout has no output n.
      const change = zcashOutputValue(batch.event, n);
      if (change > 0) {
        zcashAvailableUtxos.insert(ZcashOutpoint { txid: txid, vout: n }, change);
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
  coin: ShieldedCoinInfo
): [] {
  assert(destPkh != 0, "Destination cannot be zero");
  // The destination's output is the amount whole.
  assert(amount >= zcashDustThreshold, "The amount is dust");
  assert(!zcashWithdrawRequests.member(inIndex), "Index already in use");

  assert(
    coin.color == tokenType(zcashVaultTokenDomainSeparator(), kernel.self()),
    "Not a vault ZEC coin"
  );
  assert(
    coin.value == amount + zcashWithdrawFee + zcashMinerFeeContribution,
    "Coin value must equal the amount, the fee and the miner fee contribution"
  );
  // Burns the coin and mints the fee to zcashFeeRecipientCoinPublicKey, as the ERC20 vault's takeFee.
  takeFee(coin, zcashWithdrawFee);

  zcashWithdrawRequests.insert(inIndex, ZcashWithdrawRequest {
    destPkh: destPkh,
    amount: amount,
    minerFeeContribution: zcashMinerFeeContribution,
    commitment: zcashOwnershipCommitment(callerSecretKey(), inIndex),
    requestId: none,
    verdict: none,
  });
}
```

### flushZcashWithdraw

```compact
circuit zcashPendingWithdraw(inIndex: Maybe<Bytes<32>>): Maybe<ZcashWithdrawRequest> {
  if (inIndex.is_none) { return none; }
  assert(zcashWithdrawRequests.member(inIndex.value), "Withdraw not started");
  const withdraw = zcashWithdrawRequests.lookup(inIndex.value);
  assert(withdraw.requestId.is_none, "Withdraw already in a batch");
  return some(withdraw);
}

// Permissionless: the caller chooses the withdraws and the UTXOs, and the gate limits how often.
export circuit flushZcashWithdraw(
  now: Uint<64>,                            // seconds, read only below zcashBatchMin withdraws
  inIndexes: Vector<16, Maybe<Bytes<32>>>,  // the j-th present index is paid at output j
  utxos: Vector<8, Maybe<ZcashUtxo>>,
  heightFrom: Maybe<RequestId>              // an attested request whose height the flush takes
): [] {
  const n = countOf(inIndexes);
  assert(n > 0, "No withdraw named");
  // A full batch leaves zcashLastFlushTime alone, so it never moves the gate of a flush on time.
  if (n < zcashBatchMin) {
    assert(blockTimeGte(now), "now is after the block time");
    assert(blockTimeLt(now + zcashFlushTolerance), "now is too far before the block time");
    assert(now >= zcashLastFlushTime + zcashFlushGap, "Too few withdraws before the gap has passed");
    zcashLastFlushTime = now;
  }

  if (heightFrom.is_some) {
    assert(zcashAttestedHeights.member(heightFrom.value), "Request not attested");
    const height = zcashAttestedHeights.lookup(heightFrom.value);
    // A flush that writes the flush height voids every other flush proved before it lands.
    if (height > zcashFlushHeight) { zcashFlushHeight = height; }
  }

  const withdraws = map(zcashPendingWithdraw, inIndexes);
  const total = sumOf(map((w) => w.amount, withdraws));
  const contributions = sumOf(map((w) => w.minerFeeContribution, withdraws));

  // Removing each UTXO as it is checked also refuses one named twice.
  for (const u of utxos) {
    if (u.is_some) {
      assert(zcashAvailableUtxos.member(u.value.outpoint), "UTXO not available");
      assert(zcashAvailableUtxos.lookup(u.value.outpoint) == u.value.value, "Wrong UTXO value");
      zcashAvailableUtxos.remove(u.value.outpoint);
    }
  }
  const sum = sumOf(utxos);
  // Priced with the change output, so a payout without change overpays by at most one action.
  const minerFee = zcashConventionalFee(countOf(utxos), n + 1);
  assert(contributions >= minerFee, "The contributions do not cover the miner fee");
  assert(sum >= total + minerFee, "The UTXOs do not cover the amounts and the miner fee");
  // An input is superfluous when the others cover the amounts and the fee of a payout without it.
  const minerFeeWithoutOne = zcashConventionalFee(countOf(utxos) - 1, n + 1);
  for (const u of utxos) {
    if (u.is_some) {
      assert(sum - u.value.value < total + minerFeeWithoutOne, "Superfluous input");
    }
  }

  const change = sum - total - minerFee;
  assert(change == 0 || change >= zcashDustThreshold, "The change is dust");
  const payout = zcashTransparentTx(
    zcashConsensusBranchId,
    utxos,
    // Output j pays the j-th withdraw its amount, and the change, left out when zero, is output n.
    zcashBatchOutputs(withdraws, ZcashOutput { pkh: zcashVaultPkh, value: change }),
    zcashFlushHeight + zcashExpiryWindow
  );
  const event = zcashSignEvent(pad(32, "vault"), payout);
  const requestId = zcashRequestId(event);

  assert(!lastSeen.member(requestId), "Request already open");
  lastSeen.insertWithoutAdvancing(requestId);
  zcashReservedUtxos.insert(requestId, ZcashReservation { utxos: utxos, sum: sum });
  zcashWithdrawBatches.insert(
    requestId,
    ZcashWithdrawBatch { event: event, inIndexes: inIndexes }
  );
  for (const i of inIndexes) {
    if (i.is_some) {
      const withdraw = zcashWithdrawRequests.lookup(i.value);
      // Refuses an index named twice, as its first pass wrote the request id.
      assert(withdraw.requestId.is_none, "Withdraw named twice");
      zcashWithdrawRequests.insert(
        i.value,
        ZcashWithdrawRequest { ...withdraw, requestId: some(requestId) }
      );
    }
  }
  signetSigner.signBidirectional(requestId, zcashNotification(zcashWithdrawBatches));
}
```

### completeZcashWithdraw

```compact
export circuit completeZcashWithdraw(
  inIndex: Bytes<32>,
  mintNonce: Bytes<32>  // random, or the minted coin links to the withdraw
): [] {
  assert(zcashWithdrawRequests.member(inIndex), "Withdraw not started");
  const withdraw = zcashWithdrawRequests.lookup(inIndex);
  assert(
    withdraw.commitment == zcashOwnershipCommitment(callerSecretKey(), inIndex),
    "Not the withdrawer"
  );
  assert(withdraw.verdict.is_some, "Withdraw not settled");

  zcashWithdrawRequests.remove(inIndex);
  // Of the two verdicts only executed paid the destination. The withdraw fee is kept on both.
  if (withdraw.verdict.value != OutputKind.executed) {
    mintShieldedToken(
      zcashVaultTokenDomainSeparator(),
      withdraw.amount + withdraw.minerFeeContribution,
      mintNonce,
      left(ownPublicKey())
    );
  }
}
```

## The administrative circuits

The deployer configures the vault through its seven administrative circuits, in the shape of
the ERC20 vault's `initialise` and setters. The deploy seals the commitment of the deployer's
secret key in `deployer`, and each of the seven asserts `requireDeployer()`: the caller's secret
key, read through `callerSecretKey`, must match that commitment. `initialise` runs once, after
the deploy, and sets every setting: the MPC derives the vault's own address from the vault's
contract address, which exists only once the vault is deployed. The gate also stops anyone else
from front-running that configuration.

| Setting | Written by | Read by |
| --- | --- | --- |
| `mpcResponseKey` | `initialise` | `recordAttestation` |
| `zcashVaultPkh` | `initialise` | `startZcashDeposit`, `flushZcashWithdraw` |
| `zcashWithdrawFee` | `initialise`, `setZcashFees` | `startZcashWithdraw` |
| `zcashMinerFeeContribution` | `initialise`, `setZcashFees` | `startZcashWithdraw` |
| `zcashFeeRecipientCoinPublicKey` | `initialise`, `setZcashFeeRecipient` | `startZcashWithdraw`, through `takeFee` |
| `zcashFeeRecipientEncryptionPublicKey` | `initialise`, `setZcashFeeRecipient` | the withdrawer's client, off the chain, to attach the fee coin's ciphertext |
| `zcashMarginalFee` | `initialise`, `setZcashRelayPolicy` | `flushZcashWithdraw`, through `zcashConventionalFee` |
| `zcashStandardInputSize` | `initialise`, `setZcashRelayPolicy` | `flushZcashWithdraw`, through `zcashConventionalFee` |
| `zcashDustThreshold` | `initialise`, `setZcashRelayPolicy` | `startZcashDeposit`, `startZcashWithdraw`, `flushZcashWithdraw` |
| `zcashBatchMin` | `initialise`, `setZcashFlushGate` | `flushZcashWithdraw` |
| `zcashFlushGap` | `initialise`, `setZcashFlushGate` | `flushZcashWithdraw`, below `zcashBatchMin` withdraws |
| `zcashFlushTolerance` | `initialise`, `setZcashFlushGate` | `flushZcashWithdraw`, below `zcashBatchMin` withdraws |
| `zcashExpiryWindow` | `initialise`, `setZcashExpiryWindow` | `flushZcashWithdraw` |
| `zcashConsensusBranchId` | `initialise`, `setZcashConsensusBranchId` | `startZcashDeposit`, `flushZcashWithdraw` |

Each setter groups the settings that one cause changes: the vault's prices (`setZcashFees`),
the holder of the vault's fees (`setZcashFeeRecipient`), a ZIP-317 revision or a change of the
relay rule of Zcash nodes (`setZcashRelayPolicy`), the flush gate (`setZcashFlushGate`), the
expiry window (`setZcashExpiryWindow`) and a network upgrade (`setZcashConsensusBranchId`).

### initialise

```compact
export pure circuit zcashDeployerCommitment(sk: Bytes<32>): Bytes<32> {
  return upgradeFromTransient(transientHash(sk, pad(32, "zcash-vault:deployer:")));
}

circuit requireDeployer(): [] {
  assert(zcashDeployerCommitment(callerSecretKey()) == deployer, "Not the deployer");
}

constructor(sealedDeployer: Bytes<32>) {
  deployer = sealedDeployer;
}

export circuit initialise(
  responseKey: Secp256k1Point,
  vaultPkh: Bytes<20>,
  withdrawFee: Uint<64>,
  minerFeeContribution: Uint<64>,
  feeRecipientCoinPublicKey: ZswapCoinPublicKey,
  feeRecipientEncryptionPublicKey: Bytes<32>,
  marginalFee: Uint<64>,
  standardInputSize: Uint<64>,
  dustThreshold: Uint<64>,
  batchMin: Uint<8>,
  flushGap: Uint<64>,
  flushTolerance: Uint<64>,
  expiryWindow: Uint<32>,
  consensusBranchId: Uint<32>
): [] {
  assert(!initialised, "Already initialised");
  requireDeployer();
  assert(vaultPkh != 0, "Vault address cannot be zero");
  assert(expiryWindow > 72, "The window must exceed the MPC's 72 confirmations");
  initialised = true;
  mpcResponseKey = responseKey;
  zcashVaultPkh = vaultPkh;
  zcashWithdrawFee = withdrawFee;
  zcashMinerFeeContribution = minerFeeContribution;
  zcashFeeRecipientCoinPublicKey = feeRecipientCoinPublicKey;
  zcashFeeRecipientEncryptionPublicKey = feeRecipientEncryptionPublicKey;
  zcashMarginalFee = marginalFee;
  zcashStandardInputSize = standardInputSize;
  zcashDustThreshold = dustThreshold;
  zcashBatchMin = batchMin;
  zcashFlushGap = flushGap;
  zcashFlushTolerance = flushTolerance;
  zcashExpiryWindow = expiryWindow;
  zcashConsensusBranchId = consensusBranchId;
}
```

The window's floor is [the expiry window](#the-expiry-window)'s rule. `initialise` leaves
`zcashFlushHeight` at zero, so the first flush is from a [stale flush
height](#a-stale-flush-height), and its batch can be mined only when it names `heightFrom`. A
deposit's attestation is there to name, since the vault holds no UTXO before a deposit is
recorded `executed`.

### The setters

```compact
export circuit setZcashFees(withdrawFee: Uint<64>, minerFeeContribution: Uint<64>): [] {
  requireDeployer();
  zcashWithdrawFee = withdrawFee;
  zcashMinerFeeContribution = minerFeeContribution;
}

export circuit setZcashFeeRecipient(
  coinPublicKey: ZswapCoinPublicKey,
  encryptionPublicKey: Bytes<32>
): [] {
  requireDeployer();
  zcashFeeRecipientCoinPublicKey = coinPublicKey;
  zcashFeeRecipientEncryptionPublicKey = encryptionPublicKey;
}

export circuit setZcashRelayPolicy(
  marginalFee: Uint<64>,
  standardInputSize: Uint<64>,
  dustThreshold: Uint<64>
): [] {
  requireDeployer();
  zcashMarginalFee = marginalFee;
  zcashStandardInputSize = standardInputSize;
  zcashDustThreshold = dustThreshold;
}

export circuit setZcashFlushGate(
  batchMin: Uint<8>,
  flushGap: Uint<64>,
  flushTolerance: Uint<64>
): [] {
  requireDeployer();
  zcashBatchMin = batchMin;
  zcashFlushGap = flushGap;
  zcashFlushTolerance = flushTolerance;
}

export circuit setZcashExpiryWindow(expiryWindow: Uint<32>): [] {
  requireDeployer();
  assert(expiryWindow > 72, "The window must exceed the MPC's 72 confirmations");
  zcashExpiryWindow = expiryWindow;
}

export circuit setZcashConsensusBranchId(consensusBranchId: Uint<32>): [] {
  requireDeployer();
  zcashConsensusBranchId = consensusBranchId;
}
```

### A setting changed under a flush or a withdraw

A Midnight transaction fails when a value it read changed before it landed
([Contention handling](../../../../erc20-vault/docs/contention-handling.md)), so a setter that
changes a setting a circuit read voids that circuit's transaction if it lands first. Every
flush reads `zcashBatchMin`, `zcashMarginalFee`, `zcashStandardInputSize`,
`zcashDustThreshold`, `zcashExpiryWindow`, `zcashConsensusBranchId` and `zcashVaultPkh`, and
a flush below `zcashBatchMin` withdraws reads `zcashFlushGap` and `zcashFlushTolerance` too.
A flush being proved therefore fails when `setZcashRelayPolicy`, `setZcashFlushGate`,
`setZcashExpiryWindow` or `setZcashConsensusBranchId` changes one of those settings before it
lands, and its flusher proves it again under the new settings. `setZcashFees` and
`setZcashFeeRecipient` change nothing a flush reads: the flush reads the contribution each
withdraw recorded at its start, and mints no fee. A start of a withdraw being proved fails
when `setZcashFees` changes its fee or its contribution, `setZcashFeeRecipient` its fee
recipient or `setZcashRelayPolicy` its dust floor. A start of a deposit fails when
`setZcashRelayPolicy` changes its dust floor or `setZcashConsensusBranchId` its branch id, and
the vault's address it reads is written by `initialise` alone.

A withdraw already started keeps the vault fee it paid and the contribution it recorded, and
is paid under the settings in force when it is flushed:

- A raised `zcashMarginalFee` or a lowered `zcashStandardInputSize` raises the miner fee its
  batch must cover, so a withdraw whose contribution no longer pays its share is served only
  beside others that make up the difference
  ([issue 10](design-issues.md#10-a-miner-fee-that-grows-with-the-inputs-the-flusher-picks)).
- A raised `zcashDustThreshold` is not checked against its amount again, since the flush
  checks only the change against the floor. A pending withdraw whose amount is below the new
  floor can still be flushed, and its payout is never relayed and holds its UTXOs until its
  expiry, when the batch is attested `unviable`
  ([issue 13](design-issues.md#13-an-output-too-small-for-nodes-to-relay)).
- A new `zcashExpiryWindow` or `zcashConsensusBranchId` binds the payouts flushed after it. A
  batch already flushed keeps the expiry height and the branch id its transaction was built
  with, and a branch id gone stale at an upgrade makes it `unviable` at its expiry height
  ([What the vault requires of the MPC](#what-the-vault-requires-of-the-mpc)).

### A network upgrade

The MPC's specification switches admission from the outgoing branch id to the new one at a
coordinated height of the source chain, Midnight here, before the upgrade's activation on
Zcash. Requests under the outgoing id admitted before the switch can still be mined until the
activation, and requests under the new id are admitted and signed from the switch, but their
transactions cannot be mined before the activation
([bidirectional-zcash.md, Transparent Zcash transaction](https://github.com/sig-net/mpc/blob/d9e82268caf47a47b0f1b0f6b79e9069898a848f/doc/bidirectional-zcash.md#2-transparent-zcash-transaction)).
The deployer therefore calls `setZcashConsensusBranchId` with the new id at the height of the
switch, and the operator holds flushes from then until the activation. A batch flushed under
the new id in between whose expiry height comes before the activation is never mined: it is
attested `unviable` at its expiry height, its UTXOs return to `zcashAvailableUtxos`, and its
owners have the amounts and the contributions back while the vault fee is kept
([issue 18](design-issues.md#18-the-vault-fee-kept-on-an-unviable-batch)). A deposit started
in between ends the same way unless its user chose an expiry height past the activation, and
its user sweeps again with the same counter. A request sent under the outgoing id after the
switch, or under the new id before it, is outside the accepted set, and the vault requires its
verdict ([What the vault requires of the MPC](#what-the-vault-requires-of-the-mpc)).

## What the vault requires of the MPC

The vault trusts the Sig Network Distributed MPC for two things: signing the Zcash
transactions it asks for, and attesting what became of each. This section is the input to the
MPC's build. Each requirement names what the MPC is given and what it must produce, so that its
builders can test it without the vault.

Signing:

- **A request is read from the vault.** A deposit's sweep is read from `zcashDepositRequests`
  and a batch's payout from `zcashWithdrawBatches`, each under its request id. The request holds
  a [version 5](zcash-background-knowledge.md#terms) transparent transaction, whole: its
  [consensus branch id](zcash-background-knowledge.md#terms), its inputs, its outputs and its
  expiry height.
- **The consensus branch id.** The request carries it as the field `consensusBranchId` of the
  MPC's Zcash request, and the vault takes it from the deployer's setting
  `zcashConsensusBranchId`. The MPC admits a request only under a branch id of its accepted
  set, which moves at each network upgrade, and a request whose id goes stale at an upgrade
  before it is mined can never execute and is attested `unviable` at its expiry height
  ([bidirectional-zcash.md, Transparent Zcash transaction](https://github.com/sig-net/mpc/blob/d9e82268caf47a47b0f1b0f6b79e9069898a848f/doc/bidirectional-zcash.md#2-transparent-zcash-transaction)).
- **Several inputs, under one derived key.** A transaction spends from 1 to 8 P2PKH inputs,
  and every input of one transaction is locked to the same address. The MPC derives one key
  from the request's path, `zcashUserCommitment(sk, vault, cnt)` for a sweep and `"vault"` for
  a payout, with the key version and purpose `2:bidirectional`, and signs every input with it.
  Given a transaction of 8 inputs, it returns 8 signatures, each valid for its input under
  [ZIP-244](https://zips.z.cash/zip-0244).
- **Many outputs.** A payout has one P2PKH output per withdraw of its batch, up to 16, and
  then the change, so up to 17 outputs. Two outputs may pay the same address.
- **The transaction is signed as it was read.** The MPC changes no branch id, input, output
  or expiry height, so the transaction it signs is the one the vault built.

The request id and the `txid`:

- **One request id names one transaction.** The request id is the vault's hash of the signing
  event, `zcashRequestId(event)`, and the event holds the unsigned transaction. The `txid` is
  the [ZIP-244](https://zips.z.cash/zip-0244) hash of the same transaction. Since the MPC
  signs the transaction as it was read, a request id corresponds to exactly one `txid`.
- **The MPC supplies the `txid`.** The vault never computes a `txid`, and needs one only to
  name the UTXOs a transaction creates for it. The MPC's attestation signs the hash of the
  `txid` of the transaction it signed, the relayer gives the `txid` to `recordAttestation`,
  and the vault accepts it only when its hash matches.

Attesting:

- **One verdict per request, `executed` or `unviable`.** The MPC attests each request it has
  read, and never both verdicts for one request id.
- **A request id sent a second time.** Once the vault has recorded a verdict, it can send the
  same request id again: a batch whose payout is the same transaction, flushed after the
  record, or an identical deposit started again after its complete. The transaction is the
  one already attested, and the vault records the second sending `unviable` whatever the MPC
  does. The first attestation, submitted again, is stale, as its record raised the height the
  new stamp takes to its own height, an `executed` attested again carries the height of the
  same block and is stale too, and an `unviable` attested again is `unviable`. The MPC may
  therefore attest the second sending again or leave it to the first attestation.
- **`executed`**: the transaction is mined in a block at or below its expiry height, and
  that block is final, at 72 confirmations.
- **`unviable` at expiry**: the block at the expiry height is final and the transaction is
  not mined in it or below it. Under [ZIP-203](https://zips.z.cash/zip-0203) a transaction
  of expiry height N is valid in block N and in no block after it.
- **`unviable` for a request already expired**: a request whose expiry height the chain has
  passed when the MPC reads it can never be mined, and is attested `unviable` at its expiry
  height like any other. A batch flushed from a [stale flush height](#a-stale-flush-height) is
  such a request, and the vault requires its verdict even when the block at its expiry height
  was final before the request was made.
- **`unviable` for a request the MPC does not admit**: a request whose branch id is outside
  the MPC's accepted set is never signed and can never be mined, and is attested `unviable`
  at its expiry height like any other. A request sent on the wrong side of the switch of
  [A network upgrade](#a-network-upgrade) is such a request.
- **`unviable` when an input is spent first**: the transaction of another request from the same
  key spends one of its inputs, is mined in a final block and is attested `executed`. Two
  sweeps of one deposit address that name one UTXO are such a pair. Two payouts never are,
  since a flush takes the UTXOs it reserves out of `zcashAvailableUtxos`.
- **What the attestation signs.** The request id, the verdict, the attested height, and the
  hash of the `txid` that `attestedOutputHash` computes, signed with the response key
  `mpcResponseKey`, version and purpose `2:attestation`.
- **The attested height.** An `executed` verdict is attested at the height of the block that
  holds the transaction, whenever the MPC attests it. An `unviable` verdict at expiry is
  attested at the expiry height, the height of the block the MPC's specification calls
  `expiry_block`, and one for an input spent first at the height of the block that holds the
  transaction that spent it, the one the specification says used up its replay protection
  ([bidirectional-calls.md, Vocabulary](https://github.com/sig-net/mpc/blob/d9e82268caf47a47b0f1b0f6b79e9069898a848f/doc/bidirectional-calls.md#2-vocabulary)).
  The vault records an attestation at or below the request's stamp in `lastSeen` as
  `unviable`, and a flusher raises the flush height to an attested height, so a height above
  the chain's would give a payout more than the window to be mined. A request started
  again after the vault recorded its transaction as `executed`, as an identical deposit can
  be, is then stamped at or above the height of that transaction's block, and closes as
  `unviable` with nothing minted
  ([issue 15](design-issues.md#15-an-identical-deposit-started-again-mints-twice)). The ERC20
  vault rests on the same rule
  ([Contention handling](../../../../erc20-vault/docs/contention-handling.md)).

What the MPC does today falls short of these requirements in five places, each read in its
specification at commit `d9e82268`:

- **One input.** A Zcash request spends exactly one UTXO and is answered with one signature,
  and multi-input support is to come as a new `txParamType` variant
  ([bidirectional-zcash.md, Transparent Zcash transaction](https://github.com/sig-net/mpc/blob/d9e82268caf47a47b0f1b0f6b79e9069898a848f/doc/bidirectional-zcash.md#2-transparent-zcash-transaction)).
  The vault requires up to 8 inputs under one key.
- **At most two outputs.** A Zcash request has two output slots, of which one or two are used.
  The vault requires up to 17.
- **No `txid` in `executed`.** A plain P2PKH transfer has no return data, so the MPC attests
  `executed` with the plain-transfer encoding and signs no hash of the `txid`
  ([bidirectional-zcash.md, Output recovery](https://github.com/sig-net/mpc/blob/d9e82268caf47a47b0f1b0f6b79e9069898a848f/doc/bidirectional-zcash.md#6-output-recovery)).
  The vault requires the hash of the `txid` to record the UTXO a transaction creates for it.
- **`unviable` for a request expired long ago.** The MPC promises `unviable` by expiry only
  when the block at the expiry height became final after the request was made
  ([bidirectional-calls.md, Guarantees](https://github.com/sig-net/mpc/blob/d9e82268caf47a47b0f1b0f6b79e9069898a848f/doc/bidirectional-calls.md#32-guarantees)).
  A batch flushed from a flush height at least the window and 71 blocks behind the chain is
  outside that promise, and until it has a verdict its UTXOs stay reserved and its withdraws
  cannot be completed.
- **No verdict for a request it does not admit.** The MPC promises nothing for a request it
  does not admit
  ([bidirectional-calls.md, Guarantees](https://github.com/sig-net/mpc/blob/d9e82268caf47a47b0f1b0f6b79e9069898a848f/doc/bidirectional-calls.md#32-guarantees)).
  Until a batch sent on the wrong side of the switch of [A network upgrade](#a-network-upgrade)
  has a verdict, its UTXOs stay reserved and its withdraws cannot be completed, and a deposit
  sent there cannot be completed.

## What is left to tune

Nothing in this proposal is measured: the full circuits do not exist yet, so every constant
below is a placeholder that the implementation tunes.

The target of the flush is **k <= 12**. A circuit of size k is proved over a table of 2^k
rows, so the flush is to fit within 4 096 rows. A circuit's size is fixed when it is
compiled, by the lengths of its vectors, so the flush costs the same for a batch of one as
for a full one. The input limit and the batch limit are therefore what the target bounds.

The target is unmeasured, and the circuits of this repository that have been measured are far
larger. The Tron vault's `startSwap`, which builds and sends its request in one circuit, is of
k = 17 (70 076 rows), and the same swap split into a start and a send is a start of k = 16 and
a send of k = 14
([DECISIONS.md](../../../../../DECISIONS.md#start-and-send-apart-for-an-erc20-action-at-a-fresh-vault-nonce-folded-everywhere-else)).
The flush, like the folded `startSwap`, builds its request and sends it in one circuit, over
vectors of 8 inputs and 16 withdraws.

That bound pulls against itself. A vault of few large UTXOs serves a large batch with few
inputs, and a vault of many UTXOs runs many batches side by side:

- **Few large UTXOs.** The vault holds 10 ZEC as one UTXO. Any batch spends it, so one batch is
  open at a time, and every other flush waits until that batch's change is recorded, a wait of
  the payout's confirmations at least.
- **Many small UTXOs.** The vault holds 10 ZEC as 100 UTXOs of 0.1 ZEC. Many batches can be
  open together, but a withdraw of 1 ZEC needs 11 inputs at least, 10 for the amount and one
  for the miner fee, more than the 8 a flush takes, and cannot be served until the UTXOs are
  merged ([Consolidation](#consolidation)).
- **Between them.** The vault holds 10 ZEC as 10 UTXOs of 1 ZEC. A batch spends at most 8 of
  them, so its amounts and miner fee come to at most 8 ZEC, and the contributions must pay
  for the inputs too: under the settings of
  [Off-chain coin selection](#off-chain-coin-selection) a withdraw flushed alone takes 2 UTXOs
  at most, so it is served up to 2 ZEC less its fee, and 8 inputs need a batch of 4 withdraws
  or more. Batches that need a few UTXOs each can run side by side.

A larger input limit serves larger withdraws from small UTXOs and grows the circuit, so the
input limit is chosen against k <= 12 and against the withdraws the vault expects.

The constants left to tune:

| Constant | Where it is set | What it trades |
| --- | --- | --- |
| The batch size N, `zcashBatchMin` | the deployer, with `setZcashFlushGate` | A small N lets full batches pass at any time, and a large N leaves most flushes waiting on the gap. |
| The batch limit, 16 withdraws | the length of `inIndexes`, fixed at compile time | More withdraws per payout against the size of the circuit. |
| The input limit of a batch, 8 UTXOs | the length of `utxos` in `flushZcashWithdraw`, fixed at compile time | Larger withdraws from small UTXOs against the size of the circuit. |
| The input limit of a deposit, 8 UTXOs | the length of `utxos` in `startZcashDeposit`, fixed at compile time | Fewer sweeps of a deposit address against the size of the circuit. |
| The time gap, `zcashFlushGap` | the deployer, with `setZcashFlushGate` | How long a small batch waits against how often the winner of [the proving race](#the-proving-race) may flush one. |
| Its tolerance, `zcashFlushTolerance` | the deployer, with `setZcashFlushGate` | Time to prove and land a flush against the slack of the gate ([Why the flush gate's time can be trusted](#why-the-flush-gates-time-can-be-trusted)). |
| The expiry window, `zcashExpiryWindow` | the deployer, with `setZcashExpiryWindow` | A payout's life against how long a payout that is never mined holds its UTXOs, worked through in [The height](#the-height). |
| The miner fee contribution, `zcashMinerFeeContribution` | the deployer, with `setZcashFees` | The inputs a batch can pay for against the cost of a withdraw ([Off-chain coin selection](#off-chain-coin-selection)). |

## Known limitations

This version knows of these and does not solve them. Each is accepted for this version, and
ordering, which would solve the first, is outside it.

- **The proving race.** Whoever lands a flush first can keep landing flushes, and chooses who
  is served and when ([The proving race](#the-proving-race)). The gate limits small batches
  and not full ones
  ([issue 1](design-issues.md#1-the-winner-of-the-race-to-flush-chooses-who-is-served)).
- **No promise of service.** The vault promises no withdraw a flush. The owner of a pending
  withdraw may flush it alone on time, once the gap has passed since the last flush on time
  and when its one contribution pays for the inputs it needs
  ([The batch flush](#the-batch-flush)), and there is no circuit to cancel it
  ([issue 16](design-issues.md#16-no-promise-of-service)).
- **A batch dead on arrival from a stale flush height.** The vault learns the Zcash height
  only from attestations, so on a quiet vault the flush height falls behind the chain and a
  batch flushed from it is attested `unviable` at its expiry height, or is given no verdict
  at all when the flush height is at least the window and 71 blocks behind
  ([A stale flush height](#a-stale-flush-height)). Keeping activity going, so that a recent
  attestation is there to name when the flush height is stale, is the operator's duty
  ([issue 17](design-issues.md#17-a-batch-dead-on-arrival-from-a-stale-flush-height)).
- **The vault fee on an unviable batch.** The owner of a withdraw whose batch is unviable has
  the amount and the miner fee contribution back, and the vault fee is kept: the fee recipient
  has held it since the withdraw started
  ([issue 18](design-issues.md#18-the-vault-fee-kept-on-an-unviable-batch)).
- **A payment sent straight to the vault's address.** The vault records a UTXO at its own
  address only from the attestation of a sweep or a payout, so ZEC sent there by any other
  transaction is never recorded and cannot be spent
  ([issue 19](design-issues.md#19-a-payment-sent-straight-to-the-vaults-address)).
- **A request on the wrong side of a network upgrade's switch.** A batch or a deposit sent
  under the outgoing branch id after the MPC's switch, or under the new id before it, is
  outside the accepted set and is promised no verdict
  ([A network upgrade](#a-network-upgrade)). Until it has one, the batch's UTXOs stay reserved
  and its withdraws cannot be completed, and the deposit cannot be completed
  ([issue 20](design-issues.md#20-a-request-sent-on-the-wrong-side-of-a-network-upgrades-switch)).

## What is still open

Each of these is a requirement this proposal states and does not yet meet. Where
[Design issues and solutions](design-issues.md) states the problem, the item links its issue.

- **A bound on a deposit's expiry height.** Any height up to 499 999 999 is accepted for a
  sweep, by the contract and by the MPC. A batch's payout is bounded by the expiry window
  ([issue 6](design-issues.md#6-the-expiry-height-has-no-upper-bound)), and a sweep reserves
  no UTXO of the vault, so the bound on a sweep is still to be chosen.
- **A Zcash height on an idle vault.** The vault learns the height only from attestations, so
  on a quiet vault the flush height falls behind the chain. The candidates are an attestation
  of the height alone from the MPC and a deployer circuit that raises the height
  ([issue 7](design-issues.md#7-the-vault-has-no-zcash-clock-while-it-is-idle)).
- **A deployer replacement.** The deployer has no way to free a reservation whose payout will
  never be mined before its expiry. The likely form spends one of its UTXOs back to the vault,
  and needs the MPC to attest the original request `unviable` once one of its inputs is spent
  by the replacement, without waiting for its expiry. The MPC's specification promises that
  when the replacement is itself a request of the vault's key and is attested `executed`,
  and resolves no spend by a transaction it does not watch
  ([bidirectional-zcash.md, Replay protection](https://github.com/sig-net/mpc/blob/d9e82268caf47a47b0f1b0f6b79e9069898a848f/doc/bidirectional-zcash.md#4-replay-protection)).
  The unsolved part is in the vault: on `unviable`, `recordAttestation` returns every UTXO
  the batch reserved to `zcashAvailableUtxos`, so the vault would record as available the
  UTXO the replacement has spent
  ([issue 8](design-issues.md#8-no-recovery-path-for-a-stuck-reservation)).
- **Serving a withdraw whenever the vault holds its amount.** No choice of UTXOs the flush
  accepts may serve a pending withdraw although the vault holds enough, and this version has
  no consolidation circuit ([Consolidation](#consolidation),
  [issue 9](design-issues.md#9-no-choice-of-utxos-serves-a-withdraw-though-the-vault-holds-enough)).
- **Pruning `zcashAttestedHeights`.** `recordAttestation` writes an entry for every
  attestation it records and no circuit removes one, so the map grows with every request. A
  rule for removing entries no flusher will name is still to be found.

The number of confirmations the MPC waits for, an open question of
[001](../001-unshielded-zcash/README.md#6-open-questions), is 72 in the MPC's specification
([The verdicts the MPC attests](#the-verdicts-the-mpc-attests)).
