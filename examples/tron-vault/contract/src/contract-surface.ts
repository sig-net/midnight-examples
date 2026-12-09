// The vault's typed client surface. Composing a live provider set differs per environment
// (zk assets through Node fs or browser fetch, private state in LevelDB or IndexedDB, a
// wallet facade or a connector API), so this package names the types and the consumer
// builds them.

import type { FoundContract } from "@midnight-ntwrk/midnight-js/contracts";
import type { CompiledContract } from "@midnight-ntwrk/midnight-js/protocol/v9";
import type { MidnightProviders } from "@midnight-ntwrk/midnight-js/types";

import type { Contract } from "./managed/tron-vault/contract/index.js";
import type { VaultPrivateState } from "./witnesses.ts";

/** The vault's provable circuit ids, straight from the generated contract. */
export type VaultCircuitId = keyof InstanceType<typeof Contract>["provableCircuits"];

/**
 * Literal of the private-state storage key: a single-value union, so the type system
 * enforces the pairing of the providers with `findDeployedContract`.
 */
export type VaultPrivateStateId = "tron-vault";

/**
 * Key under which midnight-js persists the vault's private state locally. Distinct per
 * contract so two clients do not share an entry.
 */
export const VAULT_PRIVATE_STATE_ID: VaultPrivateStateId = "tron-vault";

/** The full midnight-js provider set, typed to the vault. */
export type VaultProviders = MidnightProviders<
  VaultCircuitId,
  VaultPrivateStateId,
  VaultPrivateState
>;

/**
 * A joined vault contract handle: midnight-js's found-contract shape typed to the vault's
 * generated contract, so `callTx.initialise(...)` and `callTx.startDeposit(...)` carry the
 * real circuit signatures.
 */
export type DeployedVaultContract = FoundContract<Contract<VaultPrivateState>>;

/**
 * The vault's compact-js compiled contract: the generated module, the witnesses and the
 * compiled assets, as midnight-js's call builders take it. Building one is the consumer's
 * part, as the assets load differently per environment.
 */
export type VaultCompiledContract = CompiledContract.CompiledContract<
  Contract<VaultPrivateState>,
  VaultPrivateState
>;
