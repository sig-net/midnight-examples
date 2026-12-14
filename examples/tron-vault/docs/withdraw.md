# Withdraw

A withdraw burns a vault coin on Midnight and has the vault's own Tron account
transfer the TRC-20 to a Tron address. This page says why the flow is built as
it is and what it leaves at risk. What an operator and a client do is in the
README's [Operating the vault](../README.md#operating-the-vault), and the
circuits are in the Withdraw and Vault-signed transactions sections of
[`contract/src/tron-vault.compact`](../contract/src/tron-vault.compact).

The rules on this page hold for every request the vault's own account signs: the
withdraw here, the approval and the lend requests on the [lend](lend.md) page and
the swap on the [swap](swap.md) page.

## Design

### The coin is burned at the start

`startWithdraw` takes a vault coin worth exactly the amount plus the token's
withdraw fee, burns it whole and mints the fee to the fee recipient. Spending the
coin is the authorisation: the withdrawer needs no other key. The transfer,
`transfer(destAddress, amount·factor)` on the token, is signed by the vault's own
account (the path `"vault"`), which holds the tokens that back every coin.

`completeWithdraw` lets the burn stand when the transfer succeeded, by the rule
the [deposit](deposit.md#tron-usdt-counts-as-a-success-whatever-it-returned)
page gives, and otherwise re-mints the amount to the withdrawer. The amount is at
most `2^64 - 1`, so every refund can be minted.

### The vault's fee limit, copied at the start

The vault's account pays the energy and bandwidth, in staked resources or in
burned TRX, so the vault sets the fee limit. Each kind of transaction the vault
signs has its own limit in `vaultFeeLimits`, which `initialise` writes and
`setFeeLimits` replaces. A start copies the withdraw limit into the transaction
it builds, so a later `setFeeLimits` never reaches a request in flight.

### No time checks, no cancel

The vault never compares the window with the block time, at the start or at the
send. `startWithdraw` checks only that Tron can encode the window (every field
fits a signed 64-bit integer and the expiration follows the timestamp), and
anyone may call `sendWithdraw` at any time.

A time check could not decide what matters. Whether a transaction can still land
depends on the time of Tron's head block and on the reference block, and the
vault sees neither. A send refused for coming too late would also leave a burned
coin with no request to settle it, and the vault would need a circuit to cancel
it. The MPC instead admits a request whatever its window and answers a
transaction that never lands as unviable once no block up to the first
solidified block at or past its expiration includes it, whether or not the chain
holds its reference block. Every withdrawal therefore has one exit,
`completeWithdraw`.

### One request in flight per Tron transaction

A start is public, and on Tron its fields alone name the transaction: the token,
the amount, the destination, the window and the fee limit. Tron takes a
transaction once. A copy of someone's start under the copier's own coin would
share its transaction and its request id, so only one of the two could ever pay
out. `startWithdraw` therefore refuses a request id that is already in flight,
before it touches the coin. The in-flight set is the withdraw's event map itself,
which `completeWithdraw` empties of the request on every verdict, so it never
outgrows the requests that are open. A repeat that comes after the complete is
covered by the stale rule below.

### A stale attestation settles as unviable

`flushQueue` records the vault's `lastSeen` in the request's queue entry. An
attestation from a block at or below that height is stale, and `queueAttestation`
records it as unviable whatever kind the MPC signed.

While `lastSeen` is a height Tron has reached, a transaction the MPC signs for
the first time lands above its request's `lastSeen`: the MPC signs only after
the send, the send needs the flushed entry, and the flush is what records
`lastSeen`. A stale attestation therefore comes from one of two cases, and in
both the request moved nothing:

- The window had already closed when the request was flushed, and the vault had
  already seen the height at which the MPC answers it unviable.
- An identical request completed earlier, and the MPC's answer describes the
  transaction as that request left it.

The Signet protocol's reference rule drops a response at or below the height a
request recorded, which would leave such a request open for good with its coin
burned. Recording it as unviable refunds it.

### The fee is kept on a refund

The start mints the fee to the fee recipient straight away, so no complete
circuit holds it to return. On Tron an unviable answer is the ordinary end of a
withdrawal whose transaction never lands, and that withdrawal is refunded its
amount without its fee.

## Risks and limitations

- **Fee pricing.** A token's withdraw fee is a flat number of its coin units,
  while the vault's account pays in TRX for energy. When the price of TRX or of
  energy moves, the fee can stop covering what a withdrawal costs the vault.
- **A starting height above the chain.** `initialise` seeds `lastSeen` with a
  Tron height it does not check, and no circuit lowers it. In a vault seeded
  above the chain's height every attestation is stale until the chain passes
  that height: each withdrawal is refunded although its transfer may have paid
  out on Tron, so the vault mints coins that nothing backs.
- **A wrong `usdtAddress`.** `initialise` sets it and no circuit changes it. In a
  vault initialised with another address, an executed USDT withdrawal returns
  `false` and is refunded although the tokens left.
- **A copy of a start.** Whoever lands a copy of a start before the original gets
  the original refused, and can do so again for each retry. Each copy burns a
  coin of the copier's own. Once sent and broadcast it pays the amount to the
  destination the original named, and when it is never broadcast it is refunded
  without the fee. The attack delays a withdrawal at the cost of one fee per
  copy, or of Midnight transaction fees alone where the withdraw fee is zero.
- **A far expiration.** Tron includes a transaction only when its expiration is
  at most 24 hours past the parent block, and the MPC answers an unlanded one only
  after its expiration. A withdrawal whose transaction does not land stays open,
  with its coin burned, until Tron has passed its expiration, however far ahead
  the withdrawer set it.
- **A late send relies on the MPC.** `sendWithdraw` runs after the window has
  closed, and such a withdrawal settles only because the MPC admits a request
  whatever its window and answers it unviable. An MPC that ignored a request
  sent after its window would leave it open, with its coin burned.
- **A repeated withdrawal.** A client that repeats a completed withdrawal's
  fields exactly, the `timestamp` included, gets a request whose only answer is
  the one that settled the first: it settles as unviable, and the amount is
  refunded with the fee lost. A fresh `timestamp` for every withdrawal avoids it.
- **A fee limit below the transfer's cost.** A transfer that runs out of energy
  fails on Tron and is refunded, and the TRX it burned stays burned.
- **A return that does not decode.** The MPC attests nothing for a transaction
  that succeeded but whose return data does not decode as the request's output
  schema, here a bool. A token whose transfer returns something else leaves its
  withdrawals open with their coins burned.
- **The vault trusts the MPC's attestation.** It refunds or keeps the burn on
  whatever an attestation signed by `mpcResponseKey` says.
