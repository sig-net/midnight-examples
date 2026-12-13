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
  asciiPadded,
  bytesToHex,
  calculateRequestId,
  decodeSignBidirectionalEventNotificationPayload,
  decodeSignBidirectionalNotification,
  decodeSignetLogEvents,
  evmAddressAbiWord,
  hexToBytes,
  isTronRequest,
  MPCDestination,
  MPCSignatureAlgorithm,
  numericAbiWord,
  OutputKind,
  pureCircuits as signetCircuits,
  readSignetRequestsLedgerFromState,
  requestIdHex,
  type RespondBidirectionalEvent,
  respondBidirectionalEventToCircuitInput,
  serializeRespondOutput,
  TxParamType,
} from "@sig-net/midnight";
import { attestRespondBidirectional, secp256k1PublicKeyOf } from "@sig-net/midnight/testing";
import * as SignetSigner from "@sig-net/midnight-signer/managed/contract/index.js";
import { describe, expect, it } from "vitest";

import {
  Action,
  Chain,
  Contract,
  createVaultPrivateState,
  flushSlots,
  ledger,
  pureCircuits,
  queuedRequestIndex,
  VAULT_TRON_APPROVE_REQUESTS_PATH,
  VAULT_TRON_SWAP_REQUESTS_PATH,
  type VaultPrivateState,
  witnesses,
} from "../src/index.ts";

const CPK = "c0".repeat(32);
const bytes = (length: number, fill: number) => new Uint8Array(length).fill(fill);

const first = <T>(items: Iterable<T>, what: string): T => {
  for (const item of items) {
    return item;
  }
  throw new Error(`expected at least one ${what}`);
};

const SECRET_KEY = bytes(32, 7);
const OTHER_SECRET_KEY = bytes(32, 8);
const DEPLOYER_COMMITMENT = pureCircuits.userCommitment(SECRET_KEY);

const MPC_RESPONSE_SECRET = bytes(32, 0x42);
const MPC_RESPONSE_KEY = secp256k1PublicKeyOf(MPC_RESPONSE_SECRET);
const MPC_KEY_VERSION = 1n;
const EVM_START_HEIGHT = 100n;
const TRON_START_HEIGHT = 5_000n;
const TRON_ATTESTED_HEIGHT = 5_001n;

const SIGNET_ADDRESS = sampleContractAddress();
const BLOCK_HASH = "0".repeat(64);
const VAULT_ADDRESS = sampleContractAddress();

const VAULT_EVM = bytes(20, 0xee);
const ROUTER = bytes(20, 0x11);
const SUNSWAP_ROUTER = bytes(20, 0x5a);
const STATA_UNDERLYING = bytes(20, 0xdd);
const STATA_TOKEN = bytes(20, 0xcc);
const TRC20 = bytes(20, 0x7a);
const TRC20_OUT = bytes(20, 0x7b);
const UNLISTED_TRC20 = bytes(20, 0x99);
const ZERO_ADDRESS = new Uint8Array(20);
const CHAIN_ID = 11155111n;
const NO_FEES = { withdraw: 0n, swap: 0n, supply: 0n, redeem: 0n };
const TRON_TOKEN_FEES = { withdraw: 71n, swap: 73n, supply: 79n, redeem: 83n };
const UINT64_MAX = 18446744073709551615n;
const INT64_MAX = 9223372036854775807n;
const UNLIMITED_ALLOWANCE = 2n ** 128n - 1n;
const MINT_NONCE = bytes(32, 0x2e);
const CHANGE_NONCE = bytes(32, 0x3f);
const FEE_RECIPIENT_CPK = bytes(32, 0xfe);
const ERC20_APPROVE_SELECTOR = new Uint8Array([0x09, 0x5e, 0xa7, 0xb3]);
const SUNSWAP_EXACT_OUTPUT_SINGLE_SELECTOR = new Uint8Array([0xdb, 0x3e, 0x21, 0x98]);
const UNSHIFTED_FACTOR = 1n;
const TRC20_SHIFTED = bytes(20, 0x7c);
const SHIFTED_FACTOR = 10n ** 3n;
const SHIFTED_FEES = { withdraw: 91n, swap: 97n, supply: 101n, redeem: 103n };
const SHIFTED_COLOR = hexToBytes(
  rawTokenType(pureCircuits.tronCoinColour(TRC20_SHIFTED, SHIFTED_FACTOR), VAULT_ADDRESS),
);
const SHIFTED_MINT_KEY = bytesToHex(pureCircuits.tronCoinColour(TRC20_SHIFTED, SHIFTED_FACTOR));

const DEFAULT_TRON_FEE_LIMITS = {
  withdraw: 100_000_000n,
  approve: 50_000_000n,
  swap: 300_000_000n,
  supply: 150_000_000n,
  redeem: 150_000_000n,
};

const SWAP_FEE = 500n;
const SWAP_AMOUNT_OUT = 1_000_000n;
const SWAP_AMOUNT_IN_MAX = 1_100_000n;
const SWAP_AMOUNT_IN_SPENT = 1_000_503n;

const TRON_TOKEN_COLOR = hexToBytes(
  rawTokenType(pureCircuits.vaultTronTokenDomainSeparator(TRC20), VAULT_ADDRESS),
);
const TRON_TOKEN_COLOR_OUT = hexToBytes(
  rawTokenType(pureCircuits.vaultTronTokenDomainSeparator(TRC20_OUT), VAULT_ADDRESS),
);
const TRON_TOKEN_MINT_KEY = bytesToHex(pureCircuits.vaultTronTokenDomainSeparator(TRC20));
const TRON_TOKEN_OUT_MINT_KEY = bytesToHex(pureCircuits.vaultTronTokenDomainSeparator(TRC20_OUT));

const TO_CALLER = {
  is_left: true,
  left: { bytes: hexToBytes(CPK) },
  right: { bytes: new Uint8Array(32) },
};

interface VaultTronTx {
  refBlockBytes: Uint8Array;
  refBlockHash: Uint8Array;
  timestamp: bigint;
  expiration: bigint;
}

const NOW_SECONDS = 1_700_000_000;
const EXPIRATION_SECONDS = 1_700_001_200n;
const DAY = 86_400;

// A block time after VALID_TRON_SWAP's expiration (NOW + 1200 s).
const AFTER_EXPIRATION = NOW_SECONDS + 1201;

const VALID_TRON_TX: VaultTronTx = {
  refBlockBytes: Uint8Array.of(0x12, 0x34),
  refBlockHash: bytes(8, 0x56),
  timestamp: 1_700_000_000_000n,
  expiration: EXPIRATION_SECONDS * 1000n,
};

const SIGNED_TRON_TX = VALID_TRON_TX;

interface TronApproveCallArgs {
  inIndex: bigint;
  tronTx: VaultTronTx;
  tokenAddress: Uint8Array;
}

const VALID_TRON_APPROVE: TronApproveCallArgs = {
  inIndex: 1n,
  tronTx: VALID_TRON_TX,
  tokenAddress: TRC20,
};

const tronCoin = (value: bigint, color: Uint8Array = TRON_TOKEN_COLOR) => ({
  nonce: bytes(32, 0x0c),
  color,
  value,
});

interface TronSwapCallArgs {
  inIndex: bigint;
  tronTx: VaultTronTx;
  swap: {
    tokenAddressIn: Uint8Array;
    tokenAddressOut: Uint8Array;
    fee: bigint;
    amountOut: bigint;
    amountInMaximum: bigint;
  };
  coin: ReturnType<typeof tronCoin>;
}

