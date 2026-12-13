import { readFileSync } from "node:fs";

import {
  ChargedState,
  type CircuitContext,
  createCircuitContext,
  createConstructorContext,
  type EncodedShieldedCoinInfo,
  type EncodedZswapLocalState,
  rawTokenType,
  sampleContractAddress,
  StateValue,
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
  numericAbiWord,
  OutputKind,
  pureCircuits as signetCircuits,
  readSignetRequestsLedgerFromState,
  requestIdBytes,
  requestIdHex,
  type RespondBidirectionalEvent,
  respondBidirectionalEventToCircuitInput,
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
  flushedRequestIndex,
  flushSlots,
  ledger,
  pureCircuits,
  queuedRequestIndex,
  VAULT_TRON_WITHDRAW_REQUESTS_PATH,
  type VaultPrivateState,
  type VaultTronFeeLimits,
  witnesses,
} from "../src/index.ts";
import { compiledFieldIndex } from "./compiled-ledger.ts";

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
const EVM_ATTESTED_HEIGHT = 101n;
const TRON_START_HEIGHT = 5_000n;
const TRON_ATTESTED_HEIGHT = 5_001n;

const SIGNET_ADDRESS = sampleContractAddress();
const BLOCK_HASH = "0".repeat(64);
const VAULT_ADDRESS = sampleContractAddress();
const VAULT_ADDRESS_BYTES = hexToBytes(VAULT_ADDRESS);

const VAULT_EVM = bytes(20, 0xee);
const ROUTER = bytes(20, 0x11);
const STATA_UNDERLYING = bytes(20, 0xdd);
const STATA_TOKEN = bytes(20, 0xcc);
const ERC20 = bytes(20, 0xaa);
const TRC20 = bytes(20, 0x7a);
const UNLISTED_TRC20 = bytes(20, 0x99);
const TRON_USDT = bytes(20, 0x75);
const DEST_TRON = bytes(20, 0x77);
// An 18-decimal TRC-20 listed at a 10^12 shift (6-decimal coins), and a 12-decimal one at
// 10^6.
const SHIFTED_TRC20 = bytes(20, 0x5a);
const MICRO_SHIFTED_TRC20 = bytes(20, 0x6b);
const CHAIN_ID = 11155111n;
const NO_FEES = { withdraw: 0n, swap: 0n, supply: 0n, redeem: 0n };
const TRON_TOKEN_FEES = { withdraw: 71n, swap: 73n, supply: 79n, redeem: 83n };
const SHIFTED_TOKEN_FEES = { withdraw: 3n, swap: 5n, supply: 7n, redeem: 11n };
const UNSHIFTED = 1n;
const SHIFT_12 = 10n ** 12n;
const SHIFT_6 = 10n ** 6n;
const FEE_RECIPIENT_CPK = bytes(32, 0xfe);
const AMOUNT = 1_000_000n;
const UINT64_MAX = 18446744073709551615n;
const INT64_MAX = 9223372036854775807n;
const MINT_NONCE = bytes(32, 0x2e);
const ERC20_TRANSFER_SELECTOR = new Uint8Array([0xa9, 0x05, 0x9c, 0xbb]);
const VAULT_OUTPUT_SCHEMA = new TextEncoder().encode('[{"name":"success","type":"bool"}]');
const DEFAULT_TRON_FEE_LIMIT = 100_000_000n;
// Every action's fee limit distinct, so a start reading another action's limit shows.
const DISTINCT_TRON_FEE_LIMITS: VaultTronFeeLimits = {
  withdraw: 42_000_000n,
  approve: 43_000_000n,
  swap: 44_000_000n,
  supply: 45_000_000n,
  redeem: 46_000_000n,
};

// Every context runs in a block at NOW unless a test moves it (see `atBlockTime`).
const NOW = 1_800_000_000;
const DAY = 86_400;

const ms = (seconds: number, millis = 0): bigint => BigInt(seconds) * 1000n + BigInt(millis);

const colourOf = (domainSeparator: Uint8Array) =>
  hexToBytes(rawTokenType(domainSeparator, VAULT_ADDRESS));
const TRON_TOKEN_COLOR = colourOf(pureCircuits.vaultTronTokenDomainSeparator(TRC20));
const TRC20_MINT_KEY = bytesToHex(pureCircuits.vaultTronTokenDomainSeparator(TRC20));
const TRON_USDT_COLOR = colourOf(pureCircuits.vaultTronTokenDomainSeparator(TRON_USDT));
const SHIFTED_COLOR = colourOf(pureCircuits.tronCoinColour(SHIFTED_TRC20, SHIFT_12));
const ERC20_COLOR = colourOf(pureCircuits.vaultTokenDomainSeparator(ERC20));

const vaultCoin = (
  value: bigint,
  color: Uint8Array = TRON_TOKEN_COLOR,
): EncodedShieldedCoinInfo => ({
  nonce: bytes(32, 0x0c),
  color,
  value,
});

/** A Tron withdrawal's `startTronWithdraw` arguments, in circuit order. */
interface TronWithdrawCallArgs {
  inIndex: bigint;
  withdraw: { tokenAddress: Uint8Array; amount: bigint; destTronAddress: Uint8Array };
  tronTx: {
    refBlockBytes: Uint8Array;
    refBlockHash: Uint8Array;
    timestamp: bigint;
    expiration: bigint;
  };
  coin: EncodedShieldedCoinInfo;
}

/**
 * Known-good Tron withdraw call args, the base every test varies from: an hour-long window
 * opened five seconds before the block. NEVER mutate; spread with the delta inline.
 */
const VALID_TRON_WITHDRAW: TronWithdrawCallArgs = {
  inIndex: 21n,
  withdraw: { tokenAddress: TRC20, amount: AMOUNT, destTronAddress: DEST_TRON },
  tronTx: {
    refBlockBytes: Uint8Array.of(0x12, 0x34),
    refBlockHash: bytes(8, 0x56),
    timestamp: ms(NOW - 5),
    expiration: ms(NOW + 3600, 250),
  },
  coin: vaultCoin(AMOUNT + TRON_TOKEN_FEES.withdraw),
};

// A block time after VALID_TRON_WITHDRAW's expiration (NOW + 3600 s and 250 ms).
const AFTER_EXPIRATION = NOW + 3601;

