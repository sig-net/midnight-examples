# Decisions

Rationale behind choices in this repository that the code alone cannot show.

## The vault is key version 2 only

The erc20-vault's `initialise` circuit asserts that the MPC key version it
pins is 2, and every request the vault makes names that key version.

The MPC serves bidirectional requests and attestation keys at key version 2
only: it is the first key version whose derivation names the key's purpose, so
the vault's EVM accounts (purpose `bidirectional`) and its response key
(purpose `attestation`) are disjoint keys of one root. The SDK records the
same choice in
[Bidirectional requests are key version 2 only](https://github.com/sig-net/midnight-integration/blob/v0.26.0-rc.16/DECISIONS.md#bidirectional-requests-are-key-version-2-only).

What follows for a deployment:

- `mpcKeyVersion` and `mpcResponseKey` are written once, by `initialise`, and
  no circuit rewrites them. A vault initialised at another key version is
  replaced by a new deployment, never migrated.
- The new vault's response key and derived EVM accounts are other keys and
  addresses. They hold nothing the earlier vault's accounts held.
