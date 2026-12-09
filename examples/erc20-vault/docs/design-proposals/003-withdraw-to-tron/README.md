# Withdraw To Tron

This design proposal adds the Tron withdraw to the vault. It is the pair of the Tron deposit of [proposal 002](../002-tron-deposit/README.md): a user burns a shielded Tron vault token, and the vault's Tron account transfers the TRC-20 to a Tron address.

The flow is the same as the [Ethereum withdraw](../../withdraw/withdraw.md), and the fee is taken as [proposal 001](../001-take-fees-on-vault-operations/README.md) describes. Proposal 002 covers how a Tron transaction differs from an EVM one, the separate Tron state and the return value of Tron USDT.

## How a Withdrawal Runs

1. **Start.** The withdrawer calls `startTronWithdraw` with a fresh random input index, the request, a `TronTxWindow` and a Tron vault coin worth the amount plus the token's withdraw fee. The circuit refuses a start whose request is already in flight, burns the coin, mints the fee to the fee recipient and stores the request's arguments.
2. **Flush.** Anyone calls `flushQueue`, which moves the request to `outputRequestBuffer` and records `tronLastSeen` as its `lastSeen`.
3. **Send.** Anyone calls `sendTronWithdraw`, at any time. It notifies the MPC, which signs `transfer(destTronAddress, amount)` on the TRC-20 from the vault's Tron account.
4. **Broadcast.** The client reads the signature from the signet responder and broadcasts the signed transaction to Tron.
5. **Attest.** The MPC attests the request executed or failed once the transaction has landed, or unviable once its window has closed without it. Anyone queues the attestation with `queueAttestation` and flushes it.
6. **Complete.** Only the withdrawer can call `completeTronWithdraw`. The burn stands when the transfer returned `true`, or `false` from the token at `tronUsdtAddress` (see [proposal 002](../002-tron-deposit/README.md#usdt-returns-false)). Every other outcome re-mints the amount to the withdrawer.

## The Request and Its State

`Action` gains `tronWithdraw`. The request names the TRC-20, the amount and the destination:

```compact
export struct TronWithdrawRequest {
  tokenAddress: Bytes<20>;
  amount: Uint<128>;
  // The recipient's Tron address without its 0x41 prefix: the 20 bytes the TRC-20
  // transfer's ABI address argument carries.
  destTronAddress: Bytes<20>;
}
```

The withdrawer's reference block and validity window come in a `TronTxWindow`: proposal 002's `TronTxFields` without its `feeLimit`. Its `timestamp` and `expiration` are in milliseconds.

Four ledger fields are new:

| Field | Holds |
|---|---|
| `tronWithdrawArgsMap` | Each request's arguments, from its start to its complete. |
| `bidirectionalTronWithdrawMap` | Each sent request's `SignBidirectionalEvent`. |
| `openTronRequestIds` | The request id of every Tron withdrawal in flight. |
| `vaultTronFeeLimit` | The fee limit of the vault's Tron transactions, in sun (a millionth of a TRX). |

The arguments are a `TronWithdrawArgs`: the request, the fee charged and a `TronTxFields`. `indexIsFree`, the check every start makes on its input index, gains `tronWithdrawArgsMap`.

The new fields shift the compiled ledger path of every other request map: the path its send circuit gives the MPC, and the one clients read its requests at.

## How It Differs From the Ethereum Withdraw

### Fee Limit and Withdraw Fee

The vault's own Tron account, `tronAddress(vaultEvmAddress)`, pays for the transfer's energy and bandwidth, Tron's counterparts of gas for contract execution and for transaction size. The vault therefore sets the fee limit, Tron's cap on what a contract call may spend on energy.

`initialise()` sets `vaultTronFeeLimit` to 100 TRX. `setGasParams` gains an eighth parameter, `newTronFeeLimit`, which must be positive and fit the signed 64-bit field Tron's transaction encoding gives it. The start copies the limit into the request's arguments, so a later change does not reach a request in flight.

The withdraw fee is the `withdraw` fee of the TRC-20's entry in `allowedTronTokens`, and the start refuses an unlisted TRC-20 ("TRC-20 not allowed"). `takeFee` now takes the domain separator of the coin's colour instead of an ERC20 address, so the same helper serves both chains.

### Any Window Tron Can Encode

The start accepts any reference block and window Tron can encode. `assertTronTriggerSmartContractTxParamsV1`, from the Signet module in `@sig-net/midnight`, checks that every numeric field fits its signed 64-bit field and that the expiration follows the timestamp. Nothing compares the window with the Midnight block time (see Design Decisions).

### No Nonce, No Replacement

The request's buffer entry carries `useNextVaultAccountNonce: false`, so the flush leaves `vaultAccountNonce` alone. `startReplaceNonce` refuses a Tron withdrawal ("Tron request has no vault nonce").

A transaction that never lands needs no replacement, because it expires. Once Tron's solidified head, the latest block that can no longer be reorganised away, has reached the expiration, the MPC reads every block the transaction could have landed in. Finding it in none, it attests the request unviable at the first block at or past the expiration, even when the chain does not hold the reference block.

### One Request in Flight Per Tron Transaction

Nothing is assigned to a Tron request after its start, so its request id is already known at the start. `startTronWithdraw` refuses an id that is in flight ("Identical request in flight") before it takes the coin, and adds the id to `openTronRequestIds` (see Design Decisions). `completeTronWithdraw` removes it on every verdict. The check takes `startTronWithdraw` from about 32,700 constraint rows to about 52,500, past `2^15`, so the circuit moves up to `2^16`.

### A Stale Attestation Settles as Unviable

An attestation is stale when the height of the block it describes is at or below the request's `lastSeen`. An Ethereum request refuses a stale attestation ("Stale attestation"). A Tron request accepts it and records it as unviable, whatever kind the MPC signed. `queueAttestation` and `settleRequest` both apply the rule.

While `tronLastSeen` is a height Tron has reached (see Residual Risk), a transaction the MPC signs for the first time lands above its request's `lastSeen`. The MPC signs it only after the send, the send needs the flushed entry, and the flush is what records `lastSeen`. A stale attestation therefore comes from one of two cases, and in both the request moved nothing:

- The window had already closed when the request was flushed, and the vault had already seen the height at which the MPC attests it unviable.
- An identical request completed earlier, and the MPC's answer describes the transaction as that request left it.

The rule covers every Tron request, so a Tron deposit that gets a stale attestation closes with nothing minted.

## What Clients and Operators Do

A client:

- Takes the reference block from Tron's solidified head (`getSolidifiedTronReferenceBlock` in `@sig-net/midnight`). The example flow takes the current time as the `timestamp` and asks for a window of one hour.
- Asks for the same window as other clients, the example flow's one hour. The `timestamp` and `expiration` are public in the request's arguments, so a window of another length sets a client's requests apart.
- Starts again with another `timestamp` when the start is refused as in flight. The example flow moves it one millisecond on, for up to five starts in all.

The operator:

- Funds the vault's Tron account with TRX for the network to burn, or stakes TRX so transfers burn none.
- Sets `vaultTronFeeLimit` above the cost of one TRC-20 transfer and within Tron's own ceiling, 15,000 TRX on mainnet, which the contract does not check.
- Lists each TRC-20 with `addAllowedTronToken`, and calls it again to reprice its fees.
- Gives `initialise()` a `tronHeight` that is not above the latest block of the Tron network the MPC watches.
- Lists USDT only in a vault initialised with its address as `tronUsdtAddress`, which no circuit changes afterwards.

## Design Decisions

- **No time checks, no cancel.** A time check could not decide what matters: whether a transaction can still land depends on the time of Tron's head block and on the reference block, and the vault sees neither. A send refused for coming too late would also leave a burned coin with no MPC request to settle it, and the vault would need a circuit to cancel it. Instead the MPC admits every request, whatever its window, and attests an expired one unviable. Every withdrawal therefore has one exit, `completeTronWithdraw`.
- **One request in flight per Tron transaction.** A start is public, and on Tron its fields alone name the transaction, which Tron takes only once. A copy of someone's start under the copier's own coin would share its transaction and its request id, so only one of the two could ever pay out. A set of every request id the vault has ever sent would refuse a repeat for good, but it is storage that only grows. `openTronRequestIds` shrinks at every complete, and the stale rule covers a repeat that comes after the complete.
- **A stale attestation is accepted.** Refusing it would leave a request that moved nothing open for good with the coin burned.
- **The fee is kept on unviable.** In proposal 001 unviable only follows the deployer replacing a nonce. On Tron it is the ordinary end of a withdrawal whose transaction never lands. Refunding the fee would need the held-back fee that proposal 001 mentions.

## Residual Risk

- **Fee pricing.** Proposal 001's residual risk carries over, with the prices of TRX and of energy in place of ETH's price and gas.
- **A `tronHeight` above the chain.** `initialise()` seeds `tronLastSeen` with an unchecked `tronHeight`, and no circuit lowers it. In a vault seeded above the chain's height, every attestation is stale until the chain passes that height: each withdrawal is refunded although its transfer may have paid out on Tron, and no Tron deposit mints.
- **A copy of a start.** Whoever lands a copy of a start before the original gets the original's start refused, and can do so again for each retry. Each copy burns a coin of the copier's own. Once sent and broadcast it pays the amount to the destination the original named, and when it is sent but never broadcast it is refunded without the fee. The attack therefore delays a withdrawal at the cost of one fee per copy, or of Midnight transaction fees alone where the withdraw fee is zero.
- **A far expiration.** A withdrawal whose transaction does not land stays open until Tron has passed its expiration, however far ahead the withdrawer set it.
- **A repeated withdrawal.** A client that repeats a completed withdrawal's fields exactly, the `timestamp` included, gets a request that can settle only as unviable, by the attestation that settled the first one: the amount is refunded and the fee lost. A fresh `timestamp` for every withdrawal avoids it.
