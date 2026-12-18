# Swap

The swap round trip has the vault trade its pooled ERC20 tokens on Uniswap V3
as if it were an ordinary EVM user, against shielded vault tokens the swapper
surrenders on Midnight. The swapper burns a coin of one token colour and, on
success, receives coins of another: the tokens themselves never leave the
vault's own EVM account, which both sells and buys, so the pooled balance and
the shielded supply stay equal per token.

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

## The swap round trip

The round trip runs from the caller surrendering their vault tokens on
Midnight to the complete call that mints what the trade bought. It is the
[withdraw](../withdraw/withdraw.md) shape with a router in the middle: the same
optimistic burn, the same vault-signed EVM transaction at the nonce the start
takes, the same permissionless send and recorded attestation, over the swap's
own request map,
[`bidirectionalSwapMap`](../../contract/src/erc20-vault.compact), typed for
the seven-word `exactOutputSingle` call and the swap's own schema. The
[deposit](../deposit/deposit.md) page describes the shared machinery in full.

The router spends from the vault account under an allowance granted once per
token by a deployer-gated approval
([`startApproveRouter`](../../contract/src/erc20-vault.compact)), which the
`approve-e2e` spec runs before the swap specs.

![Swap flow](swap.drawio.png)

As illustrated, the flow comprises 7 steps:

- **1.** startSwap(...) burns the surrendered coin and takes the vault nonce
  - The caller surrenders a shielded **vault coin** of `erc20AddressIn` worth
    exactly `amountInMaximum`, the worst-case spend, plus that ERC20's swap
    fee, read from [`allowedTokens`](../../contract/src/erc20-vault.compact).
    [`startSwap`](../../contract/src/erc20-vault.compact) checks the coin's
    colour is that ERC20's vault token
    ([`vaultTokenDomainSeparator`](../../contract/src/erc20-vault.compact))
    and [`takeFee`](../../contract/src/erc20-vault.compact) burns it with the same pair of calls a
    [withdraw](../withdraw/withdraw.md) uses, then mints the fee to
    [`feeRecipientCoinPublicKey`](../../contract/src/erc20-vault.compact) under the public nonce
    [`feeMintNonce`](../../contract/src/erc20-vault.compact) derives from the surrendered coin's nonce, recorded as `fee` in
    [`SwapArgs`](../../contract/src/erc20-vault.compact). The coin spend IS the
    authorisation. `erc20AddressOut` must be one the deployer allowed
    (a key of `allowedTokens`), as the complete mints its vault token.
  - The trade is EXACT-OUTPUT, and that is what makes the optimistic burn
    safe: `amountOut` is an input of the
    [`SwapRequest`](../../contract/src/erc20-vault.compact), asserted to fit
    the `Uint<64>` mint API BEFORE anything is burned, as is
    `amountInMaximum`, so every amount the complete circuit can mint is known
    and bounded at start.
  - As for a withdrawal, the caller-chosen random input index is numbered in
    [`vaultNonces`](../../contract/src/erc20-vault.compact) with the vault
    account's next EVM nonce, and the started request goes into
    [`startedRequests`](../../contract/src/erc20-vault.compact) with the
    swapper's
    [`indexOwnershipCommitment`](../../contract/src/erc20-vault.compact). The
    circuit copies the vault's gas settings for a swap into
    [`swapArgsMap`](../../contract/src/erc20-vault.compact) beside the
    request, under the same index.
  - Off chain, [`start-swap.ts`](../../integration-tests/src/flows/start-swap.ts)
    reads the fee from the ledger, draws the index with
    [`newInputIndex`](../../contract/src/request-index.ts), funds the coin from
    the caller's shielded balance and calls the circuit, passing the fee
    recipient's
    [`feeRecipientEncryptionPublicKey`](../../contract/src/erc20-vault.compact)
    so the recipient's wallet discovers the fee coin. It returns the index.
    The specs choose `amountInMaximum` from a live Uniswap quote
    ([`quoteExactOutputSingle`](../../integration-tests/src/evm-swap.ts)).