const VALID_TRON_SWAP: TronSwapCallArgs = {
  inIndex: 2n,
  tronTx: { ...VALID_TRON_TX, timestamp: VALID_TRON_TX.timestamp + 1n },
  swap: {
    tokenAddressIn: TRC20,
    tokenAddressOut: TRC20_OUT,
    fee: SWAP_FEE,
    amountOut: SWAP_AMOUNT_OUT,
    amountInMaximum: SWAP_AMOUNT_IN_MAX,
  },
  coin: tronCoin(SWAP_AMOUNT_IN_MAX + TRON_TOKEN_FEES.swap),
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

const signetCrossContract = {
  stateProvider: { getContractState: deployedSignetState },
  moduleProvider: { resolve: () => () => Promise.resolve(SignetSigner) },
};

type VaultContext = CircuitContext<VaultPrivateState>;

const contextOf = (
  state: unknown,
  secretKey: Uint8Array,
  time: number = NOW_SECONDS,
): VaultContext =>
  createCircuitContext({
    time,
    circuitId: "startTronSwap",
    contractAddress: VAULT_ADDRESS,
    coinPublicKeyOrZswapState: CPK,
    contractState: state as never,
    privateState: createVaultPrivateState(secretKey),
    parentBlockHash: BLOCK_HASH,
    crossContract: signetCrossContract,
  });

const strangerOf = (ctx: VaultContext, time: number = NOW_SECONDS): VaultContext =>
  contextOf(ctx.callContext.currentQueryContext.state, OTHER_SECRET_KEY, time);

const atTime = (ctx: VaultContext, time: number): VaultContext =>
  contextOf(ctx.callContext.currentQueryContext.state, SECRET_KEY, time);

const deployContract = async () => {
  const contract = new Contract<VaultPrivateState>(witnesses);
  const { currentContractState } = await contract.initialState(
    createConstructorContext<VaultPrivateState>(createVaultPrivateState(SECRET_KEY), CPK),
    DEPLOYER_COMMITMENT,
    { bytes: hexToBytes(SIGNET_ADDRESS) },
  );
  return { contract, ctx: contextOf(currentContractState, SECRET_KEY) };
};

const ledgerOf = (ctx: VaultContext) => ledger(ctx.callContext.currentQueryContext.state);

const deployInitialisedWith = async (sunswapRouter: Uint8Array) => {
  const { contract, ctx } = await deployContract();
  let next = (
    await contract.circuits.initialise(
      ctx,
      VAULT_EVM,
      ROUTER,
      STATA_UNDERLYING,
      STATA_TOKEN,
      CHAIN_ID,
      MPC_RESPONSE_KEY,
      MPC_KEY_VERSION,
      EVM_START_HEIGHT,
      TRON_START_HEIGHT,
      ZERO_ADDRESS,
      sunswapRouter,
      NO_FEES,
      NO_FEES,
      { bytes: FEE_RECIPIENT_CPK },
      bytes(32, 0xef),
    )
  ).context;
  next = (
    await contract.circuits.addAllowedTronToken(next, TRC20, TRON_TOKEN_FEES, UNSHIFTED_FACTOR)
  ).context;
  next = (await contract.circuits.addAllowedTronToken(next, TRC20_OUT, NO_FEES, UNSHIFTED_FACTOR))
    .context;
  return { contract, ctx: next };
};

const deployInitialised = () => deployInitialisedWith(SUNSWAP_ROUTER);

const deployShifted = async () => {
  const { contract, ctx } = await deployInitialised();
  const next = (
    await contract.circuits.addAllowedTronToken(ctx, TRC20_SHIFTED, SHIFTED_FEES, SHIFTED_FACTOR)
  ).context;
  return { contract, ctx: next };
};

const flush = async (
  contract: Contract<VaultPrivateState>,
  ctx: VaultContext,
  inIndexes: readonly bigint[],
  requestIds: readonly Uint8Array[],
): Promise<VaultContext> =>
  (await contract.circuits.flushQueue(ctx, flushSlots(inIndexes, requestIds))).context;

const queueTronApprove = (
  contract: Contract<VaultPrivateState>,
  ctx: VaultContext,
  args: TronApproveCallArgs,
) => contract.circuits.startTronApproveRouter(ctx, args.inIndex, args.tronTx, args.tokenAddress);

const tronApprove = async (
  contract: Contract<VaultPrivateState>,
  ctx: VaultContext,
  args: TronApproveCallArgs,
) => {
  const queued = (await queueTronApprove(contract, ctx, args)).context;
  const outIndex = queuedRequestIndex(ledgerOf(queued), args.inIndex);
  const flushed = await flush(contract, queued, [args.inIndex], []);
  const sent = (await contract.circuits.sendTronApprove(flushed, outIndex)).context;
  const requestId = first(ledgerOf(sent).bidirectionalTronApproveMap, "Tron approve request")[0];
  return { context: sent, outIndex, requestId };
};

const queueTronSwap = (
  contract: Contract<VaultPrivateState>,
  ctx: VaultContext,
  args: TronSwapCallArgs,
) => contract.circuits.startTronSwap(ctx, args.inIndex, args.tronTx, args.swap, args.coin);

const tronSwap = async (
  contract: Contract<VaultPrivateState>,
  ctx: VaultContext,
  args: TronSwapCallArgs,
) => {
  const queued = (await queueTronSwap(contract, ctx, args)).context;
  const outIndex = queuedRequestIndex(ledgerOf(queued), args.inIndex);
  const flushed = await flush(contract, queued, [args.inIndex], []);
  const sent = (await contract.circuits.sendTronSwap(flushed, outIndex)).context;
  const requestId = first(ledgerOf(sent).bidirectionalTronSwapMap, "Tron swap request")[0];
  return { context: sent, outIndex, requestId };
};

const respond = (
  secretKey: Uint8Array,
  requestId: Uint8Array,
  outputKind: OutputKind,
  serializedOutput: Uint8Array,
  blockHeight: bigint,
): RespondBidirectionalEvent =>
  respondBidirectionalEventToCircuitInput(
    attestRespondBidirectional({ requestId, blockHeight, outputKind, serializedOutput }, secretKey),
  );

const attest = async (
  contract: Contract<VaultPrivateState>,
  ctx: VaultContext,
  attestation: RespondBidirectionalEvent,
): Promise<VaultContext> => {
  const queued = (await contract.circuits.queueAttestation(ctx, attestation)).context;
  return flush(contract, queued, [], [attestation.requestId]);
};

const zswapOutputs = (ctx: VaultContext) => {
  const state = ctx.callContext.currentZswapLocalState;
  if (!state) {
    throw new Error("expected zswap local state on the circuit context");
  }
  return state.outputs;
};

const coinsMinted = (before: VaultContext, settled: VaultContext) =>
  zswapOutputs(settled).slice(zswapOutputs(before).length);

const shieldedMintsSince = (before: VaultContext, settled: VaultContext): [string, bigint][] => {
  const earlier = before.callContext.currentQueryContext.effects.shieldedMints;
  return [...settled.callContext.currentQueryContext.effects.shieldedMints.entries()]
    .map(([token, amount]): [string, bigint] => [token, amount - (earlier.get(token) ?? 0n)])
    .filter(([, amount]) => amount !== 0n);
};

const OUTPUT_EMPTY = new Uint8Array(0);
const OUTPUT_TRUE = Uint8Array.of(1);
const OUTPUT_FALSE = Uint8Array.of(0);
const VAULT_OUTPUT_SCHEMA = new TextEncoder().encode('[{"name":"success","type":"bool"}]');
const SWAP_OUTPUT_SCHEMA = asciiPadded('[{"name":"amountIn","type":"uint256"}]', 38);
const swapOutput = (amountIn: bigint): Uint8Array =>
  serializeRespondOutput(pureCircuits.swapOutputSchema(), { amountIn });
const OUTPUT_SWAP = swapOutput(SWAP_AMOUNT_IN_SPENT);
const OUTPUT_SWAP_IGNORED = new Uint8Array(32);

describe("initialise", () => {
  it("stores the SunSwap router and the default Tron fee limits", async () => {
    const { ctx } = await deployInitialised();
    expect(ledgerOf(ctx).sunswapRouter).toEqual(SUNSWAP_ROUTER);
    expect(ledgerOf(ctx).vaultTronFeeLimits).toEqual(DEFAULT_TRON_FEE_LIMITS);
    expect(ledgerOf(ctx).openTronRequestIds.isEmpty()).toBe(true);
  });
});

const setTronFeeLimits = (
  contract: Contract<VaultPrivateState>,
  ctx: VaultContext,
  withdraw: bigint,
  approve: bigint,
  swap: bigint,
) =>
  contract.circuits.setGasParams(ctx, 1n, 1n, 1n, 1n, 1n, 1n, 1n, {
    ...DEFAULT_TRON_FEE_LIMITS,
    withdraw,
    approve,
    swap,
  });
describe("setGasParams: the Tron withdraw, approve and swap fee limits", () => {
  it("stores the three fee limits", async () => {
    const { contract, ctx } = await deployInitialised();
    const next = (await setTronFeeLimits(contract, ctx, 4n, 5n, INT64_MAX)).context;
    expect(ledgerOf(next).vaultTronFeeLimits).toEqual({
      ...DEFAULT_TRON_FEE_LIMITS,
      withdraw: 4n,
      approve: 5n,
      swap: INT64_MAX,
    });
  });

  it.each([
    {
      name: "a zero withdraw limit",
      withdraw: 0n,
      approve: 1n,
      swap: 1n,
      throws: /Tron fee limit must be positive/,
    },
    {
      name: "a zero approve limit",
      withdraw: 1n,
      approve: 0n,
      swap: 1n,
      throws: /Tron fee limit must be positive/,
    },
    {
      name: "a zero swap limit",
      withdraw: 1n,
      approve: 1n,
      swap: 0n,
      throws: /Tron fee limit must be positive/,
    },
    {
      name: "an approve limit above int64",
      withdraw: 1n,
      approve: INT64_MAX + 1n,
      swap: 1n,
      throws: /Tron fee limit exceeds int64/,
    },
    {
      name: "a swap limit above int64",
      withdraw: 1n,
      approve: 1n,
      swap: INT64_MAX + 1n,
      throws: /Tron fee limit exceeds int64/,
    },
  ])("rejects $name", async ({ withdraw, approve, swap, throws }) => {
    const { contract, ctx } = await deployInitialised();
    await expect(setTronFeeLimits(contract, ctx, withdraw, approve, swap)).rejects.toThrow(throws);
  });

  it("a request keeps the fee limit it was started with, and the next one takes the new limit", async () => {
    const { contract, ctx } = await deployInitialised();
    const queued = (await queueTronSwap(contract, ctx, VALID_TRON_SWAP)).context;
    const reset = (await setTronFeeLimits(contract, queued, 4n, 5n, 6n)).context;
    const later = { ...VALID_TRON_SWAP, inIndex: 3n, tronTx: VALID_TRON_TX };
    const both = (await queueTronSwap(contract, reset, later)).context;
    expect(ledgerOf(both).tronSwapArgsMap.lookup(VALID_TRON_SWAP.inIndex).tx.feeLimit).toBe(
      DEFAULT_TRON_FEE_LIMITS.swap,
    );
    expect(ledgerOf(both).tronSwapArgsMap.lookup(later.inIndex).tx.feeLimit).toBe(6n);
  });
});

describe("Tron approve round-trip", () => {
  it("stores a vault-path Tron approve of the SunSwap router at the vault's fee limit", async () => {
    const { contract, ctx } = await deployInitialised();
    const {
      context: sent,
      outIndex,
      requestId,
    } = await tronApprove(contract, ctx, VALID_TRON_APPROVE);
    const state = sent.callContext.currentQueryContext.state;

    const rawLedger = readSignetRequestsLedgerFromState(state, VAULT_TRON_APPROVE_REQUESTS_PATH);
    expect(rawLedger.requestsIndex.size).toBe(1);
    const record = first(rawLedger.requestsIndex.values(), "raw Tron request");
    if (!isTronRequest(record)) {
      throw new Error("expected a Tron request record");
    }
    expect(requestIdHex(calculateRequestId(record))).toBe(requestIdHex(requestId));
    expect(record).toEqual(ledgerOf(sent).bidirectionalTronApproveMap.lookup(requestId));

    const notification = first(
      decodeSignetLogEvents(sent.events, SIGNET_ADDRESS),
      "signet notification event",
    );
    const post = decodeSignBidirectionalEventNotificationPayload(notification.payload);
    expect(requestIdHex(post.requestId)).toBe(requestIdHex(requestId));
    expect(decodeSignBidirectionalNotification(post.event)).toEqual({
      version: 1,
      callerAddress: bytesToHex(hexToBytes(VAULT_ADDRESS)),
      requestsPath: [...VAULT_TRON_APPROVE_REQUESTS_PATH],
    });

    expect(record.txParamType).toBe(TxParamType.tronTriggerSmartContract);
    expect(record.path).toEqual(asciiPadded("vault", 32));
    expect(record.keyVersion).toBe(MPC_KEY_VERSION);
    expect(record.algo).toBe(MPCSignatureAlgorithm.ecdsa);
    expect(record.signatureDest).toBe(MPCDestination.unused);
    expect(record.executionDest).toEqual(signetCircuits.tronCaip2Id());
    expect(record.outputDeserializationSchema).toEqual(VAULT_OUTPUT_SCHEMA);
    expect(record.respondSerializationSchema).toEqual(new Uint8Array(0));
    expect(record.txParams).toEqual({
      ...SIGNED_TRON_TX,
      feeLimit: DEFAULT_TRON_FEE_LIMITS.approve,
      contractAddress: Uint8Array.of(0x41, ...TRC20),
      callValue: 0n,
      calldata: {
        is_some: true,
        value: {
          selector: ERC20_APPROVE_SELECTOR,
          noWords: 2n,
          words: [evmAddressAbiWord(SUNSWAP_ROUTER), numericAbiWord(UNLIMITED_ALLOWANCE)],
        },
      },
    });

    const { entry, lastSeen } = ledgerOf(sent).outputRequestBuffer.lookup(outIndex);
    expect(entry).toEqual({
      action: Action.tronApprove,
      chain: Chain.tron,
      useNextVaultAccountNonce: false,
      evmNonce: 0n,
      inIndex: VALID_TRON_APPROVE.inIndex,
      commitment: pureCircuits.ownershipCommitment(VALID_TRON_APPROVE.inIndex, SECRET_KEY),
      argsHash: expect.any(Uint8Array) as Uint8Array,
    });
    expect(lastSeen).toBe(TRON_START_HEIGHT);
    expect(ledgerOf(sent).tronApproveArgsMap.lookup(VALID_TRON_APPROVE.inIndex)).toEqual({
      request: { tokenAddress: TRC20, spender: SUNSWAP_ROUTER },
      tx: { ...SIGNED_TRON_TX, feeLimit: DEFAULT_TRON_FEE_LIMITS.approve },
    });
    expect(ledgerOf(sent).evictionMap.lookup(requestId)).toEqual(outIndex);
    expect(ledgerOf(sent).openTronRequestIds.member(requestId)).toBe(true);
    expect(ledgerOf(sent).vaultAccountNonce).toBe(0n);
  });

  it("sendTronApprove is permissionless and refuses a second send", async () => {
    const { contract, ctx } = await deployInitialised();
    const queued = (await queueTronApprove(contract, ctx, VALID_TRON_APPROVE)).context;
    const outIndex = queuedRequestIndex(ledgerOf(queued), VALID_TRON_APPROVE.inIndex);
    const flushed = await flush(contract, queued, [VALID_TRON_APPROVE.inIndex], []);
    const sent = (await contract.circuits.sendTronApprove(strangerOf(flushed), outIndex)).context;
    expect(ledgerOf(sent).bidirectionalTronApproveMap.size()).toBe(1n);
    await expect(contract.circuits.sendTronApprove(sent, outIndex)).rejects.toThrow(
      /Request already sent/,
    );
  });

  it("sendTronApprove refuses an index the flush has not moved", async () => {
    const { contract, ctx } = await deployInitialised();
    const queued = (await queueTronApprove(contract, ctx, VALID_TRON_APPROVE)).context;
    const outIndex = queuedRequestIndex(ledgerOf(queued), VALID_TRON_APPROVE.inIndex);
    await expect(contract.circuits.sendTronApprove(queued, outIndex)).rejects.toThrow(
      /Request not flushed/,
    );
  });

  it("sendTronApprove refuses a Tron swap's index, and sendTronSwap a Tron approve's", async () => {
    const { contract, ctx } = await deployInitialised();
    const approveQueued = (await queueTronApprove(contract, ctx, VALID_TRON_APPROVE)).context;
    const bothQueued = (await queueTronSwap(contract, approveQueued, VALID_TRON_SWAP)).context;
    const approveOut = queuedRequestIndex(ledgerOf(bothQueued), VALID_TRON_APPROVE.inIndex);
    const swapOut = queuedRequestIndex(ledgerOf(bothQueued), VALID_TRON_SWAP.inIndex);
    const flushed = await flush(
      contract,
      bothQueued,
      [VALID_TRON_APPROVE.inIndex, VALID_TRON_SWAP.inIndex],
      [],
    );
    await expect(contract.circuits.sendTronApprove(flushed, swapOut)).rejects.toThrow(
      /Wrong action/,
    );
    await expect(contract.circuits.sendTronSwap(flushed, approveOut)).rejects.toThrow(
      /Wrong action/,
    );
  });
});

interface TronApproveRejectionCase {
  name: string;
  args: TronApproveCallArgs;
  throws: RegExp;
}

const TRON_APPROVE_REJECTION_CASES: TronApproveRejectionCase[] = [
  {
    name: "the zero address",
    args: { ...VALID_TRON_APPROVE, tokenAddress: ZERO_ADDRESS },
    throws: /TRC-20 address cannot be zero/,
  },
  {
    name: "an unlisted TRC-20",
    args: { ...VALID_TRON_APPROVE, tokenAddress: UNLISTED_TRC20 },
    throws: /TRC-20 not allowed/,
  },
  {
    name: "an expiration equal to the timestamp",
    args: {
      ...VALID_TRON_APPROVE,
      tronTx: { ...VALID_TRON_TX, timestamp: EXPIRATION_SECONDS * 1000n },
    },
    throws: /Tron expiration must follow its timestamp/,
  },
  {
    name: "an expiration above int64",
    args: {
      ...VALID_TRON_APPROVE,
      tronTx: { ...VALID_TRON_TX, expiration: INT64_MAX + 1n },
    },
    throws: /Tron expiration exceeds int64/,
  },
];

describe("Tron approve validation", () => {
  it.each(TRON_APPROVE_REJECTION_CASES)("rejects $name", async ({ args, throws }) => {
    const { contract, ctx } = await deployInitialised();
    await expect(queueTronApprove(contract, ctx, args)).rejects.toThrow(throws);
  });

  it("is deployer-gated", async () => {
    const { contract, ctx } = await deployInitialised();
    await expect(queueTronApprove(contract, strangerOf(ctx), VALID_TRON_APPROVE)).rejects.toThrow(
      /Not the deployer/,
    );
  });

  it("rejects before initialise", async () => {
    const { contract, ctx } = await deployContract();
    await expect(queueTronApprove(contract, ctx, VALID_TRON_APPROVE)).rejects.toThrow(
      /Not initialised/,
    );
  });

  it("rejects while the SunSwap router is the zero address", async () => {
    const { contract, ctx } = await deployInitialisedWith(ZERO_ADDRESS);
    await expect(queueTronApprove(contract, ctx, VALID_TRON_APPROVE)).rejects.toThrow(
      /SunSwap router not set/,
    );
  });

  it("rejects an index the input buffer holds", async () => {
    const { contract, ctx } = await deployInitialised();
    const queued = (await queueTronApprove(contract, ctx, VALID_TRON_APPROVE)).context;
    await expect(
      queueTronApprove(contract, queued, {
        ...VALID_TRON_APPROVE,
        tronTx: { ...VALID_TRON_TX, timestamp: VALID_TRON_TX.timestamp + 5n },
      }),
    ).rejects.toThrow(/Index already in use/);
  });
});

/** How far the original Tron swap got when a copy of its start arrives. */
enum OriginalStage {
  Queued = "queued",
  Flushed = "flushed",
  Sent = "sent",
  Attested = "attested but not completed",
}

/** Run VALID_TRON_SWAP by the swapper up to `stage`. */
const originalAt = async (
  contract: Contract<VaultPrivateState>,
  ctx: VaultContext,
  stage: OriginalStage,
): Promise<VaultContext> => {
  if (stage === OriginalStage.Queued) {
    return (await queueTronSwap(contract, ctx, VALID_TRON_SWAP)).context;
  }
  const queued = (await queueTronSwap(contract, ctx, VALID_TRON_SWAP)).context;
  const outIndex = queuedRequestIndex(ledgerOf(queued), VALID_TRON_SWAP.inIndex);
  const flushed = await flush(contract, queued, [VALID_TRON_SWAP.inIndex], []);
  if (stage === OriginalStage.Flushed) return flushed;
  const sent = (await contract.circuits.sendTronSwap(flushed, outIndex)).context;
  if (stage === OriginalStage.Sent) return sent;
  const requestId = first(ledgerOf(sent).bidirectionalTronSwapMap, "Tron swap request")[0];
  return attest(
    contract,
    sent,
    respond(MPC_RESPONSE_SECRET, requestId, OutputKind.executed, OUTPUT_SWAP, TRON_ATTESTED_HEIGHT),
  );
};

describe("open Tron swaps and approvals never share a request id", () => {
  // A copy names the same Tron transaction as the original (same tokens, fee, amounts,
  // reference block, window and fee limit) from another key, index and coin.
  const COPY = {
    ...VALID_TRON_SWAP,
    inIndex: 3n,
    coin: { ...VALID_TRON_SWAP.coin, nonce: bytes(32, 0x0d) },
  };

  it("a copied request id is refused at start, before the coin is taken, and a new window goes through", async () => {
    const { contract, ctx } = await deployInitialised();
    const { context: afterFirst, requestId: firstId } = await tronSwap(
      contract,
      ctx,
      VALID_TRON_SWAP,
    );

    await expect(queueTronSwap(contract, afterFirst, COPY)).rejects.toThrow(
      /Identical request in flight/,
    );
    expect(ledgerOf(afterFirst).tronSwapArgsMap.member(COPY.inIndex)).toBe(false);
    expect(ledgerOf(afterFirst).inputRequestBuffer.member(COPY.inIndex)).toBe(false);

    const retried = {
      ...COPY,
      tronTx: { ...COPY.tronTx, timestamp: COPY.tronTx.timestamp + 1n },
    };
    const { context: afterRetry } = await tronSwap(contract, afterFirst, retried);
    const requestIds = [...ledgerOf(afterRetry).bidirectionalTronSwapMap].map(([id]) =>
      requestIdHex(id),
    );
    expect(requestIds).toHaveLength(2);
    expect(new Set(requestIds).size).toBe(2);
    expect(requestIds).toContain(requestIdHex(firstId));
  });

  it.each(Object.values(OriginalStage))(
    "refuses a stranger's copy while the original is %s",
    async (stage) => {
      const { contract, ctx } = await deployInitialised();
      const original = await originalAt(contract, ctx, stage);
      await expect(queueTronSwap(contract, strangerOf(original), COPY)).rejects.toThrow(
        /Identical request in flight/,
      );
    },
  );

  it("refuses a copy before it checks the copy's coin", async () => {
    const { contract, ctx } = await deployInitialised();
    const original = (await queueTronSwap(contract, ctx, VALID_TRON_SWAP)).context;
    await expect(
      queueTronSwap(contract, strangerOf(original), { ...COPY, coin: tronCoin(1n) }),
    ).rejects.toThrow(/Identical request in flight/);
  });

  it("refuses a copy after the deployer changed the swap fee", async () => {
    const { contract, ctx } = await deployInitialised();
    const original = (await queueTronSwap(contract, ctx, VALID_TRON_SWAP)).context;
    const repriced = (
      await contract.circuits.setTronTokenFees(original, TRC20, {
        ...TRON_TOKEN_FEES,
        swap: TRON_TOKEN_FEES.swap + 1n,
      })
    ).context;
    await expect(
      queueTronSwap(contract, strangerOf(repriced), {
        ...COPY,
        coin: {
          ...tronCoin(SWAP_AMOUNT_IN_MAX + TRON_TOKEN_FEES.swap + 1n),
          nonce: COPY.coin.nonce,
        },
      }),
    ).rejects.toThrow(/Identical request in flight/);
  });

  it.each([
    ["amountOut", { swap: { ...VALID_TRON_SWAP.swap, amountOut: SWAP_AMOUNT_OUT + 1n } }],
    [
      "amountInMaximum",
      {
        swap: { ...VALID_TRON_SWAP.swap, amountInMaximum: SWAP_AMOUNT_IN_MAX + 1n },
        coin: {
          ...tronCoin(SWAP_AMOUNT_IN_MAX + 1n + TRON_TOKEN_FEES.swap),
          nonce: bytes(32, 0x0d),
        },
      },
    ],
    [
      "tokenIn",
      {
        swap: { ...VALID_TRON_SWAP.swap, tokenAddressIn: TRC20_OUT },
        coin: { ...tronCoin(SWAP_AMOUNT_IN_MAX, TRON_TOKEN_COLOR_OUT), nonce: bytes(32, 0x0d) },
      },
    ],
    ["tokenOut", { swap: { ...VALID_TRON_SWAP.swap, tokenAddressOut: TRC20 } }],
    ["fee", { swap: { ...VALID_TRON_SWAP.swap, fee: SWAP_FEE + 1n } }],
    ["timestamp", { tronTx: { ...VALID_TRON_SWAP.tronTx, timestamp: 1_699_999_000_000n } }],
    ["expiration", { tronTx: { ...VALID_TRON_SWAP.tronTx, expiration: 1_700_001_201_000n } }],
    [
      "reference block bytes",
      { tronTx: { ...VALID_TRON_SWAP.tronTx, refBlockBytes: Uint8Array.of(0x12, 0x35) } },
    ],
    [
      "reference block hash",
      { tronTx: { ...VALID_TRON_SWAP.tronTx, refBlockHash: bytes(8, 0x57) } },
    ],
  ] as const)(
    "accepts a start that differs from one in flight only in its %s",
    async (_name, delta: Partial<TronSwapCallArgs>) => {
      const { contract, ctx } = await deployInitialised();
      const original = (await queueTronSwap(contract, ctx, VALID_TRON_SWAP)).context;
      const other = (await queueTronSwap(contract, strangerOf(original), { ...COPY, ...delta }))
        .context;
      expect(ledgerOf(other).openTronRequestIds.size()).toBe(2n);
    },
  );

  it("accepts a copy once the original completed, and refunds it on the stale answer", async () => {
    const { contract, ctx } = await deployInitialised();

    // The original: its start burns the coin and mints the fee, its executed swap at
    // Tron height H mints out plus change, and its complete empties the set.
    const original = await tronSwap(contract, ctx, VALID_TRON_SWAP);
    const originalAttested = await attest(
      contract,
      original.context,
      respond(
        MPC_RESPONSE_SECRET,
        original.requestId,
        OutputKind.executed,
        OUTPUT_SWAP,
        TRON_ATTESTED_HEIGHT,
      ),
    );
    const originalSettled = (
      await contract.circuits.completeTronSwap(
        originalAttested,
        original.requestId,
        OUTPUT_SWAP,
        MINT_NONCE,
        CHANGE_NONCE,
      )
    ).context;
    expect(ledgerOf(originalSettled).openTronRequestIds.member(original.requestId)).toBe(false);
    expect(ledgerOf(originalSettled).tronLastSeen).toBe(TRON_ATTESTED_HEIGHT);

    // The copy: accepted, flushed above H and sent under the original's request id.
    const copier = strangerOf(originalSettled);
    const copyStarted = (await queueTronSwap(contract, copier, COPY)).context;
    expect(ledgerOf(copyStarted).openTronRequestIds.member(original.requestId)).toBe(true);
    const copyOut = queuedRequestIndex(ledgerOf(copyStarted), COPY.inIndex);
    const copyFlushed = await flush(contract, copyStarted, [COPY.inIndex], []);
    expect(ledgerOf(copyFlushed).outputRequestBuffer.lookup(copyOut).lastSeen).toBe(
      TRON_ATTESTED_HEIGHT,
    );
    const copySent = (await contract.circuits.sendTronSwap(copyFlushed, copyOut)).context;
    expect(ledgerOf(copySent).bidirectionalTronSwapMap.member(original.requestId)).toBe(true);

    // Tron took the transaction once, so its only answer is the original's, at H: stale,
    // queued as unviable, and the copy's cap is re-minted to the copier, fee kept.
    const copyQueued = (
      await contract.circuits.queueAttestation(
        copySent,
        respond(
          MPC_RESPONSE_SECRET,
          original.requestId,
          OutputKind.executed,
          OUTPUT_SWAP,
          TRON_ATTESTED_HEIGHT,
        ),
      )
    ).context;
    expect(ledgerOf(copyQueued).inputAttestationBuffer.lookup(original.requestId).outputKind).toBe(
      OutputKind.unviable,
    );
    const copyAttested = strangerOf(await flush(contract, copyQueued, [], [original.requestId]));
    const copySettled = (
      await contract.circuits.completeTronSwap(
        copyAttested,
        original.requestId,
        OUTPUT_SWAP_IGNORED,
        MINT_NONCE,
        CHANGE_NONCE,
      )
    ).context;
    expect(shieldedMintsSince(copyAttested, copySettled)).toEqual([
      [TRON_TOKEN_MINT_KEY, SWAP_AMOUNT_IN_MAX],
    ]);
    expect(ledgerOf(copySettled).openTronRequestIds.isEmpty()).toBe(true);
    expect(ledgerOf(copySettled).tronSwapArgsMap.isEmpty()).toBe(true);
  });

  it("an approval and a swap may share a timestamp", async () => {
    const { contract, ctx } = await deployInitialised();
    const queued = (await queueTronApprove(contract, ctx, VALID_TRON_APPROVE)).context;
    const both = (
      await queueTronSwap(contract, queued, { ...VALID_TRON_SWAP, tronTx: VALID_TRON_TX })
    ).context;
    expect(ledgerOf(both).tronSwapArgsMap.member(VALID_TRON_SWAP.inIndex)).toBe(true);
  });

  it("completeTronSwap frees the request id for a later request", async () => {
    const { contract, ctx } = await deployInitialised();
    const { context: sent, requestId } = await tronSwap(contract, ctx, VALID_TRON_SWAP);
    const attested = await attest(
      contract,
      sent,
      respond(
        MPC_RESPONSE_SECRET,
        requestId,
        OutputKind.failed,
        OUTPUT_EMPTY,
        TRON_ATTESTED_HEIGHT,
      ),
    );
    const settled = (
      await contract.circuits.completeTronSwap(
        attested,
        requestId,
        OUTPUT_SWAP_IGNORED,
        MINT_NONCE,
        CHANGE_NONCE,
      )
    ).context;
    expect(ledgerOf(settled).openTronRequestIds.isEmpty()).toBe(true);
    const { context: again, requestId: retryId } = await tronSwap(contract, settled, {
      ...VALID_TRON_SWAP,
      inIndex: 3n,
    });
    expect(ledgerOf(again).openTronRequestIds.member(retryId)).toBe(true);
  });
});

describe("completeTronApprove settle", () => {
  it.each([
    { name: "an executed approve returning true", kind: OutputKind.executed, signed: OUTPUT_TRUE },
    {
      name: "an executed approve returning false",
      kind: OutputKind.executed,
      signed: OUTPUT_FALSE,
    },
    { name: "a reverted approve (failed)", kind: OutputKind.failed, signed: OUTPUT_EMPTY },
    { name: "an expired approve (unviable)", kind: OutputKind.unviable, signed: OUTPUT_EMPTY },
  ])("$name only closes the request and frees its timestamp", async ({ kind, signed }) => {
    const { contract, ctx } = await deployInitialised();
    const { context: sent, requestId } = await tronApprove(contract, ctx, VALID_TRON_APPROVE);
    const attested = await attest(
      contract,
      sent,
      respond(MPC_RESPONSE_SECRET, requestId, kind, signed, TRON_ATTESTED_HEIGHT),
    );
    const presented = kind === OutputKind.executed ? signed : OUTPUT_FALSE;
    const next = (await contract.circuits.completeTronApprove(attested, requestId, presented))
      .context;
    expect(coinsMinted(attested, next)).toEqual([]);
    const state = ledgerOf(next);
    expect(state.bidirectionalTronApproveMap.isEmpty()).toBe(true);
    expect(state.tronApproveArgsMap.isEmpty()).toBe(true);
    expect(state.openTronRequestIds.isEmpty()).toBe(true);
    expect(state.outputRequestBuffer.isEmpty()).toBe(true);
    expect(state.outputAttestationBuffer.isEmpty()).toBe(true);
    expect(state.evictionMap.isEmpty()).toBe(true);
  });

  it("rejects an output other than the attested one", async () => {
    const { contract, ctx } = await deployInitialised();
    const { context: sent, requestId } = await tronApprove(contract, ctx, VALID_TRON_APPROVE);
    const attested = await attest(
      contract,
      sent,
      respond(
        MPC_RESPONSE_SECRET,
        requestId,
        OutputKind.executed,
        OUTPUT_TRUE,
        TRON_ATTESTED_HEIGHT,
      ),
    );
    await expect(
      contract.circuits.completeTronApprove(attested, requestId, OUTPUT_FALSE),
    ).rejects.toThrow(/Output does not match the attestation/);
  });

  it("rejects a caller other than the deployer who started it", async () => {
    const { contract, ctx } = await deployInitialised();
    const { context: sent, requestId } = await tronApprove(contract, ctx, VALID_TRON_APPROVE);
    const attested = await attest(
      contract,
      sent,
      respond(
        MPC_RESPONSE_SECRET,
        requestId,
        OutputKind.executed,
        OUTPUT_TRUE,
        TRON_ATTESTED_HEIGHT,
      ),
    );
    await expect(
      contract.circuits.completeTronApprove(strangerOf(attested), requestId, OUTPUT_TRUE),
    ).rejects.toThrow(/Not the requester/);
  });

  it("rejects before initialise", async () => {
    const { contract, ctx } = await deployContract();
    await expect(
      contract.circuits.completeTronApprove(ctx, bytes(32, 0x5a), OUTPUT_TRUE),
    ).rejects.toThrow(/Not initialised/);
  });
});

describe("Tron swap round-trip", () => {
  it("stores a vault-path exactOutputSingle event on the SunSwap router at the vault's fee limit", async () => {
    const { contract, ctx } = await deployInitialised();
    const { context: sent, outIndex, requestId } = await tronSwap(contract, ctx, VALID_TRON_SWAP);
    const state = sent.callContext.currentQueryContext.state;

    const rawLedger = readSignetRequestsLedgerFromState(state, VAULT_TRON_SWAP_REQUESTS_PATH);
    expect(rawLedger.requestsIndex.size).toBe(1);
    const record = first(rawLedger.requestsIndex.values(), "raw Tron request");
    if (!isTronRequest(record)) {
      throw new Error("expected a Tron request record");
    }
    expect(requestIdHex(calculateRequestId(record))).toBe(requestIdHex(requestId));
    expect(record).toEqual(ledgerOf(sent).bidirectionalTronSwapMap.lookup(requestId));

    const notification = first(
      decodeSignetLogEvents(sent.events, SIGNET_ADDRESS),
      "signet notification event",
    );
    const post = decodeSignBidirectionalEventNotificationPayload(notification.payload);
    expect(requestIdHex(post.requestId)).toBe(requestIdHex(requestId));
    expect(decodeSignBidirectionalNotification(post.event)).toEqual({
      version: 1,
      callerAddress: bytesToHex(hexToBytes(VAULT_ADDRESS)),
      requestsPath: [...VAULT_TRON_SWAP_REQUESTS_PATH],
    });

    expect(record.txParamType).toBe(TxParamType.tronTriggerSmartContract);
    expect(record.path).toEqual(asciiPadded("vault", 32));
    expect(record.keyVersion).toBe(MPC_KEY_VERSION);
    expect(record.algo).toBe(MPCSignatureAlgorithm.ecdsa);
    expect(record.signatureDest).toBe(MPCDestination.unused);
    expect(record.executionDest).toEqual(signetCircuits.tronCaip2Id());
    expect(record.outputDeserializationSchema).toEqual(SWAP_OUTPUT_SCHEMA);
    expect(record.respondSerializationSchema).toEqual(new Uint8Array(0));
    expect(record.txParams).toEqual({
      ...SIGNED_TRON_TX,
      timestamp: VALID_TRON_SWAP.tronTx.timestamp,
      feeLimit: DEFAULT_TRON_FEE_LIMITS.swap,
      contractAddress: Uint8Array.of(0x41, ...SUNSWAP_ROUTER),
      callValue: 0n,
      calldata: {
        is_some: true,
        value: {
          selector: SUNSWAP_EXACT_OUTPUT_SINGLE_SELECTOR,
          noWords: 8n,
          words: [
            evmAddressAbiWord(TRC20),
            evmAddressAbiWord(TRC20_OUT),
            numericAbiWord(SWAP_FEE),
            evmAddressAbiWord(VAULT_EVM),
            numericAbiWord(INT64_MAX),
            numericAbiWord(SWAP_AMOUNT_OUT),
            numericAbiWord(SWAP_AMOUNT_IN_MAX),
            numericAbiWord(0n),
          ],
        },
      },
    });

    const { entry, lastSeen } = ledgerOf(sent).outputRequestBuffer.lookup(outIndex);
    expect(entry).toEqual({
      action: Action.tronSwap,
      chain: Chain.tron,
      useNextVaultAccountNonce: false,
      evmNonce: 0n,
      inIndex: VALID_TRON_SWAP.inIndex,
      commitment: pureCircuits.ownershipCommitment(VALID_TRON_SWAP.inIndex, SECRET_KEY),
      argsHash: expect.any(Uint8Array) as Uint8Array,
    });
    expect(lastSeen).toBe(TRON_START_HEIGHT);
    expect(ledgerOf(sent).tronSwapArgsMap.lookup(VALID_TRON_SWAP.inIndex)).toEqual({
      request: VALID_TRON_SWAP.swap,
      tx: {
        ...SIGNED_TRON_TX,
        timestamp: VALID_TRON_SWAP.tronTx.timestamp,
        feeLimit: DEFAULT_TRON_FEE_LIMITS.swap,
      },
      fee: TRON_TOKEN_FEES.swap,
    });
    expect(ledgerOf(sent).evictionMap.lookup(requestId)).toEqual(outIndex);
    expect(ledgerOf(sent).inputRequestBuffer.isEmpty()).toBe(true);
    expect(ledgerOf(sent).vaultAccountNonce).toBe(0n);
  });

  it("start burns the surrendered coin, principal plus fee, and mints the fee in the Tron token's colour", async () => {
    const { contract, ctx } = await deployInitialised();
    const started = (await queueTronSwap(contract, ctx, VALID_TRON_SWAP)).context;
    const outputs = coinsMinted(ctx, started);

    expect(outputs).toHaveLength(3);
    const burn = first(
      outputs.filter(
        (output) => output.recipient.is_left && output.recipient.left.bytes.every((b) => b === 0),
      ),
      "burn output",
    );
    expect(burn.coinInfo.color).toEqual(TRON_TOKEN_COLOR);
    expect(burn.coinInfo.value).toBe(SWAP_AMOUNT_IN_MAX + TRON_TOKEN_FEES.swap);
    const fee = first(
      outputs.filter(
        (output) =>
          output.recipient.is_left &&
          bytesToHex(output.recipient.left.bytes) === bytesToHex(FEE_RECIPIENT_CPK),
      ),
      "fee output",
    );
    expect(fee.coinInfo).toEqual({
      nonce: pureCircuits.feeMintNonce(VALID_TRON_SWAP.coin.nonce),
      color: TRON_TOKEN_COLOR,
      value: TRON_TOKEN_FEES.swap,
    });
  });

  it("sendTronSwap is permissionless and refuses a second send", async () => {
    const { contract, ctx } = await deployInitialised();
    const queued = (await queueTronSwap(contract, ctx, VALID_TRON_SWAP)).context;
    const outIndex = queuedRequestIndex(ledgerOf(queued), VALID_TRON_SWAP.inIndex);
    const flushed = await flush(contract, queued, [VALID_TRON_SWAP.inIndex], []);
    const sent = (await contract.circuits.sendTronSwap(strangerOf(flushed), outIndex)).context;
    expect(ledgerOf(sent).bidirectionalTronSwapMap.size()).toBe(1n);
    await expect(contract.circuits.sendTronSwap(sent, outIndex)).rejects.toThrow(
      /Request already sent/,
    );
  });

  it("sendTronSwap refuses an index the flush has not moved", async () => {
    const { contract, ctx } = await deployInitialised();
    const queued = (await queueTronSwap(contract, ctx, VALID_TRON_SWAP)).context;
    const outIndex = queuedRequestIndex(ledgerOf(queued), VALID_TRON_SWAP.inIndex);
    await expect(contract.circuits.sendTronSwap(queued, outIndex)).rejects.toThrow(
      /Request not flushed/,
    );
  });
});

describe("Tron swap with a shifted token", () => {
  it("scales calldata to base units and accepts the listing colour for a shifted input", async () => {
    const { contract, ctx } = await deployShifted();
    const args: TronSwapCallArgs = {
      ...VALID_TRON_SWAP,
      swap: { ...VALID_TRON_SWAP.swap, tokenAddressIn: TRC20_SHIFTED },
      coin: tronCoin(SWAP_AMOUNT_IN_MAX + SHIFTED_FEES.swap, SHIFTED_COLOR),
    };
    const { context: sent, requestId } = await tronSwap(contract, ctx, args);
    const record = first(ledgerOf(sent).bidirectionalTronSwapMap, "Tron swap request")[1];
    expect(record.txParams.calldata.value.words[5]).toEqual(numericAbiWord(SWAP_AMOUNT_OUT));
    expect(record.txParams.calldata.value.words[6]).toEqual(
      numericAbiWord(SWAP_AMOUNT_IN_MAX * SHIFTED_FACTOR),
    );
    expect(requestIdHex(requestId)).toHaveLength(64);
  });

  it("mints the bought amount exact under a shifted output colour", async () => {
    const { contract, ctx } = await deployShifted();
    const args: TronSwapCallArgs = {
      ...VALID_TRON_SWAP,
      swap: { ...VALID_TRON_SWAP.swap, tokenAddressOut: TRC20_SHIFTED },
    };
    const { context: sent, requestId } = await tronSwap(contract, ctx, args);
    const attested = await attest(
      contract,
      sent,
      respond(
        MPC_RESPONSE_SECRET,
        requestId,
        OutputKind.executed,
        OUTPUT_SWAP,
        TRON_ATTESTED_HEIGHT,
      ),
    );
    const next = (
      await contract.circuits.completeTronSwap(
        attested,
        requestId,
        OUTPUT_SWAP,
        MINT_NONCE,
        CHANGE_NONCE,
      )
    ).context;
    expect(new Map(shieldedMintsSince(attested, next))).toEqual(
      new Map([
        [SHIFTED_MINT_KEY, SWAP_AMOUNT_OUT],
        [TRON_TOKEN_MINT_KEY, SWAP_AMOUNT_IN_MAX - SWAP_AMOUNT_IN_SPENT],
      ]),
    );
  });

  it("floors change after subtracting the base spend, leaving dust below one unit", async () => {
    const { contract, ctx } = await deployShifted();
    const spentUnits = 1_000n;
    const spentBase = spentUnits * SHIFTED_FACTOR + 503n;
    const args: TronSwapCallArgs = {
      ...VALID_TRON_SWAP,
      swap: { ...VALID_TRON_SWAP.swap, tokenAddressIn: TRC20_SHIFTED },
      coin: tronCoin(SWAP_AMOUNT_IN_MAX + SHIFTED_FEES.swap, SHIFTED_COLOR),
    };
    const { context: sent, requestId } = await tronSwap(contract, ctx, args);
    const output = swapOutput(spentBase);
    const attested = await attest(
      contract,
      sent,
      respond(MPC_RESPONSE_SECRET, requestId, OutputKind.executed, output, TRON_ATTESTED_HEIGHT),
    );
    const next = (
      await contract.circuits.completeTronSwap(
        attested,
        requestId,
        output,
        MINT_NONCE,
        CHANGE_NONCE,
      )
    ).context;
    // The cap scaled back up minus the base spend, floored: flooring the spend
    // first would overstate change by one coin unit here.
    expect(new Map(shieldedMintsSince(attested, next))).toEqual(
      new Map([
        [TRON_TOKEN_OUT_MINT_KEY, SWAP_AMOUNT_OUT],
        [SHIFTED_MINT_KEY, SWAP_AMOUNT_IN_MAX - spentUnits - 1n],
      ]),
    );
  });

  it("refuses an attested spend above the scaled cap", async () => {
    const { contract, ctx } = await deployShifted();
    const args: TronSwapCallArgs = {
      ...VALID_TRON_SWAP,
      swap: { ...VALID_TRON_SWAP.swap, tokenAddressIn: TRC20_SHIFTED },
      coin: tronCoin(SWAP_AMOUNT_IN_MAX + SHIFTED_FEES.swap, SHIFTED_COLOR),
    };
    const { context: sent, requestId } = await tronSwap(contract, ctx, args);
    const output = swapOutput(SWAP_AMOUNT_IN_MAX * SHIFTED_FACTOR + 1n);
    const attested = await attest(
      contract,
      sent,
      respond(MPC_RESPONSE_SECRET, requestId, OutputKind.executed, output, TRON_ATTESTED_HEIGHT),
    );
    await expect(
      contract.circuits.completeTronSwap(attested, requestId, output, MINT_NONCE, CHANGE_NONCE),
    ).rejects.toThrow(/Amount spent exceeds amountInMaximum/);
  });

  it.each([
    [
      "its unshifted colour",
      hexToBytes(
        rawTokenType(pureCircuits.vaultTronTokenDomainSeparator(TRC20_SHIFTED), VAULT_ADDRESS),
      ),
    ],
    [
      "its colour at another factor",
      hexToBytes(rawTokenType(pureCircuits.tronCoinColour(TRC20_SHIFTED, 10n), VAULT_ADDRESS)),
    ],
  ])("refuses a shifted input coin in %s", async (_name, colour) => {
    const { contract, ctx } = await deployShifted();
    await expect(
      queueTronSwap(contract, ctx, {
        ...VALID_TRON_SWAP,
        swap: { ...VALID_TRON_SWAP.swap, tokenAddressIn: TRC20_SHIFTED },
        coin: tronCoin(SWAP_AMOUNT_IN_MAX + SHIFTED_FEES.swap, colour),
      }),
    ).rejects.toThrow(/Coin is not the vault token for tokenAddressIn/);
  });
});

interface TronSwapRejectionCase {
  name: string;
  args: TronSwapCallArgs;
  throws: RegExp;
}

const TRON_SWAP_REJECTION_CASES: TronSwapRejectionCase[] = [
  {
    name: "an input TRC-20 the vault does not allow",
    args: { ...VALID_TRON_SWAP, swap: { ...VALID_TRON_SWAP.swap, tokenAddressIn: UNLISTED_TRC20 } },
    throws: /TRC-20 not allowed/,
  },
  {
    name: "an output TRC-20 the vault does not allow",
    args: {
      ...VALID_TRON_SWAP,
      swap: { ...VALID_TRON_SWAP.swap, tokenAddressOut: UNLISTED_TRC20 },
    },
    throws: /TRC-20 not allowed/,
  },
  {
    name: "a zero output TRC-20 address",
    args: { ...VALID_TRON_SWAP, swap: { ...VALID_TRON_SWAP.swap, tokenAddressOut: ZERO_ADDRESS } },
    throws: /TRC-20 not allowed/,
  },
  {
    name: "a zero amountOut",
    args: { ...VALID_TRON_SWAP, swap: { ...VALID_TRON_SWAP.swap, amountOut: 0n } },
    throws: /amountOut must be positive/,
  },
  {
    name: "a zero amountInMaximum",
    args: {
      ...VALID_TRON_SWAP,
      swap: { ...VALID_TRON_SWAP.swap, amountInMaximum: 0n },
      coin: tronCoin(TRON_TOKEN_FEES.swap),
    },
    throws: /amountInMaximum must be positive/,
  },
  {
    name: "an amountOut above Uint<64> max (unmintable)",
    args: { ...VALID_TRON_SWAP, swap: { ...VALID_TRON_SWAP.swap, amountOut: UINT64_MAX + 1n } },
    throws: /amountOut exceeds Uint<64> max/,
  },
  {
    name: "an amountInMaximum above Uint<64> max (unrefundable)",
    args: {
      ...VALID_TRON_SWAP,
      swap: { ...VALID_TRON_SWAP.swap, amountInMaximum: UINT64_MAX + 1n },
      coin: tronCoin(UINT64_MAX + 1n),
    },
    throws: /amountInMaximum exceeds Uint<64> max/,
  },
  {
    name: "a coin of the output TRC-20's vault token",
    args: {
      ...VALID_TRON_SWAP,
      coin: tronCoin(SWAP_AMOUNT_IN_MAX + TRON_TOKEN_FEES.swap, TRON_TOKEN_COLOR_OUT),
    },
    throws: /Coin is not the vault token for tokenAddressIn/,
  },
  {
    name: "a coin worth amountInMaximum without the fee",
    args: { ...VALID_TRON_SWAP, coin: tronCoin(SWAP_AMOUNT_IN_MAX) },
    throws: /Coin value must equal amountInMaximum plus fee/,
  },
  {
    name: "an expiration equal to the timestamp",
    args: {
      ...VALID_TRON_SWAP,
      tronTx: { ...VALID_TRON_SWAP.tronTx, timestamp: EXPIRATION_SECONDS * 1000n },
    },
    throws: /Tron expiration must follow its timestamp/,
  },
  {
    name: "an expiration above int64",
    args: {
      ...VALID_TRON_SWAP,
      tronTx: { ...VALID_TRON_SWAP.tronTx, expiration: INT64_MAX + 1n },
    },
    throws: /Tron expiration exceeds int64/,
  },
];

describe("Tron swap validation", () => {
  it.each(TRON_SWAP_REJECTION_CASES)("rejects $name", async ({ args, throws }) => {
    const { contract, ctx } = await deployInitialised();
    await expect(queueTronSwap(contract, ctx, args)).rejects.toThrow(throws);
  });

  it("rejects before initialise", async () => {
    const { contract, ctx } = await deployContract();
    await expect(queueTronSwap(contract, ctx, VALID_TRON_SWAP)).rejects.toThrow(/Not initialised/);
  });

  it("rejects while the SunSwap router is the zero address", async () => {
    const { contract, ctx } = await deployInitialisedWith(ZERO_ADDRESS);
    await expect(queueTronSwap(contract, ctx, VALID_TRON_SWAP)).rejects.toThrow(
      /SunSwap router not set/,
    );
  });

  it("rejects an index the flush freed while its args stay in tronSwapArgsMap", async () => {
    const { contract, ctx } = await deployInitialised();
    const queued = (await queueTronSwap(contract, ctx, VALID_TRON_SWAP)).context;
    const flushed = await flush(contract, queued, [VALID_TRON_SWAP.inIndex], []);
    await expect(
      queueTronSwap(contract, flushed, {
        ...VALID_TRON_SWAP,
        tronTx: { ...VALID_TRON_SWAP.tronTx, timestamp: VALID_TRON_SWAP.tronTx.timestamp + 5n },
      }),
    ).rejects.toThrow(/Index already in use/);
  });
});

interface TronSwapVerdictCase {
  name: string;
  outputKind: OutputKind;
  signedOutput: Uint8Array;
  presentedOutput: Uint8Array;
  mints: [string, bigint][];
  coins: ReturnType<typeof coinsMinted>;
}

const TRON_SWAP_VERDICT_CASES: TronSwapVerdictCase[] = [
  {
    name: "an executed swap mints amountOut of the bought token and the unspent change",
    outputKind: OutputKind.executed,
    signedOutput: OUTPUT_SWAP,
    presentedOutput: OUTPUT_SWAP,
    mints: [
      [TRON_TOKEN_OUT_MINT_KEY, SWAP_AMOUNT_OUT],
      [TRON_TOKEN_MINT_KEY, SWAP_AMOUNT_IN_MAX - SWAP_AMOUNT_IN_SPENT],
    ],
    coins: [
      {
        coinInfo: { nonce: MINT_NONCE, color: TRON_TOKEN_COLOR_OUT, value: SWAP_AMOUNT_OUT },
        recipient: TO_CALLER,
      },
      {
        coinInfo: {
          nonce: CHANGE_NONCE,
          color: TRON_TOKEN_COLOR,
          value: SWAP_AMOUNT_IN_MAX - SWAP_AMOUNT_IN_SPENT,
        },
        recipient: TO_CALLER,
      },
    ],
  },
  {
    name: "an exact spend mints amountOut and a zero-value change coin",
    outputKind: OutputKind.executed,
    signedOutput: swapOutput(SWAP_AMOUNT_IN_MAX),
    presentedOutput: swapOutput(SWAP_AMOUNT_IN_MAX),
    mints: [[TRON_TOKEN_OUT_MINT_KEY, SWAP_AMOUNT_OUT]],
    coins: [
      {
        coinInfo: { nonce: MINT_NONCE, color: TRON_TOKEN_COLOR_OUT, value: SWAP_AMOUNT_OUT },
        recipient: TO_CALLER,
      },
      {
        coinInfo: { nonce: CHANGE_NONCE, color: TRON_TOKEN_COLOR, value: 0n },
        recipient: TO_CALLER,
      },
    ],
  },
  {
    name: "a reverted swap (failed) re-mints the surrendered amountInMaximum",
    outputKind: OutputKind.failed,
    signedOutput: OUTPUT_EMPTY,
    presentedOutput: OUTPUT_SWAP_IGNORED,
    mints: [[TRON_TOKEN_MINT_KEY, SWAP_AMOUNT_IN_MAX]],
    coins: [
      {
        coinInfo: { nonce: MINT_NONCE, color: TRON_TOKEN_COLOR, value: SWAP_AMOUNT_IN_MAX },
        recipient: TO_CALLER,
      },
    ],
  },
  {
    name: "an expired swap (unviable) re-mints the surrendered amountInMaximum",
    outputKind: OutputKind.unviable,
    signedOutput: OUTPUT_EMPTY,
    presentedOutput: OUTPUT_SWAP_IGNORED,
    mints: [[TRON_TOKEN_MINT_KEY, SWAP_AMOUNT_IN_MAX]],
    coins: [
      {
        coinInfo: { nonce: MINT_NONCE, color: TRON_TOKEN_COLOR, value: SWAP_AMOUNT_IN_MAX },
        recipient: TO_CALLER,
      },
    ],
  },
];

describe("completeTronSwap settle", () => {
  it.each(TRON_SWAP_VERDICT_CASES)(
    "$name and consumes the request",
    async ({ outputKind, signedOutput, presentedOutput, mints, coins }) => {
      const { contract, ctx } = await deployInitialised();
      const { context: sent, requestId } = await tronSwap(contract, ctx, VALID_TRON_SWAP);
      const attested = await attest(
        contract,
        sent,
        respond(MPC_RESPONSE_SECRET, requestId, outputKind, signedOutput, TRON_ATTESTED_HEIGHT),
      );

      const next = (
        await contract.circuits.completeTronSwap(
          attested,
          requestId,
          presentedOutput,
          MINT_NONCE,
          CHANGE_NONCE,
        )
      ).context;

      expect(new Map(shieldedMintsSince(attested, next))).toEqual(new Map(mints));
      expect(coinsMinted(attested, next)).toEqual(coins);
      const state = ledgerOf(next);
      expect(state.bidirectionalTronSwapMap.isEmpty()).toBe(true);
      expect(state.tronSwapArgsMap.isEmpty()).toBe(true);
      expect(state.openTronRequestIds.isEmpty()).toBe(true);
      expect(state.outputRequestBuffer.isEmpty()).toBe(true);
      expect(state.outputAttestationBuffer.isEmpty()).toBe(true);
      expect(state.evictionMap.isEmpty()).toBe(true);
      expect(state.tronLastSeen).toBe(TRON_ATTESTED_HEIGHT);
      expect(state.globalLastSeen).toBe(EVM_START_HEIGHT);
    },
  );

  it.each(TRON_SWAP_VERDICT_CASES)(
    "rejects a caller other than the swapper when $name",
    async ({ outputKind, signedOutput, presentedOutput }) => {
      const { contract, ctx } = await deployInitialised();
      const { context: sent, requestId } = await tronSwap(contract, ctx, VALID_TRON_SWAP);
      const attested = await attest(
        contract,
        sent,
        respond(MPC_RESPONSE_SECRET, requestId, outputKind, signedOutput, TRON_ATTESTED_HEIGHT),
      );
      await expect(
        contract.circuits.completeTronSwap(
          strangerOf(attested),
          requestId,
          presentedOutput,
          MINT_NONCE,
          CHANGE_NONCE,
        ),
      ).rejects.toThrow(/Not the requester/);
    },
  );

  it("rejects an amountIn other than the attested one", async () => {
    const { contract, ctx } = await deployInitialised();
    const { context: sent, requestId } = await tronSwap(contract, ctx, VALID_TRON_SWAP);
    const attested = await attest(
      contract,
      sent,
      respond(
        MPC_RESPONSE_SECRET,
        requestId,
        OutputKind.executed,
        OUTPUT_SWAP,
        TRON_ATTESTED_HEIGHT,
      ),
    );
    await expect(
      contract.circuits.completeTronSwap(
        attested,
        requestId,
        swapOutput(1n),
        MINT_NONCE,
        CHANGE_NONCE,
      ),
    ).rejects.toThrow(/Output does not match the attestation/);
  });

  it("rejects a changeNonce equal to mintNonce on an executed swap", async () => {
    const { contract, ctx } = await deployInitialised();
    const { context: sent, requestId } = await tronSwap(contract, ctx, VALID_TRON_SWAP);
    const attested = await attest(
      contract,
      sent,
      respond(
        MPC_RESPONSE_SECRET,
        requestId,
        OutputKind.executed,
        OUTPUT_SWAP,
        TRON_ATTESTED_HEIGHT,
      ),
    );
    await expect(
      contract.circuits.completeTronSwap(attested, requestId, OUTPUT_SWAP, MINT_NONCE, MINT_NONCE),
    ).rejects.toThrow(/changeNonce must differ from mintNonce/);
  });

  it("queueAttestation records an attestation at or below the swap's Tron lastSeen as unviable", async () => {
    const { contract, ctx } = await deployInitialised();
    const { context: sent, requestId } = await tronSwap(contract, ctx, VALID_TRON_SWAP);
    const queued = (
      await contract.circuits.queueAttestation(
        sent,
        respond(
          MPC_RESPONSE_SECRET,
          requestId,
          OutputKind.executed,
          OUTPUT_SWAP,
          TRON_START_HEIGHT,
        ),
      )
    ).context;
    expect(ledgerOf(queued).inputAttestationBuffer.lookup(requestId).outputKind).toBe(
      OutputKind.unviable,
    );
  });

  it("settles once: a second completeTronSwap for the same request rejects", async () => {
    const { contract, ctx } = await deployInitialised();
    const { context: sent, requestId } = await tronSwap(contract, ctx, VALID_TRON_SWAP);
    const attested = await attest(
      contract,
      sent,
      respond(
        MPC_RESPONSE_SECRET,
        requestId,
        OutputKind.failed,
        OUTPUT_EMPTY,
        TRON_ATTESTED_HEIGHT,
      ),
    );
    const next = (
      await contract.circuits.completeTronSwap(
        attested,
        requestId,
        OUTPUT_SWAP_IGNORED,
        MINT_NONCE,
        CHANGE_NONCE,
      )
    ).context;
    await expect(
      contract.circuits.completeTronSwap(
        next,
        requestId,
        OUTPUT_SWAP_IGNORED,
        MINT_NONCE,
        CHANGE_NONCE,
      ),
    ).rejects.toThrow(/Request not sent/);
  });

  it("completeTronSwap rejects a Tron approve's request id, and completeTronApprove a Tron swap's", async () => {
    const { contract, ctx } = await deployInitialised();
    const approved = await tronApprove(contract, ctx, VALID_TRON_APPROVE);
    const swapped = await tronSwap(contract, approved.context, VALID_TRON_SWAP);
    const approveQueued = (
      await contract.circuits.queueAttestation(
        swapped.context,
        respond(
          MPC_RESPONSE_SECRET,
          approved.requestId,
          OutputKind.executed,
          OUTPUT_TRUE,
          TRON_ATTESTED_HEIGHT,
        ),
      )
    ).context;
    const bothQueued = (
      await contract.circuits.queueAttestation(
        approveQueued,
        respond(
          MPC_RESPONSE_SECRET,
          swapped.requestId,
          OutputKind.executed,
          OUTPUT_SWAP,
          TRON_ATTESTED_HEIGHT,
        ),
      )
    ).context;
    const attested = await flush(contract, bothQueued, [], [approved.requestId, swapped.requestId]);

    await expect(
      contract.circuits.completeTronSwap(
        attested,
        approved.requestId,
        OUTPUT_SWAP,
        MINT_NONCE,
        CHANGE_NONCE,
      ),
    ).rejects.toThrow(/Wrong action/);
    await expect(
      contract.circuits.completeTronApprove(attested, swapped.requestId, OUTPUT_TRUE),
    ).rejects.toThrow(/Wrong action/);
  });

  it("rejects before initialise", async () => {
    const { contract, ctx } = await deployContract();
    await expect(
      contract.circuits.completeTronSwap(
        ctx,
        bytes(32, 0x5a),
        OUTPUT_SWAP_IGNORED,
        MINT_NONCE,
        CHANGE_NONCE,
      ),
    ).rejects.toThrow(/Not initialised/);
  });
});

describe("send at any block time", () => {
  // VALID_TRON_SWAP expires at NOW + 1200 s. The send compares no window with the
  // block time: a send after the window closed is attested unviable and refunded.
  it.each([
    ["a second before the expiration", Number(EXPIRATION_SECONDS) - 1],
    ["after the expiration", AFTER_EXPIRATION],
    ["a day after the expiration", Number(EXPIRATION_SECONDS) + DAY],
    ["over 24 h before the expiration", Number(EXPIRATION_SECONDS) - DAY - 1],
  ] as const)("sendTronSwap admits a send %s", async (_name, blockTime) => {
    const { contract, ctx } = await deployInitialised();
    const queued = (await queueTronSwap(contract, ctx, VALID_TRON_SWAP)).context;
    const outIndex = queuedRequestIndex(ledgerOf(queued), VALID_TRON_SWAP.inIndex);
    const flushed = atTime(await flush(contract, queued, [VALID_TRON_SWAP.inIndex], []), blockTime);
    const sent = (await contract.circuits.sendTronSwap(flushed, outIndex)).context;
    expect(ledgerOf(sent).bidirectionalTronSwapMap.size()).toBe(1n);
  });

  it("sendTronApprove admits a send after the expiration", async () => {
    const { contract, ctx } = await deployInitialised();
    const queued = (await queueTronApprove(contract, ctx, VALID_TRON_APPROVE)).context;
    const outIndex = queuedRequestIndex(ledgerOf(queued), VALID_TRON_APPROVE.inIndex);
    const flushed = atTime(
      await flush(contract, queued, [VALID_TRON_APPROVE.inIndex], []),
      AFTER_EXPIRATION,
    );
    const sent = (await contract.circuits.sendTronApprove(flushed, outIndex)).context;
    expect(ledgerOf(sent).bidirectionalTronApproveMap.size()).toBe(1n);
  });
});

describe("startTronSwap: any window", () => {
  // The start compares no window with the block time: only the fields Tron cannot encode
  // are refused (the int64 and timestamp rows above).
  const ms = (seconds: number, millis = 0): bigint => BigInt(seconds) * 1000n + BigInt(millis);
  it.each([
    [
      "a window that closed a day before the block",
      ms(NOW_SECONDS - DAY - 10),
      ms(NOW_SECONDS - DAY),
    ],
    ["a window closing at the block", ms(NOW_SECONDS - 5), ms(NOW_SECONDS)],
    [
      "a window closing a millisecond after its timestamp",
      ms(NOW_SECONDS - 5),
      ms(NOW_SECONDS - 5, 1),
    ],
    [
      "a window closing more than 24 h after the block",
      ms(NOW_SECONDS - 5),
      ms(NOW_SECONDS + DAY + 1),
    ],
    ["a window opening a day after the block", ms(NOW_SECONDS + DAY), ms(NOW_SECONDS + 2 * DAY)],
  ] as const)("admits %s", async (_name, timestamp, expiration) => {
    const { contract, ctx } = await deployInitialised();
    const started = (
      await queueTronSwap(contract, ctx, {
        ...VALID_TRON_SWAP,
        tronTx: { ...VALID_TRON_SWAP.tronTx, timestamp, expiration },
      })
    ).context;
    const stored = ledgerOf(started).tronSwapArgsMap.lookup(VALID_TRON_SWAP.inIndex);
    expect([stored.tx.timestamp, stored.tx.expiration]).toEqual([timestamp, expiration]);
  });
});

describe("completeTronSwap settles a late send", () => {
  it("refunds a swap sent after its expiration and attested unviable, keeping the fee", async () => {
    const { contract, ctx } = await deployInitialised();
    const queued = (await queueTronSwap(contract, ctx, VALID_TRON_SWAP)).context;
    const outIndex = queuedRequestIndex(ledgerOf(queued), VALID_TRON_SWAP.inIndex);
    const flushed = await flush(contract, queued, [VALID_TRON_SWAP.inIndex], []);
    const sent = (await contract.circuits.sendTronSwap(atTime(flushed, AFTER_EXPIRATION), outIndex))
      .context;
    const requestId = first(ledgerOf(sent).bidirectionalTronSwapMap, "Tron swap request")[0];
    const attested = await attest(
      contract,
      sent,
      respond(
        MPC_RESPONSE_SECRET,
        requestId,
        OutputKind.unviable,
        OUTPUT_EMPTY,
        TRON_ATTESTED_HEIGHT,
      ),
    );
    const before = atTime(attested, AFTER_EXPIRATION + DAY);
    const settled = (
      await contract.circuits.completeTronSwap(
        before,
        requestId,
        OUTPUT_SWAP_IGNORED,
        MINT_NONCE,
        CHANGE_NONCE,
      )
    ).context;

    expect(
      coinsMinted(before, settled).map(({ coinInfo, recipient }) => [
        coinInfo.color,
        coinInfo.value,
        recipient.left.bytes,
      ]),
    ).toEqual([[TRON_TOKEN_COLOR, SWAP_AMOUNT_IN_MAX, hexToBytes(CPK)]]);
    const state = ledgerOf(settled);
    expect(state.tronSwapArgsMap.isEmpty()).toBe(true);
    expect(state.openTronRequestIds.isEmpty()).toBe(true);
  });
});

describe("startReplaceNonce", () => {
  it.each([
    { name: "a Tron approve", action: Action.tronApprove },
    { name: "a Tron swap", action: Action.tronSwap },
  ])("refuses $name: it holds no vault nonce", async ({ action }) => {
    const { contract, ctx } = await deployInitialised();
    const { context: sent, requestId } = await tronSwap(contract, ctx, VALID_TRON_SWAP);
    await expect(contract.circuits.startReplaceNonce(sent, 77n, requestId, action)).rejects.toThrow(
      /Tron request has no vault nonce/,
    );
  });
});
