# Withdraw To Tron

This design proposal adds the Tron withdraw to the vault. It is the pair of the Tron deposit of [proposal 002](../002-tron-deposit/README.md): a user burns a shielded Tron vault token, and the vault's Tron account transfers the TRC-20 to a Tron address.

The flow is the same as the [Ethereum withdraw](../../withdraw/withdraw.md), and the fee is taken as [proposal 001](../001-take-fees-on-vault-operations/README.md) describes. Proposal 002 covers how a Tron transaction differs from an EVM one, the separate Tron state and the return value of Tron USDT. This proposal covers only what the withdraw adds.

## How a Withdrawal Runs

1. **Start.** The withdrawer calls `startTronWithdraw` with a fresh random input index, the request, a `TronTxWindow` and a Tron vault coin worth the amount plus the token's withdraw fee. The circuit refuses a start whose Tron transaction is already in flight, burns the coin, mints the fee to the fee recipient and stores the request's arguments together with the vault's fee limit.
2. **Flush.** Anyone calls `flushQueue`, which moves the request to `outputRequestBuffer` and records `tronLastSeen` as its `lastSeen`.
3. **Send.** Anyone calls `sendTronWithdraw`, at any time. It records the request's `SignBidirectionalEvent` in `bidirectionalTronWithdrawMap` and notifies the MPC, which signs `transfer(destTronAddress, amount)` on the TRC-20 from the vault's Tron account.
4. **Broadcast.** The client broadcasts the signed transaction to Tron.
5. **Attest.** The MPC attests the request executed or failed once the transaction has landed, or unviable once its window has closed without it. Anyone queues the attestation with `queueAttestation` and flushes it.
6. **Complete.** The withdrawer calls `completeTronWithdraw`. The burn stands when the transfer moved the tokens, and otherwise the amount is re-minted to the withdrawer. The fee is kept either way.

## The Request and Its State

`Action` gains `tronWithdraw`. The request names the TRC-20, the amount and the destination. The withdrawer's reference block, which Tron calls TaPoS, and validity window come in a `TronTxWindow`:

```compact
export struct TronWithdrawRequest {
  tokenAddress: Bytes<20>;
  amount: Uint<128>;
  // The recipient's Tron address without its 0x41 prefix: the 20 bytes the TRC-20
  // transfer's ABI address argument carries.
  destTronAddress: Bytes<20>;
}

// The withdrawer's TaPoS reference and validity window, in Tron's milliseconds.
export struct TronTxWindow {
  refBlockBytes: Bytes<2>;
  refBlockHash: Bytes<8>;
  timestamp: Uint<64>;
  expiration: Uint<64>;
}
```

Four ledger fields are new:

| Field | Holds |
|---|---|
| `tronWithdrawArgsMap` | Each request's arguments, from its start to its complete. |
| `bidirectionalTronWithdrawMap` | Each sent request's `SignBidirectionalEvent`. |
| `openTronRequestIds` | The request id of every Tron withdrawal in flight. |
| `vaultTronFeeLimit` | The fee limit of the vault's Tron transactions, in sun (a millionth of a TRX). |

