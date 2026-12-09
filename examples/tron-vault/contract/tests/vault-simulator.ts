// The simulator harness the vault's tests share: a vault deployed against a Signet signer
// the runtime serves for the send circuit's cross-contract call, and the fixtures every
// test initialises it with.

import { readFileSync } from "node:fs";

import {
  type CircuitContext,
  createCircuitContext,
  createConstructorContext,
  sampleContractAddress,
} from "@midnight-ntwrk/compact-runtime";
import { ContractOperation, ContractState } from "@midnightntwrk/onchain-runtime-v4";
import { hexToBytes } from "@sig-net/midnight";
import { secp256k1PublicKeyOf } from "@sig-net/midnight/testing";
import * as SignetSigner from "@sig-net/midnight-signer/managed/contract/index.js";

import {
  Contract,
  createVaultPrivateState,
  ledger,
  pureCircuits,
  type VaultLedgerState,
  type VaultPrivateState,
  witnesses,
} from "../src/index.ts";

/** A circuit context carrying the vault's private state. */
export type VaultContext = CircuitContext<VaultPrivateState>;

/**
 * Deploy the vault with `deployerSecretKey`'s commitment as its deployer, and a context
 * that calls it as that deployer.
 *
 * @param deployerSecretKey - The secret whose commitment the constructor pins.
 * @returns The contract, a context over its fresh state, and that state as deployed.
 */
export async function deployVault(deployerSecretKey: Uint8Array): Promise<{
  contract: Contract<VaultPrivateState>;
  ctx: VaultContext;
  deployedState: ContractState;
}> {
  const contract = new Contract<VaultPrivateState>(witnesses);
  const { currentContractState } = await contract.initialState(
    createConstructorContext<VaultPrivateState>(createVaultPrivateState(deployerSecretKey), CPK),
    pureCircuits.userCommitment(deployerSecretKey),
    { bytes: hexToBytes(SIGNET_ADDRESS) },
  );
  return {
    contract,
    ctx: vaultContext(currentContractState, deployerSecretKey),
    deployedState: ContractState.deserialize(currentContractState.serialize()),
  };
}

/**
 * Deploy the vault as {@link SECRET_KEY} and initialise it with the shared fixtures.
 *
 * @returns The contract and a context over its initialised state.
 */
export async function deployInitialisedVault(): Promise<{
  contract: Contract<VaultPrivateState>;
  ctx: VaultContext;
}> {
  const { contract, ctx } = await deployVault(SECRET_KEY);
  const initialised = (
    await contract.circuits.initialise(
      ctx,
      VAULT_TRON,
      MPC_RESPONSE_KEY,
      MPC_KEY_VERSION,
      TRON_START_HEIGHT,
      USDT,
      FEE_RECIPIENT_COIN_KEY,
      FEE_RECIPIENT_ENCRYPTION_KEY,
    )
  ).context;
  return { contract, ctx: initialised };
}

/**
 * A context that calls the vault at `state` with `secretKey` as the caller's secret.
 *
 * @param state - The vault's ledger state, as a previous call left it.
 * @param secretKey - The secret `callerSecretKey` returns.
 * @returns The context.
 */
export const vaultContext = (
  state: Parameters<typeof createCircuitContext>[0]["contractState"],
  secretKey: Uint8Array,
): VaultContext =>
  createCircuitContext({
    circuitId: "startDeposit",
    contractAddress: VAULT_ADDRESS,
    coinPublicKeyOrZswapState: CPK,
    contractState: state,
    privateState: createVaultPrivateState(secretKey),
    parentBlockHash: "0".repeat(64),
    crossContract: {
      stateProvider: { getContractState: deployedSignetState },
      moduleProvider: { resolve: () => () => Promise.resolve(SignetSigner) },
    },
  });

/**
 * A context calling the vault at the state `ctx` left, with `secretKey` as the caller.
 *
 * @param ctx - The context whose ledger state the new caller sees.
 * @param secretKey - The new caller's secret.
 * @returns The context.
 */
export const asCaller = (ctx: VaultContext, secretKey: Uint8Array): VaultContext =>
  vaultContext(ctx.callContext.currentQueryContext.state, secretKey);

/**
 * The vault's decoded ledger as `ctx` left it.
 *
 * @param ctx - A context a circuit call returned.
 * @returns The decoded ledger.
 */
export const ledgerOf = (ctx: VaultContext): VaultLedgerState =>
  ledger(ctx.callContext.currentQueryContext.state);

/**
 * `length` bytes, each `fill`.
 *
 * @param length - How many bytes.
 * @param fill - The value of each.
 * @returns The bytes.
 */
export const bytes = (length: number, fill: number): Uint8Array =>
  new Uint8Array(length).fill(fill);

/** The coin public key every context runs as. */
export const CPK = "c0".repeat(32);
/** The address the vault runs at. */
export const VAULT_ADDRESS = sampleContractAddress();
/** The address the Signet signer runs at. */
export const SIGNET_ADDRESS = sampleContractAddress();

/** The deployer's secret, which every test calls as unless it names another. */
export const SECRET_KEY = bytes(32, 7);
/** A caller who is neither the deployer nor the depositor. */
export const OTHER_SECRET_KEY = bytes(32, 8);
/** The secret of the MPC response key, which signs every attestation. */
export const MPC_RESPONSE_SECRET = bytes(32, 0x42);
/** The MPC response key `initialise` stores. */
export const MPC_RESPONSE_KEY = secp256k1PublicKeyOf(MPC_RESPONSE_SECRET);
/** The MPC key version `initialise` stores. */
export const MPC_KEY_VERSION = 1n;
/** The Tron height `initialise` sets `lastSeen` to. */
export const TRON_START_HEIGHT = 5_000n;
/** The vault's own Tron account, a deposit's transfer recipient. */
export const VAULT_TRON = bytes(20, 0xee);
/** The token `initialise` names as USDT, whose transfer returns false. */
export const USDT = bytes(20, 0x75);
/** The fee recipient's coin public key `initialise` stores. */
export const FEE_RECIPIENT_COIN_KEY = { bytes: bytes(32, 0xfe) };
/** The fee recipient's encryption public key `initialise` stores. */
export const FEE_RECIPIENT_ENCRYPTION_KEY = bytes(32, 0xfd);
/** The fees a test token is listed with, in its coin units. */
export const TOKEN_FEES = { withdraw: 1_000n, supply: 2_000n, redeem: 3_000n };

// The runtime matches the callee's on-chain verifier keys against the module's expected
// ones, so the served state carries the keys the published signer ships.
const SIGNET_VERIFIER_KEYS: ReadonlyMap<string, Uint8Array> = new Map(
  Object.entries(SignetSigner.circuitSignatures)
    .filter(([, signature]) => signature.provable)
    .map(([circuitId]) => [
      circuitId,
      readFileSync(
        new URL(`../src/managed/SignetSigner/keys/${circuitId}.verifier`, import.meta.url),
      ),
    ]),
);

async function deployedSignetState(): Promise<ContractState> {
  const signet = new SignetSigner.Contract({});
  const { currentContractState } = await signet.initialState(
    createConstructorContext(undefined, CPK),
  );
  const state = ContractState.deserialize(currentContractState.serialize());
  for (const [circuitId, verifierKey] of SIGNET_VERIFIER_KEYS) {
    const operation = new ContractOperation();
    operation.verifierKey = verifierKey;
    state.setOperation(circuitId, operation);
  }
  return state;
}
