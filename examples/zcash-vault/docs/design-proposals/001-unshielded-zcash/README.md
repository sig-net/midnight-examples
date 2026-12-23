# Zcash vault on Midnight: what changes from Ethereum/TRON

This document presents: 
 - changes needed for Zcash vault compared with Ethereum/TRON vault
 - flow of zcash deposit and withdraw at glance
 - open questions for zcash design

The full design, with every circuit written out step by step, will in a companion document
[(coming soon)].




## The main changes at a glance

| # | Change | Ethereum vault | Zcash vault | Notes |
|---|---|---|---|---|
| 1 | Deposit path | one path per user: `userCommitment(sk)` | one path **per deposit** (using a counter) `zcashUserCommitment(sk, cnt)` | Make deposits from the same user unlinkable |
| 2 | Vault funds | Account  | a set of UTXOs, tracked in new maps `zcashAvailableUtxos` and `zcashReservedUtxos` | **We need to deal with contention on what UTXOs to choose upon withdraw**  |
| 3a | Nonce and map indexes | the flush assigns the next vault nonce; indexes `inIndex`, then `outIndex` | no nonce;  deposit is indexed by its `requestId` | |
| 3b | Unviable Outcome | the nonce decides | an expiry height decides | height is used to determine what is unviable|
| 3c | Gas |  paid in ETH | a miner fee, paid in ZEC |  zcash fee also depend on the #inputs in the transaction |
| 3d | TransactionID (txid)| not relevant | crucial for payments | UTXO = (`txid, vout`). **txid will be trusted by the vault. They are computed  ***outside*** the circuits**.  |
| 3e | Attested output | the `bool` returned by `transfer` | the `txid` (32 bytes) | To be confirmed |
| 3g | Withdraw destination | any address | a fresh t-address from the user's wallet | A fresh t-address is required for unlinkability. Can/should we enforce a fresh t-address?|



---


## Change 1. The deposit path: one account per deposit 

### What changes

```
Ethereum: path = userCommitment(sk)                      = H(sk, "vault:user:")
Zcash:    path = P_c = zcashUserCommitment(sk, cnt) = H(sk, "zcash-vault:user:", vault, cnt)
          D_c  = derive(vault, P_c)
```

Each counter value `cnt` gives a new path `P_c` and a new Zcash t-address `D_c`. The wallet uses a new counter for each
deposit. So each deposit has its own deposit account. The vault's address is in the path, as in the Tron vault, so
the same `sk` gives unrelated accounts in different vaults.
The secret key with the counter gives the path. The secret key with the request id gives the owner tag (this is the same as Tron).

### Why

- **Privacy.**  By using a counter, two deposits made by the same
  user  result into  two unrelated hashes output and hence  two unrelated t-addresses derived on Zcash. 

### How
- The wallet keeps the counter in its private state. It increments it after each new deposit. 
- It reuses a counter only to retry a  deposit that failed.
- If the wallet loses the counter, it rebuilds it from `sk`. 
- `startZcashDeposit` takes `cnt` as a private input, computes the path `P_c` that is used to derive the zcash address.

---

## Change 2. UTXOs instead of an account

Zcash operates on **UTXOs** (unspent transaction outputs). A UTXO is named by its **outpoint**: the `txid` of the transaction that created it, and its position `vout` among the outputs. A transaction must name each UTXO it spends, with its value. 

We must track the UTXO that are in the vault and available to be spent.
We will use  the map `zcashAvailableUtxos` to track the UTXOs the vault currently owns. When a user wants to withdraw, it will select UTXOs from this map. 
We introduce a second map:  `zcashReservedUtxos`  that  tracks the UTXO that have been "reserved"  by a withdraw request (that have not been completed yet).

An available UTXO is in `zcashAvailableUtxos`. A reserved UTXO is in `zcashReservedUtxos`. A UTXO is never in both.


