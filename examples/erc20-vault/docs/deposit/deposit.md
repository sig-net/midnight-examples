# Deposit

The deposit round trip moves ERC20 tokens from the user's derived EVM deposit
address into the vault's own EVM account, and mints the user's balance on
Midnight once the MPC has attested the transfer. It is one full pass through the
sign bidirectional flow: three Midnight transactions (`startDeposit(...)`,
`recordAttestation(...)` and `completeDeposit(...)`) around one MPC-signed EVM
transaction.

## The protocol

It is best to understand the
[sign bidirectional flow](../../../../README.md#sign-bidirectional-protocol-flow) before
you continue here. For more detail see the
[sign bidirectional flow](https://github.com/sig-net/midnight-integration/blob/v0.28.0-rc.2/README.md#sign-bidirectional-protocol-flow)
in the midnight integration repository.

## The integration

To wire this shape into a contract of your own, start from the
[Integration guide](../../../../README.md#integrator-guide) in the repo README.
For the full walkthrough see the
[Integrator Guide](https://github.com/sig-net/midnight-integration/blob/v0.28.0-rc.2/README.md#integrator-guide)
in the midnight integration repository. How the vault numbers, stamps and
settles every request, and what two raced transactions do, is described in
[Contention handling](../contention-handling.md).

## The deposit round trip

The round trip runs from the user funding their derived deposit account on the
EVM chain to the vault minting their shielded balance on Midnight. The first
step is the user's own EVM wallet acting alone, before any contract is
involved. The user's wallet then submits every Midnight transaction, the Vault
dApp/Relayer does the polling and the broadcast, and the MPC reads, signs and
attests. Only the start and the complete are the depositor's own:
`recordAttestation` is permissionless, so a relayer may submit it instead.
[`runDepositRoundTrip`](../../integration-tests/src/flows/deposit-round-trip.ts)
runs steps 2 to 7 end to end (step 1's fork funding is the setup pipeline's
job) as the arrange stage for every flow that needs a
caller already holding shielded vault tokens, the [swap](../swap/swap.md),
[supply](../supply/supply.md) and [redeem](../redeem/redeem.md) specs
among them. The happy-day spec calls those legs long-hand, so each one
carries its own assertions.

![Deposit flow](deposit.drawio.png)

As illustrated, the flow comprises 7 steps:

- **1.** fund the user's deposit account
  - The user transfers the ERC20 being deposited plus gas ETH from their own EVM
    wallet into their **deposit account**, an EVM address the MPC derives for
    the vault contract from the caller's 32-byte identity commitment (see
    [Derived keys and accounts](../../README.md#derived-keys-and-accounts)). No
    vault circuit, no MPC and no relayer take part: it is an ordinary EVM
    transaction.
  - Every later step assumes the deposit account already holds the tokens to
    sweep and the ETH to pay its own gas. On the local fork the setup pipeline
    deals both to it
    ([`dealForkEvmAccounts`](../../integration-tests/src/fork-funding.ts)),
    and on a real chain the user funds the printed `EVM_USER_ADDRESS`.
- **2.** startDeposit(...) records the request, stamps it and notifies the MPC
  - The user calls [`startDeposit`](../../contract/src/erc20-vault.compact)
    with their deposit account's EVM nonce, the gas envelope that account
    pays, and the [`DepositRequest`](../../contract/src/erc20-vault.compact)
    (the ERC20 and the amount). The ERC20 must be one the deployer allowed
    ([`allowedTokens`](../../contract/src/erc20-vault.compact)), the amount
    must be positive and fit `Uint<64>`, as the mint in step 7 takes that
    width, and the gas limit must be positive.
  - The circuit composes the ENTIRE EVM sweep: `transfer(vaultEvmAddress,
    amount)` on the ERC20, built in-circuit around the initialise-pinned
    [`vaultEvmAddress`](../../contract/src/erc20-vault.compact), which is what
    stops a client having the MPC sign a transfer to themselves, at the
    depositor's nonce and gas on the pinned `evmChainId`. The **derivation
    path** is not an argument: the circuit recomputes the caller's
    [`userCommitment`](../../contract/src/erc20-vault.compact) from the
    [`callerSecretKey()`](../../contract/src/erc20-vault.compact) witness and
    the vault's own address, so
    the MPC signs with THIS caller's deposit account and no one else's.
  - It assembles the **SignBidirectionalEventV1**
    ([`constructSignBidirectionalEventV1`](https://github.com/sig-net/midnight-integration/blob/v0.28.0-rc.2/packages/signet-midnight/src/Signet.compact))
    and computes its **request id**, the hash of the fields that name one
    execution. A request id `lastSeen` already holds is refused
    (`Request already sent`), so an identical deposit cannot open while the
    first is open.
  - It stamps the request in [`lastSeen`](../../contract/src/erc20-vault.compact)
    with the highest attested EVM height so far, the bound its attestation
    must beat in step 6, and records it under the request id in
    `sentRequests` (with an ownership commitment of the request id and the
    caller's secret, deliberately not the `userCommitment`, so the request's
    ownership does not link to the depositor's identity),
    [`depositArgsMap`](../../contract/src/erc20-vault.compact) (the request,
    the gas and the path) and
    [`bidirectionalDepositMap`](../../contract/src/erc20-vault.compact) (the
    event).
  - The circuit then calls the signet signer's
    [`signBidirectional`](https://github.com/sig-net/midnight-integration/blob/v0.28.0-rc.2/packages/signet-signer/src/signet-signer.compact)
    to notify the MPC, carrying the map's resolved ledger-tree path
    ([`VAULT_DEPOSIT_REQUESTS_PATH`](../../contract/src/index.ts)), and
    returns the request id. The deposit surrenders nothing yet.
  - Off chain, [`start-deposit.ts`](../../integration-tests/src/flows/start-deposit.ts)
    refuses a deposit the deposit account cannot pay before calling the
    circuit. It reconstructs the expected record byte for byte (the
    contract-fixed routing comes from the
    [`TRANSFER_RESULT_MPC_ROUTING`](../../integration-tests/src/mpc-routing.ts)
    mirror), hashes it with the library's
    [`calculateRequestId`](https://github.com/sig-net/midnight-integration/blob/v0.28.0-rc.2/packages/signet-midnight/src/signet-request-id.ts)
    TypeScript twin, and asserts that the circuit returned the recomputed id
    and that it appears as an index of the deposit map. That id is what every
    later step looks up by.
- **3.** poll for the MPC's signature
  - The MPC reads the recorded request from the vault's ledger, signs the sweep
    transaction with the user's derived deposit-account key, and posts the
    signature back through the signet responder's
    [`respond`](https://github.com/sig-net/midnight-integration/blob/v0.28.0-rc.2/packages/signet-responder/src/signet-responder.compact).
  - The dApp polls the responder's emitted response events with
    [`poll-signature-response.ts`](../../integration-tests/src/flows/poll-signature-response.ts).
    The event log is unauthenticated (anyone may post), so enumeration and
    verification go through the SDK's
    [`SignetRequestResponseReader`](https://github.com/sig-net/midnight-integration/blob/v0.28.0-rc.2/packages/signet-midnight/src/signet-request-response-reader.ts),
    which judges every post by whether its signature recovers to the request's
    expected signer, the user's deposit account, over the requested
    transaction's signing hash. The first valid post wins.
  - The flow returns the reconstructed sweep as a typed ethers `Transaction`,
    serialised only at the broadcast edge.
- **4.** broadcast the sweep to the EVM chain
  - The MPC never broadcasts, so broadcasting is the relayer's responsibility:
    [`broadcast-evm.ts`](../../integration-tests/src/flows/broadcast-evm.ts)
    sends the signed transaction and waits for one confirmation. The sweep moves
    the ERC20 from the user's deposit account into the vault's own account.
  - The broadcast is idempotent. A signed EVM transaction's hash is a pure
    function of its bytes, so an already-mined sweep short-circuits and a node
    reporting the transaction as already submitted is tolerated. A reverted
    transaction, or one whose nonce a different transaction consumed, is
    surfaced as an error and never waited on.
- **5.** poll for the MPC's attestation
  - The MPC watches the EVM chain for the transaction in a final block and
    posts an attestation of its outcome. It attests `unviable` when another
    request's transaction from the same account used up the same nonce and is
    in a final block. It posts the attestation through the signet responder's
    [`respondBidirectional`](https://github.com/sig-net/midnight-integration/blob/v0.28.0-rc.2/packages/signet-responder/src/signet-responder.compact).
    The emitted event carries the request id it answers, the finalised EVM
    block height, the MPC's verdict (`outputKind`: `executed`, `failed` or
    `unviable`), the output's byte width and hash, the attestation digest and
    the MPC's ECDSA signature over it. The event does not carry the serialised
    output itself.
  - The client must therefore obtain the exact bytes the MPC hashed, from the
    source `RESPOND_OUTPUT_SOURCE` names. Under `evm-node`
    [`respond-output.ts`](../../integration-tests/src/flows/respond-output.ts)
    observes the mined transaction on `EVM_RPC_URL` (its return data traced
    with `debug_traceTransaction`, the RPC method the MPC itself uses) and
    recomputes the attested bytes with the SDK's
    [`executedEvmRespondOutput`](https://github.com/sig-net/midnight-integration/blob/v0.28.0-rc.2/packages/signet-midnight/src/abi-serde.ts):
    the exact conversions the responder ran, the sweep's 32-byte ABI `bool`
    word in and its 3-byte serialisation out (the two version bytes, then the
    bool), the output schema read off the
    request's own ledger record. Under `mpc-cache` it downloads instead the
    bytes the MPC uploaded to its output cache before posting
    ([`MpcOutputCacheReader`](https://github.com/sig-net/midnight-integration/blob/v0.28.0-rc.2/packages/signet-midnight/src/mpc-output-cache.ts)),
    one object per request id, under `MPC_OUTPUT_CACHE_URL` (or the SDK's
    published cache for the network when unset).
  - Under `evm-node` a post's declared `outputKind` picks the bytes it is
    checked over. A post declaring `executed` is checked over the
    serialised output above, and a post declaring `failed` (the transaction
    reverted) or `unviable` (another transaction took its nonce) is checked
    over the EMPTY output the protocol attests for a failed or unviable
    transaction, which needs no trace at all. Under `mpc-cache` every post is
    checked over the one cached object, which is empty for a failure. The
    first post whose signature verifies against the
    [`mpcResponseKey`](../../contract/src/erc20-vault.compact) read from the
    vault's own ledger, and whose attested width and hash match its candidate,
    is the attested outcome: the kind is inside the signed digest, so a post
    cannot present a failure as a success.
  - [`poll-respond-bidirectional.ts`](../../integration-tests/src/flows/poll-respond-bidirectional.ts)
    owns the loop, the timeout and the reporting. Everything resolved here stays
    UNTRUSTED: the respond events are open to anyone and the traced or cached
    output is unauthenticated, and the authoritative checks are in-circuit:
    step 6 verifies the signature and step 7 checks the output against the
    attested width and hash.
- **6.** recordAttestation(...) records the attestation
  - [`record-attestation.ts`](../../integration-tests/src/flows/record-attestation.ts)
    hands the attested event to
    [`recordAttestation`](../../contract/src/erc20-vault.compact), whatever its
    verdict and output width. Anyone may submit it, and a rerun that finds the
    attestation already recorded carries on to the complete.
  - The circuit recomputes the attestation digest from the request id, block
    height, output kind, output width and output hash the event carries, and
    verifies the MPC's ECDSA signature over it against the initialise-pinned
    [`mpcResponseKey`](../../contract/src/erc20-vault.compact) with
    `verifyRespondBidirectionalAttestationV1`. The responder emits MPC posts
    unverified, so this is the authentication gate, and it proves which block
    height the MPC signed without the output.
  - It requires the request id in `lastSeen` (`Request not sent`) and not yet
    in [`attestations`](../../contract/src/erc20-vault.compact)
    (`Attestation already recorded`), then stores an
    [`AttestationRecord`](../../contract/src/erc20-vault.compact) (block
    height, output kind, output width and hash) under the request id. An
    attestation whose block height is at or below the request's stamp is
    stale, and is recorded as `unviable` with the empty output, so the
    request settles on the failure branch.
  - Finally it raises the `lastSeen` height to the attestation's block height
    when that is higher. Every request stamped afterwards is stamped at least
    that high, which is what stops an identical later deposit ever settling
    with this attestation.
- **7.** completeDeposit(...) settles the request and mints
  - The user calls [`completeDeposit`](../../contract/src/erc20-vault.compact)
    with the request id, the serialised output, a mint nonce and an optional
    recipient. The circuit requires the request sent as a deposit, its
    attestation recorded, and the caller's recomputed ownership commitment
    (`Not the requester`), which makes settling depositor-only.
  - It removes every key the request holds: its `sentRequests` entry, its
    attestation, its `lastSeen` entry, its arguments and its event. A second
    settle of the same request id therefore fails at `Request not sent`.
  - An `executed` verdict requires the output to have the record's width and
    hash (`Output does not match the attestation`). When the deserialised
    [`VaultResponse`](../../contract/src/erc20-vault.compact) reports the
    transfer returned true, the circuit mints the deposited amount of the
    ERC20's vault token
    ([`vaultTokenDomainSeparator`](../../contract/src/erc20-vault.compact)) to
    the caller or to the optional recipient's coin public key. A transfer that
    returned false only closes the request.
  - A `failed` or `unviable` verdict only closes the request, as the deposit
    surrendered nothing, and the output it is passed is ignored.
  - The mint nonce is a fresh RANDOM 32 bytes per settle: one derived from the
    (public) request id would let any observer link the minted coin to the
    deposit. Minting to another wallet needs that wallet's encryption public
    key mapped in, which
    [`complete-deposit.ts`](../../integration-tests/src/flows/complete-deposit.ts)
    passes as the call's `additionalCoinEncPublicKeyMappings`.

## The shared vault and reader setup

Every circuit call goes through the deployed vault, joined once with the
caller's identity secret as private state: see
[Runtime: joining the deployed vault](../../README.md#runtime-joining-the-deployed-vault)
in the vault README. That secret is the user's own random value, supplied to
the integration tests by the `VAULT_USER_SECRET_KEY` environment variable
(falling back to the `USER_SEED` bytes when unset).

The two polling steps (3 and 5) each build a `SignetRequestResponseReader` over
the vault and responder pair through
[`createResponseReader`](../../integration-tests/src/vault-context.ts). The
expected signer of the deposit sweep is the user's deposit account, derived with
[`deriveEvmAddress`](https://github.com/sig-net/midnight-integration/blob/v0.28.0-rc.2/packages/signet-midnight/src/epsilon-derivation.ts)
from the caller's identity commitment rendered as full-width lowercase hex, the
MPC's rendering of every request's 32 opaque path bytes. The key
`recordAttestation` verifies against is derived with
[`deriveMidnightResponseKey`](https://github.com/sig-net/midnight-integration/blob/v0.28.0-rc.2/packages/signet-midnight/src/epsilon-derivation.ts).
Those two functions are the concrete work behind the abstract
`keyDerivation(...)` notes on the [actor map](../../README.md#the-actors). The
diagram above names only their inputs, in its footnote. The commitment itself
is computed with the vault's own compiled `userCommitment` circuit, never a
TypeScript re-implementation (see
[Derived keys and accounts](../../README.md#derived-keys-and-accounts)).

---

Next: [Withdraw](../withdraw/withdraw.md) · Up: [ERC20 Vault](../../README.md) · Protocol: [Sign Bidirectional Flow](../../../../README.md#sign-bidirectional-protocol-flow)
