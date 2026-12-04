# Withdraw To Tron

This design proposal exists because the vault takes deposits of TRC-20s, Tron's counterpart of ERC20 tokens, but has no way to send them back.

## The Missing Withdraw

A Tron deposit, which [proposal 002](../002-tron-deposit/README.md) describes, ends with `completeTronDeposit` minting a shielded Tron vault token, whose colour comes from `vaultTronTokenDomainSeparator`. Nothing burns that coin for a transfer on Tron: `startWithdraw` accepts only a coin of an ERC20's colour, from `vaultTokenDomainSeparator`, and the withdraw it starts sends an EVM transaction. Tron value that enters the vault therefore has no way out.

The Ethereum withdraw cannot simply be pointed at Tron, because it relies on the vault account's EVM nonce in three places. First, the flush gives every vault-signed request the next `vaultAccountNonce`, which makes each transaction unique. Second, a transaction that can never be mined is replaced through `startReplaceNonce`, which has the MPC sign a replacement at the same nonce. Third, an unviable verdict means that nonce was consumed by another transaction.

A Tron account has no nonce, as proposal 002 sets out for the deposit. Instead, a Tron transaction names a recent block as its reference, which Tron calls TaPoS (transaction as proof of stake), and carries a validity window. The reference is given as `refBlockBytes` and `refBlockHash`: two bytes of the block's number and eight bytes of its id. The window is a `timestamp` and an `expiration`, both in milliseconds. A transaction can land only after its reference block, while that block is among the chain's most recent 65,536, and before its expiration, which a node accepts at most 24 hours past the head block's time. Its id is the SHA-256 of its raw bytes, so the same fields always name the same transaction, which Tron takes only once.

## Proposed Design

The vault gains a Tron withdraw that runs the same six steps as the Ethereum withdraw (start, flush the request, send, queue the attestation, flush the attestation, complete) and changes only what Tron needs. `startTronWithdraw` burns a Tron vault coin worth the amount plus the token's withdraw fee, `sendTronWithdraw` asks the MPC to sign `transfer(destTronAddress, amount)` on the TRC-20 from the vault's own Tron account, and `completeTronWithdraw` keeps the burn when the transfer moved the tokens and re-mints the amount when it did not. The fee is taken and kept as [proposal 001](../001-take-fees-on-vault-operations/README.md) describes for the Ethereum withdraw.

Where the Ethereum withdraw relies on the nonce, the Tron withdraw does four things instead. First, the withdrawer picks the reference block and the window, and the vault sets the fee limit. Second, the vault keeps the request id of every Tron withdrawal in flight, from its start to its complete, and refuses a start that names one of them, so two requests for the same Tron transaction are never open together. Third, a transaction that never lands expires, and once its window has closed the MPC attests it unviable and the amount is refunded, provided the MPC can find its reference block (see Who Picks the Window). Fourth, an attestation from a Tron block the vault had already seen when it flushed the request settles the withdrawal as unviable, whatever the MPC signed, where an Ethereum request refuses such an attestation. The vault therefore needs no nonce and no replacement transaction.

The vault never compares a window with the Midnight block time, and no circuit cancels a withdrawal. A withdrawal can be flushed and sent at any time, and `completeTronWithdraw` is the only way it ends.

The request and its state, which account signs and pays, who picks the window, why the vault checks no time, what replaces the nonce, how a copy of a start is kept out, what a stale attestation settles and how a withdrawal settles are design questions for the sections that follow.

## The Withdraw Request

A Tron withdrawal is an action of its own, with its own request and its own maps beside the Ethereum withdraw's.

### State Update

`Action` currently ends at the Tron deposit:

```compact
export enum Action { deposit, withdraw, swap, supply, redeem, approve, replaceNonce, tronDeposit }
```

This becomes:

```compact
export enum Action { deposit, withdraw, swap, supply, redeem, approve, replaceNonce, tronDeposit, tronWithdraw }
```

