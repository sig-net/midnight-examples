# Contention handling

Many users drive the vault at once, and every Midnight transaction is proven
against the ledger state its prover saw. When a transaction reaches the chain,
each value it read must still hold. If another transaction changed one of those
values in between, the later transaction fails and has to be proven again
against the new state. Two transactions that touch only different keys of the
same map never conflict. Two transactions that both read one shared value, when
one of them writes it, always can.

The vault keeps two values that every request shares: the vault EVM account's
next nonce and the highest EVM block height any attestation has carried. Each
is the counter of a `NumberedSet`, and every circuit changes a counter without
reading it, so the ledger applies the change to whatever state the transaction
lands on. Every other value a user's circuit reads is either an entry keyed by
that caller's own request or configuration only the deployer changes (the gas
settings, the allowed tokens and their fees, the fee recipient). So user calls
never conflict with each other on what they read. A start that read a setting
the deployer changed before it landed fails and is built again.

Reading nothing shared does not make every pair of raced transactions land: a
transaction also declares its gas against the state it was built on.
[What two raced transactions do](#what-two-raced-transactions-do) states which
land, as measured.

## The two counters

A `NumberedSet<K>` holds keys, each numbered with the set's counter at the
moment it was inserted, and the counter itself. `insert`,
`insertWithoutAdvancing`, `raiseTo` and `remove` change the set without the
circuit reading the counter. `member` and `lookup` are read in the circuit, and
the proof commits to what they returned, so a circuit reads only its own
request's key, whose number never changes while the key is in the set.

| Ledger field  | Keys                                         | Each key's number                                    | The counter                                   |
| ------------- | -------------------------------------------- | ---------------------------------------------------- | --------------------------------------------- |
| `vaultNonces` | the `inIndex` of every open vault-signed request | the vault EVM account nonce the request signs at   | the account's next nonce                      |
| `lastSeen`    | the request id of every sent request          | the highest attested EVM height when it was sent    | the highest EVM height any attestation carried |

- **`vaultNonces`.** The start of a vault-signed action calls
  `vaultNonces.insert(inIndex)`, which numbers the request with the next nonce
  and advances the counter. Two starts that land in either order therefore
  take two different nonces. The counter starts at 0, as every deployment
  derives a fresh vault account from its own contract address, and nothing
  lowers it, so a nonce is handed out once for the life of the contract.
- **`lastSeen`.** A request is stamped when it is sent, with
  `lastSeen.insertWithoutAdvancing(requestId)`: it takes the counter's value
  and the counter stays. `recordAttestation` raises the counter with
  `lastSeen.raiseTo(blockHeight)`, which keeps the higher of the two whatever
  order attestations land in. `initialise` sets the starting height the same
  way.

Both live in the "Requests" section of
[the contract](../contract/src/erc20-vault.compact). Off chain,
`vaultNonces.read()` and `lastSeen.read()` give the counters, and `lookup`,
`member`, `size()` and iteration (as `[key, number]` pairs) the keys.

## The request maps

Beside the two sets, a request lives in maps keyed by its own `inIndex` or its
own request id, so writes for different requests never collide:

| Ledger field                    | Key           | Holds                                                                  | Written by                                                         | Removed by                |
| ------------------------------- | ------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------ | ------------------------- |
| `vaultNonces`                   | `inIndex`     | the request's nonce                                                    | the start of a vault-signed action                                 | its complete              |
| `startedRequests`               | `inIndex`     | a `StartedRequest`: the action and the ownership commitment            | the start of a vault-signed action                                 | its send                  |
| `lastSeen`                      | request id    | the request's stamp                                                    | the send of a vault-signed action, the start of a deposit or a nonce replacement | the complete |
| `sentRequests`                  | request id    | a `SentRequest`: the action, the ownership commitment and, for a vault-signed request, its `inIndex` | the same circuit that stamps it                    | the complete              |
| `attestations`                  | request id    | an `AttestationRecord`                                                 | `recordAttestation`                                                | the complete              |
| the action's event map          | request id    | the `SignBidirectionalEvent` the MPC signs                             | the circuit that stamps the request                                | the complete              |
| the action's args map           | `inIndex` (vault-signed) or request id | the action's arguments and gas, fixed at start                | the start                                                          | the complete              |

The event maps are `bidirectionalDepositMap`, `bidirectionalWithdrawMap`,
`bidirectionalApproveMap`, `bidirectionalSwapMap`, `bidirectionalSupplyMap`,
`bidirectionalRedeemMap` and `bidirectionalReplaceNonceMap`. The args maps are
`withdrawArgsMap`, `approveArgsMap`, `swapArgsMap`, `supplyArgsMap` and
`redeemArgsMap`, keyed by `inIndex`, and `depositArgsMap`, keyed by request
id. A nonce replacement's arguments, the vault's fee settings at a
21000 gas limit, live in its event alone.

A request's ownership is pinned when it opens. A vault-signed request has no
request id yet at its start, so it pins `indexOwnershipCommitment(inIndex,
secret key)`. A deposit and a nonce replacement pin
`requestOwnershipCommitment(requestId, secret key)`. The complete circuit
recomputes the commitment from the caller's secret, so only the requester can
complete.

**Clean up.** Every key lives exactly as long as its request is open. The
complete circuits remove the request from `sentRequests`, `attestations`,
`lastSeen`, `vaultNonces` (vault-signed), the event map and the args map,
whatever the verdict, so a settled request leaves every set and map as it was
before the request opened. The counters are not keys and stay: `vaultNonces`
keeps the account's next nonce and `lastSeen` the highest attested height.
[`clean-up.test.ts`](../contract/tests/clean-up.test.ts) checks this for every
action on every verdict, a stale attestation included.

## The deposit lifecycle

A deposit is signed by the depositor's own derived EVM account at a nonce the
depositor names, so its start can build the whole EVM transaction. It takes
three transactions:

1. **Start.** The depositor calls `startDeposit` with their account's nonce,
   the gas envelope and the `DepositRequest`. It builds the sign bidirectional
   request, refuses a request id `lastSeen` already holds
   (`Request already sent`), stamps the request in `lastSeen`, writes
   `sentRequests`, `depositArgsMap` and `bidirectionalDepositMap`, notifies the
   MPC, and returns the request id.
2. **Record the attestation.** Once the MPC has attested the EVM outcome,
   anyone calls `recordAttestation` with it, whatever its verdict. It verifies
   the MPC's signature, requires the request to be sent and not yet attested,
   records the attestation (as unviable when it is stale, see
   [The last seen height](#the-last-seen-height)), and raises the `lastSeen`
   counter to its height.
3. **Complete.** The depositor calls `completeDeposit` with the request id,
   the serialised output, a mint nonce and an optional recipient. It checks
   that the caller owns the request, removes every key of it, then branches on
   the verdict:
   - **Executed:** it checks that the output has the record's width and hash,
     and mints the deposited amount when the attested transfer returned true.
     A transfer that returned false only closes the request.
   - **Failed or unviable:** nothing was surrendered, so it only closes the
     request, and the output it was passed is ignored.

## Vault-signed requests

A withdrawal, a swap, a supply, a redeem or an approval is signed by the
vault's own EVM account, so it needs the account's next nonce, and no two
requests may get the same one. That nonce is fixed only when the start lands,
and the request id covers it, so these actions keep the start and the send
apart. The caller names a fresh random `inIndex` (`newInputIndex` in
[`request-index.ts`](../contract/src/request-index.ts)), and the request is
keyed by it until its send, and by its request id from then on:

1. **Start.** The start refuses an `inIndex` `vaultNonces` already holds
   (`Index already in use`), calls `vaultNonces.insert(inIndex)`, records the
   `StartedRequest`, and copies the vault's gas settings into the action's args
   map.
2. **Send.** Anyone calls the action's send with the `inIndex`. It reads the
   nonce with `vaultNonces.lookup(inIndex)`, removes the `StartedRequest`,
   builds the request, stamps it in `lastSeen`, records it in the action's
   event map and notifies the MPC. The start fixed every byte of the EVM
   transaction, gas included, so the send chooses nothing and is
   permissionless, and a started request never waits on its requester to reach
   the MPC.
3. **Record the attestation**, as for a deposit.
4. **Complete.** The requester calls the action's complete, which checks
   ownership, removes every key of the request, the `vaultNonces` key
   included, and settles the verdict.

Each request carries a nonce `vaultNonces` handed out once, so two otherwise
identical withdrawals still build different EVM transactions and different
request ids.

The withdrawal: `startWithdraw` takes the `inIndex`, the `WithdrawRequest` and
the vault coin of the ERC20, whose value must equal the amount plus the
withdraw fee. It burns the coin and mints the fee to the fee recipient.
`sendWithdraw` builds `transfer(destEvmAddress, amount)` on the ERC20 with the
derivation path `"vault"` and records it in `bidirectionalWithdrawMap`.
`completeWithdraw` settles every verdict. A transfer that returned true moved
the tokens, so the burn stands. One that returned false, failed or was unviable
moved nothing, so it re-mints the amount to the withdrawer. The fee is not
refunded.

The approval lets the vault's account grant one of its two pinned spenders an
allowance the later EVM calls draw on: the Uniswap router for a swap, the
stataToken wrapper for a supply. Both approvals share one action, one event map
and one args map, as they build the same transaction. Only the deployer may
start one. `startApproveRouter` takes the `inIndex` and the ERC20, and names
the pinned `uniswapRouter` as the spender. `startApproveStata` takes only the
`inIndex`, and names the pinned `stataToken` as the spender on
`stataUnderlying`. Nothing is surrendered. `sendApprove` builds
`approve(spender, unlimitedAllowance())` on the ERC20 and records it in
`bidirectionalApproveMap`. `completeApprove` settles every verdict by closing
the request.

The swap buys an exact amount of one ERC20 with at most a capped amount of
another, through the pinned Uniswap router and the allowance a router approval
granted. `startSwap` takes the `inIndex`, the `SwapRequest` and the vault coin
of `erc20AddressIn`, whose value must equal `amountInMaximum` plus the swap fee.
`sendSwap` builds `exactOutputSingle` on `uniswapRouter`, buying exactly
`amountOut` of `erc20AddressOut` for at most `amountInMaximum` of
`erc20AddressIn` and delivering it to `vaultEvmAddress`, and records it in
`bidirectionalSwapMap`. The MPC decodes the router's `uint256` return, the
input the swap spent, and attests it whole as 32 little-endian bytes after the
two version bytes. `completeSwap` settles every verdict. An executed swap mints
exactly `amountOut` of `erc20AddressOut` and the unspent
`amountInMaximum - amountIn` of `erc20AddressIn` as change, a zero-value coin
on an exact spend, under two caller-chosen nonces that must differ. A failed or
unviable swap spent nothing, so it re-mints `amountInMaximum` of
`erc20AddressIn`. Every mint goes to the swapper.

The supply deposits the vault account's pinned `stataUnderlying` into the
pinned `stataToken` wrapper (an ERC-4626 tokenised vault) for shares, drawing
on the allowance the stata approval grants. `startSupply` takes the `inIndex`,
the `SupplyRequest` and the vault coin of `stataUnderlying`, whose value must
equal the amount plus the supply fee. Both tokens are contract-fixed, so the
request names only the amount. `sendSupply` builds
`deposit(amount, vaultEvmAddress)` on `stataToken` and records it in
`bidirectionalSupplyMap`. The MPC decodes the wrapper's `uint256` share count
and attests it whole as 32 little-endian bytes after the two version bytes.
`completeSupply` settles every verdict. An executed deposit minted shares to
the vault account, so it mints the attested share count as the `stataToken`
vault coin to the supplier. A failed or unviable one moved nothing, so it
re-mints the `stataUnderlying` amount.

The redeem is the supply in reverse. It redeems shares the vault account holds
in the pinned `stataToken` wrapper for the `stataUnderlying` they are worth.
The vault account owns the shares it burns, so no approval is involved.
`startRedeem` takes the `inIndex`, the `RedeemRequest` and the vault coin of
`stataToken`, whose value must equal the shares plus the redeem fee.
`sendRedeem` builds `redeem(shares, vaultEvmAddress, vaultEvmAddress)` on
`stataToken` and records it in `bidirectionalRedeemMap`. The MPC decodes the
wrapper's `uint256` asset amount and attests it whole as 32 little-endian
bytes after the two version bytes. `completeRedeem` settles every verdict. An
executed redeem paid the vault account the underlying, so it mints the
attested asset amount as the `stataUnderlying` vault coin to the redeemer. A
failed or unviable one burned nothing, so it re-mints the surrendered shares.

The swap, supply and redeem keep their fee on every verdict, as the withdrawal
does.

## The last seen height

An MPC attestation names a request id and the height of the finalised EVM
block that settled it. The vault must never settle a request with an
attestation that describes anything other than that request's own
transaction. The `lastSeen` stamp is how the vault guarantees it for every
request, whatever its action: an attestation settles a request on its own
verdict only if its block height is strictly greater than the request's stamp.
An attestation at or below the stamp is stale, and `recordAttestation` records
it as unviable with the empty output, which every complete accepts. The
request then closes on the failure branch: a deposit, an approval or a nonce
replacement only closes, and the other actions re-mint what they surrendered.

The guarantee rests on three facts the contract enforces:

- **A real attestation lies above the stamp.** A request is stamped when its
  send lands, with the highest height any attestation carried, and the MPC
  signs only after the send. So the transaction an attestation describes lands
  in a block strictly above every height the vault had recorded.
- **An attestation raises the height as it is recorded.** `recordAttestation`
  calls `lastSeen.raiseTo` in the same transaction, and a complete needs the
  record.
- **A request id is open at most once.** The stamp refuses a request id
  `lastSeen` holds, so an identical second request can be sent only after the
  first has settled, and so after the first's attestation has raised the
  counter. The second request is stamped at least at that height, and a replay
  of the first attestation against it is stale.

A deposit shows why this matters. Its EVM transaction is determined by the
depositor (their derived account, their nonce, their token and amount, and the
gas they choose), so an identical second deposit produces the identical request
id. The Signet protocol promises nothing for a request made again after its
transaction ran. If the MPC attests it at all, the only attestation it can give
is the one that settled the first deposit, at the same height. That
attestation is stale against the second deposit's stamp, so the second deposit
closes as unviable and mints nothing. The same holds for a deposit whose nonce
another transaction of the depositor's account consumed before the deposit was
sent, whenever the MPC attests it at a height at or below its stamp.

The vault trusts the MPC to attest a request only at the height of the
finalised block holding the transaction the attestation describes, as the
Signet protocol defines it. The MPC may publish the same attestation more than
once: `recordAttestation` refuses a request id that already has a record
(`Attestation already recorded`), and the removals at complete make a later
copy fail with `Request not sent`.

The starting height is a value funds depend on. `initialise` raises the counter
to the height it is given, and every stamp is at least that height, so a start
height above the block a vault-signed transaction lands in turns its executed
attestation stale: the request closes as unviable and re-mints what it
surrendered, though the EVM transaction moved the tokens. The deploy package
takes the height from `EVM_START_HEIGHT` when it is set, else the latest block
`EVM_RPC_URL` reports, else zero
([`initialise-vault.ts`](../deploy/src/initialise-vault.ts)).

## Why the attestation record holds no output

The MPC signs one digest over the request id, block height, output kind,
output length and a hash of the serialised output
(`calculateSignetAttestationDigestV1` in `@sig-net/midnight`), and the
attestation carries every one of them. `recordAttestation` recomputes the
digest from those fields and verifies the signature over it
(`verifyRespondBidirectionalAttestationV1`) before recording anything, so the
block height it raises the counter to is one the MPC signed: a forged height,
such as `2^64 - 1`, which would make every later attestation stale, fails the
check.

The record (`AttestationRecord`) keeps the block height, the output kind and
the output's width and hash. The output itself is checked where it is
consumed: the complete circuit takes it at its exact width and compares its
width and hash with the record. The hash alone does not commit to the width
(outputs that differ only in trailing zero bytes share a hash), so both are
compared. One record type and one attestation circuit serve every output
width.

## Invariants the circuits keep

- **No circuit reads a counter.** The circuits change `vaultNonces` and
  `lastSeen` only through `insert`, `insertWithoutAdvancing`, `raiseTo` and
  `remove`, and read only the key of the request they serve.
- **A vault nonce is handed out once.** `vaultNonces.insert` numbers each
  start with the counter and advances it, and no circuit lowers it.
- **A request is sent at most once.** The stamp refuses a request id `lastSeen`
  holds, and a send removes the `StartedRequest` it needs.
- **Only attestations for sent, open requests are recorded.**
  `recordAttestation` requires the request id in `lastSeen` and refuses one
  `attestations` already holds.
- **An attestation settles at most once.** The complete removes the request
  from `sentRequests`, `attestations` and `lastSeen`, and fails when the
  request or its record is absent. Attestations are public and stay validly
  signed forever, so anything less would let one be recorded and settled
  again.
- **Sending is permissionless.** The send chooses nothing: the start fixed the
  gas, so whoever sends only pays the Midnight fee.

## Nonce replacement

A vault-signed transaction that can never be mined (its fee below what the
network will take, or never broadcast at all) holds its nonce, and every
later vault transaction waits behind it. The deployer unsticks the account by
replacing that nonce with a zero-value self-transfer, the "Replace nonce"
section of the contract. Its nonce is known at its start, so like a deposit it
takes three transactions:

1. **Start.** `startReplaceNonce` is deployer-gated and takes the sent request
   to replace, as a request id and its action. It reads the nonce from that
   request's event in the action's map, so only a nonce `vaultNonces` handed
   out and a send handed to the MPC can be replaced: a deposit is refused
   (`Deposit has no vault nonce`), as the caller's account signs it, and so is
   a request that is not sent under the named action or has already settled.
   It builds the transfer of zero to `vaultEvmAddress` with no calldata under
   the derivation path `"vault"`, at the vault's fee settings and a 21000 gas
   limit, stamps it, records it in
   `bidirectionalReplaceNonceMap`, notifies the MPC and returns the
   replacement's request id. The counter of `vaultNonces` is untouched.
2. **Record the attestation.** A plain transfer returns no data, so the
   replacement's output schema is empty, and the MPC attests an executed
   replacement over the two version bytes alone.
3. **Complete.** `completeReplaceNonce` closes the request on every verdict,
   as the replacement surrendered nothing.

The request whose nonce was replaced can then never execute. The MPC attests
it unviable at the block holding the replacement, which lies above its stamp,
and its complete takes the failure branch: a withdrawal re-mints what it
burned. An MPC that posts no attestation for a replaced request leaves it
open, and whatever it surrendered stays burned. A replacement that races the
original transaction decides which of the two mines, so the deployer replaces
a nonce only when the MPC has signed the original and it is in flight nowhere.

## What two raced transactions do

No circuit reads a shared counter: a start numbers its request with
`vaultNonces.insert`, a send stamps with `lastSeen.insertWithoutAdvancing`, and
an attestation raises the height with `lastSeen.raiseTo`. Two transactions
built against one ledger state therefore do not conflict on a counter. The
first describe of
[`replay.test.ts`](../contract/tests/replay.test.ts) lands both of each raced
pair in the simulator: two withdrawal starts take the next two nonces, two
sends and two deposit starts are both stamped with the height, two
attestations in either order leave the higher height, and two completes leave
no key of either request.

Landing is not the whole story. A transaction declares its gas against the
state it was built on, and the first of a raced pair changes that state.
Whether the second lands within its declared gas depends on how full the vault
is:

- **In the simulator**, the describe "gas declared against the state a
  transaction was built on" of `replay.test.ts`: on an empty vault the second
  of every raced pair runs out of declared gas but for an attestation above the
  first's. With 40 other withdrawals open the second attestation and complete
  land within their gas, and a second start, send or deposit start does not.
- **On a live local node**, the race spec
  [`race-e2e.test.ts`](../integration-tests/tests/race-e2e.test.ts), with 40
  withdrawals open, in one run: both raced starts land, both raced sends land,
  and the node refuses the second of two raced `recordAttestation`
  transactions at pre-dispatch with `ran out of gas budget`. The spec requires
  both of each pair to land, so it fails at its attestation race. The node
  landed the second start and send the simulator runs out of gas, and refused
  the second attestation the simulator lands, so the simulator's table is no
  proof of what a node accepts.

A flow raises a refused transaction as an error, and the caller must build and
submit it again against the new state.

The race spec is not in CI and not in `yarn test:erc20-vault:e2e`. It runs by
hand on a local stack, after the happy-day spec that initialises the vault:

```sh
yarn test:erc20-vault:e2e:race
```

It runs the happy-day spec, then the race, in about 50 minutes.

## Limits

- **Latency.** A deposit and a nonce replacement take three Midnight
  transactions from start to completion, and a vault-signed action four.
- **No gas bump.** A request's gas is fixed at start, so a deposit started with
  too little gas to be mined stays pending until the network fee falls to meet
  it, or until the depositor starts a new deposit at the same nonce with more
  gas: when that one executes, the MPC attests the first one unviable and it
  closes. A vault-signed request is fixed to the vault's gas settings at its
  start, and while its transaction waits, every later vault transaction waits
  behind its nonce, until the deployer replaces the nonce (see
  [Nonce replacement](#nonce-replacement)).
- **No cancel.** No circuit closes an open request without a recorded
  attestation. A vault-signed request that is started but never sent holds its
  nonce until anyone sends it, as its `inIndex` is public. A request that is
  sent but never mined stays open until another transaction uses its nonce and
  the MPC attests it unviable: a nonce replacement for a vault-signed request,
  or a new deposit at the same nonce for a deposit. A deposit that is never
  mined and never superseded stays open.
