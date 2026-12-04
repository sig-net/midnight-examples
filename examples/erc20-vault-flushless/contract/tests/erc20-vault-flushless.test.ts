// Simulator-level unit tests: the contract runs entirely in-process via
// @midnight-ntwrk/compact-runtime. No ledger, no network, no proving. The contention
// tests replay one transaction's public transcript onto the state another left, which is
// what the ledger does when two transactions proved against the same state both land.

import { readFileSync } from "node:fs";

import {
  type CircuitContext,
  createCircuitContext,
  createConstructorContext,
  rawTokenType,
  sampleContractAddress,
} from "@midnight-ntwrk/compact-runtime";
import * as ledgerV9 from "@midnightntwrk/ledger-v9";
import {
  ContractOperation,
  ContractState,
  CostModel,
  QueryContext,
} from "@midnightntwrk/onchain-runtime-v4";
import {
  hexToBytes,
  OutputKind,
  type RespondBidirectionalEvent,
  respondBidirectionalEventToCircuitInput,
  serializeRespondOutput,
  toSignBidirectionalEventIndex,
} from "@sig-net/midnight";
import { attestRespondBidirectional, secp256k1PublicKeyOf } from "@sig-net/midnight/testing";
import * as SignetSigner from "@sig-net/midnight-signer/managed/contract/index.js";
import { describe, expect, it } from "vitest";

import {
  Contract,
  createVaultPrivateState,
  ledger,
  pureCircuits,
  VAULT_DEPOSIT_REQUESTS_PATH,
  VAULT_WITHDRAW_REQUESTS_PATH,
  type VaultLedgerState,
  type VaultPrivateState,
  witnesses,
} from "../src/index.ts";
import { compiledFieldIndex } from "./compiled-ledger.ts";

// ---- Fixtures ----

const bytes = (length: number, fill: number): Uint8Array => new Uint8Array(length).fill(fill);

// The coin public key of every simulated caller, where ownPublicKey() mints.
const CPK = "c0".repeat(32);
const SECRET_KEY = bytes(32, 7);
const MPC_RESPONSE_SECRET = bytes(32, 0x42);
const EVM_START_HEIGHT = 100n;
const CHAIN_ID = 11155111n;
const VAULT_EVM = bytes(20, 0xee);
const ERC20 = bytes(20, 0xaa);
const DEST_EVM = bytes(20, 0xde);
const AMOUNT = 1_000_000n;
const MINT_NONCE = bytes(32, 0x2e);
const BLOCK_HASH = "0".repeat(64);
const VAULT_ADDRESS = sampleContractAddress();
const SIGNET_SIGNER_REF = { bytes: hexToBytes(sampleContractAddress()) };
const OUTPUT_SUCCESS = serializeRespondOutput(pureCircuits.vaultOutputSchema(), { success: true });

// A vault coin of ERC20's colour, as a deposit mints it.
const VAULT_COIN = {
  nonce: bytes(32, 0x0c),
  color: hexToBytes(rawTokenType(pureCircuits.vaultTokenDomainSeparator(ERC20), VAULT_ADDRESS)),
  value: AMOUNT,
};
const WITHDRAW_REQUEST = { erc20Address: ERC20, amount: AMOUNT, destEvmAddress: DEST_EVM };
const DEPOSIT_GAS = { gasLimit: 100_000n, maxFeePerGas: 30_000_000_000n, maxPriorityFeePerGas: 2n };

// ---- Harness ----

/**
 * The signet signer's deployed state as a cross-contract callee: its initial state
 * carrying the verifier keys its published package ships.
 *
 * @returns The signet signer's state with every provable operation's verifier key set.
 */