const VALID_USDT_WITHDRAW: TronWithdrawCallArgs = {
  ...VALID_TRON_WITHDRAW,
  inIndex: 22n,
  withdraw: { ...VALID_TRON_WITHDRAW.withdraw, tokenAddress: TRON_USDT },
  coin: vaultCoin(AMOUNT, TRON_USDT_COLOR),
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

const contextOf = (state: unknown, secretKey: Uint8Array, time: number): VaultContext =>
  createCircuitContext({
    circuitId: "startTronWithdraw",
    contractAddress: VAULT_ADDRESS,
    coinPublicKeyOrZswapState: CPK,
    contractState: state as never,
    privateState: createVaultPrivateState(secretKey),
    parentBlockHash: BLOCK_HASH,
    crossContract: signetCrossContract,
    time,
  });

/** The vault's state in a new transaction, run by `secretKey` in a block at `time`. */
const atBlockTime = (ctx: VaultContext, time: number, secretKey = SECRET_KEY): VaultContext =>
  contextOf(ctx.callContext.currentQueryContext.state, secretKey, time);

const stranger = (ctx: VaultContext): VaultContext => atBlockTime(ctx, NOW, OTHER_SECRET_KEY);

const ledgerOf = (ctx: VaultContext) => ledger(ctx.callContext.currentQueryContext.state);

const deployInitialised = async () => {
  const contract = new Contract<VaultPrivateState>(witnesses);
  const { currentContractState } = await contract.initialState(
    createConstructorContext<VaultPrivateState>(createVaultPrivateState(SECRET_KEY), CPK),
    DEPLOYER_COMMITMENT,
    { bytes: hexToBytes(SIGNET_ADDRESS) },
  );
  let next = (
    await contract.circuits.initialise(
      contextOf(currentContractState, SECRET_KEY, NOW),
      VAULT_EVM,
      ROUTER,
      STATA_UNDERLYING,
      STATA_TOKEN,
      CHAIN_ID,
      MPC_RESPONSE_KEY,
      MPC_KEY_VERSION,
      EVM_START_HEIGHT,
      TRON_START_HEIGHT,
      TRON_USDT,
      bytes(20, 0),
      NO_FEES,
      NO_FEES,
      { bytes: FEE_RECIPIENT_CPK },
      bytes(32, 0xef),
    )
  ).context;
  next = (await contract.circuits.addAllowedToken(next, ERC20, NO_FEES)).context;
  next = (await contract.circuits.addAllowedTronToken(next, TRC20, TRON_TOKEN_FEES, UNSHIFTED))
    .context;
  next = (await contract.circuits.addAllowedTronToken(next, TRON_USDT, NO_FEES, UNSHIFTED)).context;
  return { contract, ctx: next };
};

const flush = async (
  contract: Contract<VaultPrivateState>,
  ctx: VaultContext,
  inIndexes: readonly bigint[],
  requestIds: readonly Uint8Array[],
): Promise<VaultContext> =>
  (await contract.circuits.flushQueue(ctx, flushSlots(inIndexes, requestIds))).context;

const startTronWithdraw = (
  contract: Contract<VaultPrivateState>,
  ctx: VaultContext,
  args: TronWithdrawCallArgs,
) => contract.circuits.startTronWithdraw(ctx, args.inIndex, args.withdraw, args.tronTx, args.coin);

/** Start and flush a Tron withdrawal: the arrange step of every send test. */
const flushedTronWithdraw = async (
  contract: Contract<VaultPrivateState>,
  ctx: VaultContext,
  args: TronWithdrawCallArgs,
) => {
  const started = (await startTronWithdraw(contract, ctx, args)).context;
  const outIndex = queuedRequestIndex(ledgerOf(started), args.inIndex);
  const flushed = await flush(contract, started, [args.inIndex], []);
  return { context: flushed, outIndex };
};

/** Start, flush and send a Tron withdrawal, returning its request id. */
const sentTronWithdraw = async (
  contract: Contract<VaultPrivateState>,
  ctx: VaultContext,
  args: TronWithdrawCallArgs,
) => {
  const { context: flushed, outIndex } = await flushedTronWithdraw(contract, ctx, args);
  const sent = (await contract.circuits.sendTronWithdraw(flushed, outIndex)).context;
  const requestId = [...ledgerOf(sent).bidirectionalTronWithdrawMap]
    .map(([id]) => id)
    .filter((id) => !ledgerOf(flushed).bidirectionalTronWithdrawMap.member(id));
  return { context: sent, outIndex, requestId: first(requestId, "new Tron withdraw request") };
};

const respond = (
  requestId: Uint8Array,
  outputKind: OutputKind,
  serializedOutput: Uint8Array,
  blockHeight: bigint,
): RespondBidirectionalEvent =>
  respondBidirectionalEventToCircuitInput(
    attestRespondBidirectional(
      { requestId, blockHeight, outputKind, serializedOutput },
      MPC_RESPONSE_SECRET,
    ),
  );

const attest = async (
  contract: Contract<VaultPrivateState>,
  ctx: VaultContext,
  attestation: RespondBidirectionalEvent,
): Promise<VaultContext> => {
  const queued = (await contract.circuits.queueAttestation(ctx, attestation)).context;
  return flush(contract, queued, [], [attestation.requestId]);
};

const coinsMinted = (before: VaultContext, settled: VaultContext) => {
  const beforeState = before.callContext.currentZswapLocalState;
  const settledState = settled.callContext.currentZswapLocalState;
  if (!beforeState || !settledState) {
    throw new Error("expected zswap local state on the circuit context");
  }
  return settledState.outputs.slice(beforeState.outputs.length);
};

const shieldedMintsSince = (before: VaultContext, settled: VaultContext): [string, bigint][] => {
  const earlier = before.callContext.currentQueryContext.effects.shieldedMints;
  return [...settled.callContext.currentQueryContext.effects.shieldedMints.entries()]
    .map(([token, amount]): [string, bigint] => [token, amount - (earlier.get(token) ?? 0n)])
    .filter(([, amount]) => amount !== 0n);
};

const zswapOutputs = (ctx: VaultContext): EncodedZswapLocalState["outputs"] => {
  const state = ctx.callContext.currentZswapLocalState;
  if (!state) throw new Error("expected zswap local state on the circuit context");
  return state.outputs;
};

const OUTPUT_EMPTY = new Uint8Array(0);
const OUTPUT_TRUE = Uint8Array.of(1);
const OUTPUT_FALSE = Uint8Array.of(0);
const OUTPUT_IGNORED = new Uint8Array(1);

describe("startTronWithdraw", () => {
  it("queues a Tron entry with the withdrawer's window and the vault's fee limit", async () => {
    const { contract, ctx } = await deployInitialised();
    const started = (await startTronWithdraw(contract, ctx, VALID_TRON_WITHDRAW)).context;
    const state = ledgerOf(started);

    expect(state.inputRequestBuffer.lookup(VALID_TRON_WITHDRAW.inIndex)).toEqual({
      action: Action.tronWithdraw,
      chain: Chain.tron,
      useNextVaultAccountNonce: false,
      evmNonce: 0n,
      inIndex: VALID_TRON_WITHDRAW.inIndex,
      commitment: pureCircuits.ownershipCommitment(VALID_TRON_WITHDRAW.inIndex, SECRET_KEY),
      argsHash: expect.any(Uint8Array) as Uint8Array,
    });
    expect(state.tronWithdrawArgsMap.lookup(VALID_TRON_WITHDRAW.inIndex)).toEqual({
      request: VALID_TRON_WITHDRAW.withdraw,
      tx: { ...VALID_TRON_WITHDRAW.tronTx, feeLimit: DEFAULT_TRON_FEE_LIMIT },
      fee: TRON_TOKEN_FEES.withdraw,
    });
    expect(state.openTronRequestIds.size()).toBe(1n);
  });

  it("burns the coin, principal plus fee, and mints the fee in the TRC-20's colour", async () => {
    const { contract, ctx } = await deployInitialised();
    const started = (await startTronWithdraw(contract, ctx, VALID_TRON_WITHDRAW)).context;
    const outputs = zswapOutputs(started);

    const burn = first(
      outputs.filter((o) => o.recipient.is_left && o.recipient.left.bytes.every((b) => b === 0)),
      "burn output",
    );
    expect(burn.coinInfo.color).toEqual(TRON_TOKEN_COLOR);
    expect(burn.coinInfo.value).toBe(AMOUNT + TRON_TOKEN_FEES.withdraw);
    const fee = first(
      outputs.filter(
        (o) =>
          o.recipient.is_left &&
          bytesToHex(o.recipient.left.bytes) === bytesToHex(FEE_RECIPIENT_CPK),
      ),
      "fee output",
    );
    expect(fee.coinInfo).toEqual({
      nonce: pureCircuits.feeMintNonce(VALID_TRON_WITHDRAW.coin.nonce),
      color: TRON_TOKEN_COLOR,
      value: TRON_TOKEN_FEES.withdraw,
    });
  });

  it("snapshots the withdraw fee limit setGasParams last set", async () => {
    const { contract, ctx } = await deployInitialised();
    const reconfigured = (
      await contract.circuits.setGasParams(
        ctx,
        1n,
        1n,
        1n,
        1n,
        1n,
        1n,
        1n,
        DISTINCT_TRON_FEE_LIMITS,
      )
    ).context;
    const started = (await startTronWithdraw(contract, reconfigured, VALID_TRON_WITHDRAW)).context;
    expect(
      ledgerOf(started).tronWithdrawArgsMap.lookup(VALID_TRON_WITHDRAW.inIndex).tx.feeLimit,
    ).toBe(DISTINCT_TRON_FEE_LIMITS.withdraw);
  });

  it("takes the withdraw fee setTronTokenFees last set", async () => {
    const { contract, ctx } = await deployInitialised();
    const repriced = (
      await contract.circuits.setTronTokenFees(ctx, TRC20, { ...TRON_TOKEN_FEES, withdraw: 5n })
    ).context;
    await expect(startTronWithdraw(contract, repriced, VALID_TRON_WITHDRAW)).rejects.toThrow(
      /Coin value must equal the withdraw amount plus fee/,
    );
    const started = (
      await startTronWithdraw(contract, repriced, {
        ...VALID_TRON_WITHDRAW,
        coin: vaultCoin(AMOUNT + 5n),
      })
    ).context;
    expect(ledgerOf(started).tronWithdrawArgsMap.lookup(VALID_TRON_WITHDRAW.inIndex).fee).toBe(5n);
  });

  it("accepts the largest refundable amount", async () => {
    const { contract, ctx } = await deployInitialised();
    const started = (
      await startTronWithdraw(contract, ctx, {
        ...VALID_USDT_WITHDRAW,
        withdraw: { ...VALID_USDT_WITHDRAW.withdraw, amount: UINT64_MAX },
        coin: vaultCoin(UINT64_MAX, TRON_USDT_COLOR),
      })
    ).context;
    expect(ledgerOf(started).tronWithdrawArgsMap.size()).toBe(1n);
  });

  it.each([
    [
      "a zero destination",
      { withdraw: { ...VALID_TRON_WITHDRAW.withdraw, destTronAddress: new Uint8Array(20) } },
      /Destination address cannot be zero/,
    ],
    [
      "a zero amount",
      {
        withdraw: { ...VALID_TRON_WITHDRAW.withdraw, amount: 0n },
        coin: vaultCoin(TRON_TOKEN_FEES.withdraw),
      },
      /Amount must be positive/,
    ],
    [
      "an amount past Uint<64>",
      {
        withdraw: { ...VALID_TRON_WITHDRAW.withdraw, amount: UINT64_MAX + 1n },
        coin: vaultCoin(UINT64_MAX + 1n + TRON_TOKEN_FEES.withdraw),
      },
      /Amount exceeds Uint<64> max/,
    ],
    [
      "an unlisted TRC-20",
      { withdraw: { ...VALID_TRON_WITHDRAW.withdraw, tokenAddress: UNLISTED_TRC20 } },
      /TRC-20 not allowed/,
    ],
    [
      "an ERC20 that is not a TRC-20",
      { withdraw: { ...VALID_TRON_WITHDRAW.withdraw, tokenAddress: ERC20 } },
      /TRC-20 not allowed/,
    ],
    [
      "the ERC20 colour of the same address",
      {
        coin: vaultCoin(
          AMOUNT + TRON_TOKEN_FEES.withdraw,
          colourOf(pureCircuits.vaultTokenDomainSeparator(TRC20)),
        ),
      },
      /Coin is not the vault token for this TRC-20/,
    ],
    [
      "another TRC-20's colour",
      { coin: vaultCoin(AMOUNT + TRON_TOKEN_FEES.withdraw, TRON_USDT_COLOR) },
      /Coin is not the vault token for this TRC-20/,
    ],
    ["a coin without the fee", { coin: vaultCoin(AMOUNT) }, /Coin value must equal/],
    [
      "a coin above amount plus fee",
      { coin: vaultCoin(AMOUNT + TRON_TOKEN_FEES.withdraw + 1n) },
      /Coin value must equal/,
    ],
    [
      "a timestamp past int64",
      {
        tronTx: {
          ...VALID_TRON_WITHDRAW.tronTx,
          timestamp: INT64_MAX + 1n,
          expiration: INT64_MAX + 2n,
        },
      },
      /Tron timestamp exceeds int64/,
    ],
    [
      "an expiration past int64",
      { tronTx: { ...VALID_TRON_WITHDRAW.tronTx, expiration: INT64_MAX + 1n } },
      /Tron expiration exceeds int64/,
    ],
    [
      "an expiration equal to the timestamp",
      { tronTx: { ...VALID_TRON_WITHDRAW.tronTx, timestamp: ms(NOW + 3600, 250) } },
      /Tron expiration must follow its timestamp/,
    ],
  ] as const)("refuses %s", async (_name, delta: Partial<TronWithdrawCallArgs>, error) => {
    const { contract, ctx } = await deployInitialised();
    await expect(
      startTronWithdraw(contract, ctx, { ...VALID_TRON_WITHDRAW, ...delta }),
    ).rejects.toThrow(error);
  });

  it("refuses an index a queued request holds", async () => {
    const { contract, ctx } = await deployInitialised();
    const started = (await startTronWithdraw(contract, ctx, VALID_TRON_WITHDRAW)).context;
    await expect(
      startTronWithdraw(contract, started, {
        ...VALID_TRON_WITHDRAW,
        tronTx: { ...VALID_TRON_WITHDRAW.tronTx, timestamp: ms(NOW - 6) },
      }),
    ).rejects.toThrow(/Index already in use/);
  });

  it("refuses an index a flushed Tron withdrawal still holds", async () => {
    const { contract, ctx } = await deployInitialised();
    const { context: flushed } = await flushedTronWithdraw(contract, ctx, VALID_TRON_WITHDRAW);
    expect(ledgerOf(flushed).inputRequestBuffer.member(VALID_TRON_WITHDRAW.inIndex)).toBe(false);
    await expect(
      startTronWithdraw(contract, flushed, {
        ...VALID_TRON_WITHDRAW,
        tronTx: { ...VALID_TRON_WITHDRAW.tronTx, timestamp: ms(NOW - 6) },
      }),
    ).rejects.toThrow(/Index already in use/);
  });

  it("refuses an index another action's queued request holds, leaving that request queued", async () => {
    const { contract, ctx } = await deployInitialised();
    const deposit = (
      await contract.circuits.startTronDeposit(
        ctx,
        VALID_TRON_WITHDRAW.inIndex,
        { ...VALID_TRON_WITHDRAW.tronTx, feeLimit: DEFAULT_TRON_FEE_LIMIT },
        { tokenAddress: TRC20, amount: AMOUNT },
      )
    ).context;
    await expect(startTronWithdraw(contract, deposit, VALID_TRON_WITHDRAW)).rejects.toThrow(
      /Index already in use/,
    );
    expect(ledgerOf(deposit).inputRequestBuffer.lookup(VALID_TRON_WITHDRAW.inIndex).action).toBe(
      Action.tronDeposit,
    );
  });

  it("refuses an index another action's flushed request holds", async () => {
    const { contract, ctx } = await deployInitialised();
    const deposit = (
      await contract.circuits.startTronDeposit(
        ctx,
        VALID_TRON_WITHDRAW.inIndex,
        { ...VALID_TRON_WITHDRAW.tronTx, feeLimit: DEFAULT_TRON_FEE_LIMIT },
        { tokenAddress: TRC20, amount: AMOUNT },
      )
    ).context;
    const flushed = await flush(contract, deposit, [VALID_TRON_WITHDRAW.inIndex], []);
    expect(ledgerOf(flushed).inputRequestBuffer.member(VALID_TRON_WITHDRAW.inIndex)).toBe(false);
    await expect(startTronWithdraw(contract, flushed, VALID_TRON_WITHDRAW)).rejects.toThrow(
      /Index already in use/,
    );
  });

  it("keeps its index from another action's start once flushed", async () => {
    const { contract, ctx } = await deployInitialised();
    const { context: flushed } = await flushedTronWithdraw(contract, ctx, VALID_TRON_WITHDRAW);
    await expect(
      contract.circuits.startTronDeposit(
        flushed,
        VALID_TRON_WITHDRAW.inIndex,
        { ...VALID_TRON_WITHDRAW.tronTx, feeLimit: DEFAULT_TRON_FEE_LIMIT },
        { tokenAddress: TRC20, amount: AMOUNT },
      ),
    ).rejects.toThrow(/Index already in use/);
  });

  it("refuses before initialise", async () => {
    const contract = new Contract<VaultPrivateState>(witnesses);
    const { currentContractState } = await contract.initialState(
      createConstructorContext<VaultPrivateState>(createVaultPrivateState(SECRET_KEY), CPK),
      DEPLOYER_COMMITMENT,
      { bytes: hexToBytes(SIGNET_ADDRESS) },
    );
    await expect(
      startTronWithdraw(
        contract,
        contextOf(currentContractState, SECRET_KEY, NOW),
        VALID_TRON_WITHDRAW,
      ),
    ).rejects.toThrow(/Not initialised/);
  });
});

describe("startTronWithdraw: any window", () => {
  // The start compares no window with the block time: only the fields Tron cannot encode
  // are refused (the int64 and timestamp rows above).
  it.each([
    ["a window that closed a day before the block", ms(NOW - DAY - 10), ms(NOW - DAY)],
    ["a window closing at the block", ms(NOW - 5), ms(NOW)],
    ["a window closing a millisecond after its timestamp", ms(NOW - 5), ms(NOW - 5, 1)],
    ["a window closing more than 24 h after the block", ms(NOW - 5), ms(NOW + DAY + 1)],
    ["a window opening a day after the block", ms(NOW + DAY), ms(NOW + 2 * DAY)],
  ] as const)("admits %s", async (_name, timestamp, expiration) => {
    const { contract, ctx } = await deployInitialised();
    const started = (
      await startTronWithdraw(contract, ctx, {
        ...VALID_TRON_WITHDRAW,
        tronTx: { ...VALID_TRON_WITHDRAW.tronTx, timestamp, expiration },
      })
    ).context;
    const stored = ledgerOf(started).tronWithdrawArgsMap.lookup(VALID_TRON_WITHDRAW.inIndex);
    expect([stored.tx.timestamp, stored.tx.expiration]).toEqual([timestamp, expiration]);
  });
});

/** How far the original Tron withdrawal got when a copy of its start arrives. */
enum OriginalStage {
  Queued = "queued",
  Flushed = "flushed",
  Sent = "sent",
  Attested = "attested but not completed",
}

/** Run VALID_TRON_WITHDRAW by the withdrawer up to `stage`. */
const originalAt = async (
  contract: Contract<VaultPrivateState>,
  ctx: VaultContext,
  stage: OriginalStage,
): Promise<VaultContext> => {
  if (stage === OriginalStage.Queued) {
    return (await startTronWithdraw(contract, ctx, VALID_TRON_WITHDRAW)).context;
  }
  if (stage === OriginalStage.Flushed) {
    return (await flushedTronWithdraw(contract, ctx, VALID_TRON_WITHDRAW)).context;
  }
  const sent = await sentTronWithdraw(contract, ctx, VALID_TRON_WITHDRAW);
  if (stage === OriginalStage.Sent) return sent.context;
  return attest(
    contract,
    sent.context,
    respond(sent.requestId, OutputKind.executed, OUTPUT_TRUE, TRON_ATTESTED_HEIGHT),
  );
};

describe("startTronWithdraw: copies", () => {
  // A copy names the same Tron transaction as the original (same token, amount,
  // destination, reference block, window and fee limit) from another key, index and coin.
  const COPY = {
    ...VALID_TRON_WITHDRAW,
    inIndex: 31n,
    coin: { ...VALID_TRON_WITHDRAW.coin, nonce: bytes(32, 0x0d) },
  };

  it.each(Object.values(OriginalStage))(
    "refuses a stranger's copy while the original is %s",
    async (stage) => {
      const { contract, ctx } = await deployInitialised();
      const original = await originalAt(contract, ctx, stage);
      await expect(startTronWithdraw(contract, stranger(original), COPY)).rejects.toThrow(
        /Identical request in flight/,
      );
    },
  );

  it("refuses a copy before it checks the copy's coin", async () => {
    const { contract, ctx } = await deployInitialised();
    const original = (await startTronWithdraw(contract, ctx, VALID_TRON_WITHDRAW)).context;
    await expect(
      startTronWithdraw(contract, stranger(original), { ...COPY, coin: vaultCoin(1n) }),
    ).rejects.toThrow(/Identical request in flight/);
  });

  it("refuses a copy after the deployer changed the withdraw fee", async () => {
    const { contract, ctx } = await deployInitialised();
    const original = (await startTronWithdraw(contract, ctx, VALID_TRON_WITHDRAW)).context;
    const repriced = (
      await contract.circuits.setTronTokenFees(original, TRC20, {
        ...TRON_TOKEN_FEES,
        withdraw: TRON_TOKEN_FEES.withdraw + 1n,
      })
    ).context;
    await expect(
      startTronWithdraw(contract, stranger(repriced), {
        ...COPY,
        coin: { ...vaultCoin(AMOUNT + TRON_TOKEN_FEES.withdraw + 1n), nonce: COPY.coin.nonce },
      }),
    ).rejects.toThrow(/Identical request in flight/);
  });

  it.each([
    [
      "amount",
      {
        withdraw: { ...VALID_TRON_WITHDRAW.withdraw, amount: AMOUNT + 1n },
        coin: { ...vaultCoin(AMOUNT + 1n + TRON_TOKEN_FEES.withdraw), nonce: bytes(32, 0x0d) },
      },
    ],
    [
      "destination",
      { withdraw: { ...VALID_TRON_WITHDRAW.withdraw, destTronAddress: bytes(20, 0x78) } },
    ],
    [
      "token",
      {
        withdraw: { ...VALID_TRON_WITHDRAW.withdraw, tokenAddress: TRON_USDT },
        coin: { ...vaultCoin(AMOUNT, TRON_USDT_COLOR), nonce: bytes(32, 0x0d) },
      },
    ],
    ["timestamp", { tronTx: { ...VALID_TRON_WITHDRAW.tronTx, timestamp: ms(NOW - 6) } }],
    ["expiration", { tronTx: { ...VALID_TRON_WITHDRAW.tronTx, expiration: ms(NOW + 3601) } }],
    [
      "reference block bytes",
      { tronTx: { ...VALID_TRON_WITHDRAW.tronTx, refBlockBytes: Uint8Array.of(0x12, 0x35) } },
    ],
    [
      "reference block hash",
      { tronTx: { ...VALID_TRON_WITHDRAW.tronTx, refBlockHash: bytes(8, 0x57) } },
    ],
  ] as const)(
    "accepts a start that differs from one in flight only in its %s",
    async (_name, delta: Partial<TronWithdrawCallArgs>) => {
      const { contract, ctx } = await deployInitialised();
      const original = (await startTronWithdraw(contract, ctx, VALID_TRON_WITHDRAW)).context;
      const other = (await startTronWithdraw(contract, stranger(original), { ...COPY, ...delta }))
        .context;
      expect(ledgerOf(other).openTronRequestIds.size()).toBe(2n);
    },
  );

  it("accepts a copy once the original completed, and refunds it on the stale answer", async () => {
    const { contract, ctx } = await deployInitialised();
    const feeMint = [[TRC20_MINT_KEY, TRON_TOKEN_FEES.withdraw]];

    // The original: its start burns the coin and mints the fee, its executed transfer at
    // Tron height H keeps the burn, and its complete empties the set.
    const original = await sentTronWithdraw(contract, ctx, VALID_TRON_WITHDRAW);
    expect(shieldedMintsSince(ctx, original.context)).toEqual(feeMint);
    const originalAttested = await attest(
      contract,
      original.context,
      respond(original.requestId, OutputKind.executed, OUTPUT_TRUE, TRON_ATTESTED_HEIGHT),
    );
    const originalSettled = (
      await contract.circuits.completeTronWithdraw(
        originalAttested,
        original.requestId,
        OUTPUT_TRUE,
        MINT_NONCE,
      )
    ).context;
    expect(shieldedMintsSince(originalAttested, originalSettled)).toEqual([]);
    expect(ledgerOf(originalSettled).openTronRequestIds.member(original.requestId)).toBe(false);
    expect(ledgerOf(originalSettled).tronLastSeen).toBe(TRON_ATTESTED_HEIGHT);

    // The copy: accepted, flushed above H and sent under the original's request id.
    const copier = stranger(originalSettled);
    const copyStarted = (await startTronWithdraw(contract, copier, COPY)).context;
    expect(shieldedMintsSince(copier, copyStarted)).toEqual(feeMint);
    expect(ledgerOf(copyStarted).openTronRequestIds.member(original.requestId)).toBe(true);
    const copyOut = queuedRequestIndex(ledgerOf(copyStarted), COPY.inIndex);
    const copyFlushed = await flush(contract, copyStarted, [COPY.inIndex], []);
    expect(ledgerOf(copyFlushed).outputRequestBuffer.lookup(copyOut).lastSeen).toBe(
      TRON_ATTESTED_HEIGHT,
    );
    const copySent = (await contract.circuits.sendTronWithdraw(copyFlushed, copyOut)).context;
    expect(ledgerOf(copySent).bidirectionalTronWithdrawMap.member(original.requestId)).toBe(true);

    // Tron took the transaction once, so its only answer is the original's, at H: stale,
    // queued as unviable, and the copy's amount is re-minted to the copier, fee kept.
    const copyQueued = (
      await contract.circuits.queueAttestation(
        copySent,
        respond(original.requestId, OutputKind.executed, OUTPUT_TRUE, TRON_ATTESTED_HEIGHT),
      )
    ).context;
    expect(ledgerOf(copyQueued).inputAttestationBuffer.lookup(original.requestId).outputKind).toBe(
      OutputKind.unviable,
    );
    const copyAttested = stranger(await flush(contract, copyQueued, [], [original.requestId]));
    const copySettled = (
      await contract.circuits.completeTronWithdraw(
        copyAttested,
        original.requestId,
        OUTPUT_IGNORED,
        MINT_NONCE,
      )
    ).context;
    expect(shieldedMintsSince(copyAttested, copySettled)).toEqual([[TRC20_MINT_KEY, AMOUNT]]);
    expect(ledgerOf(copySettled).openTronRequestIds.isEmpty()).toBe(true);
    expect(ledgerOf(copySettled).tronWithdrawArgsMap.isEmpty()).toBe(true);
  });

  it("settles many distinct withdrawals flushed together", async () => {
    const { contract, ctx } = await deployInitialised();
    const all = [0, 1, 2].map((i) => ({
      ...VALID_TRON_WITHDRAW,
      inIndex: 40n + BigInt(i),
      tronTx: { ...VALID_TRON_WITHDRAW.tronTx, timestamp: ms(NOW - 10 - i) },
    }));
    let next = ctx;
    for (const args of all) next = (await startTronWithdraw(contract, next, args)).context;
    const outIndexes = all.map((args) => queuedRequestIndex(ledgerOf(next), args.inIndex));
    next = await flush(
      contract,
      next,
      all.map(({ inIndex }) => inIndex),
      [],
    );
    for (const outIndex of outIndexes) {
      next = (await contract.circuits.sendTronWithdraw(next, outIndex)).context;
    }
    const ids = [...ledgerOf(next).bidirectionalTronWithdrawMap].map(([id]) => id);
    expect(ids).toHaveLength(3);
    for (const id of ids) {
      next = await attest(
        contract,
        next,
        respond(id, OutputKind.executed, OUTPUT_TRUE, TRON_ATTESTED_HEIGHT),
      );
      next = (await contract.circuits.completeTronWithdraw(next, id, OUTPUT_TRUE, MINT_NONCE))
        .context;
    }
    expect(ledgerOf(next).bidirectionalTronWithdrawMap.isEmpty()).toBe(true);
    expect(ledgerOf(next).tronWithdrawArgsMap.isEmpty()).toBe(true);
  });
});

describe("sendTronWithdraw", () => {
  it("stores the vault-path Tron record and notifies the MPC with its map's path", async () => {
    const { contract, ctx } = await deployInitialised();
    const { context: flushed, outIndex } = await flushedTronWithdraw(
      contract,
      ctx,
      VALID_TRON_WITHDRAW,
    );
    const sent = (await contract.circuits.sendTronWithdraw(flushed, outIndex)).context;
    const state = sent.callContext.currentQueryContext.state;

    const raw = readSignetRequestsLedgerFromState(state, VAULT_TRON_WITHDRAW_REQUESTS_PATH);
    expect(raw.requestsIndex.size).toBe(1);
    const [idHex, record] = first(raw.requestsIndex.entries(), "Tron withdraw record");
    if (!isTronRequest(record)) throw new Error("expected a Tron record");
    expect(idHex).toBe(requestIdHex(calculateRequestId(record)));

    expect(record.sender).toEqual({ bytes: VAULT_ADDRESS_BYTES });
    expect(record.path).toEqual(asciiPadded("vault", 32));
    expect(record.keyVersion).toBe(MPC_KEY_VERSION);
    expect(record.txParamType).toBe(TxParamType.tronTriggerSmartContract);
    expect(record.executionDest).toEqual(signetCircuits.tronCaip2Id());
    expect(record.outputDeserializationSchema).toEqual(VAULT_OUTPUT_SCHEMA);
    expect(record.txParams).toEqual({
      ...VALID_TRON_WITHDRAW.tronTx,
      feeLimit: DEFAULT_TRON_FEE_LIMIT,
      contractAddress: Uint8Array.of(0x41, ...TRC20),
      callValue: 0n,
      calldata: {
        is_some: true,
        value: {
          selector: ERC20_TRANSFER_SELECTOR,
          noWords: 2n,
          words: [evmAddressAbiWord(DEST_TRON), numericAbiWord(AMOUNT)],
        },
      },
    });

    const notification = first(decodeSignetLogEvents(sent.events, SIGNET_ADDRESS), "notification");
    const post = decodeSignBidirectionalEventNotificationPayload(notification.payload);
    expect(requestIdHex(post.requestId)).toBe(idHex);
    expect(decodeSignBidirectionalNotification(post.event)).toEqual({
      version: 1,
      callerAddress: bytesToHex(VAULT_ADDRESS_BYTES),
      requestsPath: [...VAULT_TRON_WITHDRAW_REQUESTS_PATH],
    });
    expect(ledger(state).evictionMap.lookup(requestIdBytes(idHex))).toEqual(outIndex);
    expect(ledger(state).openTronRequestIds.member(requestIdBytes(idHex))).toBe(true);
    expect(ledger(state).outputRequestBuffer.lookup(outIndex).lastSeen).toBe(TRON_START_HEIGHT);
  });

  it("is permissionless: a stranger's send records the same request", async () => {
    const { contract, ctx } = await deployInitialised();
    const { context: flushed, outIndex } = await flushedTronWithdraw(
      contract,
      ctx,
      VALID_TRON_WITHDRAW,
    );
    const byWithdrawer = (await contract.circuits.sendTronWithdraw(flushed, outIndex)).context;
    const byStranger = (await contract.circuits.sendTronWithdraw(stranger(flushed), outIndex))
      .context;
    expect([...ledgerOf(byStranger).bidirectionalTronWithdrawMap]).toEqual([
      ...ledgerOf(byWithdrawer).bidirectionalTronWithdrawMap,
    ]);
  });

  it("refuses a second send of the same request", async () => {
    const { contract, ctx } = await deployInitialised();
    const { context: sent, outIndex } = await sentTronWithdraw(contract, ctx, VALID_TRON_WITHDRAW);
    await expect(contract.circuits.sendTronWithdraw(sent, outIndex)).rejects.toThrow(
      /Request already sent/,
    );
  });

  it("refuses an index that is not flushed", async () => {
    const { contract, ctx } = await deployInitialised();
    const started = (await startTronWithdraw(contract, ctx, VALID_TRON_WITHDRAW)).context;
    const outIndex = queuedRequestIndex(ledgerOf(started), VALID_TRON_WITHDRAW.inIndex);
    await expect(contract.circuits.sendTronWithdraw(started, outIndex)).rejects.toThrow(
      /Request not flushed/,
    );
  });

  it("refuses another action's flushed entry", async () => {
    const { contract, ctx } = await deployInitialised();
    const started = (
      await contract.circuits.startWithdraw(
        ctx,
        50n,
        { erc20Address: ERC20, amount: AMOUNT, destEvmAddress: DEST_TRON },
        vaultCoin(AMOUNT, ERC20_COLOR),
      )
    ).context;
    const flushed = await flush(contract, started, [50n], []);
    const outIndex = flushedRequestIndex(ledgerOf(flushed), Action.withdraw, 50n);
    await expect(contract.circuits.sendTronWithdraw(flushed, outIndex)).rejects.toThrow(
      /Wrong action/,
    );
  });

  // The send compares no window with the block time. VALID_TRON_WITHDRAW expires at
  // NOW + 3600 s and 250 ms.
  it.each([
    ["a second before the expiration", NOW + 3599],
    ["after the expiration", AFTER_EXPIRATION],
    ["a day after the expiration", NOW + 3600 + DAY],
    ["over 24 h before the expiration", NOW + 3600 - DAY - 1],
  ] as const)("admits a send %s", async (_name, blockTime) => {
    const { contract, ctx } = await deployInitialised();
    const { context: flushed, outIndex } = await flushedTronWithdraw(
      contract,
      ctx,
      VALID_TRON_WITHDRAW,
    );
    const sent = (
      await contract.circuits.sendTronWithdraw(atBlockTime(flushed, blockTime), outIndex)
    ).context;
    expect(ledgerOf(sent).bidirectionalTronWithdrawMap.size()).toBe(1n);
  });
});

// The verdicts, the token, and what the settle re-mints to the withdrawer: the burned
// amount, never the fee, whenever the transfer moved nothing.
const TRON_WITHDRAW_VERDICT_CASES = [
  {
    name: "an executed transfer returning true keeps the burn",
    args: VALID_TRON_WITHDRAW,
    outputKind: OutputKind.executed,
    signedOutput: OUTPUT_TRUE,
    refunds: false,
  },
  {
    name: "an executed transfer returning false refunds",
    args: VALID_TRON_WITHDRAW,
    outputKind: OutputKind.executed,
    signedOutput: OUTPUT_FALSE,
    refunds: true,
  },
  {
    name: "a failed transfer refunds",
    args: VALID_TRON_WITHDRAW,
    outputKind: OutputKind.failed,
    signedOutput: OUTPUT_EMPTY,
    refunds: true,
  },
  {
    name: "an unviable transfer refunds",
    args: VALID_TRON_WITHDRAW,
    outputKind: OutputKind.unviable,
    signedOutput: OUTPUT_EMPTY,
    refunds: true,
  },
  {
    name: "a USDT transfer returning false (its success) keeps the burn",
    args: VALID_USDT_WITHDRAW,
    outputKind: OutputKind.executed,
    signedOutput: OUTPUT_FALSE,
    refunds: false,
  },
  {
    name: "a USDT transfer returning true keeps the burn",
    args: VALID_USDT_WITHDRAW,
    outputKind: OutputKind.executed,
    signedOutput: OUTPUT_TRUE,
    refunds: false,
  },
  {
    name: "a failed USDT transfer refunds",
    args: VALID_USDT_WITHDRAW,
    outputKind: OutputKind.failed,
    signedOutput: OUTPUT_EMPTY,
    refunds: true,
  },
  {
    name: "an unviable USDT transfer refunds",
    args: VALID_USDT_WITHDRAW,
    outputKind: OutputKind.unviable,
    signedOutput: OUTPUT_EMPTY,
    refunds: true,
  },
] as const;

describe("completeTronWithdraw", () => {
  it.each(TRON_WITHDRAW_VERDICT_CASES)(
    "$name and consumes the request",
    async ({ args, outputKind, signedOutput, refunds }) => {
      const { contract, ctx } = await deployInitialised();
      const { context: sent, requestId } = await sentTronWithdraw(contract, ctx, args);
      const attested = await attest(
        contract,
        sent,
        respond(requestId, outputKind, signedOutput, TRON_ATTESTED_HEIGHT),
      );
      const presented = outputKind === OutputKind.executed ? signedOutput : OUTPUT_IGNORED;
      const settled = (
        await contract.circuits.completeTronWithdraw(attested, requestId, presented, MINT_NONCE)
      ).context;

      const mintKey = bytesToHex(
        pureCircuits.vaultTronTokenDomainSeparator(args.withdraw.tokenAddress),
      );
      expect(shieldedMintsSince(attested, settled)).toEqual(refunds ? [[mintKey, AMOUNT]] : []);
      expect(
        coinsMinted(attested, settled).map(({ coinInfo, recipient }) => [
          coinInfo.color,
          coinInfo.value,
          recipient.left.bytes,
        ]),
      ).toEqual(refunds ? [[args.coin.color, AMOUNT, hexToBytes(CPK)]] : []);
      const state = ledgerOf(settled);
      expect(state.bidirectionalTronWithdrawMap.isEmpty()).toBe(true);
      expect(state.tronWithdrawArgsMap.isEmpty()).toBe(true);
      expect(state.outputRequestBuffer.isEmpty()).toBe(true);
      expect(state.outputAttestationBuffer.isEmpty()).toBe(true);
      expect(state.evictionMap.isEmpty()).toBe(true);
      expect(state.openTronRequestIds.member(requestId)).toBe(false);
      expect(state.tronLastSeen).toBe(TRON_ATTESTED_HEIGHT);
    },
  );

  it("refunds a withdrawal sent after its expiration and attested unviable, keeping the fee", async () => {
    const { contract, ctx } = await deployInitialised();
    const { context: flushed, outIndex } = await flushedTronWithdraw(
      contract,
      ctx,
      VALID_TRON_WITHDRAW,
    );
    const sent = (
      await contract.circuits.sendTronWithdraw(atBlockTime(flushed, AFTER_EXPIRATION), outIndex)
    ).context;
    const requestId = first(
      [...ledgerOf(sent).bidirectionalTronWithdrawMap].map(([id]) => id),
      "late Tron withdraw request",
    );
    const attested = await attest(
      contract,
      sent,
      respond(requestId, OutputKind.unviable, OUTPUT_EMPTY, TRON_ATTESTED_HEIGHT),
    );
    const before = atBlockTime(attested, AFTER_EXPIRATION + DAY);
    const settled = (
      await contract.circuits.completeTronWithdraw(before, requestId, OUTPUT_IGNORED, MINT_NONCE)
    ).context;

    expect(
      coinsMinted(before, settled).map(({ coinInfo, recipient }) => [
        coinInfo.color,
        coinInfo.value,
        recipient.left.bytes,
      ]),
    ).toEqual([[TRON_TOKEN_COLOR, AMOUNT, hexToBytes(CPK)]]);
    const state = ledgerOf(settled);
    expect(state.tronWithdrawArgsMap.isEmpty()).toBe(true);
    expect(state.outputRequestBuffer.isEmpty()).toBe(true);
    expect(state.evictionMap.isEmpty()).toBe(true);
    expect(state.openTronRequestIds.member(requestId)).toBe(false);
  });

  it("refuses a caller other than the withdrawer", async () => {
    const { contract, ctx } = await deployInitialised();
    const { context: sent, requestId } = await sentTronWithdraw(contract, ctx, VALID_TRON_WITHDRAW);
    const attested = await attest(
      contract,
      sent,
      respond(requestId, OutputKind.failed, OUTPUT_EMPTY, TRON_ATTESTED_HEIGHT),
    );
    await expect(
      contract.circuits.completeTronWithdraw(
        stranger(attested),
        requestId,
        OUTPUT_IGNORED,
        MINT_NONCE,
      ),
    ).rejects.toThrow(/Not the requester/);
  });

  it("settles once", async () => {
    const { contract, ctx } = await deployInitialised();
    const { context: sent, requestId } = await sentTronWithdraw(contract, ctx, VALID_TRON_WITHDRAW);
    const attested = await attest(
      contract,
      sent,
      respond(requestId, OutputKind.failed, OUTPUT_EMPTY, TRON_ATTESTED_HEIGHT),
    );
    const settled = (
      await contract.circuits.completeTronWithdraw(attested, requestId, OUTPUT_IGNORED, MINT_NONCE)
    ).context;
    await expect(
      contract.circuits.completeTronWithdraw(settled, requestId, OUTPUT_IGNORED, MINT_NONCE),
    ).rejects.toThrow(/Request not sent/);
  });

  it.each([
    ["false for a transfer attested true", VALID_TRON_WITHDRAW, OUTPUT_TRUE, OUTPUT_FALSE],
    ["true for a USDT transfer attested false", VALID_USDT_WITHDRAW, OUTPUT_FALSE, OUTPUT_TRUE],
  ] as const)("refuses an output of %s", async (_name, args, signed, presented) => {
    const { contract, ctx } = await deployInitialised();
    const { context: sent, requestId } = await sentTronWithdraw(contract, ctx, args);
    const attested = await attest(
      contract,
      sent,
      respond(requestId, OutputKind.executed, signed, TRON_ATTESTED_HEIGHT),
    );
    await expect(
      contract.circuits.completeTronWithdraw(attested, requestId, presented, MINT_NONCE),
    ).rejects.toThrow(/Output does not match the attestation/);
  });

  it("refuses an attestation that is not settled yet", async () => {
    const { contract, ctx } = await deployInitialised();
    const { context: sent, requestId } = await sentTronWithdraw(contract, ctx, VALID_TRON_WITHDRAW);
    await expect(
      contract.circuits.completeTronWithdraw(sent, requestId, OUTPUT_IGNORED, MINT_NONCE),
    ).rejects.toThrow(/Attestation not flushed/);
  });
});

// A Tron attestation at or below the lastSeen the flush recorded (TRON_START_HEIGHT) is
// stale: it is queued as unviable whatever kind the MPC signed, and refunds the amount.
// One block above, the signed kind stands.
const TRON_STALE_CASES = [
  {
    name: "an executed true at lastSeen",
    height: TRON_START_HEIGHT,
    outputKind: OutputKind.executed,
    signedOutput: OUTPUT_TRUE,
    queuedKind: OutputKind.unviable,
  },
  {
    name: "an executed true below lastSeen",
    height: TRON_START_HEIGHT - 1n,
    outputKind: OutputKind.executed,
    signedOutput: OUTPUT_TRUE,
    queuedKind: OutputKind.unviable,
  },
  {
    name: "an executed true at an EVM height",
    height: EVM_ATTESTED_HEIGHT,
    outputKind: OutputKind.executed,
    signedOutput: OUTPUT_TRUE,
    queuedKind: OutputKind.unviable,
  },
  {
    name: "a failed at lastSeen",
    height: TRON_START_HEIGHT,
    outputKind: OutputKind.failed,
    signedOutput: OUTPUT_EMPTY,
    queuedKind: OutputKind.unviable,
  },
  {
    name: "an unviable below lastSeen",
    height: TRON_START_HEIGHT - 1n,
    outputKind: OutputKind.unviable,
    signedOutput: OUTPUT_EMPTY,
    queuedKind: OutputKind.unviable,
  },
  {
    name: "an executed true one block above lastSeen",
    height: TRON_START_HEIGHT + 1n,
    outputKind: OutputKind.executed,
    signedOutput: OUTPUT_TRUE,
    queuedKind: OutputKind.executed,
  },
] as const;

describe("Tron withdraw attestations", () => {
  it.each(TRON_STALE_CASES)(
    "queues $name with its settling kind and settles it",
    async ({ height, outputKind, signedOutput, queuedKind }) => {
      const { contract, ctx } = await deployInitialised();
      const { context: sent, requestId } = await sentTronWithdraw(
        contract,
        ctx,
        VALID_TRON_WITHDRAW,
      );
      const queued = (
        await contract.circuits.queueAttestation(
          sent,
          respond(requestId, outputKind, signedOutput, height),
        )
      ).context;
      expect(ledgerOf(queued).inputAttestationBuffer.lookup(requestId).outputKind).toBe(queuedKind);

      const attested = await flush(contract, queued, [], [requestId]);
      const presented = queuedKind === OutputKind.executed ? signedOutput : OUTPUT_IGNORED;
      const settled = (
        await contract.circuits.completeTronWithdraw(attested, requestId, presented, MINT_NONCE)
      ).context;
      expect(shieldedMintsSince(attested, settled)).toEqual(
        queuedKind === OutputKind.executed ? [] : [[TRC20_MINT_KEY, AMOUNT]],
      );
      expect(ledgerOf(settled).tronLastSeen).toBe(
        height > TRON_START_HEIGHT ? height : TRON_START_HEIGHT,
      );
      expect(ledgerOf(settled).bidirectionalTronWithdrawMap.isEmpty()).toBe(true);
      expect(ledgerOf(attested).openTronRequestIds.member(requestId)).toBe(true);
      expect(ledgerOf(settled).openTronRequestIds.member(requestId)).toBe(false);
    },
  );

  it.each([
    ["at its lastSeen", EVM_START_HEIGHT],
    ["below its lastSeen", EVM_START_HEIGHT - 1n],
  ] as const)(
    "still refuses an Ethereum withdrawal's attestation %s as stale",
    async (_name, height) => {
      const { contract, ctx } = await deployInitialised();
      const started = (
        await contract.circuits.startWithdraw(
          ctx,
          50n,
          { erc20Address: ERC20, amount: AMOUNT, destEvmAddress: DEST_TRON },
          vaultCoin(AMOUNT, ERC20_COLOR),
        )
      ).context;
      const flushed = await flush(contract, started, [50n], []);
      const sent = (
        await contract.circuits.sendWithdraw(
          flushed,
          flushedRequestIndex(ledgerOf(flushed), Action.withdraw, 50n),
        )
      ).context;
      const evmId = first(ledgerOf(sent).bidirectionalWithdrawMap, "EVM withdraw")[0];
      await expect(
        contract.circuits.queueAttestation(
          sent,
          respond(evmId, OutputKind.unviable, OUTPUT_EMPTY, height),
        ),
      ).rejects.toThrow(/Stale attestation/);
    },
  );

  it("refuses an attestation signed by another key", async () => {
    const { contract, ctx } = await deployInitialised();
    const { context: sent, requestId } = await sentTronWithdraw(contract, ctx, VALID_TRON_WITHDRAW);
    const forged = respondBidirectionalEventToCircuitInput(
      attestRespondBidirectional(
        {
          requestId,
          blockHeight: TRON_ATTESTED_HEIGHT,
          outputKind: OutputKind.failed,
          serializedOutput: OUTPUT_EMPTY,
        },
        bytes(32, 0x43),
      ),
    );
    await expect(contract.circuits.queueAttestation(sent, forged)).rejects.toThrow(
      /Invalid attestation signature/,
    );
  });

  it("Tron and EVM heights advance independently when their settles interleave", async () => {
    const { contract, ctx } = await deployInitialised();
    const tron = await sentTronWithdraw(contract, ctx, VALID_TRON_WITHDRAW);
    const evmStarted = (
      await contract.circuits.startWithdraw(
        tron.context,
        50n,
        { erc20Address: ERC20, amount: AMOUNT, destEvmAddress: DEST_TRON },
        vaultCoin(AMOUNT, ERC20_COLOR),
      )
    ).context;
    const evmFlushed = await flush(contract, evmStarted, [50n], []);
    const evmOutIndex = flushedRequestIndex(ledgerOf(evmFlushed), Action.withdraw, 50n);
    expect(ledgerOf(evmFlushed).outputRequestBuffer.lookup(evmOutIndex).lastSeen).toBe(
      EVM_START_HEIGHT,
    );
    const evmSent = (await contract.circuits.sendWithdraw(evmFlushed, evmOutIndex)).context;
    const evmId = first(ledgerOf(evmSent).bidirectionalWithdrawMap, "EVM withdraw")[0];

    // The Tron attestation folds a Tron height far above every EVM height.
    const tronAttested = await attest(
      contract,
      evmSent,
      respond(tron.requestId, OutputKind.executed, OUTPUT_TRUE, TRON_ATTESTED_HEIGHT),
    );
    expect(ledgerOf(tronAttested).tronLastSeen).toBe(TRON_ATTESTED_HEIGHT);
    expect(ledgerOf(tronAttested).globalLastSeen).toBe(EVM_START_HEIGHT);
    const evmAttested = await attest(
      contract,
      tronAttested,
      respond(evmId, OutputKind.executed, OUTPUT_TRUE, EVM_ATTESTED_HEIGHT),
    );
    const evmSettled = (
      await contract.circuits.completeWithdraw(evmAttested, evmId, OUTPUT_TRUE, MINT_NONCE)
    ).context;
    const settled = (
      await contract.circuits.completeTronWithdraw(
        evmSettled,
        tron.requestId,
        OUTPUT_TRUE,
        MINT_NONCE,
      )
    ).context;
    expect(ledgerOf(settled).globalLastSeen).toBe(EVM_ATTESTED_HEIGHT);
    expect(ledgerOf(settled).tronLastSeen).toBe(TRON_ATTESTED_HEIGHT);

    // A Tron withdrawal flushed now records the folded Tron height, not the EVM one.
    const next = await flushedTronWithdraw(contract, settled, {
      ...VALID_TRON_WITHDRAW,
      inIndex: 60n,
      tronTx: { ...VALID_TRON_WITHDRAW.tronTx, timestamp: ms(NOW - 7) },
    });
    expect(ledgerOf(next.context).outputRequestBuffer.lookup(next.outIndex).lastSeen).toBe(
      TRON_ATTESTED_HEIGHT,
    );
  });

  it.each(["completeWithdraw", "completeTronDeposit"] as const)(
    "%s refuses a Tron withdrawal's request id",
    async (circuit) => {
      const { contract, ctx } = await deployInitialised();
      const { context: sent, requestId } = await sentTronWithdraw(
        contract,
        ctx,
        VALID_TRON_WITHDRAW,
      );
      const attested = await attest(
        contract,
        sent,
        respond(requestId, OutputKind.failed, OUTPUT_EMPTY, TRON_ATTESTED_HEIGHT),
      );
      const call =
        circuit === "completeWithdraw"
          ? contract.circuits.completeWithdraw(attested, requestId, OUTPUT_IGNORED, MINT_NONCE)
          : contract.circuits.completeTronDeposit(attested, requestId, OUTPUT_IGNORED, MINT_NONCE, {
              is_some: false,
              value: {
                is_left: true,
                left: { bytes: new Uint8Array(32) },
                right: { bytes: new Uint8Array(32) },
              },
            });
      await expect(call).rejects.toThrow(/Wrong action/);
    },
  );

  it("completeTronWithdraw refuses an EVM withdrawal's request id", async () => {
    const { contract, ctx } = await deployInitialised();
    const started = (
      await contract.circuits.startWithdraw(
        ctx,
        50n,
        { erc20Address: ERC20, amount: AMOUNT, destEvmAddress: DEST_TRON },
        vaultCoin(AMOUNT, ERC20_COLOR),
      )
    ).context;
    const flushed = await flush(contract, started, [50n], []);
    const sent = (
      await contract.circuits.sendWithdraw(
        flushed,
        flushedRequestIndex(ledgerOf(flushed), Action.withdraw, 50n),
      )
    ).context;
    const evmId = first(ledgerOf(sent).bidirectionalWithdrawMap, "EVM withdraw")[0];
    const attested = await attest(
      contract,
      sent,
      respond(evmId, OutputKind.failed, OUTPUT_EMPTY, EVM_ATTESTED_HEIGHT),
    );
    await expect(
      contract.circuits.completeTronWithdraw(attested, evmId, OUTPUT_IGNORED, MINT_NONCE),
    ).rejects.toThrow(/Wrong action/);
  });

  it("startReplaceNonce refuses a Tron withdrawal: Tron has no nonce", async () => {
    const { contract, ctx } = await deployInitialised();
    const { context: sent, requestId } = await sentTronWithdraw(contract, ctx, VALID_TRON_WITHDRAW);
    await expect(
      contract.circuits.startReplaceNonce(sent, 70n, requestId, Action.tronWithdraw),
    ).rejects.toThrow(/Tron request has no vault nonce/);
  });
});

/**
 * Re-enter `ctx`'s state as the withdrawer, about to call completeTronWithdraw, with its
 * outputRequestBuffer replaced by `buffer`'s: no sequence of circuit calls re-stamps an
 * open entry's lastSeen, so the settle's own stale branch is reached only this way.
 */
const withOutputRequestBufferOf = (ctx: VaultContext, buffer: VaultContext): VaultContext => {
  const path = compiledFieldIndex("outputRequestBuffer");
  const read = (node: StateValue, at: readonly number[]): StateValue =>
    at.reduce((parent, index) => {
      const child = parent.asArray()?.at(index);
      if (!child) throw new Error(`no ledger node at index ${String(index)}`);
      return child;
    }, node);
  const replaced = (node: StateValue, at: readonly number[], value: StateValue): StateValue => {
    const [index, ...rest] = at;
    if (index === undefined) return value;
    const children = node.asArray();
    if (!children) throw new Error("a ledger path runs through a node that is not an array");
    return children.reduce(
      (rebuilt, child, i) => rebuilt.arrayPush(i === index ? replaced(child, rest, value) : child),
      StateValue.newArray(),
    );
  };
  const value = read(buffer.callContext.currentQueryContext.state.state, path);
  return createCircuitContext({
    circuitId: "completeTronWithdraw",
    contractAddress: VAULT_ADDRESS,
    coinPublicKeyOrZswapState: CPK,
    contractState: new ChargedState(
      replaced(ctx.callContext.currentQueryContext.state.state, path, value),
    ),
    privateState: createVaultPrivateState(SECRET_KEY),
    parentBlockHash: BLOCK_HASH,
    crossContract: signetCrossContract,
    time: NOW,
  });
};

describe("completeTronWithdraw: a stale attestation at the settle", () => {
  it("settles a flushed executed attestation at its entry's lastSeen as unviable and refunds", async () => {
    // Queueing already turns such an attestation unviable, so the entry comes from a vault
    // that flushed the same withdrawal after folding the attestation's height.
    const { contract, ctx } = await deployInitialised();
    const { context: sent, requestId } = await sentTronWithdraw(contract, ctx, VALID_TRON_WITHDRAW);
    const attested = await attest(
      contract,
      sent,
      respond(requestId, OutputKind.executed, OUTPUT_TRUE, TRON_ATTESTED_HEIGHT),
    );

    const later = await deployInitialised();
    const other = await sentTronWithdraw(contract, later.ctx, {
      ...VALID_TRON_WITHDRAW,
      inIndex: 60n,
      tronTx: { ...VALID_TRON_WITHDRAW.tronTx, timestamp: ms(NOW - 7) },
    });
    const otherAttested = await attest(
      contract,
      other.context,
      respond(other.requestId, OutputKind.executed, OUTPUT_TRUE, TRON_ATTESTED_HEIGHT),
    );
    const otherSettled = (
      await contract.circuits.completeTronWithdraw(
        otherAttested,
        other.requestId,
        OUTPUT_TRUE,
        MINT_NONCE,
      )
    ).context;
    const laterFlushed = await flushedTronWithdraw(contract, otherSettled, VALID_TRON_WITHDRAW);

    const restamped = withOutputRequestBufferOf(attested, laterFlushed.context);
    expect(ledgerOf(restamped).outputRequestBuffer.lookup(laterFlushed.outIndex).lastSeen).toBe(
      TRON_ATTESTED_HEIGHT,
    );
    expect(ledgerOf(restamped).outputAttestationBuffer.lookup(requestId)).toMatchObject({
      blockHeight: TRON_ATTESTED_HEIGHT,
      outputKind: OutputKind.executed,
    });

    const settled = (
      await contract.circuits.completeTronWithdraw(restamped, requestId, OUTPUT_TRUE, MINT_NONCE)
    ).context;
    expect(shieldedMintsSince(restamped, settled)).toEqual([[TRC20_MINT_KEY, AMOUNT]]);
    expect(ledgerOf(settled).openTronRequestIds.member(requestId)).toBe(false);
  });
});

describe("the compiled contract", () => {
  it("has no unsent-refund circuit, no window margins and no window witness", () => {
    const contract = new Contract<VaultPrivateState>(witnesses);
    expect(Object.keys(contract.circuits)).toContain("completeTronWithdraw");
    expect(Object.keys(contract.circuits)).not.toContain("refundUnsentTronWithdraw");
    expect(Object.keys(pureCircuits)).not.toContain("tronSendMinRemainingSeconds");
    expect(Object.keys(witnesses)).toEqual(["callerSecretKey", "unitsOfBase"]);
  });
});

describe("setGasParams: the Tron fee limits", () => {
  it("accepts the int64 maximum for every action", async () => {
    const { contract, ctx } = await deployInitialised();
    const limits: VaultTronFeeLimits = {
      withdraw: INT64_MAX,
      approve: INT64_MAX,
      swap: INT64_MAX,
      supply: INT64_MAX,
      redeem: INT64_MAX,
    };
    const next = (await contract.circuits.setGasParams(ctx, 1n, 1n, 1n, 1n, 1n, 1n, 1n, limits))
      .context;
    expect(ledgerOf(next).vaultTronFeeLimits).toEqual(limits);
  });
});

/** {@link deployInitialised}, then list the 10^12- and 10^6-shifted TRC-20s. */
const deployWithShiftedTokens = async () => {
  const { contract, ctx } = await deployInitialised();
  let next = (
    await contract.circuits.addAllowedTronToken(ctx, SHIFTED_TRC20, SHIFTED_TOKEN_FEES, SHIFT_12)
  ).context;
  next = (await contract.circuits.addAllowedTronToken(next, MICRO_SHIFTED_TRC20, NO_FEES, SHIFT_6))
    .context;
  return { contract, ctx: next };
};

/** VALID_TRON_WITHDRAW of the 10^12-shifted TRC-20, its coin in the shifted colour. */
const VALID_SHIFTED_WITHDRAW: TronWithdrawCallArgs = {
  ...VALID_TRON_WITHDRAW,
  inIndex: 23n,
  withdraw: { ...VALID_TRON_WITHDRAW.withdraw, tokenAddress: SHIFTED_TRC20 },
  coin: vaultCoin(AMOUNT + SHIFTED_TOKEN_FEES.withdraw, SHIFTED_COLOR),
};

// A shifted TRC-20's request amount and fee are in coin units: the transfer moves
// amount·factor base units, and every burn, fee and refund is in the token's listed colour.
describe("Tron withdraw of a shifted TRC-20", () => {
  it.each([
    {
      name: "an unshifted TRC-20 moves the amount",
      args: VALID_TRON_WITHDRAW,
      base: AMOUNT,
    },
    {
      name: "a 10^6-shifted TRC-20 moves amount·10^6",
      args: {
        ...VALID_TRON_WITHDRAW,
        withdraw: { ...VALID_TRON_WITHDRAW.withdraw, tokenAddress: MICRO_SHIFTED_TRC20 },
        coin: vaultCoin(
          AMOUNT,
          colourOf(pureCircuits.tronCoinColour(MICRO_SHIFTED_TRC20, SHIFT_6)),
        ),
      },
      base: AMOUNT * SHIFT_6,
    },
    {
      name: "a 10^12-shifted TRC-20 moves amount·10^12",
      args: VALID_SHIFTED_WITHDRAW,
      base: AMOUNT * SHIFT_12,
    },
  ])("$name", async ({ args, base }) => {
    const { contract, ctx } = await deployWithShiftedTokens();
    const { context: sent, requestId } = await sentTronWithdraw(contract, ctx, args);
    expect(ledgerOf(sent).bidirectionalTronWithdrawMap.lookup(requestId).txParams.calldata).toEqual(
      {
        is_some: true,
        value: {
          selector: ERC20_TRANSFER_SELECTOR,
          noWords: 2n,
          words: [evmAddressAbiWord(DEST_TRON), numericAbiWord(base)],
        },
      },
    );
    expect(ledgerOf(sent).tronWithdrawArgsMap.lookup(args.inIndex).request.amount).toBe(AMOUNT);
  });

  it("moves the largest coin's amount at the 10^12 shift", async () => {
    const { contract, ctx } = await deployWithShiftedTokens();
    const { context: sent, requestId } = await sentTronWithdraw(contract, ctx, {
      ...VALID_SHIFTED_WITHDRAW,
      withdraw: {
        ...VALID_SHIFTED_WITHDRAW.withdraw,
        amount: UINT64_MAX - SHIFTED_TOKEN_FEES.withdraw,
      },
      coin: vaultCoin(UINT64_MAX, SHIFTED_COLOR),
    });
    expect(
      ledgerOf(sent).bidirectionalTronWithdrawMap.lookup(requestId).txParams.calldata.value.words,
    ).toEqual([
      evmAddressAbiWord(DEST_TRON),
      numericAbiWord((UINT64_MAX - SHIFTED_TOKEN_FEES.withdraw) * SHIFT_12),
    ]);
  });

  it("burns the coin and mints the fee in the shifted colour, in coin units", async () => {
    const { contract, ctx } = await deployWithShiftedTokens();
    const started = (await startTronWithdraw(contract, ctx, VALID_SHIFTED_WITHDRAW)).context;
    expect(shieldedMintsSince(ctx, started)).toEqual([
      [
        bytesToHex(pureCircuits.tronCoinColour(SHIFTED_TRC20, SHIFT_12)),
        SHIFTED_TOKEN_FEES.withdraw,
      ],
    ]);
    const outputs = zswapOutputs(started);
    const burn = first(
      outputs.filter((o) => o.recipient.is_left && o.recipient.left.bytes.every((b) => b === 0)),
      "burn output",
    );
    expect(burn.coinInfo.color).toEqual(SHIFTED_COLOR);
    expect(burn.coinInfo.value).toBe(AMOUNT + SHIFTED_TOKEN_FEES.withdraw);
    const fee = first(
      outputs.filter(
        (o) =>
          o.recipient.is_left &&
          bytesToHex(o.recipient.left.bytes) === bytesToHex(FEE_RECIPIENT_CPK),
      ),
      "fee output",
    );
    expect(fee.coinInfo).toEqual({
      nonce: pureCircuits.feeMintNonce(VALID_SHIFTED_WITHDRAW.coin.nonce),
      color: SHIFTED_COLOR,
      value: SHIFTED_TOKEN_FEES.withdraw,
    });
  });

  it.each([
    ["its unshifted colour", colourOf(pureCircuits.vaultTronTokenDomainSeparator(SHIFTED_TRC20))],
    ["its colour at another factor", colourOf(pureCircuits.tronCoinColour(SHIFTED_TRC20, SHIFT_6))],
    [
      "another token's colour at the same factor",
      colourOf(pureCircuits.tronCoinColour(MICRO_SHIFTED_TRC20, SHIFT_12)),
    ],
  ] as const)("refuses a coin in %s", async (_name, colour) => {
    const { contract, ctx } = await deployWithShiftedTokens();
    await expect(
      startTronWithdraw(contract, ctx, {
        ...VALID_SHIFTED_WITHDRAW,
        coin: vaultCoin(AMOUNT + SHIFTED_TOKEN_FEES.withdraw, colour),
      }),
    ).rejects.toThrow(/Coin is not the vault token for this TRC-20/);
  });

  it.each([OutputKind.failed, OutputKind.unviable])(
    "re-mints the amount in the shifted colour on a %s transfer",
    async (outputKind) => {
      const { contract, ctx } = await deployWithShiftedTokens();
      const { context: sent, requestId } = await sentTronWithdraw(
        contract,
        ctx,
        VALID_SHIFTED_WITHDRAW,
      );
      const attested = await attest(
        contract,
        sent,
        respond(requestId, outputKind, OUTPUT_EMPTY, TRON_ATTESTED_HEIGHT),
      );
      const settled = (
        await contract.circuits.completeTronWithdraw(
          attested,
          requestId,
          OUTPUT_IGNORED,
          MINT_NONCE,
        )
      ).context;
      expect(coinsMinted(attested, settled).map(({ coinInfo }) => coinInfo)).toEqual([
        { nonce: MINT_NONCE, color: SHIFTED_COLOR, value: AMOUNT },
      ]);
    },
  );

  // Deposit AMOUNT coin units (AMOUNT·10^12 base units in), then withdraw that very coin:
  // AMOUNT - fee units leave as (AMOUNT - fee)·10^12 base units, and the fee stays a coin.
  it("round-trips a deposit to a withdrawal exactly, in coin units", async () => {
    const { contract, ctx } = await deployWithShiftedTokens();
    const depositStarted = (
      await contract.circuits.startTronDeposit(
        ctx,
        80n,
        { ...VALID_TRON_WITHDRAW.tronTx, feeLimit: DEFAULT_TRON_FEE_LIMIT },
        { tokenAddress: SHIFTED_TRC20, amount: AMOUNT },
      )
    ).context;
    const depositOut = queuedRequestIndex(ledgerOf(depositStarted), 80n);
    const depositFlushed = await flush(contract, depositStarted, [80n], []);
    const depositSent = (await contract.circuits.sendTronDeposit(depositFlushed, depositOut))
      .context;
    const depositId = first(ledgerOf(depositSent).bidirectionalTronDepositMap, "Tron deposit")[0];
    expect(
      ledgerOf(depositSent).bidirectionalTronDepositMap.lookup(depositId).txParams.calldata.value
        .words,
    ).toEqual([evmAddressAbiWord(VAULT_EVM), numericAbiWord(AMOUNT * SHIFT_12)]);
    const depositAttested = await attest(
      contract,
      depositSent,
      respond(depositId, OutputKind.executed, OUTPUT_TRUE, TRON_ATTESTED_HEIGHT),
    );
    const deposited = (
      await contract.circuits.completeTronDeposit(
        depositAttested,
        depositId,
        OUTPUT_TRUE,
        MINT_NONCE,
        {
          is_some: false,
          value: {
            is_left: true,
            left: { bytes: new Uint8Array(32) },
            right: { bytes: new Uint8Array(32) },
          },
        },
      )
    ).context;
    const coin = first(coinsMinted(depositAttested, deposited), "deposited coin").coinInfo;
    expect(coin).toEqual({ nonce: MINT_NONCE, color: SHIFTED_COLOR, value: AMOUNT });

    const withdrawAmount = AMOUNT - SHIFTED_TOKEN_FEES.withdraw;
    const withdrawn = await sentTronWithdraw(contract, deposited, {
      ...VALID_SHIFTED_WITHDRAW,
      withdraw: { ...VALID_SHIFTED_WITHDRAW.withdraw, amount: withdrawAmount },
      tronTx: { ...VALID_SHIFTED_WITHDRAW.tronTx, timestamp: ms(NOW - 9) },
      coin,
    });
    expect(
      ledgerOf(withdrawn.context).bidirectionalTronWithdrawMap.lookup(withdrawn.requestId).txParams
        .calldata.value.words,
    ).toEqual([evmAddressAbiWord(DEST_TRON), numericAbiWord(withdrawAmount * SHIFT_12)]);
    expect(shieldedMintsSince(deposited, withdrawn.context)).toEqual([
      [
        bytesToHex(pureCircuits.tronCoinColour(SHIFTED_TRC20, SHIFT_12)),
        SHIFTED_TOKEN_FEES.withdraw,
      ],
    ]);
    const withdrawAttested = await attest(
      contract,
      withdrawn.context,
      respond(withdrawn.requestId, OutputKind.executed, OUTPUT_TRUE, TRON_ATTESTED_HEIGHT + 1n),
    );
    const settled = (
      await contract.circuits.completeTronWithdraw(
        withdrawAttested,
        withdrawn.requestId,
        OUTPUT_TRUE,
        MINT_NONCE,
      )
    ).context;
    expect(coinsMinted(withdrawAttested, settled)).toEqual([]);
  });
});
