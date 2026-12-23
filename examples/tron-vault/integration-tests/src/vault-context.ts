// The connected client context every flow takes: resolved configuration +
// the vault providers + the JOINED vault contract handle. Built once per
// flow file (inside a synced wallet session, see
// {@link file://./vault-session.ts createVaultSession}) and handed to the
// flow functions. The pieces come from where they belong: generic wallet
// construction from the harness session, the contract's types and witnesses
// from its own package, and the provider set + compiled-contract binding from
// the example's deploy package, which its deploy flows build on too.

import { findDeployedContract } from "@midnight-ntwrk/midnight-js/contracts";
import { signetEventSourceFromIndexer, SignetRequestResponseReader } from "@sig-net/midnight";
import { getMidnightNodeConfig, type MidnightNodeConfig } from "@sig-net/midnight-contract-deploy";
import type { ProofServerObserver } from "@sig-net/midnight-examples-lib";
import {
  requireEnv,
  responderEventsFromBlock,
  type SessionWallet,
} from "@sig-net/midnight-examples-test-harness";
import {
  createVaultPrivateState,
  type DeployedVaultContract,
  VAULT_DEPOSIT_REQUESTS_PATH,
  VAULT_PRIVATE_STATE_ID,
  type VaultProviders,
} from "@sig-net/midnight-examples-tron-vault-contract";
import {
  buildVaultProviders,
  vaultCompiledContract,
} from "@sig-net/midnight-examples-tron-vault-deploy";

import { resolveUserIdentity, type UserIdentity } from "./vault-identity.ts";

/**
 * Everything a flow needs: the resolved configuration (every field REQUIRED:
 * the setup pipeline populates it before a flow runs), the vault's
 * midnight-js providers, and the joined vault contract. Flows receive this
 * and never read raw env or construct providers, wallets, or contract
 * handles themselves.
 */
export interface VaultContext {
  /** Endpoints + network id of the Midnight network in use. */
  readonly nodeConfig: MidnightNodeConfig;
  /** Address of the deployed vault contract on Midnight. */
  readonly vaultContractAddress: string;
  /** Address of the deployed signet responder contract on Midnight, which emits the MPC's responses. */
  readonly responderContractAddress: string;
  /** The Midnight block a response reader's first scan starts at (`MIDNIGHT_RESPONDER_EVENTS_FROM_BLOCK`). */
  readonly responderEventsFromBlock: number | undefined;
  /** The caller identity every vault interaction is bound to. */
  readonly identity: UserIdentity;
  /** The vault's provider set (public data / proof / zk-config / private state / wallet). */
  readonly providers: VaultProviders;
  /** The vault at `MIDNIGHT_VAULT_CONTRACT_ADDRESS`, joined with witnesses + the identity as private state. */
  readonly vault: DeployedVaultContract;
}

/**
 * Build the {@link VaultContext}: resolve the configuration from the
 * setup-populated env accumulator, build the vault's providers around the
 * wallet, and join the deployed vault contract with the user identity as
 * private state.
 *
 * @param env - The setup-populated env accumulator.
 * @param wallet - The started wallet (from the harness session's `wallet()`).
 * @param proofObserver - Called after every proof-server /check and /prove round trip.
 * @returns The context to hand to the flow functions.
 * @throws {Error} If a required env value is missing or malformed, or no
 *   contract answers at `MIDNIGHT_VAULT_CONTRACT_ADDRESS`.
 */
export async function createVaultContext(
  env: NodeJS.ProcessEnv,
  wallet: SessionWallet,
  proofObserver: ProofServerObserver,
): Promise<VaultContext> {
  const nodeConfig = getMidnightNodeConfig(env);
  const vaultContractAddress = requireEnv(env, "MIDNIGHT_VAULT_CONTRACT_ADDRESS");
  const responderContractAddress = requireEnv(env, "MIDNIGHT_RESPONDER_CONTRACT_ADDRESS");
  const identity = resolveUserIdentity(env, vaultContractAddress);
  const providers = buildVaultProviders(wallet.facade, wallet.keys, nodeConfig, proofObserver);

  const vault = await findDeployedContract(providers, {
    contractAddress: vaultContractAddress,
    compiledContract: vaultCompiledContract,
    privateStateId: VAULT_PRIVATE_STATE_ID,
    initialPrivateState: createVaultPrivateState(identity.secretKey),
  });

  return {
    nodeConfig,
    vaultContractAddress,
    responderContractAddress,
    responderEventsFromBlock: responderEventsFromBlock(env),
    identity,
    providers,
    vault,
  };
}

/**
 * A request/response reader over the context's vault (requester) / signet
 * responder pair, reading through the context's indexer-backed public data
 * provider, the same read path the response server uses. Built fresh per
 * flow invocation (the reader caches fetched request records internally).
 *
 * @param context - The flow's context.
 * @param requestsPath - The resolved ledger-tree path of the request map.
 *   Defaults to {@link VAULT_DEPOSIT_REQUESTS_PATH}.
 * @returns The reader.
 */
export function createResponseReader(
  context: VaultContext,
  requestsPath: readonly number[] = VAULT_DEPOSIT_REQUESTS_PATH,
): SignetRequestResponseReader {
  return new SignetRequestResponseReader({
    requesterContractAddress: context.vaultContractAddress,
    requesterRequestsPath: requestsPath,
    responderContractAddress: context.responderContractAddress,
    responderEventsFromBlock: context.responderEventsFromBlock,
    publicDataProvider: context.providers.publicDataProvider,
    eventSource: signetEventSourceFromIndexer({ queryUrl: context.nodeConfig.indexerUrl }),
  });
}