async function deployedSignetState(): Promise<ContractState> {
  const signet = new SignetSigner.Contract({});
  const { currentContractState } = await signet.initialState(
    createConstructorContext(undefined, CPK),
  );
  const state = ContractState.deserialize(currentContractState.serialize());
  for (const [circuitId, signature] of Object.entries(SignetSigner.circuitSignatures)) {
    if (signature.provable) {
      const operation = new ContractOperation();
      operation.verifierKey = readFileSync(
        new URL(`../src/managed/SignetSigner/keys/${circuitId}.verifier`, import.meta.url),
      );
      state.setOperation(circuitId, operation);
    }
  }
  return state;
}

const signetCrossContract = {
  stateProvider: { getContractState: deployedSignetState },
  moduleProvider: { resolve: () => () => Promise.resolve(SignetSigner) },
};

type VaultContext = CircuitContext<VaultPrivateState>;

const ledgerOf = (ctx: VaultContext): VaultLedgerState =>
  ledger(ctx.callContext.currentQueryContext.state);

/** Deploy and initialise the vault: the arrange step of every test. */
const deployInitialised = async (): Promise<{
  contract: Contract<VaultPrivateState>;
  ctx: VaultContext;
}> => {
  const contract = new Contract<VaultPrivateState>(witnesses);
  const { currentContractState, currentPrivateState } = await contract.initialState(
    createConstructorContext<VaultPrivateState>(createVaultPrivateState(SECRET_KEY), CPK),
    pureCircuits.userCommitment(SECRET_KEY),
    SIGNET_SIGNER_REF,
  );
  const ctx = createCircuitContext({
    circuitId: "initialise",
    contractAddress: VAULT_ADDRESS,
    coinPublicKeyOrZswapState: CPK,
    contractState: currentContractState,
    privateState: currentPrivateState,
    parentBlockHash: BLOCK_HASH,
    crossContract: signetCrossContract,
  });
  const initialised = await contract.circuits.initialise(
    ctx,
    VAULT_EVM,
    CHAIN_ID,
    secp256k1PublicKeyOf(MPC_RESPONSE_SECRET),
    2n,
    EVM_START_HEIGHT,
  );
  return { contract, ctx: initialised.context };
};

/**
 * Lands the transaction proved in `proved` on the state `base` left, as the ledger does: it
 * re-runs the root circuit's public transcript, which fails when a value it read has changed.
 *
 * @returns `base` carrying the state after both transactions.
 */
const landAfter = (base: VaultContext, proved: VaultContext): VaultContext => {
  const at = base.callContext.currentQueryContext;
  const rootCall = proved.callProofDataTrace.at(-1);
  if (!rootCall) {
    throw new Error("the proved context ran no circuit");
  }
  const landed = new QueryContext(at.state, at.address).runTranscript(
    {
      gas: {
        readTime: 10n ** 15n,
        computeTime: 10n ** 15n,
        bytesWritten: 10n ** 12n,
        bytesDeleted: 0n,
      },
      effects: proved.callContext.currentQueryContext.effects,
      program: rootCall.publicTranscript,
    },
    CostModel.initialCostModel(),
  );
  return { ...base, callContext: { ...base.callContext, currentQueryContext: landed } };
};

/**
 * Whether the transaction proved in `proved` lands on the state `landsOn` left within the gas
 * it declares, which the ledger fixes by measuring its transcript against `builtOn`, the
 * state it was built against: midnight-js partitions every call this way.
 */
const landsWithinDeclaredGas = (
  builtOn: VaultContext,
  landsOn: VaultContext,
  proved: VaultContext,
): boolean => {
  const toLedger = (context: VaultContext): ledgerV9.QueryContext => {
    const at = context.callContext.currentQueryContext;
    return new ledgerV9.QueryContext(
      new ledgerV9.ChargedState(ledgerV9.StateValue.decode(at.state.state.encode())),
      at.address,
    );
  };
  const rootCall = proved.callProofDataTrace.at(-1);
  if (!rootCall) {
    throw new Error("the proved context ran no circuit");
  }
  const partitioned = ledgerV9.partitionTranscripts(
    [new ledgerV9.PreTranscript(toLedger(builtOn), rootCall.publicTranscript)],
    ledgerV9.LedgerParameters.initialParameters(),
  );
  let context = toLedger(landsOn);
  for (const transcript of partitioned.at(0) ?? []) {
    if (transcript === undefined) continue;
    try {
      context = context.runTranscript(transcript, ledgerV9.CostModel.initialCostModel());
    } catch {
      return false;
    }
  }
  return true;
};