The arguments are a `TronWithdrawArgs`: the request, the fee charged, and a `TronTxFields` (proposal 002's struct) holding the withdrawer's window and the vault's fee limit at start. `indexIsFree`, the check every start makes on its input index, gains `tronWithdrawArgsMap`. The new fields move the compiled ledger path of every request map, so every send's notification path and every client's request path change with them.

## How It Differs From the Ethereum Withdraw

### The Vault's Account Signs and Pays

The MPC signs with the vault's own Tron account, `tronAddress(vaultEvmAddress)`. That account pays for the transfer's energy and bandwidth, Tron's counterparts of gas for contract execution and for transaction size, so the fee limit is the vault's setting and not the withdrawer's. The fee limit is Tron's cap on what a contract call may spend on energy.

`initialise()` sets `vaultTronFeeLimit` to 100 TRX. `setGasParams` gains an eighth parameter, `newTronFeeLimit`, which must be positive and fit the signed 64-bit field Tron's transaction encoding gives it. The start copies the limit into the request, so a later change does not reach a request in flight.

The withdraw fee is the `withdraw` fee of the TRC-20's entry in `allowedTronTokens`, and the start refuses an unlisted TRC-20 ("TRC-20 not allowed"). `takeFee` now takes the domain separator of the coin's colour instead of an ERC20 address, so the same helper serves both chains.

### The Withdrawer Picks the Window

The start accepts any reference block and window Tron can encode. `assertTronTriggerSmartContractTxParamsV1`, from the Signet module in `@sig-net/midnight`, checks that every numeric field fits its signed 64-bit field and that the expiration follows the timestamp. Nothing compares the window with the Midnight block time (see Design Decisions).

### No Nonce, No Replacement

The request's buffer entry carries `useNextVaultAccountNonce: false`, so the flush leaves `vaultAccountNonce` alone, and `startReplaceNonce` refuses a Tron withdrawal ("Tron request has no vault nonce").

A transaction that never lands needs no replacement, because it expires. Once Tron's solidified head has reached the expiration, the MPC reads every block the transaction could have landed in and, finding it in none, attests the request unviable. It does so whatever the reference block is, one the chain does not hold included. `completeTronWithdraw` then refunds the amount.

### One Request in Flight Per Tron Transaction

A start is public, and on Tron the fields alone name the transaction. A copy of someone's start under a coin of the copier's own would name the same Tron transaction and have the same request id, and Tron takes a transaction only once, so only one of the two could ever pay out.

Nothing is assigned to a Tron request after its start, so its request id is known there. The start refuses an id that is in flight, before it takes the coin:

```compact
export circuit startTronWithdraw(
  inIndex: Uint<64>,
  withdrawRequest: TronWithdrawRequest,
  tronTx: TronTxWindow,
  coin: ShieldedCoinInfo
): [] {
  // ...the destination, amount and index checks, then the fee and the arguments...
  const request = tronWithdrawEvent(args);
  assertTronTriggerSmartContractTxParamsV1<2>(request.txParams);
  const requestId = calculateTronTriggerSmartContractRequestIdV1<2, 34>(request);
  assert(!openTronRequestIds.member(requestId), "Identical request in flight");
  openTronRequestIds.insert(requestId);
  // ...the coin's colour and value checks and takeFee, then store the arguments and queue the request...
}
```

`completeTronWithdraw` removes the id on every verdict. A refused start burns no coin, and the client starts again with another `timestamp`. Computing the id takes `startTronWithdraw` from about 32,700 constraint rows to about 52,500. That is past `2^15`, so the circuit moves up to `2^16`.

### A Stale Attestation Settles as Unviable

An attestation is stale when the height of the Tron block it describes is at or below the `lastSeen` the flush recorded for the request. An Ethereum request refuses a stale attestation ("Stale attestation"). A Tron request accepts it and records it as unviable, whatever kind the MPC signed. `queueAttestation` and `settleRequest` both apply the rule.

A request's own transaction cannot produce a stale attestation. The MPC signs it only after the send, the send needs the flushed entry, and the flush is what records `lastSeen`, so the transaction can only land above it. A stale attestation therefore comes from one of two cases, and in both the request moved nothing:

- The window had already closed when the request was flushed, and the vault had already seen the height at which the MPC attests it unviable.
- An identical request completed earlier, and the MPC's answer describes the transaction as that request left it.

The rule covers every Tron request, so a Tron deposit that gets a stale attestation closes with nothing minted.

### Settling

`completeTronWithdraw` can be called only by the withdrawer and settles every verdict. On an executed verdict it checks the output against the attestation. The burn stands when the transfer returned `true`, or `false` from `tronUsdtAddress`, which is how Tron USDT reports success (see proposal 002). Any other `false` return, a failed transaction and an unviable one are refunded:

```compact
  if (
    outcomeRefunds(record.outputKind) ||
      (!transferred && args.request.tokenAddress != tronUsdtAddress)
  ) {
    mintShieldedToken(
      vaultTronTokenDomainSeparator(args.request.tokenAddress),
      args.request.amount as Uint<64>,
      disclose(mintNonce),
      left<ZswapCoinPublicKey, ContractAddress>(ownPublicKey())
    );
  }
```

The refund re-mints the amount and never the fee. A transfer that runs out of energy fails on Tron and is refunded, and the vault's account still pays for the energy.

## Design Decisions

- **No time checks, no cancel.** Neither the start nor the send reads the Midnight block time, and no circuit cancels a withdrawal. A check could not decide what matters: whether a transaction can still land depends on the time of Tron's head block and on the reference block, and the vault sees neither. A send refused for coming too late would also leave a burned coin with no MPC request to settle it, and the vault would need a circuit to cancel it. Instead the MPC admits every request, whatever its window, and attests an expired one unviable. Every withdrawal therefore has one exit, `completeTronWithdraw`, and no step has a deadline.
- **Only the ids in flight are kept.** A set of every request id the vault has ever sent would refuse a repeat for good, but it is storage that only grows. `openTronRequestIds` shrinks at every complete, and a repeat that comes after the complete settles as unviable under the stale rule.
- **A stale attestation is accepted.** Refusing it, as an Ethereum request does, would leave both stale cases open for good with the coin burned.
- **The fee is kept on unviable.** Proposal 001 keeps the fee on unviable, where unviable only follows the deployer replacing a nonce. On Tron it is the ordinary end of a withdrawal whose transaction never lands, and the withdrawer pays the fee for it all the same. Refunding it would need the architecture proposal 001 mentions, where the fee is held back until the request settles.

## How Clients and Operators Deal With It

A client:

- Picks a fresh random input index for every withdrawal, without which the vault guarantees no unlinkability, and a random `mintNonce` for the complete.
- Takes the reference block from Tron's solidified head, the latest block that can no longer be reorganised away (`getSolidifiedTronReferenceBlock` in `@sig-net/midnight`). The example flow takes the current time as the `timestamp` and asks for a window of one hour.
- Starts again with another `timestamp` when the start is refused as in flight. The example flow moves it one millisecond on, up to five times in all.
- Polls the Sig Network Responder Contract for the MPC's signature, broadcasts the signed transaction, waits for the attestation and completes. A withdrawal that was signed but never broadcast settles the same way once its window has closed.

The operator:

- Funds the vault's Tron account with TRX for the network to burn, or stakes TRX so transfers burn none, and sets `vaultTronFeeLimit` above the cost of one TRC-20 transfer. Tron refuses a fee limit above its own ceiling, 15,000 TRX on mainnet, which the contract does not check.
- Lists each TRC-20 with `addAllowedTronToken`, and calls it again to reprice its fees.
- Gives `initialise()` a `tronHeight` that is not above the latest block of the Tron network the MPC watches.
- Lists USDT only in a vault initialised with its address as `tronUsdtAddress`, which no circuit changes afterwards.

## Residual Risk

- **Fee pricing.** Proposal 001's residual risk carries over, with the prices of TRX and of energy in place of ETH's price and gas. The fee is a fixed amount of the TRC-20, while the vault pays in energy and bandwidth, and a transfer that fails and is refunded still costs it. The operator reprices through `addAllowedTronToken`.
- **The Tron start height.** `initialise()` does not check `tronHeight`, and no circuit lowers `tronLastSeen`. In a vault seeded above the chain's height, every attestation is stale until the chain passes that height: each withdrawal is refunded although its transfer may have paid out on Tron, and no Tron deposit mints.
- **A copy of a start.** Whoever lands a copy of a start before the original makes the original fail, and can do so again for each retry. Each copy burns a coin of the copier's own, worth the amount plus the fee. Once sent and broadcast it pays the amount to the destination the original named, and when it is sent but never broadcast it is refunded without the fee. The attack therefore delays a withdrawal at the cost of the fee for each copy, and only of Midnight transaction fees where the withdraw fee is zero.
- **A withdrawal settles only through an attestation.** One that nobody sends is never attested, though anyone can send it. One whose transaction does not land stays open until Tron has passed its expiration, however far ahead the withdrawer set it.
- **A repeated withdrawal.** A client that repeats a completed withdrawal's fields exactly, the `timestamp` included, gets a request that can settle only as unviable. The MPC's design promises no answer to a request made again after its transaction ran, and until one comes the coin stays burned. A fresh `timestamp` for every withdrawal avoids it.
- **`tronUsdtAddress`.** In a vault initialised with any other address, a USDT deposit is taken without a mint, so no USDT vault coin exists to withdraw.
