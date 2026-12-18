# Withdraw

The withdraw round trip moves ERC20 tokens out of the vault's own EVM account
to any destination the caller names, against shielded vault tokens the caller
surrenders on Midnight. It is the deposit round trip with the roles swapped:
the value is already pooled in the vault's account, so there is nothing to
fund first, and the vault's own account is the EVM sender of the requested
transfer.

## The protocol

It is best to understand the
[sign bidirectional flow](../../../../README.md#sign-bidirectional-protocol-flow) before
you continue here. For more detail see the
[sign bidirectional flow](https://github.com/sig-net/midnight-integration/blob/main/README.md#sign-bidirectional-protocol-flow)
in the midnight integration repository.

## The integration

To wire this shape into a contract of your own, start from the
[Integration guide](../../../../README.md#integrator-guide) in the repo README.
For the full walkthrough see the
[Integrator Guide](https://github.com/sig-net/midnight-integration/blob/main/README.md#integrator-guide)
in the midnight integration repository. How the vault numbers its requests, so
that concurrent callers never wait on each other, is described in
[Contention handling](../contention-handling.md).

## The withdraw round trip

The round trip runs from the caller surrendering their vault tokens on
Midnight to the complete call that closes the request. There is no fund step:
the ERC20 to move already sits in the vault's own EVM account, pinned at
initialise as [`vaultEvmAddress`](../../contract/src/erc20-vault.compact).
Every step runs as it does for a [deposit](../deposit/deposit.md), which
describes the shared machinery in full, with three differences: the start
burns the surrendered vault coin, the vault's own account signs the transfer,
so the start takes the account's next nonce and a separate send records the
request, and the complete circuit re-mints the surrendered value when the MPC
attests that the transfer failed, was unviable, or returned false.

![Withdraw flow](withdraw.drawio.png)

As illustrated, the flow comprises 7 steps:

- **1.** startWithdraw(...) burns the surrendered coin and takes the vault nonce
  - The caller surrenders a shielded **vault coin** worth the withdraw amount
    plus that ERC20's withdraw fee, read from
    [`allowedTokens`](../../contract/src/erc20-vault.compact). [`startWithdraw`](../../contract/src/erc20-vault.compact) checks
    the coin's colour is that ERC20's vault token
    ([`vaultTokenDomainSeparator`](../../contract/src/erc20-vault.compact))
    and [`takeFee`](../../contract/src/erc20-vault.compact) burns it: `receiveShielded` assigns the coin to the
    contract, then `sendImmediateShielded` sends its full value to the shielded
    burn address. Both calls are needed, as a contract can only spend coins it
    owns. Vault tokens are IOUs, and a failed withdrawal re-mints them.
  - The fee is non-refundable: `takeFee` mints it, of the same colour, to
    [`feeRecipientCoinPublicKey`](../../contract/src/erc20-vault.compact) under the public nonce
    [`feeMintNonce`](../../contract/src/erc20-vault.compact) derives from the surrendered coin's nonce, and the circuit
    records it as `fee` in [`WithdrawArgs`](../../contract/src/erc20-vault.compact). Why the vault charges it is
    [design proposal 001](../design-proposals/001-take-fees-on-vault-operations/README.md).
  - The call is optimistic, and the coin spend IS the authorisation: the wallet
    can only fund the coin from the caller's own balance, so anyone holding
    vault tokens may withdraw to any destination. The amount is bounded to
    `Uint<64>`, the width a re-mint takes.
  - The request lives under a caller-chosen random **input index**, which must
    be fresh. `vaultNonces.insert` numbers the index in
    [`vaultNonces`](../../contract/src/erc20-vault.compact) with the vault
    account's next EVM nonce and advances that counter, so every open
    vault-signed request holds a nonce no other one holds. The started request
    goes into [`startedRequests`](../../contract/src/erc20-vault.compact) with
    the [`indexOwnershipCommitment`](../../contract/src/erc20-vault.compact) of
    the index and the caller's secret, which makes completing the withdrawal,
    and taking any re-mint, withdrawer-only.
  - The vault's own account signs and pays, so the caller chooses no gas: the
    circuit copies the vault's gas settings (`vaultGasLimits`,
    `vaultMaxFeePerGas`, `vaultMaxPriorityFeePerGas`) into
    [`withdrawArgsMap`](../../contract/src/erc20-vault.compact) beside the
    [`WithdrawRequest`](../../contract/src/erc20-vault.compact), under the
    input index.
  - Off chain, [`start-withdraw.ts`](../../integration-tests/src/flows/start-withdraw.ts)
    reads the fee from the ledger, draws the index with
    [`newInputIndex`](../../contract/src/request-index.ts), funds the coin from
    the caller's shielded balance and calls the circuit, passing the fee
    recipient's
    [`feeRecipientEncryptionPublicKey`](../../contract/src/erc20-vault.compact)
    so the recipient's wallet discovers the fee coin. It returns the index.
- **2.** sendWithdraw(...) stamps the request and notifies the MPC
  - [`sendWithdraw`](../../contract/src/erc20-vault.compact) takes the started
    request out of `startedRequests` and builds contract-enforced calldata for
    `transfer(destEvmAddress, amount)` on the ERC20 the request names, at the
    nonce `vaultNonces` holds for the index and the gas the start copied, under
    the contract-fixed derivation path `pad(32, "vault")`, so the MPC signs
    with the vault's own account and never with a caller's (see
    [Derived keys and accounts](../../README.md#derived-keys-and-accounts)).
  - It stamps the request id in
    [`lastSeen`](../../contract/src/erc20-vault.compact) with the highest
    attested EVM height so far, without advancing that height, moves the
    ownership commitment into
    [`sentRequests`](../../contract/src/erc20-vault.compact), stores the
    **SignBidirectionalEventV1** in
    [`bidirectionalWithdrawMap`](../../contract/src/erc20-vault.compact) under
    its request id, and calls the signet signer's `signBidirectional(...)` with
    the map's path
    ([`VAULT_WITHDRAW_REQUESTS_PATH`](../../contract/src/index.ts)).
  - The start fixed every byte of the transaction, so anyone may send it, and
    a second send is refused.
  - Off chain, [`send-withdraw.ts`](../../integration-tests/src/flows/send-withdraw.ts)
    hands the withdrawal's transaction to
    [`send-started-request.ts`](../../integration-tests/src/flows/send-started-request.ts),
    which rebuilds the expected record from the stored arguments and the nonce
    `vaultNonces` holds, calls the circuit, and asserts the recomputed request
    id is an index of the withdraw map.
- **3.** poll for the MPC's signature
  - The MPC reads the recorded request from the vault's ledger, signs the
    transfer with the vault's derived signing key, and posts the signature back
    through the signet responder's `respond(...)`.
  - [`poll-signature-response.ts`](../../integration-tests/src/flows/poll-signature-response.ts)
    polls the responder's emitted signature events through the SDK's
    [`SignetRequestResponseReader`](https://github.com/sig-net/midnight-integration/blob/v0.28.0-rc.0/packages/signet-midnight/src/signet-request-response-reader.ts),
    asking `getSignatureResponseVerdicts` for a post whose signature
    recovers to the expected signer: for a withdrawal, the vault's own
    account, `evmVaultAddress`.
- **4.** broadcast the transfer to the EVM chain
  - The dApp rebuilds the transaction from the request record on the vault's
    ledger, attaches the verified signature
    (`signBidirectionalEventToSignedEvmTransaction`), and broadcasts it,
    moving the tokens out of the vault's own account to the destination the
    request named.
  - [`broadcast-evm.ts`](../../integration-tests/src/flows/broadcast-evm.ts)
    is idempotent: a transfer already mined short-circuits, a node reporting the
    exact transaction as already seen is tolerated, and a reverted or
    nonce-burned transfer throws.
- **5.** poll for the MPC's attestation
  - The MPC posts an attestation of the transfer's outcome through the
    signet responder's `respondBidirectional(...)`, and
    [`poll-respond-bidirectional.ts`](../../integration-tests/src/flows/poll-respond-bidirectional.ts)
    resolves it exactly as a [deposit](../deposit/deposit.md) does: a post
    declaring **`executed`** is checked over the transfer's serialised bool (the
    two version bytes, then `0x01` when the transfer went through or `0x00` when
    the ERC20 returned false), and a post
    declaring **`failed`** (reverted on chain) or **`unviable`** (another
    transaction took its nonce) over the EMPTY output. Under `mpc-cache`
    every post is checked over the cached object instead.
  - Selection is by verification alone: the signature against
    [`mpcResponseKey`](../../contract/src/erc20-vault.compact), the candidate
    against the attested width and hash. Everything resolved here stays
    UNTRUSTED until steps 6 and 7 re-verify it in-circuit.
- **6.** recordAttestation(...) records the attested outcome
  - [`record-attestation.ts`](../../integration-tests/src/flows/record-attestation.ts)
    submits the verified outcome to
    [`recordAttestation`](../../contract/src/erc20-vault.compact), whatever its
    verdict, and skips the call when the vault already holds the attestation.
    The circuit is permissionless. It verifies the MPC's signature over the
    output's width and hash the event carries, requires a request id stamped
    in `lastSeen` and no attestation recorded for it yet, and stores the
    [`AttestationRecord`](../../contract/src/erc20-vault.compact) in
    [`attestations`](../../contract/src/erc20-vault.compact).
  - An attestation from a block at or below the request's stamp is stale: it
    is recorded as `unviable` with the empty output, so the complete re-mints.
    Any other attestation is recorded with its own verdict, width and hash.
  - The circuit then raises the `lastSeen` height to the attestation's block
    height.
- **7.** completeWithdraw(...) settles on the attested output
  - The withdrawer calls
    [`completeWithdraw`](../../contract/src/erc20-vault.compact) with the
    request id, the serialised output and a mint nonce. The circuit requires
    the sent request, its recorded attestation and the caller's ownership
    commitment, then removes the request's entries in `sentRequests`,
    `attestations`, `lastSeen` and `vaultNonces`, its arguments and its event,
    so the request settles once.
  - An `executed` verdict requires the output to have the record's width and hash.
    A transfer that returned true moved the tokens, so the burn stands and the
    call only closes the request.
  - A transfer that returned false, or a `failed` or `unviable` one, moved
    nothing, so the circuit re-mints the surrendered amount of the ERC20's
    vault token to the caller, under a caller-chosen random `mintNonce`: a
    nonce derived from the public request id would link the re-minted coin to
    the withdrawal. The fee stays with its recipient on every verdict. On a
    failure the output it is passed is ignored.
  - [`complete-withdraw.ts`](../../integration-tests/src/flows/complete-withdraw.ts)
    records the attestation, then calls the circuit with a fresh random mint
    nonce on every verdict.

## Shared setup

Every circuit call goes through the deployed vault, joined once with the
caller's identity secret as private state (see
[Runtime: joining the deployed vault](../../README.md#runtime-joining-the-deployed-vault)
in the vault README). That secret is the user's own random value. The
integration tests take it from the `VAULT_USER_SECRET_KEY` environment
variable, falling back to the `USER_SEED` bytes when it is unset.

The two polling steps (3 and 5) each build a `SignetRequestResponseReader` over
the vault and responder pair through
[`createResponseReader`](../../integration-tests/src/vault-context.ts), passing
the withdraw map's path. The withdraw-specific piece is the expected signer:
every withdraw transfer is signed by the vault's own account, whose derivation
path is the contract-fixed `pad(32, "vault")`. The MPC renders a request's 32
opaque path bytes as their full-width lowercase hex, padding included, and
`deriveEvmAddress` takes the same rendering, so the vault's account derives
from [`VAULT_PATH_HEX`](../../contract/src/index.ts).
`deriveEvmAddress` derives the vault's EVM account, and
`deriveMidnightResponseKey` derives the response key: they are the concrete
functions behind the abstract `keyDerivation(...)` notes on the
[actor map](../../README.md#the-actors), and the diagram above names only
their inputs, in its footnote. The response key takes no derivation path: the
MPC derives it for this contract under the
[`attestation`](https://github.com/sig-net/midnight-integration/blob/v0.28.0-rc.0/README.md#response-key)
purpose, which shares no key with a request's, and `recordAttestation`
verifies the MPC's attestation against it.

---

Previous: [Deposit](../deposit/deposit.md) · Next: [Swap](../swap/swap.md) · Up: [ERC20 Vault](../../README.md) · Protocol: [Sign Bidirectional Flow](../../../../README.md#sign-bidirectional-protocol-flow)