/** The one request id a request map holds. */
const onlyRequestId = (map: VaultLedgerState["bidirectionalWithdrawMap"]): Uint8Array => {
  const ids = [...toSignBidirectionalEventIndex(map).keys()];
  if (ids.length !== 1 || ids[0] === undefined) {
    throw new Error(`expected one request, found ${String(ids.length)}`);
  }
  return hexToBytes(ids[0]);
};

/** The MPC's attestation that `requestId` executed and returned true at `blockHeight`. */
const attestation = (requestId: Uint8Array, blockHeight: bigint): RespondBidirectionalEvent =>
  respondBidirectionalEventToCircuitInput(
    attestRespondBidirectional(
      { requestId, blockHeight, outputKind: OutputKind.executed, serializedOutput: OUTPUT_SUCCESS },
      MPC_RESPONSE_SECRET,
    ),
  );

// ---- Tests ----

describe("exported ledger paths match the compiled contract-info.json", () => {
  it.each([
    ["bidirectionalDepositMap", VAULT_DEPOSIT_REQUESTS_PATH, [1, 11]],
    ["bidirectionalWithdrawMap", VAULT_WITHDRAW_REQUESTS_PATH, [1, 13]],
    // The literal column is deliberate: the notification vectors in the contract are
    // hand-written, so a re-chunk that moves a path fails here.
  ] as const)("%s", (fieldName, exportedPath, compiledPath) => {
    expect(compiledFieldIndex(fieldName)).toEqual(compiledPath);
    expect(exportedPath).toEqual(compiledPath);
  });
});

describe("round trips", () => {
  it("a deposit mints the deposited amount once its transfer is attested", async () => {
    const { contract, ctx } = await deployInitialised();
    const started = await contract.circuits.startDeposit(ctx, 1n, 7n, DEPOSIT_GAS, {
      erc20Address: ERC20,
      amount: AMOUNT,
    });
    const sent = await contract.circuits.sendDeposit(started.context, 1n);
    const requestId = onlyRequestId(ledgerOf(sent.context).bidirectionalDepositMap);
    expect(ledgerOf(sent.context).lastSeen.lookup(requestId)).toBe(EVM_START_HEIGHT);

    const queued = await contract.circuits.queueAttestation(
      sent.context,
      attestation(requestId, 150n),
    );
    const completed = await contract.circuits.completeDeposit(
      queued.context,
      requestId,
      OUTPUT_SUCCESS,
      MINT_NONCE,
    );

    const state = ledgerOf(completed.context);
    expect(state.lastSeen.read()).toBe(150n);
    expect(state.requests.isEmpty()).toBe(true);
    expect(state.lastSeen.isEmpty()).toBe(true);
    expect(
      completed.context.callContext.currentZswapLocalState?.outputs.at(-1)?.coinInfo.value,
    ).toBe(AMOUNT);
  });

  it("a withdrawal signs at the next vault nonce and settles on its attestation", async () => {
    const { contract, ctx } = await deployInitialised();
    const started = await contract.circuits.startWithdraw(ctx, 11n, WITHDRAW_REQUEST, VAULT_COIN);
    expect(ledgerOf(started.context).vaultNonces.lookup(11n)).toBe(0n);
    const sent = await contract.circuits.sendWithdraw(started.context, 11n);
    const state = ledgerOf(sent.context);
    const requestId = onlyRequestId(state.bidirectionalWithdrawMap);
    expect(state.bidirectionalWithdrawMap.lookup(requestId).txParams.nonce).toBe(0n);

    await expect(
      contract.circuits.queueAttestation(sent.context, attestation(requestId, EVM_START_HEIGHT)),
    ).rejects.toThrow("Stale attestation");
    const queued = await contract.circuits.queueAttestation(
      sent.context,
      attestation(requestId, 101n),
    );
    const completed = await contract.circuits.completeWithdraw(
      queued.context,
      requestId,
      OUTPUT_SUCCESS,
      MINT_NONCE,
    );

    const settled = ledgerOf(completed.context);
    expect(settled.vaultNonces.read()).toBe(1n);
    expect(settled.vaultNonces.isEmpty()).toBe(true);
    expect(settled.lastSeen.read()).toBe(101n);
  });
});

