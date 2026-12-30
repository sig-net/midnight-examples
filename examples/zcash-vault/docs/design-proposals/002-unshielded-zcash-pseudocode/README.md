# Zcash vault deposit: pseudocode

This document writes out the deposit of
[001: Unshielded Zcash](../001-unshielded-zcash/README.md) as simplified Compact, one circuit
per step of its "Expanded flow".

**What it is modelled on.** The buffers, `flushQueue`, `queueAttestation` and the settle
checks follow the Tron vault at its release `tron-vault-v0.1.1`, which serialises shared
state through a flush. The Zcash changes of proposal 001 are added on top.

**What it is not.** This is pseudocode and has not been compiled. It leaves out
`requireInitialised()`, most `disclose(...)` calls and the exact SDK signatures. The names
`ZcashTransparentTxParams`, `ZcashTxOut`, `TxParamType.zcashTransparent`,
`calculateZcashRequestIdV1` and `zcashCaip2Id` stand for SDK functions and types that do
not exist yet. `hash`, `sum`, `max`, `notificationFor` and `recipientOrCaller` stand for
helpers.

## The steps

| Step | Circuit | Who calls it |
|---|---|---|
| 1 | [`startZcashDeposit`](#step-1-startzcashdeposit) | the user |
| 2 | [`flushQueue`](#steps-2-and-7-flushqueue), request slot | anyone |
| 3 | [`sendZcashDeposit`](#step-3-sendzcashdeposit) | anyone |
| 4, 5 | sign, broadcast and attest | the MPC and the relayer, off chain |
| 6 | [`queueAttestation`](#step-6-queueattestation) | the relayer |
| 7 | [`flushQueue`](#steps-2-and-7-flushqueue), attestation slot | the relayer |
| 8 | [`completeZcashDeposit`](#step-8-completezcashdeposit) | the user |

A request moves through the four buffers like this:

```
startZcashDeposit    -> inputRequestBuffer
flushQueue           -> outputRequestBuffer      (sent = false)
sendZcashDeposit     -> outputRequestBuffer      (sent = true)
queueAttestation     -> inputAttestationBuffer
flushQueue           -> outputAttestationBuffer  (+ the vault's new UTXO)
completeZcashDeposit -> every entry removed, coins minted
```

## Ledger

```compact
// ---- Zcash values ------------------------------------------------------------------

// The name of one UTXO on Zcash: the transaction that created it and its position among
// that transaction's outputs.
struct ZcashOutpoint {
  txid: Bytes<32>;
  vout: Uint<32>;
}

// A UTXO with its value in zatoshis. A Zcash signature commits to the value of every
// input, so a request must name each input's value as well as its outpoint.
struct ZcashUtxo {
  outpoint: ZcashOutpoint;
  value: Uint<64>;
}

// ---- The request machinery, shared by every action ---------------------------------

// A request after the flush has moved it.
struct OutputRequestEntry {
  // ownershipCommitment(requestId, sk) of the requester, proven again at complete.
  commitment: Bytes<32>;
  // zcashLastSeen at the moment of the flush. An attestation from a block at or below
  // this height cannot describe this request's transaction, and is treated as stale.
  lastSeen: Uint<64>;
  // True once the MPC has been asked to sign. It makes the send run once.
  sent: Boolean;
}

// What the vault keeps of a verified MPC attestation.
struct AttestationRecord {
  // The Zcash height the MPC attested at.
  blockHeight: Uint<64>;
  // executed or unviable. A stale attestation is stored as unviable (see step 6).
  outputKind: OutputKind;
  // hash(txid), signed by the MPC. The txid itself arrives later, at the flush (step 7).
  outputHash: Bytes<32>;
}

// One unit of work for the flush.
enum FlushChannel { empty, request, attestation }

struct FlushSlot {
  channel: FlushChannel;
  requestId: RequestId;
  // Read only in an attestation slot: the txid of the transaction the MPC attested.
  txid: Bytes<32>;
}

// The highest Zcash height any flushed attestation carried. Every request shares this
// value, and only the flush reads or writes it.
export ledger zcashLastSeen: Uint<64>;

// Started requests waiting for the flush: request id -> ownership commitment.
export ledger inputRequestBuffer: Map<RequestId, Bytes<32>>;
// Flushed requests, from the flush until the complete.
export ledger outputRequestBuffer: Map<RequestId, OutputRequestEntry>;
// Verified attestations waiting for the flush.
export ledger inputAttestationBuffer: Map<RequestId, AttestationRecord>;
// Flushed attestations, from the flush until the complete.
export ledger outputAttestationBuffer: Map<RequestId, AttestationRecord>;

// ---- The deposit's own state -------------------------------------------------------

// The sign request the MPC reads, one per open deposit. It holds the whole sweep
// transaction: the inputs, the output and the expiry height.
export ledger bidirectionalZcashDepositMap: SignBidirectionalEventMapV1<ZcashTransparentTxParams, 34>;

// The amount of each open deposit, in zatoshis. The flush reads it to value the vault's
// new UTXO, and the complete reads it to mint.
export ledger zcashDepositSettleViews: Map<RequestId, Uint<64>>;

// ---- The vault's funds -------------------------------------------------------------

// Every UTXO the vault owns and has not reserved for a withdraw: outpoint -> value.
// Only the flush writes it.
export ledger zcashAvailableUtxos: Map<ZcashOutpoint, Uint<64>>;
```

## Commitments

```compact
// The deposit path P_c. The MPC derives the deposit address D_c from the vault's address
// and this path, so each counter value gives its own t-address:
//   - `cnt` makes two deposits of one user unlinkable: two counters give two unrelated
//     hashes, and so two unrelated addresses.
//   - `vault` makes the same secret key give unrelated paths in different vaults.
//   - `sk` makes the path computable by its owner alone.
pure circuit zcashUserCommitment(sk: Bytes<32>, vault: ContractAddress, cnt: Uint<64>): Bytes<32> {
  return hash([sk, pad(32, "zcash-vault:user:"), vault, cnt]);
}

// Pins a request to its requester. It uses a different tag from zcashUserCommitment, so
// the public commitment of a request cannot be linked to the public path of a deposit.
pure circuit ownershipCommitment(requestId: RequestId, sk: Bytes<32>): Bytes<32> {
  return hash([sk, requestId, pad(32, "vault:request:")]);
}
```

## Step 1. `startZcashDeposit`

Called by the user, after paying ZEC to `D_c` on Zcash.

```compact
export circuit startZcashDeposit(
  // The UTXOs sitting at D_c, each with its value. A slot is `none` when the deposit has
  // fewer than MAX_INPUTS inputs.
  utxos: Vector<MAX_INPUTS, Maybe<ZcashUtxo>>,
  // What the vault receives and what is minted, in zatoshis.
  amount: Uint<64>,
  // The last Zcash height at which the sweep may be mined.
  expiryHeight: Uint<32>,
  // The wallet's deposit counter. It stays private: only the hash it feeds is disclosed.
  cnt: Uint<64>,
): RequestId {
  assert(amount > 0, "Amount must be positive");
  // Zcash reserves 0 for "never expires" and caps the field at 499 999 999. The vault
  // refuses 0 because a deposit with no expiry could never be judged unviable.
  assert(0 < expiryHeight && expiryHeight <= 499999999, "Bad expiry height");
  // A Zcash transaction states no fee: the miner takes the inputs minus the outputs.
  // The user sets the fee by choosing `amount` below the sum of the inputs. A fee that
  // is too low is the user's own risk: the sweep expires and the deposit ends unviable.
  assert(sum(utxos) > amount, "Inputs must cover the amount and a miner fee");

  // The secret key is a witness: it never appears in the transaction.
  const sk = callerSecretKey();
  // Computed in the circuit from sk, never taken as an input, so a caller can only
  // start a deposit from a path they own.
  const path = disclose(zcashUserCommitment(sk, kernel.self(), cnt));

  // The sweep: every named UTXO of D_c in, one output of `amount` to the vault.
  // The vault's output is at position 0, which step 7 relies on.
  const txParams = ZcashTransparentTxParams {
    inputs: disclose(utxos),
    outputs: [ZcashTxOut { value: disclose(amount), pkh: vaultZcashPkh }],
    expiryHeight: disclose(expiryHeight),
  };

  // The event tells the MPC what to sign and with which key: the key derived from this
  // vault's address and `path`, which is the key of D_c.
  const signEvent = constructSignBidirectionalEventV1(
    mpcKeyVersion, kernel.self(), path, MPCSignatureAlgorithm.ecdsa,
    TxParamType.zcashTransparent, txParams, zcashCaip2Id(), ...
  );

  // The request id is a hash of the event alone. Zcash has no account nonce, so the id
  // is known here, at start, and keys the deposit for its whole life.
  const requestId = calculateZcashRequestIdV1(signEvent);

  // Uniqueness: an identical deposit (same inputs, amount, expiry and path) has the same
  // id and is refused while the first is open. A retry after an unviable verdict uses a
  // new expiry height, and so a new id.
  assert(!bidirectionalZcashDepositMap.member(requestId), "Identical request in flight");

  bidirectionalZcashDepositMap.insert(requestId, signEvent);
  zcashDepositSettleViews.insert(requestId, disclose(amount));
  // Queued for the flush under the caller's ownership commitment. The same sk feeds the
  // path and the commitment, inside one proof.
  inputRequestBuffer.insert(requestId, disclose(ownershipCommitment(requestId, sk)));
  return requestId;
}
```

## Steps 2 and 7. `flushQueue`

Called by anyone. The flush is the only circuit that reads or writes `zcashLastSeen` and
the only one that writes `zcashAvailableUtxos`. Every other circuit touches entries keyed
by its own request, so user transactions never contend with each other.

```compact
// Runs up to ten slots in order. A request slot therefore sees the heights raised by the
// attestation slots before it in the same call.
export circuit flushQueue(slots: Vector<10, FlushSlot>): [] {
  for (const slot of slots) {
    const s = disclose(slot);
    if (s.channel == FlushChannel.request) {
      flushRequest(s.requestId);
    } else if (s.channel == FlushChannel.attestation) {
      flushAttestation(s.requestId, s.txid);
    }
    // An empty slot does nothing: it pads a call with fewer than ten units of work.
  }
}

// Step 2: moves a started request to the output buffer and stamps it.
circuit flushRequest(requestId: RequestId): [] {
  // One-time: the entry is consumed here, so a request is flushed once. A slot naming a
  // request that is not queued fails the whole flush.
  assert(inputRequestBuffer.member(requestId), "Request not queued");
  const commitment = inputRequestBuffer.lookup(requestId);
  inputRequestBuffer.remove(requestId);

  // Freshness: the stamp is the highest Zcash height the vault has seen so far. The MPC
  // signs only after the send, which follows this flush, so the request's own
  // transaction can only be mined above the stamp.
  outputRequestBuffer.insert(requestId, OutputRequestEntry {
    commitment: commitment,
    lastSeen: zcashLastSeen,
    sent: false,
  });
}

// Step 7: moves a verified attestation to the output buffer, raises the height and, for
// an executed deposit, records the UTXO the vault received.
circuit flushAttestation(requestId: RequestId, txid: Bytes<32>): [] {
  // One-time: consumed here, so an attestation is flushed once.
  assert(inputAttestationBuffer.member(requestId), "Attestation not queued");
  const record = inputAttestationBuffer.lookup(requestId);
  inputAttestationBuffer.remove(requestId);

  // Freshness: every request flushed after this point is stamped at least this high, so
  // this attestation is stale against all of them.
  zcashLastSeen = max(zcashLastSeen, record.blockHeight);
  outputAttestationBuffer.insert(requestId, record);

  if (record.outputKind == OutputKind.executed) {
    // The ledger holds only hash(txid), which the MPC signed. The caller supplies the
    // txid and this check binds it to the signature: a wrong txid fails the flush.
    assert(hash(txid) == record.outputHash, "Wrong txid");

    if (bidirectionalZcashDepositMap.member(requestId)) {
      // The sweep put `amount` at output 0 (see step 1), so the vault now owns the
      // UTXO (txid, 0). It is recorded here and not at complete, because only the user
      // can complete and a user who never does would leave the UTXO unknown to the
      // vault. The settle view is still present: only the complete removes it, and the
      // complete needs this flush first.
      zcashAvailableUtxos.insert(
        ZcashOutpoint { txid: txid, vout: 0 },
        zcashDepositSettleViews.lookup(requestId)
      );
    }
    // The withdraw's branch belongs here: it drops the reservation and records the
    // change output.
  }
  // An unviable deposit swept nothing, so the vault's UTXOs are unchanged.
}
```

## Step 3. `sendZcashDeposit`

Called by anyone. The start fixed every byte of the sweep, so the send chooses nothing.

```compact
export circuit sendZcashDeposit(requestId: RequestId): [] {
  const id = disclose(requestId);
  // Each action has its own send circuit: this one serves deposits only.
  assert(bidirectionalZcashDepositMap.member(id), "Wrong action");

  // The request must be flushed first, so that it carries its lastSeen stamp before the
  // MPC can sign anything.
  assert(outputRequestBuffer.member(id), "Request not flushed");
  const out = outputRequestBuffer.lookup(id);
  // One-time: the MPC is asked once per request.
  assert(!out.sent, "Request already sent");
  outputRequestBuffer.insert(id, OutputRequestEntry { ...out, sent: true });

  // Notifies the MPC, which reads the event from bidirectionalZcashDepositMap, recomputes
  // the request id, derives the key of D_c and signs each input of the sweep.
  signetSigner.signBidirectional(id, notificationFor(bidirectionalZcashDepositMap));
}
```

## Steps 4 and 5. Sign, broadcast, attest

Off chain, no circuit:

- The MPC signs the sweep and the relayer broadcasts it.
- After `k` confirmations the MPC signs an attestation
  `(requestId, blockHeight, outputKind, outputHash = hash(txid))`.
- `executed`: the sweep was mined at a height at or below `expiryHeight`.
- `unviable`: height `expiryHeight + k` was reached and the sweep was not mined.

## Step 6. `queueAttestation`

Called by the relayer, though anyone holding the attestation may call it.

```compact
export circuit queueAttestation(event: RespondBidirectionalEventV1): [] {
  const att = disclose(event);
  // The signature covers the request id, the height, the verdict and the output hash,
  // so none of them can be forged. A forged height would matter most: it would raise
  // zcashLastSeen and turn every later attestation stale.
  assert(
    verifyRespondBidirectionalAttestationV1(att, mpcResponseKey),
    "Invalid attestation signature"
  );

  const id = att.requestId;
  // Only a request that was sent to the MPC can be attested.
  assert(outputRequestBuffer.member(id), "Request not sent");
  const out = outputRequestBuffer.lookup(id);
  assert(out.sent, "Request not sent");
  // One-time: a request takes one attestation. Attestations are public and stay validly
  // signed forever, so a second copy must be refused at every stage.
  assert(!inputAttestationBuffer.member(id), "Attestation already queued");
  assert(!outputAttestationBuffer.member(id), "Attestation already flushed");

  inputAttestationBuffer.insert(id, AttestationRecord {
    blockHeight: att.blockHeight,
    // Freshness: an attestation at or below the request's stamp describes an earlier,
    // identical request that has already settled. It is recorded as unviable whatever
    // the MPC signed, so the request still closes and mints nothing.
    outputKind: att.blockHeight > out.lastSeen ? att.outputKind : OutputKind.unviable,
    outputHash: att.outputHash,
  });
}
```

## Step 8. `completeZcashDeposit`

Called by the user who started the deposit.

```compact
export circuit completeZcashDeposit(
  requestId: RequestId,
  // The nonce of the minted coin, chosen by the caller.
  mintNonce: Bytes<32>,
  // Who receives the coins. The caller, when none is given.
  recipient: Maybe<Either<ZswapCoinPublicKey, ContractAddress>>,
): [] {
  const id = disclose(requestId);
  assert(bidirectionalZcashDepositMap.member(id), "Wrong action");

  // One-time: the request and its flushed attestation must both be present, and both
  // are removed below, so a deposit settles once.
  assert(outputRequestBuffer.member(id), "Request not sent");
  assert(outputAttestationBuffer.member(id), "Attestation not flushed");
  const out = outputRequestBuffer.lookup(id);
  const record = outputAttestationBuffer.lookup(id);

  // Only the holder of the secret key that started the deposit can complete it.
  assert(out.commitment == ownershipCommitment(id, callerSecretKey()), "Not the requester");

  const amount = zcashDepositSettleViews.lookup(id);

  // Clean up: every entry of the request is removed, whatever the verdict.
  outputRequestBuffer.remove(id);
  outputAttestationBuffer.remove(id);
  zcashDepositSettleViews.remove(id);
  bidirectionalZcashDepositMap.remove(id);

  if (record.outputKind == OutputKind.executed) {
    // The flush has already checked the txid and recorded the vault's UTXO, so the
    // verdict alone decides the mint.
    mintShieldedToken(
      zcashCoinColour, amount, disclose(mintNonce), recipientOrCaller(recipient)
    );
  }
  // Unviable: the sweep was never mined, so the ZEC is still at D_c and nothing is
  // minted. The user starts a new deposit with a new expiry height.
}
```

## What the code makes visible

- **The flush needs the settle view.** `flushAttestation` reads the deposit's amount from
  `zcashDepositSettleViews` to value the new UTXO. That is safe because only the complete
  removes the view, and the complete needs the flushed attestation.
- **The complete takes no output.** In the Tron vault the complete is passed the
  serialised output and checks it against the record. Here the flush has checked the
  `txid`, so the complete reads only the verdict.
- **The vault trusts the shape of the sweep.** The entry `(txid, 0) -> amount` comes from
  the request, not from Zcash. It holds because the MPC signs exactly the transaction the
  event describes.
- **The flush is the one point of contention.** Two flushes built on the same ledger state
  both read `zcashLastSeen`, so one of them must be built again.
