# Deposit

A deposit moves a TRC-20 from the depositor's own Tron account into the vault's
Tron account and mints the matching vault coins on Midnight. This page says why
the flow is built as it is and what it leaves at risk. What an operator and a
client do is in the README's [Operating the vault](../README.md#operating-the-vault),
and the circuits are in the Deposit section of
[`contract/src/tron-vault.compact`](../contract/src/tron-vault.compact).

## Design

### The depositor's own account signs the transfer

`startDeposit` builds `transfer(vaultTronAddress, amount·factor)` on the token
and asks the MPC to sign it with an account derived from the vault and the path
`userCommitment(sk, vault)`, where `sk` is the depositor's secret key and
`vault` the vault's own contract address. The depositor
puts the TRC-20 and the TRX for its energy in that account. The MPC attests a
transaction executed or failed only from the receipt of a transaction sent by
the request's own account whose unsigned bytes are the request's, so a mint can
only follow the transfer the vault built: its recipient is the vault, its amount
is the request's, and nobody can claim a mint for someone else's transfer.

The depositor's account pays the energy, so the depositor sets the fee limit in
the request's `TxFields`. `startDeposit` checks only that Tron can encode it: it
is positive and fits Tron's signed 64-bit field.

A deposit surrenders no coin. It takes no fee, and a deposit that fails has
nothing to refund.

### A Tron transaction has no nonce

A Tron transaction names a reference block (`refBlockBytes`, `refBlockHash`) and
a validity window (`timestamp`, `expiration`, in milliseconds), and Tron takes a
transaction once. The depositor chooses all of them at `startDeposit`: the
example client names Tron's solidified head as the reference block and takes
the `timestamp` from that block's timestamp, with the `expiration` an hour
later, through `tronRequestTimeWindow` in `@sig-net/midnight`. The MPC signs
exactly the transaction they describe: it neither fills in nor
refreshes a field. The request id is therefore a function of the stored event
alone and is known at the start. `startDeposit` refuses a request whose id is
already in flight, and the client retries with a fresh `timestamp`. The event
carries the depositor's path, so two depositors never share a request id.

### No time check

The vault reads no clock. `startDeposit` checks that the expiration follows the
timestamp and fits Tron's 64-bit field, and lands at any time. The MPC admits a
request whatever its window, and attests a transaction unviable once no block up
to the first solidified block at or past its expiration includes it. A deposit
started after its window closed is therefore answered unviable and mints
nothing, which costs the depositor nothing because a deposit locks no coin.

### Tron USDT counts as a success whatever it returned

A TRC-20 transfer returns a bool. `completeDeposit` mints when Tron executed the
transfer, the output matches the attestation, and the transfer returned `true`
or the token is the one `initialise` recorded as `usdtAddress`. Tron USDT reverts
a transfer that fails and returns `false` from one that succeeds: a mainnet
simulation of a USDT `transfer` that emits its `Transfer` event returns `false`.
A rule that minted on `true` alone would never mint a USDT deposit.

### Amounts in coin units

Each listed token has a factor, fixed at listing: one coin unit is `factor` of
the token's base units. The request's amount is in coin units, the transfer moves
`amount·factor` base units, and the coins carry the colour `coinColour(token,
factor)`, so two coins share a colour only when they share the token and the
factor. The amount is at most `2^64 - 1` because `completeDeposit` mints through
a `Uint<64>` API.

### Who receives the coins

Only the depositor can complete: `settleRequest` checks the caller against the
ownership commitment the start stored in `requests`. `completeDeposit` mints to the recipient
it is given, or to the caller when it is given none. The ownership commitment,
`ownershipCommitment(requestId, sk)`, differs from the path, so the record of who
may complete a request does not repeat the depositor's path.

### A stale attestation settles as unviable

An attestation whose block height is at or below the number `startDeposit` gave
the request in `lastSeen` is recorded unviable by `recordAttestation`, whatever
kind the MPC signed. The reasoning is on the
[withdraw](withdraw.md#a-stale-attestation-settles-as-unviable) page. For a deposit it means a stale answer closes the request with nothing
minted.

## Risks and limitations

- **Requests that are never answered stay in the ledger.** A deposit's entries
  leave the ledger only at `completeDeposit`, which needs a recorded
  attestation. A deposit whose expiration lies far ahead (Tron includes a
  transaction only when its expiration is at most 24 hours past the parent
  block, so the MPC can answer it only once that time has come) stays open
  until then, and one whose executed transfer returns data that does not decode
  as a bool (the MPC attests nothing for it) stays open for good. They lock no funds and only take up
  ledger space. No circuit removes them.
- **Deposits of one depositor are linkable.** The path is public in the
  request, and every deposit by the same secret key in one vault names the same path, so all
  of them come from one derived Tron address. The token, the amount and the
  window are public too. See
  [Linkability](../README.md#linkability).
- **A starting height above the chain stops every mint.** `initialise` raises
  the counter of `lastSeen` to a height it does not check, and only a recorded
  attestation raises it further. In a vault seeded above the Tron chain's height every attestation
  is stale until the chain passes that height, so a deposit whose transfer
  executed mints nothing although its tokens reached the vault.
- **`usdtAddress` is fixed and trusted.** `initialise` sets it and no circuit
  changes it. In a vault initialised with another address, a USDT deposit that
  executed returns `false` and mints nothing although its tokens moved. The token
  at `usdtAddress` mints on any executed transfer, so it must be one whose
  transfer reverts when it moves nothing.
- **The vault trusts the MPC's attestation.** It mints whatever an attestation
  signed by `mpcResponseKey` says executed.