describe("transactions proved against the same state both land", () => {
  it("two withdrawals take consecutive vault nonces in landing order", async () => {
    const { contract, ctx } = await deployInitialised();
    const first = await contract.circuits.startWithdraw(ctx, 11n, WITHDRAW_REQUEST, VAULT_COIN);
    const second = await contract.circuits.startWithdraw(ctx, 12n, WITHDRAW_REQUEST, {
      ...VAULT_COIN,
      nonce: bytes(32, 0x0d),
    });

    const bothLanded = ledgerOf(landAfter(first.context, second.context));
    expect(bothLanded.vaultNonces.lookup(11n)).toBe(0n);
    expect(bothLanded.vaultNonces.lookup(12n)).toBe(1n);
    expect(bothLanded.vaultNonces.read()).toBe(2n);
  });

  it("a send records the highest attested height at the moment it lands", async () => {
    const { contract, ctx } = await deployInitialised();
    const firstStarted = await contract.circuits.startWithdraw(
      ctx,
      11n,
      WITHDRAW_REQUEST,
      VAULT_COIN,
    );
    const firstSent = await contract.circuits.sendWithdraw(firstStarted.context, 11n);
    const firstId = onlyRequestId(ledgerOf(firstSent.context).bidirectionalWithdrawMap);
    const secondStarted = await contract.circuits.startDeposit(
      firstSent.context,
      2n,
      0n,
      DEPOSIT_GAS,
      {
        erc20Address: ERC20,
        amount: AMOUNT,
      },
    );

    // Both proved against the same state, with the highest attested height at 100.
    const attested = await contract.circuits.queueAttestation(
      secondStarted.context,
      attestation(firstId, 150n),
    );
    const secondSent = await contract.circuits.sendDeposit(secondStarted.context, 2n);
    const secondId = onlyRequestId(ledgerOf(secondSent.context).bidirectionalDepositMap);

    const attestationFirst = ledgerOf(landAfter(attested.context, secondSent.context));
    expect(attestationFirst.lastSeen.lookup(secondId)).toBe(150n);
    expect(attestationFirst.lastSeen.read()).toBe(150n);

    const sendFirst = ledgerOf(landAfter(secondSent.context, attested.context));
    expect(sendFirst.lastSeen.lookup(secondId)).toBe(EVM_START_HEIGHT);
    expect(sendFirst.lastSeen.read()).toBe(150n);
  });

  it("attestations raise the highest attested height to their maximum in either order", async () => {
    const { contract, ctx } = await deployInitialised();
    const firstStarted = await contract.circuits.startWithdraw(
      ctx,
      11n,
      WITHDRAW_REQUEST,
      VAULT_COIN,
    );
    const firstSent = await contract.circuits.sendWithdraw(firstStarted.context, 11n);
    const firstId = onlyRequestId(ledgerOf(firstSent.context).bidirectionalWithdrawMap);
    const secondStarted = await contract.circuits.startDeposit(
      firstSent.context,
      2n,
      0n,
      DEPOSIT_GAS,
      {
        erc20Address: ERC20,
        amount: AMOUNT,
      },
    );
    const bothSent = await contract.circuits.sendDeposit(secondStarted.context, 2n);
    const secondId = onlyRequestId(ledgerOf(bothSent.context).bidirectionalDepositMap);

    const high = await contract.circuits.queueAttestation(
      bothSent.context,
      attestation(firstId, 150n),
    );
    const low = await contract.circuits.queueAttestation(
      bothSent.context,
      attestation(secondId, 120n),
    );

    expect(ledgerOf(landAfter(high.context, low.context)).lastSeen.read()).toBe(150n);
    expect(ledgerOf(landAfter(low.context, high.context)).lastSeen.read()).toBe(150n);
  });
});