| Name | Content |  |
|---|---|---|
| `zcashAvailableUtxos` | `(txid, vout) ↦ value`: the vault's **available** UTXOs | The UTXOs that the vault has received and not spent yet. |
| `zcashReservedUtxos` | `requestId ↦ (UTXOs, Σ)`: the UTXOs **reserved** for one withdraw | These UTXOs cannot be used as they are pending in withdraw requests. |


### Who updates the UTXO's maps and when.
The maps should be updated when an action (deposit or withdraw) is attested.  This will be done at the 
 **flush of the attestation**.
The relayer passes the `txid` in the attestation's flush slot. 
The flush hashes it and checks that it equals the `outputHash` that the MPC signed. If not, the flush fails.


- *Why not adding at complete?* Only the user can call complete. A user whose withdraw executed gains nothing by completing. If  she never completes, the change UTXO would stay unknown to the vault, and its ZEC would be stuck. Furthermore, the `zcashReservedUTXO` would not be updated.


### Who picks the UTXOs for withdrawals

A withdrawal request must indicate the  UTXOs that should be spent in order to fulfill the request.
These UTXOs are selected from the set of  `zcashAvailableUtxos` and are moved to the set of 
`zcashReservedUtxos`.

There are two possible approaches for doing this:
- 1.  (chosen) The relayer picks the UTXOs at  **flush**   using a public  function `UTXOSelection` that we must define. The flush checks that each chosen UTXO is available  and they cover the amount.  Since the flush handles one request at a time,   two withdraws never take the same UTXO.
If we follow this approach the `requestID` will be known only after flush (similarly to Ethereum).
- 2. (alternative - discarded) The user picks the UTXOs upon `startWidraw`. This approach enables a DoS attack since an adversary could copy the same UTXOs chosen by the honest user, making their request fail. 


To avoid DoS, we choose approach 1.

### What flows changes due to UTXOs vs account

| Step | Ethereum | Zcash |
|---|---|---|
| Deposit start | the deposit account has a balance | the request names each UTXO of `D_c`, with its value |
| Deposit fee | gas, paid by the deposit account | miner fee = UTXO values − `amount` |
| Withdraw start | keyed by `inIndex` | keyed by `inIndex`: since  the UTXOs are not known yet, so the `requestId` can't be used. |
| Withdraw flush | assigns the next vault nonce | reserves vault UTXOs; builds the request; computes the `requestId` |
| Withdraw miner fee | gas, paid by the vault in ETH | `zcashMinerFee`, taken from the user's payout (**)|
| Attestation flush | moves the attestation | also updates the vault's UTXO records |


** The miner fee comes out of the payout because it is paid in ZEC. If the vault paid it, the vault's ZEC would fall
below the vault ZEC coins that users hold.

---

## Change 3. Smaller changes


- **3a. No nonce.**  `requestId` can be computed in
    `startZcashDeposit` (as in Tron).  For a  withdraw request however,  `requestId` can be computed only after the UTXOs to be spent are known.

- **3b. Expiry height and outcomes.** Every request must end with exactly one verdict from the MPC. 
  **expiry height**  enables  a verdict: a transaction is valid only in a block at or below it. The user chooses `expiryHeight` at start, for a deposit or a withdraw. It is part of the `requestId`. 

  | Verdict | MPC rule | Deposit | Withdraw |
  |---|---|---|---|
  | `executed` | mined at height `h ≤ expiryHeight`, with `k` confirmations | UTXO `(txid, 0)` recorded; `amount` minted | change UTXO `(txid, 1)` recorded |
  | `unviable` | `expiryHeight + k` reached, and not mined | nothing minted; the user can retry with a new expiry height | reserved UTXOs available again; `amount` refunded |
  | `failed` | it would not happen | -- | -- |

  For comparison: Ethereum decides with the nonce (`unviable` = another transaction took
  it). Tron decides with an expiration time in milliseconds (`unviable` = the time passed). Zcash decides with the
  expiry height.


- **3c. No gas**:  **Deposit.** The miner fee is the UTXO values minus `amount`. A fee that is too low only lets the transaction expire.  **Withdraw.** The miner fee is `zcashMinerFee`, taken from the payout. 