- **2.** sendSwap(...) stamps the request and notifies the MPC
  - [`sendSwap`](../../contract/src/erc20-vault.compact) takes the started
    request out of `startedRequests` and builds contract-enforced calldata for
    `exactOutputSingle((erc20AddressIn, erc20AddressOut, fee, vaultEvmAddress, amountOut, amountInMaximum, 0))`
    on the pinned [`uniswapRouter`](../../contract/src/erc20-vault.compact).
    The recipient is [`vaultEvmAddress`](../../contract/src/erc20-vault.compact),
    so the bought tokens come back to the pool, and the price bound is 0:
    slippage is enforced on chain by `amountInMaximum` alone, and a trade that
    would cost more reverts, which step 7 settles by re-minting.
  - The request carries the swap's own ABI output schema,
    [`swapOutputSchema`](../../contract/src/erc20-vault.compact), which tells
    the MPC how to decode the router's `uint256` return. The MPC attests the
    decoded value whole, as 32 little-endian bytes after the two version
    bytes, which step 7 narrows in-circuit.
  - The request is signed for the vault's own account (path
    `pad(32, "vault")`) at the nonce `vaultNonces` holds for the index and the
    gas the start copied. The circuit stamps its request id in
    [`lastSeen`](../../contract/src/erc20-vault.compact) without advancing the
    height, moves the ownership commitment into
    [`sentRequests`](../../contract/src/erc20-vault.compact), stores the record
    in `bidirectionalSwapMap` under its request id, and calls the signet
    signer's `signBidirectional(...)` with the map's path
    ([`VAULT_SWAP_REQUESTS_PATH`](../../contract/src/index.ts)). Anyone may
    send it, and a second send is refused.
  - Off chain, [`send-swap.ts`](../../integration-tests/src/flows/send-swap.ts)
    hands the swap's transaction to
    [`send-started-request.ts`](../../integration-tests/src/flows/send-started-request.ts),
    which asserts the recomputed request id is an index of the swap map.
- **3.** poll for the MPC's signature
  - The MPC signs the `exactOutputSingle` call with the vault's derived
    signing key, and
    [`poll-signature-response.ts`](../../integration-tests/src/flows/poll-signature-response.ts)
    polls for a post whose signature recovers to the vault's own account,
    `evmVaultAddress`, reading the request record from the swap map's path.
- **4.** broadcast the swap to the EVM chain
  - The dApp attaches the verified signature to the transaction rebuilt from
    the request record and sends it. The router pulls only the
    `erc20AddressIn` it actually spends from the vault's account, under the
    router allowance, and sends exactly `amountOut` of `erc20AddressOut` back
    to it.
  - [`broadcast-evm.ts`](../../integration-tests/src/flows/broadcast-evm.ts)
    is idempotent, as it is for a [withdraw](../withdraw/withdraw.md). A
    caller that expects the swap may revert passes `tolerateRevert`, as the
    swap refund spec does: an on-chain revert from slippage, thin liquidity or
    an impossible `amountInMaximum` is an outcome the MPC attests as a failure,
    not a broadcast error.
- **5.** poll for the MPC's attestation
  - [`poll-respond-bidirectional.ts`](../../integration-tests/src/flows/poll-respond-bidirectional.ts)
    resolves the MPC's attestation as it does for a
    [deposit](../deposit/deposit.md). A post declaring **`executed`** is
    checked over the router's return decoded per the `uint256` output schema
    and serialised as the MPC does: the two version bytes, then the 32
    little-endian bytes that carry
    the `amountIn` the router really spent. A post declaring **`failed`** or
    **`unviable`** is checked over the EMPTY output. Under `mpc-cache` every
    post is checked over the cached object instead.
- **6.** recordAttestation(...) records the attested outcome
  - [`record-attestation.ts`](../../integration-tests/src/flows/record-attestation.ts)
    submits the outcome to
    [`recordAttestation`](../../contract/src/erc20-vault.compact), whatever its
    verdict, exactly as for a [withdrawal](../withdraw/withdraw.md). The
    circuit verifies the MPC's signature against
    [`mpcResponseKey`](../../contract/src/erc20-vault.compact), records the
    attestation in [`attestations`](../../contract/src/erc20-vault.compact),
    and raises the `lastSeen` height to its block height.
  - An attestation from a block at or below the request's stamp is stale and
    is recorded as `unviable`, so the complete re-mints the surrendered coin.