The rest of the state follows the Ethereum withdraw's: `tronWithdrawArgsMap` holds each request's arguments from start to complete, and `bidirectionalTronWithdrawMap` holds each sent `SignBidirectionalEvent`. One field has no Ethereum counterpart: `openTronRequestIds`, the set of the request ids in flight (see One Request in Flight per Tron Transaction). The request names the TRC-20, the amount and `destTronAddress`: a Tron address is a `0x41` byte followed by 20 bytes, and `destTronAddress` is those 20 bytes, which is what the transfer's ABI address argument carries. The new ledger fields also move the compiled ledger path of every request map. Each send circuit names its map's path in the notification it sends the MPC, and the MPC reads the request at that path, so every send's notification path and every client's request path change with them.

## Which Account Signs and Pays

The vault's own Tron account signs every withdrawal. The MPC derives it from the path `"vault"`, the same path the vault's EVM account uses, so its Tron address is `tronAddress(vaultEvmAddress)`: the vault's EVM address behind a `0x41` prefix. The transfer moves no TRX, Tron's native coin, so its `callValue` is 0.

A Tron transaction pays for energy and bandwidth, Tron's counterparts of gas for contract execution and for transaction size, either from resources its account has staked TRX for or by burning TRX, and its fee limit caps the energy a contract call may use, staked or paid for by burning TRX. The vault's account pays, so the fee limit is the vault's own setting rather than the withdrawer's, just as the Ethereum withdraw takes the vault's gas settings. A Tron deposit is the other case: the depositor's own derived account signs it, and `startTronDeposit` takes the fee limit the depositor chose.

### The Fee Limit

The vault's fee limit sits beside its EVM gas settings, in sun (a millionth of a TRX). `initialise()` sets it to 100 TRX, and `setGasParams` gains an eighth parameter, `newTronFeeLimit`, which must be positive and fit the signed 64-bit field Tron's transaction encoding gives it (`tronInt64Max()`). The contract checks only that bound: Tron itself refuses a transaction whose fee limit exceeds its `getMaxFeeLimit` chain parameter, 15,000 TRX on mainnet. The limit is one ledger field, and a request keeps the limit it was started with (see Who Picks the Window):

```compact
// The fee limit, in sun, of the vault's Tron transactions: set by initialise() and
// setGasParams(), read at start.
export ledger vaultTronFeeLimit: Uint<64>;
```

### The Fee

The withdraw fee is the `withdraw` field of the TRC-20's entry in `allowedTronTokens`, which `addAllowedTronToken` already fills, and the start refuses an unlisted TRC-20 ("TRC-20 not allowed"). It is charged in the surrendered Tron vault token and, when it is positive, minted to the fee recipient by `takeFee`, which now takes the domain separator of the coin's colour (`coinDomainSeparator`) instead of an ERC20 address, so the same helper serves an ERC20 colour and a Tron colour. The fee charged is recorded as `fee` in `TronWithdrawArgs`, and no circuit refunds it.

## Who Picks the Window

The withdrawer names the reference block and the window at start, in a `TronTxWindow`:

```compact
// The withdrawer's TaPoS reference and validity window, in Tron's milliseconds.
export struct TronTxWindow {
  refBlockBytes: Bytes<2>;
  refBlockHash: Bytes<8>;
  timestamp: Uint<64>;
  expiration: Uint<64>;
}
```

The start copies them into the request's arguments together with the vault's fee limit at that moment, so a later `setGasParams` does not change a request in flight. The arguments hold them as a `TronTxFields`, the struct proposal 002 gives the deposit: the reference block, the window and a `feeLimit`:

```compact
export struct TronWithdrawArgs {
  request: TronWithdrawRequest;
  // The withdrawer's window and the vault's fee limit at start.
  tx: TronTxFields;
  fee: Uint<64>;
}
```

The start checks the window only for what Tron can encode. It runs `assertTronTriggerSmartContractTxParamsV1`, from the Signet module that ships in `@sig-net/midnight`, which asserts that every numeric field fits its signed 64-bit field and that the expiration follows the timestamp.

