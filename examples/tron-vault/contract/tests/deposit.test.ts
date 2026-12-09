import { readFileSync } from "node:fs";

import {
  type CircuitContext,
  createCircuitContext,
  createConstructorContext,
  rawTokenType,
  sampleContractAddress,
} from "@midnight-ntwrk/compact-runtime";
import { ContractOperation, ContractState } from "@midnightntwrk/onchain-runtime-v4";
import {
  bytesToHex,
  calculateRequestId,
  decodeSignBidirectionalEventNotificationPayload,
  decodeSignBidirectionalNotification,
  decodeSignetLogEvents,
  evmAddressAbiWord,
  hexToBytes,
  isTronRequest,
  numericAbiWord,
  OutputKind,
  readSignetRequestsLedgerFromState,
  requestIdHex,
  respondBidirectionalEventToCircuitInput,
} from "@sig-net/midnight";
import { attestRespondBidirectional, secp256k1PublicKeyOf } from "@sig-net/midnight/testing";
import * as SignetSigner from "@sig-net/midnight-signer/managed/contract/index.js";
import { describe, expect, it } from "vitest";

import {
  Contract,
  createVaultPrivateState,
  flushSlots,
  ledger,
  pureCircuits,
  VAULT_DEPOSIT_REQUESTS_PATH,
  type VaultPrivateState,
  witnesses,
} from "../src/index.ts";

describe("deposit round trip", () => {
  it("starts, flushes, sends, attests and completes a deposit, minting the coin", async () => {
    const contract = new Contract<VaultPrivateState>(witnesses);
    const { currentContractState } = await contract.initialState(
      createConstructorContext<VaultPrivateState>(createVaultPrivateState(SECRET_KEY), CPK),
      pureCircuits.userCommitment(SECRET_KEY),
      { bytes: hexToBytes(SIGNET_ADDRESS) },
    );
    let ctx = contextOf(currentContractState);
    ctx = (
      await contract.circuits.initialise(
        ctx,
        VAULT_TRON,
        MPC_RESPONSE_KEY,
        MPC_KEY_VERSION,
        TRON_START_HEIGHT,
        USDT,
      )
    ).context;
    ctx = (await contract.circuits.addAllowedToken(ctx, TRC20, FACTOR)).context;

    const started = (await contract.circuits.startDeposit(ctx, TRON_TX, DEPOSIT)).context;
    const [requestId, signEvent] = only(ledgerOf(started).bidirectionalDepositMap, "event");
    if (!isTronRequest(signEvent)) throw new Error("expected a Tron request");
    expect(requestIdHex(calculateRequestId(signEvent))).toBe(requestIdHex(requestId));
    expect(signEvent.path).toEqual(pureCircuits.userCommitment(SECRET_KEY));
    expect(signEvent.txParams).toEqual({
      ...TRON_TX,
      contractAddress: Uint8Array.of(0x41, ...TRC20),
      callValue: 0n,
      calldata: {
        is_some: true,
        value: {
          selector: Uint8Array.of(0xa9, 0x05, 0x9c, 0xbb),
          noWords: 2n,
          words: [evmAddressAbiWord(VAULT_TRON), numericAbiWord(DEPOSIT.amount * FACTOR)],
        },
      },
    });
    expect(ledgerOf(started).depositArgsMap.lookup(requestId)).toEqual(DEPOSIT);
    expect(ledgerOf(started).inputRequestBuffer.lookup(requestId)).toEqual(
      pureCircuits.ownershipCommitment(requestId, SECRET_KEY),
    );
    await expect(contract.circuits.startDeposit(started, TRON_TX, DEPOSIT)).rejects.toThrow(
      /Identical request in flight/,
    );

    const flushed = (
      await contract.circuits.flushQueue(
        started,
        flushSlots({ requestIds: [requestId], attestationIds: [] }),
      )
    ).context;
    expect(ledgerOf(flushed).outputRequestBuffer.lookup(requestId)).toEqual({
      commitment: pureCircuits.ownershipCommitment(requestId, SECRET_KEY),
      lastSeen: TRON_START_HEIGHT,
      sent: false,
    });

    const sent = (await contract.circuits.sendDeposit(flushed, requestId)).context;
    expect(ledgerOf(sent).outputRequestBuffer.lookup(requestId).sent).toBe(true);
    const rawLedger = readSignetRequestsLedgerFromState(
      sent.callContext.currentQueryContext.state,
      VAULT_DEPOSIT_REQUESTS_PATH,
    );
    expect(rawLedger.requestsIndex.get(requestIdHex(requestId))).toEqual(signEvent);
    const notification = only(decodeSignetLogEvents(sent.events, SIGNET_ADDRESS), "notification");
    const post = decodeSignBidirectionalEventNotificationPayload(notification.payload);
    expect(requestIdHex(post.requestId)).toBe(requestIdHex(requestId));
    expect(decodeSignBidirectionalNotification(post.event)).toEqual({
      version: 1,
      callerAddress: bytesToHex(hexToBytes(VAULT_ADDRESS)),
      requestsPath: [...VAULT_DEPOSIT_REQUESTS_PATH],
    });

    const attestation = respondBidirectionalEventToCircuitInput(
      attestRespondBidirectional(
        {
          requestId,
          blockHeight: TRON_ATTESTED_HEIGHT,
          outputKind: OutputKind.executed,
          serializedOutput: OUTPUT_TRUE,
        },
        MPC_RESPONSE_SECRET,
      ),
    );
    const queued = (await contract.circuits.queueAttestation(sent, attestation)).context;
    const attested = (
      await contract.circuits.flushQueue(
        queued,
        flushSlots({ requestIds: [], attestationIds: [requestId] }),
      )
    ).context;
    expect(ledgerOf(attested).lastSeen).toBe(TRON_ATTESTED_HEIGHT);

    const completed = (
      await contract.circuits.completeDeposit(
        attested,
        requestId,
        OUTPUT_TRUE,
        MINT_NONCE,
        CALLER_RECIPIENT,
      )
    ).context;
    expect(coinsMinted(attested, completed)).toEqual([
      {
        coinInfo: {
          nonce: MINT_NONCE,
          color: hexToBytes(rawTokenType(pureCircuits.coinColour(TRC20, FACTOR), VAULT_ADDRESS)),
          value: DEPOSIT.amount,
        },
        recipient: {
          is_left: true,
          left: { bytes: hexToBytes(CPK) },
          right: { bytes: new Uint8Array(32) },
        },
      },
    ]);
    const settled = ledgerOf(completed);
    expect(settled.bidirectionalDepositMap.isEmpty()).toBe(true);
    expect(settled.depositArgsMap.isEmpty()).toBe(true);
    expect(settled.inputRequestBuffer.isEmpty()).toBe(true);
    expect(settled.outputRequestBuffer.isEmpty()).toBe(true);
    expect(settled.inputAttestationBuffer.isEmpty()).toBe(true);
    expect(settled.outputAttestationBuffer.isEmpty()).toBe(true);
  });
});

