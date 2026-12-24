# Supply

The supply round trip lends the vault's pooled USDC on Aave through the
non-rebasing ERC-4626 wrapper (stataUSDC), against shielded vault tokens of the
underlying that the caller surrenders on Midnight. The value never leaves the
vault's own EVM account: the wrapper pulls the underlying out of it and mints
stataUSDC back into it, and the caller's claim on that position comes back as a
shielded vault token of the wrapper's colour.

## The protocol

It is best to understand the
[sign bidirectional flow](../../../../README.md#sign-bidirectional-protocol-flow)
before you continue here. For more detail see the
[sign bidirectional flow](https://github.com/sig-net/midnight-integration/blob/main/README.md#sign-bidirectional-protocol-flow)
in the midnight integration repository.

## The integration

To wire this shape into a contract of your own, start from the
[Integration guide](../../../../README.md#integrator-guide) in the repo README.
For the full walkthrough see the
[Integrator Guide](https://github.com/sig-net/midnight-integration/blob/main/README.md#integrator-guide)
in the midnight integration repository. How the vault numbers, stamps and settles
every request is described in [Contention handling](../contention-handling.md).

## The supply round trip

The round trip runs from the caller surrendering their underlying vault tokens
on Midnight to the complete call that mints their shares. The EVM transaction
is sent by the vault's own account, pinned at initialise as
[`vaultEvmAddress`](../../contract/src/erc20-vault.compact): the vault holds
the pooled funds, so it is the only account with anything to lend. Every step
runs as it does for a [withdrawal](../withdraw/withdraw.md), over the supply's
own request map,
[`bidirectionalSupplyMap`](../../contract/src/erc20-vault.compact).

The wrapper pulls the underlying from the vault's account under an allowance
the deployer grants once with a stata approval
([`startApproveStata`](../../contract/src/erc20-vault.compact), see
[Vault-signed requests](../contention-handling.md#vault-signed-requests)),
which the `approve-e2e` spec runs before the lending specs.

![Supply flow](supply.drawio.png)

As illustrated, the flow comprises 7 steps:

- **1.** startSupply(...) burns the surrendered coin and takes the vault nonce
  - The caller surrenders a shielded **vault coin** worth the supply amount
    plus the underlying's supply fee, read from
    [`allowedTokens`](../../contract/src/erc20-vault.compact).
    [`startSupply`](../../contract/src/erc20-vault.compact) checks the coin's
    colour is the underlying's vault token
    ([`vaultTokenDomainSeparator`](../../contract/src/erc20-vault.compact)
    over the pinned [`stataUnderlying`](../../contract/src/erc20-vault.compact))
    and that its value equals the amount plus the fee, then
    [`takeFee`](../../contract/src/erc20-vault.compact) burns it with the same
    pair of calls a [withdrawal](../withdraw/withdraw.md) uses and mints the
    fee to [`feeRecipientCoinPublicKey`](../../contract/src/erc20-vault.compact)
    under the public nonce
    [`feeMintNonce`](../../contract/src/erc20-vault.compact) derives from the
    surrendered coin's nonce, recorded as `fee` in
    [`SupplyArgs`](../../contract/src/erc20-vault.compact). The coin spend IS
    the authorisation, so anyone holding underlying vault tokens may supply.
  - Both tokens are contract-fixed, so the
    [`SupplyRequest`](../../contract/src/erc20-vault.compact) names only the
    amount, bounded to `Uint<64>` before the burn so a failure can always
    re-mint it.
  - The caller picks a fresh random **input index**, and the start files it
    in [`vaultNonces`](../../contract/src/erc20-vault.compact), numbered with
    the vault account's next EVM nonce: the nonce the supply's transaction is
    signed at. The index goes into `startedRequests` with the supplier's
    ownership commitment
    ([`indexOwnershipCommitment`](../../contract/src/erc20-vault.compact) of
    the index and the caller's secret), and the vault's gas settings for a
    supply are copied into
    [`supplyArgsMap`](../../contract/src/erc20-vault.compact) under the same
    index.
  - Off chain, [`start-supply.ts`](../../integration-tests/src/flows/start-supply.ts)
    reads the fee from the ledger, funds the coin of the underlying's colour
    from the caller's shielded balance and calls the circuit, passing the fee
    recipient's
    [`feeRecipientEncryptionPublicKey`](../../contract/src/erc20-vault.compact)
    so the recipient's wallet discovers the fee coin, and returns the input
    index. The caller must already HOLD the amount plus the fee of the
    underlying vault token, so a deposit of the underlying comes first.
- **2.** sendSupply(...) records the request, stamps it and notifies the MPC
  - [`sendSupply`](../../contract/src/erc20-vault.compact) takes the started
    supply by its input index and builds contract-enforced calldata for
    `deposit(amount, vaultEvmAddress)` on the pinned
    [`stataToken`](../../contract/src/erc20-vault.compact), at the nonce the
    start took and the gas it copied, so the minted shares land in the vault's
    own account and nowhere else, and a client cannot point the pooled funds
    at a contract of their own. The start fixed every byte of the EVM
    transaction, so the send is permissionless: any wallet may call it.
  - A wrapper deposit returns a `uint256` share count, which the MPC attests
    whole as 32 little-endian bytes after the two version bytes, so the
    request carries its own output schema
    ([`supplyOutputSchema`](../../contract/src/erc20-vault.compact)), whose
    width is part of the supply map's ledger type.
  - The record goes into
    [`bidirectionalSupplyMap`](../../contract/src/erc20-vault.compact) under
    its request id, signed for the vault's own account (path
    `pad(32, "vault")`). The request id is stamped into
    [`lastSeen`](../../contract/src/erc20-vault.compact) with the set's
    counter, the highest EVM block height attested so far or the start height
    given at initialise, and the supplier's ownership commitment moves with it
    to `sentRequests`. The signet signer's
    `signBidirectional(...)` call carries the map's path
    ([`VAULT_SUPPLY_REQUESTS_PATH`](../../contract/src/index.ts)).
  - Off chain, [`send-supply.ts`](../../integration-tests/src/flows/send-supply.ts)
    recomputes the request id from the ledger and the index's nonce in
    `vaultNonces`, calls the circuit, and checks the supply map holds that
    id.
- **3.** poll for the MPC's signature
  - The MPC signs the wrapper deposit with the vault's derived signing key,
    and [`poll-signature-response.ts`](../../integration-tests/src/flows/poll-signature-response.ts)
    polls for a post whose signature recovers to the vault's own account,
    `evmVaultAddress`, reading the request record from the supply map's path.
- **4.** broadcast the supply to the EVM chain
  - The dApp attaches the verified signature to the transaction rebuilt from
    the request record and sends it. The wrapper pulls `amount` of the
    underlying from the vault's account with `transferFrom`, under the stata
    allowance, and mints shares to the same account.
  - [`broadcast-evm.ts`](../../integration-tests/src/flows/broadcast-evm.ts)
    is idempotent, as it is for a [withdrawal](../withdraw/withdraw.md).
- **5.** poll for the MPC's attestation
  - [`poll-respond-bidirectional.ts`](../../integration-tests/src/flows/poll-respond-bidirectional.ts)
    resolves the MPC's attestation as it does for a
    [deposit](../deposit/deposit.md). A post declaring **`executed`** is
    checked over the wrapper's return decoded per the `uint256` output schema
    and serialised as the MPC does: the two version bytes, then the 32
    little-endian bytes that carry the shares minted. The exchange rate is
    live, so the shares come from the attestation and are never computed in
    advance. A post declaring **`failed`** or **`unviable`** is checked over
    the EMPTY output. Under `mpc-cache` every post is checked over the cached
    object instead.
- **6.** recordAttestation(...) records the MPC's attestation
  - [`record-attestation.ts`](../../integration-tests/src/flows/record-attestation.ts)
    submits the outcome to
    [`recordAttestation`](../../contract/src/erc20-vault.compact), whatever
    its verdict, unless the vault already holds an attestation for the
    request. The circuit is permissionless. It verifies the MPC's signature
    over the output's width and hash the event carries against
    [`mpcResponseKey`](../../contract/src/erc20-vault.compact), requires the
    request to be stamped in `lastSeen` and not yet attested, records the
    verdict, block height, output width and hash in
    [`attestations`](../../contract/src/erc20-vault.compact), and raises
    `lastSeen`'s counter to the attested block height.
  - An attestation from a block at or below the request's stamp is stale: it
    is recorded as **`unviable`** with the empty output, so the supply takes
    the refund branch at complete.
- **7.** completeSupply(...) mints the attested shares as stataToken vault coins
  - The supplier calls
    [`completeSupply`](../../contract/src/erc20-vault.compact) with the
    request id, the 34-byte serialised output and a mint nonce. The circuit
    requires the recorded attestation and the caller's ownership commitment,
    which makes every mint supplier-only, then removes every key the request
    holds: its `sentRequests` entry, its attestation, its `lastSeen` stamp,
    its `vaultNonces` entry, its arguments and its event.
  - An `executed` verdict requires the output to have the record's width and
    hash, then mints the attested share count, which the pure
    [`supplyShares`](../../contract/src/erc20-vault.compact) circuit narrows
    from the output in-circuit, as the `stataToken` vault coin.
  - A `failed` or `unviable` verdict means the wrapper took nothing, so the
    circuit re-mints the surrendered `stataUnderlying` amount, and the output
    it is passed is ignored. Either mint goes to the caller under a
    caller-chosen random `mintNonce`, which ties it to nothing. The fee stays
    with its recipient on every verdict.
  - [`complete-supply.ts`](../../integration-tests/src/flows/complete-supply.ts)
    records the attestation, then calls the circuit with a fresh random mint
    nonce on every verdict.
    [`runSupplyRoundTrip`](../../integration-tests/src/flows/supply-round-trip.ts)
    runs steps 1 to 7 end to end as the arrange stage of the redeem refund
    spec.

## Shared setup

Every circuit call goes through the deployed vault, joined once with the
caller's identity secret as private state (see
[Runtime: joining the deployed vault](../../README.md#runtime-joining-the-deployed-vault)
in the vault README). That secret is the user's own random value. The
integration tests take it from the `VAULT_USER_SECRET_KEY` environment
variable, falling back to the `USER_SEED` bytes when it is unset.

The two polling steps (3 and 5) each build a `SignetRequestResponseReader` over
the vault and responder pair through
[`createResponseReader`](../../integration-tests/src/vault-context.ts),
pointed at the supply map's ledger-tree path. The expected signer is the
vault's own account, whose derivation path is the contract-fixed
`pad(32, "vault")`. The MPC renders a request's 32 opaque path bytes as their
full-width lowercase hex, padding included, and `deriveEvmAddress` takes the
same rendering, so the vault's account derives from
[`VAULT_PATH_HEX`](../../contract/src/index.ts).
`deriveEvmAddress` derives the vault's EVM account, and
`deriveMidnightResponseKey` derives the response key: they are the concrete
functions behind the abstract `keyDerivation(...)` notes on the
[actor map](../../README.md#the-actors), and the diagram above names only
their inputs, in its footnote. The response key takes no derivation path: the
MPC derives it for this contract under the
[`attestation`](https://github.com/sig-net/midnight-integration/blob/v0.28.0-rc.2/README.md#response-key)
purpose, which shares no key with a request's, and `recordAttestation`
verifies the MPC's attestation against it.

The flow needs the wrapper to exist on the chain the vault is pinned to, which
means Sepolia or a fork of it. The setup pipeline probes for the wrapper's code
with [`stataAvailable`](../../integration-tests/src/evm-stata.ts) before any
spec runs and fails the run where it is absent.

---

Previous: [Swap](../swap/swap.md) · Next: [Redeem](../redeem/redeem.md) · Up: [ERC20 Vault](../../README.md) · Protocol: [Sign Bidirectional Flow](../../../../README.md#sign-bidirectional-protocol-flow)