The reference block must be on the chain and recent. A transaction naming a block the chain does not hold is signed but can never land. To attest that a transaction never landed, the MPC takes the first block at or past the expiration and looks for the reference block at most 28,800 blocks below it, 24 hours of 3-second slots. While it cannot find the block there, it attests no expiry, and attests the request only if the transaction lands. A client therefore builds the window on Tron's solidified head, the latest block that can no longer be reverted (`getSolidifiedTronReferenceBlock` in `@sig-net/midnight`), and keeps the expiration well under 24 hours past it.

## No Time Checks, No Cancel

`startTronWithdraw` accepts any window Tron can encode, one that has already closed included, and `sendTronWithdraw` can be called at any block time. Neither reads the Midnight block time.

Proposal 002 expects the withdraw to check the expiration against the Midnight block time, since a withdraw burns the coin first, and to bring the helpers a deposit-expiry circuit would use. This proposal makes no such check and brings no such helper, for the reasons that follow.

A check there could not decide what matters. Whether a transaction can still land depends on the time of Tron's head block and on the reference block, and the vault sees neither: the only clock it could read is the Midnight block time, which nothing ties to Tron's, and it holds two bytes of the reference block's number and eight of its id without any way to look the block up. A check would also need a second way out. The start burns the coin, so a send refused for coming too late would leave a withdrawal with its coin burned and no MPC request to settle it, and the vault would need a circuit to cancel it.

The vault leaves the verdict to the MPC instead. A withdrawal sent after its window closed names a transaction that can never land. The MPC attests it unviable, provided it can find the reference block, and `completeTronWithdraw` refunds the amount and keeps the fee. Every withdrawal therefore has one exit, and no step has a deadline.

This rests on the MPC admitting every request it is sent, whatever its window, and judging the expiry afterwards. The MPC currently admits a Tron request only while its expiration is ahead of the time of the Midnight block that notified it and at most 24 hours past it. It answers any other request with neither a signature nor an attestation, so nothing would settle a withdrawal sent late. The MPC's design for Tron removes that bound. The Tron withdraw is enabled only against an MPC that has removed it (see Residual Risk).

## No Nonce, No Replacement

A Tron withdrawal's buffer entry carries `useNextVaultAccountNonce: false` and an `evmNonce` of 0, so the flush leaves `vaultAccountNonce` alone. The flush records `tronLastSeen` as the request's `lastSeen`, as it already does for a Tron deposit. `tronLastSeen` starts at the `tronHeight` given to `initialise()` and rises to the highest block height of any Tron attestation the flush has moved. It is the Tron height that counts, since Tron and EVM heights advance independently.

There is nothing to replace either. `startReplaceNonce` reads the nonce of the request it replaces, and that read refuses a Tron withdrawal:

```compact
circuit sentVaultNonce(requestId: RequestId, action: Action): Uint<64> {
  assert(action != Action.deposit && action != Action.tronDeposit, "Deposit has no vault nonce");
  assert(action != Action.tronWithdraw, "Tron request has no vault nonce");
  // ...read the nonce from the action's event map...
}
```

A transaction that never lands simply expires. Once Tron's solidified head reaches the expiration, the MPC walks the blocks from the reference block to the first one at or past the expiration, and when the transaction is in none of them it attests the request unviable at that boundary block. The walk reaches 28,800 blocks back, which is why the reference block must be recent. `completeTronWithdraw` then refunds the amount. If the walk finds the transaction after all, the MPC waits for its receipt instead.

The fee is kept on this verdict too. Proposal 001 keeps it on unviable, where unviable only follows the deployer replacing a nonce. On Tron, unviable is the ordinary end of a withdrawal whose transaction never lands while the MPC can find its reference block, and the withdrawer pays the fee for it all the same.

## One Request in Flight per Tron Transaction

A start is public: its arguments are disclosed into `tronWithdrawArgsMap`. On Ethereum a copy of someone's start does no harm, since the flush gives the copy the next `vaultAccountNonce`: it becomes an EVM transaction of its own, with its own request index and request id. On Tron the fields alone name the transaction. A copy of a start (the same token, amount, destination, reference block, window and fee limit) under a coin of the copier's own would name the same Tron transaction, which Tron takes only once, so only one of the two could ever be paid out. It would also share the original's request id and its request index, so whichever was flushed second would wait until the first had settled ("Identical request open").