// The ledger charges a write by the shape of the map it changes, so a transaction built
// before another one changed the same map can need more gas than it declared. NumberedSet
// leaves no value for two calls to conflict over, and these pin what that does not cover.
describe("gas declared against the shared state", () => {
  it("the second of two withdrawal starts lands within the gas it declared", async () => {
    const { contract, ctx } = await deployInitialised();
    const first = await contract.circuits.startWithdraw(ctx, 11n, WITHDRAW_REQUEST, VAULT_COIN);
    const second = await contract.circuits.startWithdraw(ctx, 12n, WITHDRAW_REQUEST, {
      ...VAULT_COIN,
      nonce: bytes(32, 0x0d),
    });

    expect(landsWithinDeclaredGas(ctx, first.context, second.context)).toBe(true);
  });

  it("the second of two attestations lands within the gas it declared", async () => {
    const { contract, ctx } = await deployInitialised();
    const firstStarted = await contract.circuits.startWithdraw(
      ctx,
      11n,
      WITHDRAW_REQUEST,
      VAULT_COIN,
    );
    const firstSent = await contract.circuits.sendWithdraw(firstStarted.context, 11n);
    const firstId = onlyRequestId(ledgerOf(firstSent.context).bidirectionalWithdrawMap);
    const secondStarted = await contract.circuits.startDeposit(
      firstSent.context,
      2n,
      0n,
      DEPOSIT_GAS,
      {
        erc20Address: ERC20,
        amount: AMOUNT,
      },
    );
    const bothSent = await contract.circuits.sendDeposit(secondStarted.context, 2n);
    const secondId = onlyRequestId(ledgerOf(bothSent.context).bidirectionalDepositMap);
    const first = await contract.circuits.queueAttestation(
      bothSent.context,
      attestation(firstId, 150n),
    );
    const second = await contract.circuits.queueAttestation(
      bothSent.context,
      attestation(secondId, 120n),
    );

    expect(landsWithinDeclaredGas(bothSent.context, first.context, second.context)).toBe(true);
  });

  it("the second of two deposit completes needs more gas than it declared", async () => {
    const { contract, ctx } = await deployInitialised();
    let state = ctx;
    for (const inIndex of [1n, 2n]) {
      state = (
        await contract.circuits.startDeposit(state, inIndex, inIndex, DEPOSIT_GAS, {
          erc20Address: ERC20,
          amount: AMOUNT,
        })
      ).context;
      state = (await contract.circuits.sendDeposit(state, inIndex)).context;
    }
    const sent = ledgerOf(state);
    const ids = [...sent.sentRequests].map(([requestId]) => requestId);
    expect(ids).toHaveLength(2);
    for (const requestId of ids) {
      state = (await contract.circuits.queueAttestation(state, attestation(requestId, 150n)))
        .context;
    }
    const [firstId, secondId] = ids;
    if (firstId === undefined || secondId === undefined) {
      throw new Error("expected two sent requests");
    }
    const first = await contract.circuits.completeDeposit(
      state,
      firstId,
      OUTPUT_SUCCESS,
      MINT_NONCE,
    );
    const second = await contract.circuits.completeDeposit(
      state,
      secondId,
      OUTPUT_SUCCESS,
      bytes(32, 0x2f),
    );

    expect(landsWithinDeclaredGas(state, first.context, second.context)).toBe(false);
  });
});
