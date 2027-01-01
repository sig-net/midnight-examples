# Zcash background knowledge

This is a refresher on the parts of Zcash that
[002: Implementation architecture](README.md) builds on: the UTXO, the expiry height and the
fee. Each fact links to the official page that states it in full, and the Zcash terms the
proposal uses are explained under [Terms](#terms).

## UTXO

The transparent part of Zcash works as in Bitcoin
([Protocol Specification, 1.2](https://zips.z.cash/protocol/protocol.pdf#overview)). There are
no account balances: value sits in **unspent transaction outputs** (UTXOs), and the UTXO set is
the state nodes keep to validate transparent inputs and outputs
([Protocol Specification, 3.4](https://zips.z.cash/protocol/protocol.pdf#transactions)). A
transaction spends UTXOs as its inputs and creates new ones as its outputs.

### As an input

An input spends one UTXO and names it by its **outpoint**
([ZIP-244, T.2a](https://zips.z.cash/zip-0244#t-2a-prevouts-digest)). A UTXO is identified by
the pair of the `txid` of the transaction that created it and its index among that
transaction's outputs ([ZIP-244, requirements](https://zips.z.cash/zip-0244#requirements)), and
the proposal writes an outpoint `(txid, vout)`. An input is encoded as in Bitcoin
([Protocol Specification, 7.1](https://zips.z.cash/protocol/protocol.pdf#txnencoding)), and a
P2PKH input holds the outpoint (36 bytes), the script that proves the right to spend
(at most 110 bytes) and a sequence number (4 bytes)
([ZIP-317, rationale](https://zips.z.cash/zip-0317#rationale-for-the-chosen-parameters)).

An input does not state its amount: the amount is that of the UTXO it names. The signature of
a version 5 transaction covers the amount and the locking script of every UTXO the
transaction spends
([ZIP-244, S.2c and S.2d](https://zips.z.cash/zip-0244#s-2c-amounts-sig-digest)).

### As an output

An output is an amount in zatoshis and the locking script (`scriptPubKey`) that says who may
spend it ([ZIP-244, T.2c](https://zips.z.cash/zip-0244#t-2c-outputs-digest)). A transparent
address is either P2PKH or P2SH
([Protocol Specification, 5.6.1.1](https://zips.z.cash/protocol/protocol.pdf#transparentaddrencoding)),
and a P2PKH output takes 34 bytes: 8 for the amount and 26 for the script
([ZIP-317, rationale](https://zips.z.cash/zip-0317#rationale-for-the-chosen-parameters)).

The outputs of a transaction may not hold more than its inputs, and what the inputs hold
beyond the outputs is the transaction's fee
([Protocol Specification, 3.4](https://zips.z.cash/protocol/protocol.pdf#transactions)). Before
NU7 the fees of a block's transactions are available to its miner. From NU7 the miner gets
`MinerFees(height)`: 60% of the fees, rounded down, is removed from circulation, and the rest is
available to the miner
([Protocol Specification, 7.8](https://zips.z.cash/protocol/protocol.pdf#subsidies)). The
proposal calls that fee the **miner fee**, and calls an output that pays the rest of the inputs
back to the spender the **change**.

### On chain

A mined transaction's outputs are UTXOs. Every input of a later transaction must point to a
UTXO of a preceding block or of an earlier transaction in the same block
([Protocol Specification, 7.1.2](https://zips.z.cash/protocol/protocol.pdf#txnconsensus)), so an
output is spent whole and at most once. A transaction is confirmed once when it is mined, and
once more with each block after it
([Zcash documentation, glossary](https://zcash.readthedocs.io/en/latest/rtd_pages/glossary.html#confirmation)).

From NU5, the `txid` of a version 5 transaction commits to all of its data except the
signatures ([ZIP-244](https://zips.z.cash/zip-0244#abstract)). It is therefore fixed as soon
as the inputs, the outputs, the lock time and the expiry height are, before anyone signs.

## Expiry

A transaction carries an **expiry height** `nExpiryHeight`. With an expiry height of N it may
be mined in block N or earlier, and block N + 1 is too late: it is then removed from the
mempool and must be sent again ([ZIP-203](https://zips.z.cash/zip-0203#motivation)).

- Zero means the transaction never expires, the largest expiry height is 499 999 999, and
  there is no smallest ([ZIP-203](https://zips.z.cash/zip-0203#specification)).
- A wallet sets the expiry height to the current height plus an **expiry delta**. The default
  delta is 40 blocks from Blossom
  ([ZIP-203](https://zips.z.cash/zip-0203#changes-for-blossom)), and 120 blocks are
  recommended from NU7 ([ZIP-203](https://zips.z.cash/zip-0203#changes-for-nu7)). Each is
  about 50 minutes at the block target spacing of its time: 75 seconds from Blossom
  ([ZIP-208](https://zips.z.cash/zip-0208#specification)) and 25 seconds from NU7
  ([ZIP-218](https://zips.z.cash/zip-0218#abstract)).
- NU7 activated on Mainnet on 6 November 2026 at height 3 543 405
  ([Protocol Specification, 6](https://zips.z.cash/protocol/protocol.pdf#networkupgrades)).

## Fees

The fee is not a field of the transaction: it is what the inputs hold beyond the outputs
([Protocol Specification, 3.4](https://zips.z.cash/protocol/protocol.pdf#transactions)).
[ZIP-317](https://zips.z.cash/zip-0317#fee-calculation) sets the **conventional fee** that
wallets pay:

```text
conventional_fee = marginal_fee * max(grace_actions, logical_actions)
```

For a transaction with transparent parts only, the **logical actions** are the larger of
`ceiling(tx_in_total_size / p2pkh_standard_input_size)` and
`ceiling(tx_out_total_size / p2pkh_standard_output_size)`. What affects the fee is therefore
the byte size of the inputs and of the outputs, never the amounts they move. A P2PKH input or
output is one logical action, and `grace_actions` is 2, so a transaction of one input and one
output pays as much as one of two of each.

| Parameter | Value |
| --- | --- |
| `marginal_fee` | 5 000 zatoshis before Revision 2, 1 000 from it |
| `grace_actions` | 2 |
| `p2pkh_standard_input_size` | 150 bytes before Revision 3, 160 from it |
| `p2pkh_standard_output_size` | 34 bytes |

ZIP-317 is revised over time, and a wallet applies the revision in force at the height at which
it expects the transaction to be mined
([ZIP-317, revisions](https://zips.z.cash/zip-0317#revisions)). Revision 2 applies from height
3 590 000 on Mainnet and 4 465 026 on Testnet. Revision 3 applies from the activation of NU8,
which [ZIP-280](https://zips.z.cash/zip-0280) sets at height 3 685 000 on Mainnet and 4 726 000
on Testnet.

The formula is not a consensus rule. Nodes relay a transaction that pays at least the
conventional fee, and may drop one that pays less, which is then never mined
([ZIP-317, transaction relaying](https://zips.z.cash/zip-0317#transaction-relaying)).

## Terms

| Term | Meaning |
| --- | --- |
| Blossom | The third network upgrade of Zcash, which activated on Mainnet at height 653 600 and set the block target spacing to 75 seconds ([ZIP-206](https://zips.z.cash/zip-0206), [ZIP-208](https://zips.z.cash/zip-0208)). |
| Block target spacing | The time between blocks that the difficulty adjustment aims at: 75 seconds from Blossom and 25 seconds from NU7 ([ZIP-218](https://zips.z.cash/zip-0218#abstract)). |
| Change | An output that pays the rest of a transaction's inputs back to the spender ([As an output](#as-an-output)). |
| Confirmation | A transaction is confirmed once when it is mined, and once more with each block after it ([glossary](https://zcash.readthedocs.io/en/latest/rtd_pages/glossary.html#confirmation)). |
| Consensus branch id | The 32-bit identifier of a network upgrade's consensus rules ([ZIP-200](https://zips.z.cash/zip-0200#specification)). A version 5 transaction commits to the branch id of the epoch of the block that includes it, so a transaction built for one branch has another `txid` on any other ([ZIP-244](https://zips.z.cash/zip-0244#t-1-header-digest)). |
| Consensus rule | A rule of the set that decides which block chains are valid. A network upgrade changes the set ([ZIP-200](https://zips.z.cash/zip-0200#terminology)). |
| Conventional fee | The fee ZIP-317 sets for wallets to pay ([Fees](#fees)). |
| Expiry delta | The number of blocks a wallet adds to the current height to set a transaction's expiry height ([Expiry](#expiry)). |
| Expiry height | The last block height at which a transaction may be mined ([Expiry](#expiry)). |
| Final | A block is final for the MPC once it has the confirmations the MPC waits for before it attests: 72 from NU7 in the MPC's specification ([bidirectional-zcash.md, Finality](https://github.com/sig-net/mpc/blob/d9e82268caf47a47b0f1b0f6b79e9069898a848f/doc/bidirectional-zcash.md#3-finality)). |
| Logical action | The unit of ZIP-317's fee: for a transparent transaction, one P2PKH input or output ([Fees](#fees)). |
| Mainnet | The production Zcash network, whose token is ZEC ([Protocol Specification, 3.12](https://zips.z.cash/protocol/protocol.pdf#networks)). |
| Marginal fee | The fee of one logical action, `marginal_fee` in ZIP-317 ([Fees](#fees)). |
| Mempool | The transactions a node has verified and holds until a block includes them ([glossary](https://zcash.readthedocs.io/en/latest/rtd_pages/glossary.html#mempool)). |
| Miner fee | What a transaction's inputs hold beyond its outputs. From NU7, 60% of a block's fees, rounded down, is removed from circulation and the rest is available to the miner ([As an output](#as-an-output)). |
| Network upgrade | An intentional change of the consensus rules ([ZIP-200, terminology](https://zips.z.cash/zip-0200#terminology)), which comes into effect at its activation height ([ZIP-200, specification](https://zips.z.cash/zip-0200#specification)). |
| NU5 | The sixth network upgrade of Zcash, which activated on Mainnet at height 1 687 104 ([Protocol Specification, 6](https://zips.z.cash/protocol/protocol.pdf#networkupgrades)) and brought the version 5 transaction format ([ZIP-225](https://zips.z.cash/zip-0225)). |
| NU7 | The eleventh network upgrade of Zcash, which activated on Mainnet at height 3 543 405 and set the block target spacing to 25 seconds ([Protocol Specification, 6](https://zips.z.cash/protocol/protocol.pdf#networkupgrades), [ZIP-218](https://zips.z.cash/zip-0218)). |
| NU8 | A network upgrade of Zcash whose activation height on Mainnet is 3 685 000 ([ZIP-280](https://zips.z.cash/zip-0280#nu8networkconstants)). Revision 3 of ZIP-317 applies from it ([Fees](#fees)). |
| Outpoint | The name of a UTXO: the `txid` of the transaction that created it and its index among that transaction's outputs ([As an input](#as-an-input)). |
| P2PKH | Pay to Public Key Hash: a transparent address that holds a hash of one public key. Mainnet P2PKH addresses start with `t1` ([Protocol Specification, 5.6.1.1](https://zips.z.cash/protocol/protocol.pdf#transparentaddrencoding)). |
| Relay | A node passes a transaction of its mempool on to other nodes. Nodes relay one that pays at least the conventional fee ([ZIP-317, transaction relaying](https://zips.z.cash/zip-0317#transaction-relaying)). |
| Revision | A version of ZIP-317's fee rule, in force from a height of its own ([Fees](#fees)). |
| Testnet | The public test network of Zcash, whose token TAZ has no value ([Protocol Specification, 3.12](https://zips.z.cash/protocol/protocol.pdf#networks)). |
| Transaction version | The format of a transaction. Version 5 came with NU5, and its `txid` leaves out the signatures ([ZIP-225](https://zips.z.cash/zip-0225), [ZIP-244](https://zips.z.cash/zip-0244)). From NU7 version 4 is invalid, and versions 5 and 6 are valid ([ZIP-259](https://zips.z.cash/zip-0259#abstract)). |
| Transparent | The part of Zcash that works as in Bitcoin, whose addresses and amounts are public on the chain ([glossary](https://zcash.readthedocs.io/en/latest/rtd_pages/glossary.html#transparent-address)). The shielded pools keep them private. |
| `txid` | The identifier of a transaction ([ZIP-244](https://zips.z.cash/zip-0244)). |
| `vout` | The index of an output among its transaction's outputs, as this proposal writes it in an outpoint `(txid, vout)` ([As an input](#as-an-input)). |
| Zatoshi | The smallest unit of ZEC: 1 ZEC is 100 000 000 zatoshis ([Protocol Specification, 3.12](https://zips.z.cash/protocol/protocol.pdf#networks)). |
| ZEC | The token of Zcash Mainnet ([Protocol Specification, 3.12](https://zips.z.cash/protocol/protocol.pdf#networks)). |
| zcashd | The original Zcash node software. It reached its end of life at height 3 417 100 on 18 July 2026, and Zebra succeeds it ([zcashd README](https://github.com/zcash/zcash#readme)). |
| Zebra | A Zcash full node written in Rust by the Zcash Foundation ([Zebra](https://github.com/ZcashFoundation/zebra#readme)). |
| ZIP | A Zcash Improvement Proposal: a design document that specifies a feature of Zcash ([ZIP-0](https://zips.z.cash/zip-0000)). |