The vault therefore lets one request per Tron transaction be in flight. Nothing is assigned to a Tron request after its start, so the arguments the start stores fix every field of its transaction, the fee limit included, and its request id is known there. `openTronRequestIds` holds the id of every vault-signed Tron request in flight:

```compact
// The request id of every vault-signed Tron request in flight: inserted at start, removed
// at complete. A Tron transaction has no nonce, so its fields alone fix it and its request
// id is known at start: a start naming an id in flight is refused, so a copy of a public
// start can neither hold the original at the flush nor share its request id.
export ledger openTronRequestIds: Set<RequestId>;
```

The start computes the id, refuses one the set already holds and inserts it, all before it takes the coin:

```compact
export circuit startTronWithdraw(
  inIndex: Uint<64>,
  withdrawRequest: TronWithdrawRequest,
  tronTx: TronTxWindow,
  coin: ShieldedCoinInfo
): [] {
  // ...the initialisation, destination, amount and index checks, then the fee and the arguments...
  const request = tronWithdrawEvent(args);
  assertTronTriggerSmartContractTxParamsV1<2>(request.txParams);
  const requestId = calculateTronTriggerSmartContractRequestIdV1<2, 34>(request);
  assert(!openTronRequestIds.member(requestId), "Identical request in flight");
  openTronRequestIds.insert(requestId);
  // ...the coin check and takeFee, then queue the request...
}
```

`sendTronWithdraw` builds the same event from the stored arguments, so the id it records is the one the start put in the set, and `completeTronWithdraw` removes the id on every verdict.

The check has a cost in circuit size. Computing the request id adds about 20,000 constraint rows to the start, which takes `startTronWithdraw` from about 32,500 rows to about 52,300: past `2^15`, into the next power-of-two circuit size.

A refused start fails before the coin is taken, so it burns no coin: the client changes a field of the transaction, in practice the `timestamp`, and starts again. Two starts that differ in any field name different transactions and never block each other. Whoever gets a copy in first holds the id until that copy completes, but the copy is a withdrawal like any other: it burns a coin of the copier's own and, once sent and broadcast, pays the amount to the destination the original named.

Once a request has completed, its id is free again and an identical start is accepted. Its transaction is one Tron has already taken or one whose window has closed, so the new request moves nothing, and the next section shows how it settles.

> **Note:** the alternative of a ledger set of every request id the vault has ever sent was dropped. It would refuse a repeat for good, but it is storage that only grows, by one entry per withdrawal for the life of the vault. The set of ids in flight shrinks at every complete, and a repeat that comes after it is settled by the rule in the next section.

## A Stale Attestation Settles as Unviable

An attestation carries the height of the Tron block it describes. It is stale when that height is at or below the `lastSeen` the flush recorded for the request. An Ethereum request refuses a stale attestation ("Stale attestation"). A Tron request accepts it and records it as unviable, whatever kind the MPC signed:

```compact
export circuit queueAttestation(respondBidirectionalEvent: RespondBidirectionalEventV1): [] {
  // ...verify the signature and find the open request...
  if (out.entry.chain != Chain.tron) {
    assert(attestation.blockHeight > out.lastSeen, "Stale attestation");
  }
  assert(!inputAttestationBuffer.member(requestId), "Attestation already queued");
  assert(!outputAttestationBuffer.member(requestId), "Attestation already flushed");
  inputAttestationBuffer.insert(requestId, AttestationRecord {
    chain: out.entry.chain,
    blockHeight: attestation.blockHeight,
    outputKind: attestation.blockHeight > out.lastSeen
      ? attestation.outputKind
      : OutputKind.unviable,
    serializedOutputLength: attestation.serializedOutputLength,
    outputHash: attestation.outputHash,
  });
}
```

`settleRequest`, which every complete circuit calls, applies the same rule to the record it returns.

While the heights the vault has seen are real, a request's own transaction cannot produce a stale attestation. The MPC signs the transaction only after the send, the send needs the flushed entry, and the flush is what records `lastSeen`, so the transaction can only land in a block above every height the vault had seen. A stale attestation then comes from one of two cases, and in both the request moved nothing:

- The window had already closed when the request was flushed. The MPC's design attests such a request unviable at the first block at or past its expiration, and the vault may already have seen that height before the flush.
- An identical request completed earlier. The MPC's answer then describes the transaction as that earlier request left it, at a height the vault has already seen.

Either way the withdrawal is refunded and the fee is kept, as on any unviable verdict. Refusing the attestation instead, as an Ethereum request does, would leave both cases open for good with the coin burned.

The rule covers every Tron request, so a Tron deposit of proposal 002 that gets a stale attestation closes with nothing minted, as it does on any unviable verdict.

The rule is safe only while the heights the vault has seen are real. `initialise()` does not check the `tronHeight` it is given, and while that height is above the chain's every attestation is stale, so a withdrawal that paid out on Tron is refunded as well (see Residual Risk).

## Settling the Withdraw

`completeTronWithdraw` settles every verdict and, like `completeWithdraw`, can be called only by the withdrawer. On an executed verdict it checks the output against the attestation, and a transfer that returned `true` moved the tokens, so the burn stands. A `false` return moved nothing and is refunded, with one exception: Tron USDT returns `false` on a successful transfer, so a `false` from the token at `tronUsdtAddress` keeps the burn. A failed or unviable transaction is refunded:

```compact
export circuit completeTronWithdraw(
  requestId: RequestId,
  serializedOutput: Bytes<1>,
  mintNonce: Bytes<32>,
): [] {
  // ...settle the request, remove its args, its event and its id in flight, and check an executed output against the attestation...
  const transferred = deserialize<VaultResponse, 1>(executed ? output : default<Bytes<1>>).success;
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
}
```

The refund re-mints `args.request.amount` and never the fee. A transfer that runs out of energy fails on Tron and is refunded, and the TRX it burned stays burned.

## How the Coins Flow

The withdrawal leaves the request buffers by one exit, an attestation settled by `completeTronWithdraw`. A sent withdrawal that is never attested does not leave them (see Residual Risk). The start and the send have no deadline, and every refund keeps the fee.

```text
withdrawer's wallet     contract                              MPC                       Tron
───────────────────     ────────                              ───                       ────

{ color, nonce0, amount + fee }
        │
        │  startTronWithdraw(inIndex, withdrawRequest, tronTx, coin):
        │  records the request id in openTronRequestIds, burns the coin, mints any
        │  fee to the fee recipient, and stores the window and vaultTronFeeLimit
        │  in tronWithdrawArgsMap
        ▼
                        inputRequestBuffer[inIndex]
                                │
                                │  flushQueue (anyone): lastSeen = tronLastSeen
                                ▼
                        outputRequestBuffer[requestIndex]
                                │
                                │  sendTronWithdraw (anyone, at any block time):
                                │  records the request in bidirectionalTronWithdrawMap
                                │  and notifies the MPC
                                └──────────────────────────▶  admits, signs
        ┌───────────────────────────────────────────────────  signature
        │  the client broadcasts the signed transaction
        └────────────────────────────────────────────────────────────────────────────▶  transfer(destTronAddress,
                                                                                          amount)
                                                              executed, failed  ◀─────  lands, reverts,
                                                              or unviable               or expires unseen
                                ┌───────────────────────────  attestation
                                │  queueAttestation, flushQueue (anyone):
                                │  a stale attestation is recorded as unviable
                                ▼
                        completeTronWithdraw (the withdrawer): removes the request id
true, or false from
tronUsdtAddress         the burn stands
anything else       ◀── { color, mintNonce, amount }
```

## How Clients and Operators Deal With It

A client picks a fresh random input index for every withdrawal, without which the vault guarantees no unlinkability, and builds the window on the solidified head: the example flow takes the current time as the `timestamp` and asks for an hour by default. If the vault refuses the start because the request is in flight, the example flow moves the `timestamp` one millisecond on and starts again, up to five times in all. After the start it reads back the window and fee limit the vault stored and computes from them the request id the send will record. The example round trip then polls the Sig Network Responder Contract, where the MPC posts its signature over the request the vault recorded, broadcasts the signed transaction to Tron itself, waits for the attestation and settles it, with a random `mintNonce` on the complete as for the Ethereum withdraw. A withdrawal that was signed but never broadcast settles the same way: the client waits for the unviable attestation and completes. So does one sent late, against an MPC that admits it (see Residual Risk).