const CPK = "c0".repeat(32);
const bytes = (length: number, fill: number): Uint8Array => new Uint8Array(length).fill(fill);

const SECRET_KEY = bytes(32, 7);
const MPC_RESPONSE_SECRET = bytes(32, 0x42);
const MPC_RESPONSE_KEY = secp256k1PublicKeyOf(MPC_RESPONSE_SECRET);
const MPC_KEY_VERSION = 1n;
const TRON_START_HEIGHT = 5_000n;
const TRON_ATTESTED_HEIGHT = 5_001n;

const SIGNET_ADDRESS = sampleContractAddress();
const VAULT_ADDRESS = sampleContractAddress();
const VAULT_TRON = bytes(20, 0xee);
const TRC20 = bytes(20, 0x7a);
const USDT = bytes(20, 0x75);
// A token whose coins count 10^12 base units each, so the transfer's amount shows the factor.
const FACTOR = 10n ** 12n;

const TRON_TX = {
  refBlockBytes: Uint8Array.of(0x12, 0x34),
  refBlockHash: bytes(8, 0x56),
  timestamp: 1_700_000_000_000n,
  expiration: 1_700_003_600_000n,
  feeLimit: 100_000_000n,
};
const DEPOSIT = { tokenAddress: TRC20, amount: 1_000_000n };

const MINT_NONCE = bytes(32, 0x2e);
const OUTPUT_TRUE = Uint8Array.of(1);
const CALLER_RECIPIENT = {
  is_some: false,
  value: {
    is_left: true,
    left: { bytes: new Uint8Array(32) },
    right: { bytes: new Uint8Array(32) },
  },
};

type VaultContext = CircuitContext<VaultPrivateState>;

const only = <T>(items: Iterable<T>, what: string): T => {
  const all = [...items];
  const item = all.at(0);
  if (all.length !== 1 || item === undefined) {
    throw new Error(`expected exactly one ${what}; got ${String(all.length)}`);
  }
  return item;
};

const ledgerOf = (ctx: VaultContext) => ledger(ctx.callContext.currentQueryContext.state);

const coinsMinted = (before: VaultContext, after: VaultContext) => {
  const beforeState = before.callContext.currentZswapLocalState;
  const afterState = after.callContext.currentZswapLocalState;
  if (!beforeState || !afterState) {
    throw new Error("expected zswap local state on the circuit context");
  }
  return afterState.outputs.slice(beforeState.outputs.length);
};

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

const contextOf = (
  state: Parameters<typeof createCircuitContext>[0]["contractState"],
): VaultContext =>
  createCircuitContext({
    circuitId: "startDeposit",
    contractAddress: VAULT_ADDRESS,
    coinPublicKeyOrZswapState: CPK,
    contractState: state,
    privateState: createVaultPrivateState(SECRET_KEY),
    parentBlockHash: "0".repeat(64),
    crossContract: {
      stateProvider: { getContractState: deployedSignetState },
      moduleProvider: { resolve: () => () => Promise.resolve(SignetSigner) },
    },
  });