- **7.** completeSwap(...) mints amountOut of erc20AddressOut plus the unspent erc20AddressIn
  - The swapper calls [`completeSwap`](../../contract/src/erc20-vault.compact)
    with the request id, the 34-byte serialised output and two mint nonces. The
    circuit requires the sent request, its recorded attestation and the
    caller's ownership commitment, which makes every mint swapper-only, then
    removes the request's entries in `sentRequests`, `attestations`,
    `lastSeen` and `vaultNonces`, its arguments and its event.
  - An `executed` verdict requires the output to have the record's width and hash,
    then mints the EXACT `amountOut` of `erc20AddressOut` the request asked
    for, a request input and never a result of the trade, and returns the
    unspent `erc20AddressIn` as change: `amountInMaximum` minus the attested
    `amountIn`, which the pure
    [`swapAmountIn`](../../contract/src/erc20-vault.compact) circuit
    narrows from the output in-circuit. An exact spend mints a zero-value change
    coin, and the change coin takes its own `changeNonce`, which the circuit
    asserts differs from `mintNonce`, so the two minted coins stay unlinkable.
  - A `failed` or `unviable` verdict means the router pulled nothing, so the
    circuit re-mints the whole surrendered `amountInMaximum` of
    `erc20AddressIn` under `mintNonce`, and the output it is passed is ignored.
    The fee stays with its recipient on every verdict.
  - [`settleSwap`](../../integration-tests/src/flows/complete-swap.ts) reads
    the swap's arguments off the ledger before the complete removes them,
    records the attestation, then calls the circuit with fresh random nonces
    on every verdict.

## Shared setup

Every circuit call goes through the deployed vault, joined once with the
caller's identity secret as private state (see
[Runtime: joining the deployed vault](../../README.md#runtime-joining-the-deployed-vault)
in the vault README). That secret is the user's own random value. The
integration tests take it from the `VAULT_USER_SECRET_KEY` environment
variable, falling back to the `USER_SEED` bytes when it is unset.

A swap starts from a shielded balance the swapper already holds, so a
[deposit](../deposit/deposit.md) precedes it: the caller must hold
`amountInMaximum` plus the swap fee of the `erc20AddressIn` vault coin before
step 1 can surrender it. The leg also needs a live Uniswap V3 deployment: the setup
pipeline checks for the router with `uniswapAvailable` before any spec runs
and fails the run on an EVM chain without it.

The two polling steps (3 and 5) each build a `SignetRequestResponseReader` over
the vault and responder pair through
[`createResponseReader`](../../integration-tests/src/vault-context.ts). The
swap-specific piece is the path: a swap passes
[`VAULT_SWAP_REQUESTS_PATH`](../../contract/src/index.ts) so the reader reads
the records `sendSwap` wrote. The expected signer is the vault's own account,
whose derivation path is the contract-fixed `pad(32, "vault")`. The MPC
renders a request's 32 opaque path bytes as their full-width lowercase hex,
padding included, and `deriveEvmAddress` takes the same rendering, so the
vault's account derives from
[`VAULT_PATH_HEX`](../../contract/src/index.ts).
`deriveEvmAddress` derives the vault's EVM account, and
`deriveMidnightResponseKey` derives the response key: they are the concrete
functions behind the abstract `keyDerivation(...)` notes on the
[actor map](../../README.md#the-actors), and the diagram above names only
their inputs, in its footnote. The response key takes no derivation path: the
MPC derives it for this contract under the
[`attestation`](https://github.com/sig-net/midnight-integration/blob/v0.28.0-rc.1/README.md#response-key)
purpose, which shares no key with a request's, and `recordAttestation`
verifies the MPC's attestation against it.

---

Previous: [Withdraw](../withdraw/withdraw.md) · Next: [Supply](../supply/supply.md) · Up: [ERC20 Vault](../../README.md) · Protocol: [Sign Bidirectional Flow](../../../../README.md#sign-bidirectional-protocol-flow)