The operator funds the vault's Tron account, `tronAddress(vaultEvmAddress)`, with TRX for the network to burn for energy and bandwidth, or stakes TRX so transfers burn none, and sets `vaultTronFeeLimit` above the worst energy price of one TRC-20 transfer. A TRC-20 is listed with `addAllowedTronToken`, which writes over an existing entry, so calling it again is how its fees are repriced. The operator lists USDT only in a vault initialised with its address: `initialise()` sets `tronUsdtAddress` once and no circuit changes it. The operator also gives `initialise()` a `tronHeight` that is not above the latest block of the Tron network the MPC watches. The deploy tooling reads that height from the Tron node it is pointed at.

## Residual Risk

The fee carries proposal 001's residual risk unchanged, with the prices of TRX and of energy in place of ETH's price and gas. The fee is a fixed amount of the TRC-20, while what the vault spends is energy and bandwidth, paid from staked resources or by burning TRX, with each transfer's energy capped by the fee limit its request stored at start, and a transfer that fails and is refunded still burns what it used. The operator's duty to reprice is the same, through `addAllowedTronToken`.

A withdrawal settles only through an attestation, and the vault has no other exit. A transaction naming a reference block the chain does not hold is signed but never lands and is never attested, so its coin stays burned. The coin of a transaction that never lands also stays burned when its reference block lies beyond the 28,800 blocks the MPC walks back from the first block at or past the expiration. An old reference block can cause that, and so can an expiration about 24 hours or more past the reference block, and the start accepts both. The vault cannot check the reference block. The example flow builds on the solidified head with a one-hour window, so only a client that builds its own fields meets either case, and it is its own coin that stays burned.

The design depends on the MPC admitting a request sent after its window closed (see No Time Checks, No Cancel). Against an MPC that still bounds the window at admission, such a request is dropped, its withdrawal is never settled and its coin stays burned, and nothing in the vault keeps anyone from sending late. The Tron withdraw is therefore not to be enabled before the MPC it runs against admits a request whatever its window.

The stale rule trusts the operator for the Tron start height. `initialise()` does not check `tronHeight`, and no circuit lowers `tronLastSeen`. In a vault seeded above the chain's height, every attestation is stale until the chain passes that height: each withdrawal is refunded although its transfer may have paid out on Tron, and no Tron deposit mints.

Whoever lands a copy of a start before the original makes the original fail, and can do so again for each retry. Each copy burns a coin of the copier's own, worth the amount plus the fee. Anyone can flush and send the copy and broadcast its signed transaction while its window is open, the requester of the original included, and it then pays the amount to the destination the original named. If it is sent but its transaction is never broadcast, the copy expires and is attested unviable, and the copier's complete refunds the amount. A copy nobody sends is never attested, and its coin stays burned. The original burns no coin, though a start refused on chain can still pay its Midnight transaction fee, and its client starts again with another `timestamp`. The attack therefore delays a withdrawal at the cost of the fee for each copy, and of the whole amount whenever the copy is broadcast.

A client that repeats a completed withdrawal's fields exactly, the `timestamp` included, gets a request that can settle only as unviable. Its amount is refunded and its fee is kept. A fresh `timestamp` for every withdrawal avoids it.

`initialise()` sets `tronUsdtAddress` once. In a vault initialised with any other address USDT cannot be used. `completeTronDeposit` expects `true` from it, so every USDT deposit is taken without a mint, and no USDT vault coin exists to withdraw. If one did exist, its withdrawal would return `false` and be refunded although the tokens left.

The fee is kept on an unviable verdict (see No Nonce, No Replacement), whatever kept the transaction off the chain, and on a stale attestation as well. Refunding it there would need the architecture proposal 001 mentions, where the fee is held back until the request settles.