- **3e. The attested output is the `txid`**: The attested output is the `txid` (32 bytes), not a `bool`.

 - **3g. Fresh destination addresses** The user's wallet gives a new t-address for each withdraw.

---

## 4. Visual Flow

#### Deposit Part 1
![Zcash deposit, part 1: steps 1–6](figures/zcash-deposit-timeline-v5-part1.png)
#### Deposit Part 2
![Zcash deposit, part 2: steps 7–10](figures/zcash-deposit-timeline-v5-part2.png)

#### Withdraw Part 1
![Zcash withdraw, part 1: steps 1–6](figures/zcash-withdraw-timeline-v5-part1.png)

#### Withdraw Part 2
![Zcash withdraw, part 2: steps 7–10](figures/zcash-withdraw-timeline-v5-part2.png)

---
## 5. Expanded flow
**Legend.** `+ map[key] = value`: an entry is added. `− map[key]`: an entry is removed.
We highlight the checks that we do for soundness:  🟡 **Uniqueness** no duplicate request, index or UTXOs used the same time · 🔴 **One-time** each step consumes its entry, so it runs once per
request  🔵 **Freshness** an old attestation cannot settle a newer identical request.
Uniqueness is checked when an entry is written. One-time is checked when an entry is used.


#### Deposit

0. **Prepare** (user's wallet, off-chain)
   - Read counter `cnt`. `userCom = P_c = H(sk, vault, cnt, "zcash-vault:user:")`. `D_c = derive(vault, P_c)`.
   - Pay ZEC to `D_c`. Note its UTXOs `(txid, vout, value)`. Choose `amount` and `expiryHeight`.

1. **`startZcashDeposit`** (user)
   - In: `amount`, the UTXOs of `D_c`, `expiryHeight` (public) · `cnt` (private) · `sk` (witness).
   - Computes `userCom` from `sk` (never an input), the `requestId`, and
     `ownershipCom = H(sk, "vault:request:",  requestId)` with the same `sk` . Prove that the same `sk` was used.
   - Checks: 
     🟡 **Uniqueness** `requestId ∉ bidirectionalZcashDepositMap`.
   - `+ bidirectionalZcashDepositMap[requestId] = request`
   - `+ zcashDepositSettleViews[requestId] = amount`
   - `+ inputRequestBuffer[requestId] = ownershipCom`

2. **`flushQueue`** (anyone)
   - In: `requestId`.
   - Checks: 🔴 **One-time** `requestId ∈ inputRequestBuffer`.
   - `− inputRequestBuffer[requestId]`
   - `+ outputRequestBuffer[requestId] = (ownershipCom, lastSeen = zcashLastSeen, sent = false)` 🔵 **Freshness** (stores the height)

3. **`sendZcashDeposit`** (anyone)
   - In: `requestId`.
   - Checks: `requestId ∈ bidirectionalZcashDepositMap`; 🔴 **One-time** flushed and `sent = false`.
   - `outputRequestBuffer[requestId].sent = true`. The event asks the MPC to sign.

4. **Sign and broadcast** (MPC, relayer; off-chain)
   - The MPC recomputes the `requestId` from the request, derives the key of `P_c` and signs each input.
   - The relayer broadcasts the sweep. Its `txid` is now known.

5. **Attest** (MPC, after `k` blocks)
   - Signs `(requestId, h, outcome, outputHash = hash(txid))`.
   - `executed`: mined at `h ≤ expiryHeight`. `unviable`: `expiryHeight + k` reached, not mined.

6. **`queueAttestation`** (relayer)
   - In: the attestation.
   - Checks: signed with `mpcResponseKey`; 🔴   - Checks: signed with `mpcResponseKey`; 🔴 **One-time** `outputRequestBuffer[requestId].sent = true`,
     `requestId ∉ inputAttestationBuffer` and `requestId ∉ outputAttestationBuffer`; 🔵 **Freshness** if `h ≤ outputRequestBuffer[requestId].lastSeen`, the outcome is recorded as
     `unviable`.


7. **`flushQueue`**, attestation slot (relayer)
   - In: `requestId`, `txid`.
   - Checks: 🔴 **One-time** `requestId ∈ inputAttestationBuffer`; if `executed`, `hash(txid) = outputHash`.
   - `− inputAttestationBuffer[requestId]`
   - `+ outputAttestationBuffer[requestId] = record`
   - `zcashLastSeen = max(zcashLastSeen, h)` 🔵 **Freshness** (raises the height)
   - If `executed`: `+ zcashAvailableUtxos[(txid, 0)] = amount`

8. **`completeZcashDeposit`** (user)
   - In: `requestId` (public) · `mintNonce`, `recipient` (private) · `sk` (witness).
   - Checks: `ownershipCom = H(sk, "vault:request:",requestId)`; 🔴 **One-time** the request is in
     `outputRequestBuffer` and its attestation in `outputAttestationBuffer`.
   - `− outputRequestBuffer[requestId]`, `− outputAttestationBuffer[requestId]`
   - `− zcashDepositSettleViews[requestId]`, `− bidirectionalZcashDepositMap[requestId]`
   - If `executed`: mint `amount` vault ZEC coins to `recipient`. Otherwise: nothing.

#### Withdraw

0. **Prepare** (user's wallet, off-chain)
   - Take a fresh t-address `t_j`; its key hash is `destPkh`. Pick `inIndex`: 32 random bytes.

1. **`startZcashWithdraw`** (user)
   - In: `inIndex`, `destPkh`, `amount`, `expiryHeight`, a vault ZEC coin worth `amount + vaultFee` (public) · `sk` (witness).
   - Computes `ownershipCom = H(sk, inIndex, "vault:request:")`.
   - Checks: `destPkh ≠ 0`; `amount > zcashMinerFee`; `0 < expiryHeight ≤ 499 999 999`; the coin is vault ZEC, worth
     `amount + vaultFee`; 🟡 **Uniqueness** `inIndex ∉ inputWithdrawBuffer` 
   - Burns the coin. Mints `vaultFee` to the operator.
   - `+ zcashWithdrawArgsMap[inIndex] = (destPkh, amount, expiryHeight, minerFee, vaultFee)` (as designed here, `minerFee` comes out of `amount`)
   - `+ inputWithdrawBuffer[inIndex] = ownershipCom`

2. **`flushQueue`**,  (anyone)

   -(offchain  run `UTXOSelection` to picks UTXOs that satisfy this request).
   -  In: `inIndex`, UTXOs
   - Checks: 🔴 **One-time** `inIndex ∈ inputWithdrawBuffer`; 🟡 **Uniqueness** each UTXO `∈ zcashAvailableUtxos`; `Σ ≥ amount`; 🟡 **Uniqueness** `requestId ∉ bidirectionalZcashWithdrawMap`.
   - Builds the payout (`amount − minerFee` → `destPkh`; `Σ − amount` → vault) and computes the `requestId`.
   - `− inputWithdrawBuffer[inIndex]`, `− zcashWithdrawArgsMap[inIndex]`
   - `− zcashAvailableUtxos[u]` for each chosen UTXO `u`
   - `+ zcashReservedUtxos[requestId] = (UTXOs, Σ)`
   - `+ bidirectionalZcashWithdrawMap[requestId] = request`
   - `+ zcashWithdrawSettleViews[requestId] = (amount, inIndex)`
   - `+ outputRequestBuffer[requestId] = (ownershipCom, lastSeen = zcashLastSeen, sent = false)` 🔵 **Freshness** (stores the height)

3. **`sendZcashWithdraw`** (anyone)
   - As for the deposit, with `bidirectionalZcashWithdrawMap`.

4. **Sign and broadcast** (MPC, relayer; off-chain)
   - The MPC signs each input with the vault key, `derive(vault, "vault")`. The relayer broadcasts the payout.

5. **Attest** (MPC): as for the deposit.

6. **`queueAttestation`** (relayer): as for the deposit.

7. **`flushQueue`**, attestation slot (relayer)
   - In, checks, buffers and `zcashLastSeen`: as for the deposit.
   - `− zcashReservedUtxos[requestId]` (always)
   - If `executed`: the reserved UTXOs are spent, so they are removed from all sets.
     If `Σ > amount`: `+ zcashAvailableUtxos[(txid, 1)] = Σ − amount`.
   - If `unviable`: nothing was spent. `+ zcashAvailableUtxos[u] = value` for each reserved UTXO `u`.

8. **`completeZcashWithdraw`** (user)
   - In: `requestId` (public) · `mintNonce` (private) · `sk` (witness).
   - Reads `inIndex` from `zcashWithdrawSettleViews[requestId]`.
   - Checks: `ownershipCom = H(sk, inIndex, "vault:request:")`; 🔴 **One-time** as for the deposit.
   - `− outputRequestBuffer[requestId]`, `− outputAttestationBuffer[requestId]`
   - `− zcashWithdrawSettleViews[requestId]`, `− bidirectionalZcashWithdrawMap[requestId]`
   - If `unviable`: re-mint `amount` to the user (the `vaultFee` is kept). If `executed`: nothing.

---

###  Choices made in the above flow

- **The contract does not check that the withdraw address is fresh.** The wallet and the client enforce it.


- **The vault's UTXOs are recorded at the flush.** The flush has some additional steps:
  - **When it flushes a withdraw request,** the flush checks the UTXOs that are chosen for the withdraw. Each one must be
    available, and together they must cover the amount. The flush then reserves them and builds the transaction.
  - **When it flushes an attestation,** the flush updates the vault's UTXOs:
    - After a deposit, it adds the new UTXO that the vault received.
    - After a withdraw, it removes the spent UTXOs and adds the change.
    - If the withdraw expired, it makes the reserved UTXOs available again.
  - **To add a new UTXO,** the flush needs its `txid`. The ledger stores only the txid's hash (`outputHash`, signed
  by the MPC), so the caller of the flush passes the `txid` as an input in the attestation slot.  The flush circuit hashes the input and checks that it equals `outputHash`. A wrong `txid` makes the flush fail.


- **Every transaction has an expiry height.** Every request then closes, reserved UTXOs can be returned, and a
  deposit can be retried. A request can expire if relayers are slow. 
- **Payout at output 0, change at output 1.** The detailed design and the figures use this order. *Alternative:*
  change at 0, so every vault UTXO sits at position 0.
- **A stale attestation becomes `unviable`,** as in Tron, so the request always closes. Ethereum rejects it. On `unviable`, the reserved UTXOs become available again.
- **The withdraw's miner fee comes from the payout.** The vault's ZEC then stays equal to the vault ZEC coins in
  circulation.

---



## 6. Open Questions

- **Q1. The `UTXOSelection` strategy.** To be designed. It must cover the amount,  limit fragmentation, and minimize the fees. It should be a public function performed by anyone at flush (this benefits unlinkability).  

- **Q2. How to choose  expiration?** What default margin should wallets use (for example 40 to 120 blocks)? Should the vault enforce a maximum? 

- **Q4. How to set mining fees?** A Zcash transaction does not state its fee. The fee is what is left over: the sum of the inputs minus the sum of the outputs. It goes to the miner.

  **The minimum.** Nodes relay a transaction only if its fee is at least
  `5 000 × max(2, number of inputs, number of outputs)` zats (ZIP-317). A larger transaction must pay more. A
  transaction below the minimum is never mined; in this design it expires and ends as `unviable`.


  **Deposit: user chooses the fee**  She chooses `amount`, and the fee is the value of her UTXOs minus `amount`.
  

  **Withdraw: who should choose the fee?** 
  If the `UTXOSelection` is computed by whoever calls the flush (not by the user), we need to identify a mechanism to define the fees. 

- **Q6. Finality: what confirmation depth `k`?** 
- **Q7. UTXO consolidation?** Should the vault merge its UTXOs into fewer, larger ones once it holds too many? This would keep its UTXO records small, and it would let large withdraws fit in `maxInputs` UTXOs?