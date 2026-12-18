// The vault's midnight-js provider set: the zk-config paths the proof provider
// reads keys from, the private-state store, and the wallet adapter. The types
// it satisfies come from the contract package, the binding from
// vault-contract-binding.ts, and the midnight-js provider adapters from
// @sig-net/midnight-examples-lib. Both the deploy flows and the integration
// tests compose this and call `findDeployedContract(providers, ...)`.

import { indexerPublicDataProvider } from "@midnightntwrk/midnight-js-indexer-public-data-provider";
import { levelPrivateStateProvider } from "@midnightntwrk/midnight-js-level-private-state-provider";
import { NodeZkConfigProvider } from "@midnightntwrk/midnight-js-node-zk-config-provider";
import {
  type AccountKeys,
  isLocalStandaloneNetwork,
  type MidnightNodeConfig,
  signetSignerManagedPath,
  type WalletFacade,
} from "@sig-net/midnight-contract-deploy";
import type {
  VaultCircuitId,
  VaultProviders,
} from "@sig-net/midnight-examples-erc20-vault-contract";
import {
  createCrossContractProofServerProvider,
  createFacadeWalletProviders,
  type ProofServerObserver,
} from "@sig-net/midnight-examples-lib";

import { assertVaultKeysPresent, VAULT_MANAGED_PATH } from "./vault-contract-binding.ts";

// Every call transaction this provider set builds expires 30 min out.
const CALL_TTL_SECONDS = 30 * 60;

// After each submit, midnight-js polls the indexer until the transaction shows up. The local
// stack's indexer has it within a fraction of a second, so polling faster than the provider's
// 1 s default ends every call sooner there; deployed networks keep the default.
const LOCAL_INDEXER_POLL_MS = 200;

/**
 * Build the midnight-js provider set for the vault. Proving reads the vault's
 * keys from the contract package's compiler output on every network, so the
 * checkout must hold `yarn compile:erc20-vault:zk` output.
 *
 * @param facade - A started (and synced) wallet facade, see the SDK's `withSyncedWalletFacade`.
 * @param keys - The key material of the same wallet, for balancing and signing.
 * @param config - The Midnight network endpoints to run against.
 * @param proofObserver - Called after every proof-server /check and /prove round trip.
 * @returns The provider set to hand to `findDeployedContract` / `deployContract`.
 * @throws {Error} If the vault's compiler output carries no keys.
 */
export function buildVaultProviders(
  facade: WalletFacade,
  keys: AccountKeys,
  config: MidnightNodeConfig,
  proofObserver?: ProofServerObserver,
): VaultProviders {
  assertVaultKeysPresent();

  // Retrieves the ZK artifacts of a contract needed to create proofs.
  // Key methods: getProverKey(id), getVerifierKey(id), getZKIR(id), with id
  // typed to the circuit-name union.
  const vaultZkConfigProvider = new NodeZkConfigProvider<VaultCircuitId>(VAULT_MANAGED_PATH);

  // The callee (signet signer) circuits, resolved for the cross-contract
  // proof provider so every circuit that notifies the MPC proves its whole
  // call tree.
  const signetZkConfigProvider = new NodeZkConfigProvider<string>(signetSignerManagedPath);

  // The wallet, adapted to midnight-js's balancer + submitter interfaces
  // (the facade itself does not implement WalletProvider/MidnightProvider).
  const { walletProvider, midnightProvider } = createFacadeWalletProviders(
    facade,
    keys,
    config.networkId,
  );
  const accountId = walletProvider.getCoinPublicKey();

  return {
    // Manages the private state of a contract, plus contract-maintenance
    // signing keys.
    // Key methods: forContract(addr), whose get(id)→PS|null, set(id, PS),
    //              remove, clear and exportPrivateStates/importPrivateStates
    //              act on that contract's states, plus
    //              getSigningKey/setSigningKey (keyed by contract address).
    // Storage is LevelDB (browser: IndexedDB): clearing the store permanently
    // destroys it, and the package itself warns against production use where
    // loss matters. Fine here: our private state is just the identity secret
    // the caller already holds in env/config, so nothing is lost with the DB.
    privateStateProvider: levelPrivateStateProvider({
      // Sublevel for private states, keyed by privateStateId.
      // Default 'private-states' (in db 'midnight-level-db').
      // Set to prevent collision with other dApps.
      privateStateStoreName: "vault-private-states",

      // Sublevel for contract-maintenance signing keys, keyed by contract
      // address, written on deployContract. Default 'signing-keys'.
      // Set to prevent collision with other dApps.
      signingKeyStoreName: "vault-signing-keys",

      // Account identifier used to scope storage: isolates data between
      // different accounts/wallets using the same database.
      accountId,

      // Returns the password (sync or async) used to encrypt BOTH stores.
      // Must pass validatePassword: ≥16 chars, ≥3 of {upper,lower,digit,
      // special}, no 4+ repeated chars, no 4+ sequential runs, else
      // PasswordValidationError at runtime. A constant in source is
      // obfuscation, not secrecy, acceptable here only because nothing
      // sensitive is stored. (Kept constant: hex derived from the account id
      // could trip the repeat/sequence rules, and per-account isolation
      // already comes from `accountId` scoping.)
      privateStoragePasswordProvider: () => "&*(BHJqwe419-erc20Vault",
    }),

    // Retrieves public data from the blockchain.
    // Key methods: queryContractState(addr), watchForContractState,
    // contractStateObservable(addr).
    publicDataProvider: indexerPublicDataProvider({
      queryURL: config.indexerUrl,
      subscriptionURL: config.indexerWsUrl,
      pollInterval: isLocalStandaloneNetwork(config.networkId) ? LOCAL_INDEXER_POLL_MS : undefined,
    }),

    // midnight-js's provider record holds exactly one, so the SLOT keeps the
    // bare kind name. The local binding is qualified because a second one
    // (the signet callee's) exists beside it.
    zkConfigProvider: vaultZkConfigProvider,

    // Creates proven, unbalanced transactions (proves the contract-call
    // transcript). This is NOT the wallet's proving config: the facade's
    // proof server only proves the wallet's own balancing additions when it
    // finalizes a recipe. The call transcript is proven here first. Spans the
    // vault AND the signet signer so the cross-contract call of each circuit
    // that notifies the MPC resolves keys for the whole call tree.
    proofProvider: createCrossContractProofServerProvider(
      config.proofServerUrl,
      [vaultZkConfigProvider, signetZkConfigProvider],
      proofObserver,
    ),

    // Creates proven, balanced transactions.
    walletProvider,

    // Submits proven, balanced transactions to the network.
    midnightProvider,

    config: { networkId: config.networkId, ttlSeconds: CALL_TTL_SECONDS },

    // The vault's one cross-contract callee is the signet signer it seals,
    // so every address resolves to the signet module: the runtime still
    // refuses a callee whose deployed verifier keys differ from that module's.
    contractModuleProvider: {
      resolve: () => () => import("@sig-net/midnight-signer/managed/contract/index.js"),
    },
  };
}
