// Simulator-level unit tests: the contract runs entirely in-process via
// @midnightntwrk/compact-runtime-v1. No ledger, no network, no proving.

import {
  type EncodedRecipient,
  type EncodedZswapLocalState,
  rawTokenType,
  StateMap,
  StateValue,
} from "@midnightntwrk/compact-runtime-v1";
import {
  asciiPadded,
  assembleCalldata,
  bytesToHex,
  calculateAttestedOutputHash,
  calculateRequestId,
  decodeSignBidirectionalEventNotificationPayload,
  decodeSignBidirectionalNotification,
  decodeSignetLogEvents,
  evmAddressAbiWord,
  hexToBytes,
  isEvmRequest,
  MPCDestination,
  MPCSignatureAlgorithm,
  numericAbiWord,
  OutputKind,
  pureCircuits as signetCircuits,
  readSignetRequestsLedgerFromState,
  requestIdBytes,
  type RequestIdHex,
  requestIdHex,
  respondBidirectionalEventToCircuitInput,
  serializeRespondOutput,
  type SignBidirectionalEvent,
  type SignBidirectionalEventLedgerMap,
  SignetEventName,
  signetFieldNodeByPath,
  toSignBidirectionalEventIndex,
  TxParamType,
} from "@sig-net/midnight";
import { attestRespondBidirectional } from "@sig-net/midnight/testing";
import { describe, expect, it } from "vitest";

import {
  Action,
  type Contract,
  ledger,
  pureCircuits,
  VAULT_APPROVE_REQUESTS_PATH,
  VAULT_DEPOSIT_REQUESTS_PATH,
  VAULT_REDEEM_REQUESTS_PATH,
  VAULT_REPLACE_NONCE_REQUESTS_PATH,
  VAULT_SUPPLY_REQUESTS_PATH,
  VAULT_SWAP_REQUESTS_PATH,
  VAULT_WITHDRAW_REQUESTS_PATH,
  type VaultLedgerState,
  type VaultPrivateState,
} from "../src/index.ts";
import { compiledFieldIndex } from "./compiled-ledger.ts";
import {
  AMOUNT,
  ATTESTED_HEIGHT,
  attestationOf,
  CALLER_RECIPIENT,
  CHAIN_ID,
  coin,
  completeRequest,
  CPK,
  DEPOSIT_GAS,
  deployInitialisedVault,
  deployVault,
  DEST_EVM,
  ERC20,
  ERC20_COLOUR,
  ERC20_OUT,
  EVM_START_HEIGHT,
  EXECUTED_OUTPUT,
  FEE_RECIPIENT_CPK,
  FEE_RECIPIENT_EPK,
  ledgerOf,
  MINT_NONCE,
  MPC_KEY_VERSION,
  MPC_RESPONSE_KEY,
  openRequest,
  respond,
  ROUTER,
  SECRET_KEY,
  SIGNET_ADDRESS,
  startRequest,
  STATA_TOKEN,
  STATA_TOKEN_FEES,
  STATA_UNDERLYING,
  STATA_UNDERLYING_FEES,
  stateOf,
  TOKEN_FEES,
  VAULT_ADDRESS,
  VAULT_EVM,
  type VaultContext,
  vaultContext,
  Verdict,
} from "./vault-simulator.ts";

// ---- Fixtures ----

const bytes = (length: number, fill: number): Uint8Array => new Uint8Array(length).fill(fill);

// A `toHaveLength` assertion does not narrow the index read that follows it,
// so take the first element by iterating and fail naming what was missing.
const first = <T>(items: Iterable<T>, what: string): T => {
  for (const item of items) {
    return item;
  }
  throw new Error(`expected at least one ${what}`);
};

// The vault records only evmType2 requests, so narrow the SDK's index to them.
const evmEventIndex = (
  map: Parameters<typeof toSignBidirectionalEventIndex>[0],
): Map<RequestIdHex, SignBidirectionalEvent> => {
  const index = new Map<RequestIdHex, SignBidirectionalEvent>();
  for (const [idHex, record] of toSignBidirectionalEventIndex(map)) {
    if (!isEvmRequest(record)) throw new Error(`request ${idHex} is not evmType2`);
    index.set(idHex, record);
  }
  return index;
};

// A stranger's secret, which no request of these tests is started with.
const OTHER_SECRET_KEY = bytes(32, 8);

const DEPLOYER_COMMITMENT = pureCircuits.userCommitment(SECRET_KEY);
const OTHER_COMMITMENT = pureCircuits.userCommitment(OTHER_SECRET_KEY);

/**
 * A context over the state `ctx` left, calling as the stranger {@link OTHER_SECRET_KEY}.
 *
 * @param ctx - The context whose ledger state the stranger sees.
 * @returns The context.
 */
const strangerContext = (ctx: VaultContext): VaultContext =>
  vaultContext(stateOf(ctx), OTHER_SECRET_KEY);

// The ERC20 transfer(address,uint256) selector: the TS mirror of the literal
// `Bytes [0xa9, 0x05, 0x9c, 0xbb]` hardcoded in erc20-vault.compact.
const ERC20_TRANSFER_SELECTOR = new Uint8Array([0xa9, 0x05, 0x9c, 0xbb]);

// An ERC20 the vault never allows.
const UNLISTED_ERC20 = bytes(20, 0x99);
const ZERO_ADDRESS = new Uint8Array(20);
const UINT64_MAX = 18446744073709551615n;

// A fee of one base unit for every action: the smallest fee a start mints.
const UNIT_FEES = { withdraw: 1n, swap: 1n, supply: 1n, redeem: 1n };
// A fee of zero for every action: a start then burns the principal alone and mints nothing.
const NO_FEES = { withdraw: 0n, swap: 0n, supply: 0n, redeem: 0n };

// Attested uint256 values the vault's Uint<64> readers (swapAmountIn, supplyShares,
// redeemAssets) refuse, each with the abort it ends in: the Uint<64> cast up to the
// Uint<128> maximum, the SDK's checkedTruncationU128 above it.
const UINT64_OVERFLOW_CASES = [
  {
    name: "one above the Uint<64> maximum",
    value: UINT64_MAX + 1n,
    error: /greater than 18446744073709551615/,
  },
  {
    name: "the Uint<128> maximum",
    value: (1n << 128n) - 1n,
    error: /greater than 18446744073709551615/,
  },
  { name: "the uint256 maximum", value: (1n << 256n) - 1n, error: /Value exceeds Uint<128>/ },
];

const VAULT_ADDRESS_BYTES = hexToBytes(VAULT_ADDRESS);
const USER_COMMITMENT = pureCircuits.userCommitment(SECRET_KEY, { bytes: VAULT_ADDRESS_BYTES });

// These literals pin the schemas recorded by the compiled send circuits. The respond
// schema field is reserved: constructSignBidirectionalEventV1 pins it to Bytes<0>.
const EXPECTED_OUTPUT_SCHEMA = asciiPadded('[{"name":"success","type":"bool"}]', 34);
const RESERVED_RESPOND_SCHEMA = new Uint8Array(0);
const EXPECTED_ROUTING = {
  algo: MPCSignatureAlgorithm.ecdsa,
  signatureDest: MPCDestination.unused,
  params: new Uint8Array(64),
  executionDest: signetCircuits.ethereumCaip2Id(),
  outputDeserializationSchema: EXPECTED_OUTPUT_SCHEMA,
  respondSerializationSchema: RESERVED_RESPOND_SCHEMA,
};

// The vault-signed path every vault account request is recorded under.
const VAULT_PATH = asciiPadded("vault", 32);

// The vault's gas settings initialise() stores, which every vault-signed start copies.
const DEFAULT_VAULT_GAS = {
  gasLimit: 200_000n,
  maxFeePerGas: 150_000_000_000n,
  maxPriorityFeePerGas: 1_000_000_000n,
};

/** A deposit's `startDeposit` arguments: the caller's EVM nonce, the gas envelope and the request. */
interface DepositCallArgs {
  evmNonce: bigint;
  gas: typeof DEPOSIT_GAS;
  deposit: { erc20Address: Uint8Array; amount: bigint };
}

/**
 * Known-good deposit call args, the base every test varies from.
 * Shared across tests: NEVER mutate. Build a variation as an explicit spread
 * of this base with the delta inline (see {@link DEPOSIT_REJECTION_CASES}).
 */
const VALID_DEPOSIT: DepositCallArgs = {
  evmNonce: 0n,
  gas: DEPOSIT_GAS,
  deposit: { erc20Address: ERC20, amount: AMOUNT },
};

// An MPC response secret OTHER than the one initialise pinned the key of.
const IMPOSTER_SECRET = bytes(32, 0x43);

const VAULT_OUTPUT_SCHEMA = pureCircuits.vaultOutputSchema();

// A successful remote execution: the decoded bool as the MPC attests it, serialised through
// the compiled output schema to the two version bytes and a 0x01 byte (the circuits take it
// as Bytes<3>).
const OUTPUT_SUCCESS = serializeRespondOutput(VAULT_OUTPUT_SCHEMA, { success: true });

// An EXECUTED transfer that returned false: the two version bytes and a 0x00 byte.
const OUTPUT_FALSE = serializeRespondOutput(VAULT_OUTPUT_SCHEMA, { success: false });

// A failed or unviable execution attests an empty output.
const OUTPUT_EMPTY = new Uint8Array(0);

// A 3-byte complete takes an output on every verdict and ignores it on a failure.
const OUTPUT_IGNORED = new Uint8Array(3);

// The zswap local state a circuit run produced, failing when there is none.
const zswapState = (context: VaultContext): EncodedZswapLocalState => {
  const state = context.callContext.currentZswapLocalState;
  if (!state) {
    throw new Error("expected zswap local state on the circuit context");
  }
  return state;
};

// The coins a settle minted: the zswap outputs `settled` holds beyond `before`'s, as a
// threaded context accumulates the outputs of every circuit run before it.
const coinsMinted = (
  before: VaultContext,
  settled: VaultContext,
): EncodedZswapLocalState["outputs"] =>
  zswapState(settled).outputs.slice(zswapState(before).outputs.length);

// The shielded mints a settle requested, as [token, amount] pairs: each token's total in
// `settled`'s effects map beyond `before`'s. A zero-value mint leaves the totals
// unchanged, so only the output list shows it.
const shieldedMintsSince = (before: VaultContext, settled: VaultContext): [string, bigint][] => {
  const earlier = before.callContext.currentQueryContext.effects.shieldedMints;
  return [...settled.callContext.currentQueryContext.effects.shieldedMints.entries()]
    .map(([token, amount]): [string, bigint] => [token, amount - (earlier.get(token) ?? 0n)])
    .filter(([, amount]) => amount !== 0n);
};

// Where every settle but a deposit naming a recipient mints: the caller's own coin
// public key, ownPublicKey().
const TO_CALLER: EncodedRecipient = {
  is_left: true,
  left: { bytes: hexToBytes(CPK) },
  right: { bytes: new Uint8Array(32) },
};

const OTHER_WALLET_RECIPIENT = {
  is_some: true,
  value: {
    is_left: true,
    left: { bytes: bytes(32, 0x21) },
    right: { bytes: new Uint8Array(32) },
  },
};
const CONTRACT_RECIPIENT = {
  is_some: true,
  value: {
    is_left: false,
    left: { bytes: new Uint8Array(32) },
    right: { bytes: bytes(32, 0x3c) },
  },
};

// The stdlib's shieldedBurnAddress() recipient: the all-zero coin public key.
// The burn-output assertions below are the lockstep check for this mirror.
const BURN_ADDRESS_BYTES = new Uint8Array(32);

// A start's burn output: the one addressed to the all-zero burn key.
const burnOutputOf = (zswap: EncodedZswapLocalState): EncodedZswapLocalState["outputs"][number] =>
  first(
    zswap.outputs.filter(
      (output) => output.recipient.is_left && output.recipient.left.bytes.every((b) => b === 0),
    ),
    "burn output",
  );

// A start's fee output: the one addressed to the fee recipient's coin public key.
const feeOutputOf = (zswap: EncodedZswapLocalState): EncodedZswapLocalState["outputs"][number] =>
  first(
    zswap.outputs.filter(
      (output) =>
        output.recipient.is_left &&
        bytesToHex(output.recipient.left.bytes) === bytesToHex(FEE_RECIPIENT_CPK),
    ),
    "fee output",
  );

// The mint key completeWithdraw re-mints the surrendered ERC20's vault token under.
const VAULT_TOKEN_MINT_KEY = bytesToHex(pureCircuits.vaultTokenDomainSeparator(ERC20));

// The `SentRequest.inIndex` of a request that holds no input index.
const NO_INDEX = { is_some: false, value: 0n };

// ---- Tests ----

describe("erc20-vault ledger shape", () => {
  it("bidirectionalDepositMap parses into the shared signet-midnight types", async () => {
    const { ctx } = await deployVault(DEPLOYER_COMMITMENT);

    // The assignment is the real assertion: the generated ledger type must
    // stay structurally identical to the shared library's named types.
    const ledgerMap: SignBidirectionalEventLedgerMap = ledgerOf(ctx).bidirectionalDepositMap;

    expect(ledgerMap.isEmpty()).toBe(true);
    expect(evmEventIndex(ledgerMap).size).toBe(0);
  });

  it("MPC-style: finds the event map in RAW state by ledger-tree path, no ledger()", async () => {
    const { ctx } = await deployVault(DEPLOYER_COMMITMENT);

    const rawState = stateOf(ctx);
    const node = signetFieldNodeByPath(rawState, VAULT_DEPOSIT_REQUESTS_PATH);
    expect(node.type()).toBe("map");

    const { requestsIndex } = readSignetRequestsLedgerFromState(
      rawState,
      VAULT_DEPOSIT_REQUESTS_PATH,
    );
    const typedIndex = evmEventIndex(ledgerOf(ctx).bidirectionalDepositMap);
    expect(requestsIndex).toEqual(typedIndex);
    expect(requestsIndex.size).toBe(0);
  });
});

describe("identity commitments", () => {
  it("check 32-byte commitments computed off-chain via the compiled circuit", () => {
    expect(DEPLOYER_COMMITMENT).toHaveLength(32);
    expect(DEPLOYER_COMMITMENT).not.toEqual(new Uint8Array(32));
    expect(DEPLOYER_COMMITMENT).not.toEqual(OTHER_COMMITMENT);
    expect(bytesToHex(DEPLOYER_COMMITMENT)).toBe(
      "1b4ea38ea15ef27210d51268eec2c9fd1d76ed518479e40f3c8748326e825d00",
    );
    const otherVault = pureCircuits.userCommitment(SECRET_KEY, { bytes: bytes(32, 1) });
    expect(bytesToHex(otherVault)).toBe(
      "ce67d9753901f256fe8a2f8d502bbaa6fabff7d1142e4807ac7095747308ee00",
    );
    expect(USER_COMMITMENT).not.toEqual(otherVault);
  });
});

describe("ABI words (shared library circuits)", () => {
  it("TS mirrors match the compiled circuits byte for byte", () => {
    // Words are ABI-ready (big-endian, broadcast form): the library's TS
    // mirrors and its compiled circuits must emit identical bytes. The vault
    // stores exactly these words (see the deposit record tests).
    expect(evmAddressAbiWord(VAULT_EVM)).toEqual(signetCircuits.evmAddressAbiWord(VAULT_EVM));
    expect(numericAbiWord(AMOUNT)).toEqual(signetCircuits.numericAbiWord(AMOUNT));
    expect(signetCircuits.abiWordToUint128(numericAbiWord(AMOUNT))).toBe(AMOUNT);
  });
});

describe("initialise", () => {
  it("is deployer-gated", async () => {
    // Deployed with a stranger's commitment: our caller key can't initialise.
    const { contract, ctx } = await deployVault(OTHER_COMMITMENT);
    await expect(
      contract.circuits.initialise(
        ctx,
        VAULT_EVM,
        ROUTER,
        STATA_UNDERLYING,
        STATA_TOKEN,
        CHAIN_ID,
        MPC_RESPONSE_KEY,
        MPC_KEY_VERSION,
        EVM_START_HEIGHT,
        STATA_UNDERLYING_FEES,
        STATA_TOKEN_FEES,
        { bytes: FEE_RECIPIENT_CPK },
        FEE_RECIPIENT_EPK,
      ),
    ).rejects.toThrow(/Not the deployer/);
  });

  it.each([
    { name: "the legacy key version 0", keyVersion: 0n },
    { name: "key version 1, which predates bidirectional keys", keyVersion: 1n },
    { name: "key version 3, beyond the latest the MPC serves", keyVersion: 3n },
  ])("rejects $name", async ({ keyVersion }) => {
    const { contract, ctx } = await deployVault(DEPLOYER_COMMITMENT);
    await expect(
      contract.circuits.initialise(
        ctx,
        VAULT_EVM,
        ROUTER,
        STATA_UNDERLYING,
        STATA_TOKEN,
        CHAIN_ID,
        MPC_RESPONSE_KEY,
        keyVersion,
        EVM_START_HEIGHT,
        STATA_UNDERLYING_FEES,
        STATA_TOKEN_FEES,
        { bytes: FEE_RECIPIENT_CPK },
        FEE_RECIPIENT_EPK,
      ),
    ).rejects.toThrow(/keyVersion must be 2/);
  });

  it("is one-shot", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    await expect(
      contract.circuits.initialise(
        ctx,
        VAULT_EVM,
        ROUTER,
        STATA_UNDERLYING,
        STATA_TOKEN,
        CHAIN_ID,
        MPC_RESPONSE_KEY,
        MPC_KEY_VERSION,
        EVM_START_HEIGHT,
        STATA_UNDERLYING_FEES,
        STATA_TOKEN_FEES,
        { bytes: FEE_RECIPIENT_CPK },
        FEE_RECIPIENT_EPK,
      ),
    ).rejects.toThrow(/Already initialised/);
  });

  it("rejects a zero chain id", async () => {
    const { contract, ctx } = await deployVault(DEPLOYER_COMMITMENT);
    await expect(
      contract.circuits.initialise(
        ctx,
        VAULT_EVM,
        ROUTER,
        STATA_UNDERLYING,
        STATA_TOKEN,
        0n,
        MPC_RESPONSE_KEY,
        MPC_KEY_VERSION,
        EVM_START_HEIGHT,
        STATA_UNDERLYING_FEES,
        STATA_TOKEN_FEES,
        { bytes: FEE_RECIPIENT_CPK },
        FEE_RECIPIENT_EPK,
      ),
    ).rejects.toThrow(/Chain ID must be positive/);
  });

  it.each([
    {
      name: "a zero router",
      router: ZERO_ADDRESS,
      underlying: STATA_UNDERLYING,
      wrapper: STATA_TOKEN,
      throws: /Router cannot be zero/,
    },
    {
      name: "a zero stataUnderlying",
      router: ROUTER,
      underlying: ZERO_ADDRESS,
      wrapper: STATA_TOKEN,
      throws: /stataUnderlying cannot be zero/,
    },
    {
      name: "a zero stataToken",
      router: ROUTER,
      underlying: STATA_UNDERLYING,
      wrapper: ZERO_ADDRESS,
      throws: /stataToken cannot be zero/,
    },
  ])("rejects $name", async ({ router, underlying, wrapper, throws }) => {
    const { contract, ctx } = await deployVault(DEPLOYER_COMMITMENT);
    await expect(
      contract.circuits.initialise(
        ctx,
        VAULT_EVM,
        router,
        underlying,
        wrapper,
        CHAIN_ID,
        MPC_RESPONSE_KEY,
        MPC_KEY_VERSION,
        EVM_START_HEIGHT,
        STATA_UNDERLYING_FEES,
        STATA_TOKEN_FEES,
        { bytes: FEE_RECIPIENT_CPK },
        FEE_RECIPIENT_EPK,
      ),
    ).rejects.toThrow(throws);
  });

  it("stores the vault EVM address, the chain id and the MPC response key", async () => {
    const { ctx } = await deployInitialisedVault();
    const state = ledgerOf(ctx);
    expect(state.initialised).toBe(true);
    expect(state.vaultEvmAddress).toEqual(VAULT_EVM);
    expect(state.uniswapRouter).toEqual(ROUTER);
    expect(state.evmChainId).toBe(CHAIN_ID);
    expect(state.mpcResponseKey).toEqual(MPC_RESPONSE_KEY);
  });

  it("allows the stata pair with their fees and nothing else", async () => {
    const { contract, ctx } = await deployVault(DEPLOYER_COMMITMENT);
    const initialised = (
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
        STATA_UNDERLYING_FEES,
        STATA_TOKEN_FEES,
        { bytes: FEE_RECIPIENT_CPK },
        FEE_RECIPIENT_EPK,
      )
    ).context;
    const state = ledgerOf(initialised);
    expect(state.allowedTokens.size()).toBe(2n);
    expect(state.allowedTokens.lookup(STATA_UNDERLYING)).toEqual({ fees: STATA_UNDERLYING_FEES });
    expect(state.allowedTokens.lookup(STATA_TOKEN)).toEqual({ fees: STATA_TOKEN_FEES });
  });

  it("stores the fee recipient's keys", async () => {
    const { ctx } = await deployInitialisedVault();
    const state = ledgerOf(ctx);
    expect(state.feeRecipientCoinPublicKey).toEqual({ bytes: FEE_RECIPIENT_CPK });
    expect(state.feeRecipientEncryptionPublicKey).toEqual(FEE_RECIPIENT_EPK);
  });
});


describe("addAllowedToken", () => {
  it("allows the ERC20, so a deposit of it is then accepted", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const unlisted = { erc20Address: UNLISTED_ERC20, amount: AMOUNT };
    await expect(
      contract.circuits.startDeposit(ctx, VALID_DEPOSIT.evmNonce, VALID_DEPOSIT.gas, unlisted),
    ).rejects.toThrow(/ERC20 not allowed/);

    const allowed = (await contract.circuits.addAllowedToken(ctx, UNLISTED_ERC20, TOKEN_FEES))
      .context;
    expect(ledgerOf(allowed).allowedTokens.member(UNLISTED_ERC20)).toBe(true);
    const started = await contract.circuits.startDeposit(
      allowed,
      VALID_DEPOSIT.evmNonce,
      VALID_DEPOSIT.gas,
      unlisted,
    );
    expect(ledgerOf(started.context).depositArgsMap.member(started.result)).toBe(true);
  });

  it("leaves the set unchanged when the ERC20 is already allowed", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const before = ledgerOf(ctx).allowedTokens.size();
    const readded = (await contract.circuits.addAllowedToken(ctx, ERC20, TOKEN_FEES)).context;
    expect(ledgerOf(readded).allowedTokens.size()).toBe(before);
    expect(ledgerOf(readded).allowedTokens.member(ERC20)).toBe(true);
  });

  it("is deployer-gated", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    await expect(
      contract.circuits.addAllowedToken(
        strangerContext(ctx),
        UNLISTED_ERC20,
        TOKEN_FEES,
      ),
    ).rejects.toThrow(/Not the deployer/);
  });

  it("rejects the zero address", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    await expect(contract.circuits.addAllowedToken(ctx, ZERO_ADDRESS, TOKEN_FEES)).rejects.toThrow(
      /ERC20 address cannot be zero/,
    );
  });
});

describe("deposit round-trip", () => {
  it("stores a fully contract-composed event readable identically via ledger(), the shared parser, and the RAW reader", async () => {
    const { contract, ctx } = await deployInitialisedVault();

    const started = await contract.circuits.startDeposit(
      ctx,
      VALID_DEPOSIT.evmNonce,
      VALID_DEPOSIT.gas,
      VALID_DEPOSIT.deposit,
    );
    const next = started.context;
    const state = stateOf(next);

    // Read 1: generated ledger().
    const typedIndex = evmEventIndex(ledger(state).bidirectionalDepositMap);
    // Read 2: MPC-style raw read, no compiled contract involved.
    const rawLedger = readSignetRequestsLedgerFromState(state, VAULT_DEPOSIT_REQUESTS_PATH);

    expect(typedIndex.size).toBe(1);
    expect(rawLedger.requestsIndex).toEqual(typedIndex);

    const [idHex, record] = first(typedIndex.entries(), "indexed signBidirectional request");
    // The start returns the id it recorded the event under.
    expect(requestIdHex(started.result)).toBe(idHex);

    // The cross-contract call's observable effect: the signet signer
    // emitted the notification event, its payload declaring the stored
    // event's id and naming THIS vault and the bidirectionalDepositMap (decoded
    // through the shared library's decoders, the same read the MPC's
    // discovery feed performs).
    const notificationEvents = decodeSignetLogEvents(next.events, SIGNET_ADDRESS);
    expect(notificationEvents).toHaveLength(1);
    const notificationEvent = first(notificationEvents, "signet notification event");
    expect(notificationEvent.name).toBe(SignetEventName.SignBidirectionalEvent);
    const notificationPost = decodeSignBidirectionalEventNotificationPayload(
      notificationEvent.payload,
    );
    // The declared id IS the stored map index: the MPC looks it up directly.
    expect(requestIdHex(notificationPost.requestId)).toBe(idHex);
    expect(decodeSignBidirectionalNotification(notificationPost.event)).toEqual({
      version: 1,
      callerAddress: bytesToHex(VAULT_ADDRESS_BYTES),
      requestsPath: [...VAULT_DEPOSIT_REQUESTS_PATH],
    });

    // The contract-composed envelope: the deposit's token on the
    // initialise-pinned chain, no ETH value, the caller's nonce and gas.
    const { calldata, ...envelope } = record.txParams;
    expect(envelope).toEqual({
      to: ERC20,
      chainId: CHAIN_ID,
      nonce: VALID_DEPOSIT.evmNonce,
      ...VALID_DEPOSIT.gas,
      value: 0n,
      accessListEntryCount: 0n,
      accessList: [],
    });

    // The event commits to its own sender (kernel.self()) and carries the
    // caller's identity commitment as its 32-byte derivation path. The
    // contract-fixed routing matches the TS expectations: the LOCKSTEP CHECK
    // for the in-circuit constants (including the escaped JSON schema
    // literal at its exact 34-byte width).
    expect(record.sender).toEqual({ bytes: VAULT_ADDRESS_BYTES });
    expect(record.path).toEqual(USER_COMMITMENT);
    expect(record.executionDest).toEqual(EXPECTED_ROUTING.executionDest);
    expect(record.keyVersion).toBe(MPC_KEY_VERSION);
    expect(record.algo).toBe(EXPECTED_ROUTING.algo);
    expect(record.signatureDest).toBe(EXPECTED_ROUTING.signatureDest);
    expect(record.params).toEqual(EXPECTED_ROUTING.params);
    expect(record.txParamType).toBe(TxParamType.evmType2);
    expect(record.outputDeserializationSchema).toEqual(
      EXPECTED_ROUTING.outputDeserializationSchema,
    );
    expect(record.respondSerializationSchema).toEqual(EXPECTED_ROUTING.respondSerializationSchema);

    // Contract-built calldata: transfer(vaultEvmAddress, amount) as ABI-ready
    // big-endian words, stored exactly as broadcast.
    expect(calldata.is_some).toBe(true);
    expect(calldata.value.selector).toEqual(ERC20_TRANSFER_SELECTOR);
    expect(calldata.value.noWords).toBe(2n);
    expect(calldata.value.words).toHaveLength(2);
    expect(calldata.value.words[0]).toEqual(evmAddressAbiWord(VAULT_EVM));
    expect(calldata.value.words[1]).toEqual(numericAbiWord(AMOUNT));

    // The map index IS the record's transientHash digest, recomputed off-chain
    // with the library's TS twin of the request-id circuit. This assertion is
    // the lockstep check the twin's deviation note relies on: the id computed
    // in TS must equal the index the REAL compiled contract minted in-circuit.
    expect(idHex).toBe(requestIdHex(calculateRequestId(record)));

    // The start sends: the request is recorded as sent, owned through its request id and
    // stamped with the attested height, and its arguments sit under its request id. A
    // deposit signs with the caller's account, so it takes no vault nonce.
    const vault = ledger(state);
    expect(vault.sentRequests.lookup(started.result)).toEqual({
      action: Action.deposit,
      commitment: pureCircuits.requestOwnershipCommitment(started.result, SECRET_KEY),
      inIndex: NO_INDEX,
    });
    expect(vault.lastSeen.lookup(started.result)).toBe(EVM_START_HEIGHT);
    expect(vault.depositArgsMap.lookup(started.result)).toEqual({
      request: VALID_DEPOSIT.deposit,
      path: DEPLOYER_COMMITMENT,
      gas: VALID_DEPOSIT.gas,
    });
    expect(vault.startedRequests.isEmpty()).toBe(true);
    expect(vault.vaultNonces.isEmpty()).toBe(true);
    expect(vault.vaultNonces.read()).toBe(0n);
  });
});

/** One row of the deposit rejection table: full inputs to expected error. */
interface DepositRejectionCase {
  /** Test name, completing the sentence "rejects <name>". */
  name: string;
  /** Complete call args passed to startDeposit. */
  args: DepositCallArgs;
  /** Error startDeposit must throw. */
  throws: RegExp;
}

const DEPOSIT_REJECTION_CASES: DepositRejectionCase[] = [
  {
    name: "a zero ERC20 address",
    args: { ...VALID_DEPOSIT, deposit: { erc20Address: ZERO_ADDRESS, amount: AMOUNT } },
    throws: /ERC20 not allowed/,
  },
  {
    name: "an ERC20 the vault does not allow",
    args: { ...VALID_DEPOSIT, deposit: { erc20Address: UNLISTED_ERC20, amount: AMOUNT } },
    throws: /ERC20 not allowed/,
  },
  {
    name: "a zero amount",
    args: { ...VALID_DEPOSIT, deposit: { erc20Address: ERC20, amount: 0n } },
    throws: /Amount must be positive/,
  },
  {
    name: "an amount above Uint<64> max (unclaimable)",
    args: { ...VALID_DEPOSIT, deposit: { erc20Address: ERC20, amount: UINT64_MAX + 1n } },
    throws: /Amount exceeds Uint<64> max/,
  },
  {
    name: "a zero gas limit",
    args: { ...VALID_DEPOSIT, gas: { ...DEPOSIT_GAS, gasLimit: 0n } },
    throws: /Gas limit must be positive/,
  },
];

describe("deposit validation", () => {
  it.each(DEPOSIT_REJECTION_CASES)("rejects $name", async ({ args, throws }) => {
    const { contract, ctx } = await deployInitialisedVault();
    await expect(
      contract.circuits.startDeposit(ctx, args.evmNonce, args.gas, args.deposit),
    ).rejects.toThrow(throws);
  });

  it("rejects before initialise", async () => {
    const { contract, ctx } = await deployVault(DEPLOYER_COMMITMENT);
    await expect(
      contract.circuits.startDeposit(
        ctx,
        VALID_DEPOSIT.evmNonce,
        VALID_DEPOSIT.gas,
        VALID_DEPOSIT.deposit,
      ),
    ).rejects.toThrow(/Not initialised/);
  });

  it("an identical repeat names the same transaction and is refused while the first is open", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const sent = await contract.circuits.startDeposit(
      ctx,
      VALID_DEPOSIT.evmNonce,
      VALID_DEPOSIT.gas,
      VALID_DEPOSIT.deposit,
    );

    await expect(
      contract.circuits.startDeposit(
        sent.context,
        VALID_DEPOSIT.evmNonce,
        VALID_DEPOSIT.gas,
        VALID_DEPOSIT.deposit,
      ),
    ).rejects.toThrow(/Request already sent/);
  });

  it("an identical repeat is accepted once the first is completed, and stamped at the height its attestation raised", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const sent = await contract.circuits.startDeposit(
      ctx,
      VALID_DEPOSIT.evmNonce,
      VALID_DEPOSIT.gas,
      VALID_DEPOSIT.deposit,
    );
    const attested = await contract.circuits.recordAttestation(
      sent.context,
      respond(sent.result, OutputKind.failed, OUTPUT_EMPTY, ATTESTED_HEIGHT),
    );
    const completed = await contract.circuits.completeDeposit(
      attested.context,
      sent.result,
      OUTPUT_IGNORED,
      MINT_NONCE,
      CALLER_RECIPIENT,
    );

    const repeat = await contract.circuits.startDeposit(
      completed.context,
      VALID_DEPOSIT.evmNonce,
      VALID_DEPOSIT.gas,
      VALID_DEPOSIT.deposit,
    );

    expect(repeat.result).toEqual(sent.result);
    expect(ledgerOf(repeat.context).lastSeen.lookup(repeat.result)).toBe(ATTESTED_HEIGHT);
  });

  it("the SAME caller depositing twice with different EVM nonces gets two ids", async () => {
    const { contract, ctx } = await deployInitialisedVault();

    const afterFirst = await contract.circuits.startDeposit(
      ctx,
      VALID_DEPOSIT.evmNonce,
      VALID_DEPOSIT.gas,
      VALID_DEPOSIT.deposit,
    );
    const afterSecond = await contract.circuits.startDeposit(
      afterFirst.context,
      VALID_DEPOSIT.evmNonce + 1n,
      VALID_DEPOSIT.gas,
      VALID_DEPOSIT.deposit,
    );

    expect(afterSecond.result).not.toEqual(afterFirst.result);
    expect(evmEventIndex(ledgerOf(afterSecond.context).bidirectionalDepositMap).size).toBe(2);
  });
});

describe("Boolean attested output bytes", () => {
  it.each([
    { success: true, expected: Uint8Array.of(0, 0, 1) },
    { success: false, expected: Uint8Array.of(0, 0, 0) },
  ])("serialises success=$success as two version bytes and one byte", ({ success, expected }) => {
    expect(serializeRespondOutput(VAULT_OUTPUT_SCHEMA, { success })).toEqual(expected);
  });
});

describe("completeDeposit settle", () => {
  it.each([
    { name: "no recipient: mints to the caller", recipient: CALLER_RECIPIENT, mintedTo: TO_CALLER },
    {
      name: "an explicit wallet recipient: mints to the given coin public key",
      recipient: OTHER_WALLET_RECIPIENT,
      mintedTo: OTHER_WALLET_RECIPIENT.value,
    },
    {
      name: "an explicit contract recipient: mints to the given contract address",
      recipient: CONTRACT_RECIPIENT,
      mintedTo: CONTRACT_RECIPIENT.value,
    },
  ])("$name and consumes the request", async ({ recipient, mintedTo }) => {
    const { contract, ctx } = await deployInitialisedVault();
    const { context, requestId } = await openRequest(contract, ctx, Action.deposit, 1n);
    const attested = (
      await contract.circuits.recordAttestation(
        context,
        respond(requestId, OutputKind.executed, OUTPUT_SUCCESS, ATTESTED_HEIGHT),
      )
    ).context;

    const next = (
      await contract.circuits.completeDeposit(
        attested,
        requestId,
        OUTPUT_SUCCESS,
        MINT_NONCE,
        recipient,
      )
    ).context;

    expect(next.callContext.currentQueryContext.effects.shieldedMints.size).toBe(1);
    expect(coinsMinted(attested, next)).toEqual([
      {
        coinInfo: { nonce: MINT_NONCE, color: ERC20_COLOUR, value: AMOUNT },
        recipient: mintedTo,
      },
    ]);
    const state = ledgerOf(next);
    expect(state.bidirectionalDepositMap.isEmpty()).toBe(true);
    expect(state.depositArgsMap.isEmpty()).toBe(true);
    expect(state.sentRequests.isEmpty()).toBe(true);
    expect(state.attestations.isEmpty()).toBe(true);
    expect(state.lastSeen.isEmpty()).toBe(true);
  });

  it.each([
    {
      name: "a sweep that returned false",
      outputKind: OutputKind.executed,
      signedOutput: OUTPUT_FALSE,
      presentedOutput: OUTPUT_FALSE,
    },
    {
      name: "a failed sweep",
      outputKind: OutputKind.failed,
      signedOutput: OUTPUT_EMPTY,
      presentedOutput: OUTPUT_IGNORED,
    },
    {
      name: "an unviable sweep",
      outputKind: OutputKind.unviable,
      signedOutput: OUTPUT_EMPTY,
      presentedOutput: OUTPUT_IGNORED,
    },
  ])(
    "closes $name without minting",
    async ({ outputKind, signedOutput, presentedOutput }) => {
      const { contract, ctx } = await deployInitialisedVault();
      const { context, requestId } = await openRequest(contract, ctx, Action.deposit, 1n);
      const attested = (
        await contract.circuits.recordAttestation(
          context,
          respond(requestId, outputKind, signedOutput, ATTESTED_HEIGHT),
        )
      ).context;

      const next = (
        await contract.circuits.completeDeposit(
          attested,
          requestId,
          presentedOutput,
          MINT_NONCE,
          CALLER_RECIPIENT,
        )
      ).context;

      expect(next.callContext.currentQueryContext.effects.shieldedMints.size).toBe(0);
      const state = ledgerOf(next);
      expect(state.bidirectionalDepositMap.isEmpty()).toBe(true);
      expect(state.depositArgsMap.isEmpty()).toBe(true);
      expect(state.sentRequests.isEmpty()).toBe(true);
      expect(state.attestations.isEmpty()).toBe(true);
    },
  );

  it("closes a deposit whose attestation was stale without minting, whatever the attestation claimed", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const { context, requestId } = await openRequest(contract, ctx, Action.deposit, 1n);
    const attested = (
      await contract.circuits.recordAttestation(
        context,
        attestationOf(Action.deposit, requestId, Verdict.Stale),
      )
    ).context;

    const next = (
      await contract.circuits.completeDeposit(
        attested,
        requestId,
        OUTPUT_IGNORED,
        MINT_NONCE,
        CALLER_RECIPIENT,
      )
    ).context;

    expect(next.callContext.currentQueryContext.effects.shieldedMints.size).toBe(0);
    expect(ledgerOf(next).sentRequests.isEmpty()).toBe(true);
  });

  it("rejects presented output bytes that differ from the recorded attestation", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const { context, requestId } = await openRequest(contract, ctx, Action.deposit, 1n);
    // Recorded honestly over the FALSE result, then settled presenting a
    // success byte: the output no longer hashes to the record's output hash.
    const attested = (
      await contract.circuits.recordAttestation(
        context,
        respond(requestId, OutputKind.executed, OUTPUT_FALSE, ATTESTED_HEIGHT),
      )
    ).context;
    await expect(
      contract.circuits.completeDeposit(
        attested,
        requestId,
        OUTPUT_SUCCESS,
        MINT_NONCE,
        CALLER_RECIPIENT,
      ),
    ).rejects.toThrow(/Output does not match the attestation/);
  });

  it("rejects an attestation over the output with a trailing zero", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const { context, requestId } = await openRequest(contract, ctx, Action.deposit, 1n);
    // [0, 0, 1, 0] and [0, 0, 1] share an output hash: only the recorded width tells the
    // 4-byte attestation apart from the 3-byte success the settle presents.
    const attested = (
      await contract.circuits.recordAttestation(
        context,
        respond(
          requestId,
          OutputKind.executed,
          Uint8Array.of(...OUTPUT_SUCCESS, 0),
          ATTESTED_HEIGHT,
        ),
      )
    ).context;
    await expect(
      contract.circuits.completeDeposit(
        attested,
        requestId,
        OUTPUT_SUCCESS,
        MINT_NONCE,
        CALLER_RECIPIENT,
      ),
    ).rejects.toThrow(/Output does not match the attestation/);
  });

  it("rejects a complete before the attestation is recorded", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const { context, requestId } = await openRequest(contract, ctx, Action.deposit, 1n);
    await expect(
      contract.circuits.completeDeposit(
        context,
        requestId,
        OUTPUT_SUCCESS,
        MINT_NONCE,
        CALLER_RECIPIENT,
      ),
    ).rejects.toThrow(/Attestation not recorded/);
  });

  it("claims once: a second claim for the same request rejects", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const { context, requestId } = await openRequest(contract, ctx, Action.deposit, 1n);
    const attested = (
      await contract.circuits.recordAttestation(
        context,
        respond(requestId, OutputKind.executed, OUTPUT_SUCCESS, ATTESTED_HEIGHT),
      )
    ).context;
    const next = (
      await contract.circuits.completeDeposit(
        attested,
        requestId,
        OUTPUT_SUCCESS,
        MINT_NONCE,
        CALLER_RECIPIENT,
      )
    ).context;
    await expect(
      contract.circuits.completeDeposit(
        next,
        requestId,
        OUTPUT_SUCCESS,
        MINT_NONCE,
        CALLER_RECIPIENT,
      ),
      // The first claim removed the request's sent entry.
    ).rejects.toThrow(/Request not sent/);
  });

  it("rejects a caller other than the original depositor, even one naming themselves recipient", async () => {
    // The sent entry pins the DEPOSITOR's ownership commitment, and the
    // stranger's witness recomputes a different one.
    const { contract, ctx } = await deployInitialisedVault();
    const { context, requestId } = await openRequest(contract, ctx, Action.deposit, 1n);
    const attested = (
      await contract.circuits.recordAttestation(
        context,
        respond(requestId, OutputKind.executed, OUTPUT_SUCCESS, ATTESTED_HEIGHT),
      )
    ).context;
    await expect(
      contract.circuits.completeDeposit(
        strangerContext(attested),
        requestId,
        OUTPUT_SUCCESS,
        MINT_NONCE,
        OTHER_WALLET_RECIPIENT,
      ),
    ).rejects.toThrow(/Not the requester/);
  });
});

// ---- Withdraw fixtures ----

/** A surrendered vault coin: fixed nonce, the given value and colour. */
const vaultCoin = (
  value: bigint,
  color: Uint8Array = ERC20_COLOUR,
): ReturnType<typeof coin> => coin(value, color, bytes(32, 0x0c));

/**
 * A withdrawal's `startWithdraw` arguments: the input index, the
 * `WithdrawRequest` and the surrendered coin. The nonce and gas are the
 * vault's, so the caller passes neither.
 */
interface WithdrawCallArgs {
  inIndex: bigint;
  withdraw: { erc20Address: Uint8Array; amount: bigint; destEvmAddress: Uint8Array };
  coin: ReturnType<typeof coin>;
}

/**
 * Known-good withdraw call args, the base every test varies from.
 * Shared across tests: NEVER mutate. Build a variation as an explicit spread
 * of this base with the delta inline (see {@link WITHDRAW_REJECTION_CASES}).
 */
const VALID_WITHDRAW: WithdrawCallArgs = {
  inIndex: 11n,
  withdraw: { erc20Address: ERC20, amount: AMOUNT, destEvmAddress: DEST_EVM },
  coin: vaultCoin(AMOUNT + TOKEN_FEES.withdraw),
};

/**
 * VALID_WITHDRAW at the next index, surrendering a coin of its own: a threaded context
 * claims every coin its circuits received, and claiming one coin twice aborts.
 */
const SECOND_WITHDRAW: WithdrawCallArgs = {
  ...VALID_WITHDRAW,
  inIndex: VALID_WITHDRAW.inIndex + 1n,
  coin: { ...VALID_WITHDRAW.coin, nonce: bytes(32, 0x0d) },
};

// ---- Withdraw tests ----

describe("withdraw round-trip", () => {
  it("start takes the next vault nonce, and send records a vault-path event at it", async () => {
    const { contract, ctx } = await deployInitialisedVault();

    const started = (
      await contract.circuits.startWithdraw(
        ctx,
        VALID_WITHDRAW.inIndex,
        VALID_WITHDRAW.withdraw,
        VALID_WITHDRAW.coin,
      )
    ).context;
    expect(ledgerOf(started).startedRequests.lookup(VALID_WITHDRAW.inIndex)).toEqual({
      action: Action.withdraw,
      commitment: pureCircuits.indexOwnershipCommitment(VALID_WITHDRAW.inIndex, SECRET_KEY),
    });
    expect(ledgerOf(started).vaultNonces.lookup(VALID_WITHDRAW.inIndex)).toBe(0n);
    expect(ledgerOf(started).vaultNonces.read()).toBe(1n);
    expect(ledgerOf(started).withdrawArgsMap.lookup(VALID_WITHDRAW.inIndex)).toEqual({
      request: VALID_WITHDRAW.withdraw,
      gas: DEFAULT_VAULT_GAS,
      fee: TOKEN_FEES.withdraw,
    });

    const next = (await contract.circuits.sendWithdraw(started, VALID_WITHDRAW.inIndex)).context;
    const state = stateOf(next);

    const typedIndex = evmEventIndex(ledger(state).bidirectionalWithdrawMap);
    const rawLedger = readSignetRequestsLedgerFromState(state, VAULT_WITHDRAW_REQUESTS_PATH);
    expect(typedIndex.size).toBe(1);
    expect(rawLedger.requestsIndex).toEqual(typedIndex);
    const [idHex, record] = first(typedIndex.entries(), "indexed withdraw request");

    // The notification names THIS vault and the bidirectionalWithdrawMap.
    const notificationEvent = first(
      decodeSignetLogEvents(next.events, SIGNET_ADDRESS),
      "signet notification event",
    );
    expect(notificationEvent.name).toBe(SignetEventName.SignBidirectionalEvent);
    const notificationPost = decodeSignBidirectionalEventNotificationPayload(
      notificationEvent.payload,
    );
    expect(requestIdHex(notificationPost.requestId)).toBe(idHex);
    expect(decodeSignBidirectionalNotification(notificationPost.event)).toEqual({
      version: 1,
      callerAddress: bytesToHex(VAULT_ADDRESS_BYTES),
      requestsPath: [...VAULT_WITHDRAW_REQUESTS_PATH],
    });

    // The vault's own account signs: the derivation path is the contract-fixed
    // 32-byte literal "vault", the nonce is the one the start took, and the gas is
    // the vault's setting copied at start.
    expect(record.sender).toEqual({ bytes: VAULT_ADDRESS_BYTES });
    expect(record.path).toEqual(VAULT_PATH);
    const { calldata, ...envelope } = record.txParams;
    expect(envelope).toEqual({
      to: ERC20,
      chainId: CHAIN_ID,
      nonce: 0n,
      ...DEFAULT_VAULT_GAS,
      value: 0n,
      accessListEntryCount: 0n,
      accessList: [],
    });
    expect(record.executionDest).toEqual(EXPECTED_ROUTING.executionDest);
    expect(record.keyVersion).toBe(MPC_KEY_VERSION);
    expect(record.algo).toBe(EXPECTED_ROUTING.algo);
    expect(record.signatureDest).toBe(EXPECTED_ROUTING.signatureDest);
    expect(record.params).toEqual(EXPECTED_ROUTING.params);
    expect(record.txParamType).toBe(TxParamType.evmType2);
    expect(record.outputDeserializationSchema).toEqual(
      EXPECTED_ROUTING.outputDeserializationSchema,
    );
    expect(record.respondSerializationSchema).toEqual(EXPECTED_ROUTING.respondSerializationSchema);

    // Contract-built calldata: transfer(destEvmAddress, amount).
    expect(calldata.is_some).toBe(true);
    expect(calldata.value.selector).toEqual(ERC20_TRANSFER_SELECTOR);
    expect(calldata.value.noWords).toBe(2n);
    expect(calldata.value.words).toHaveLength(2);
    expect(calldata.value.words[0]).toEqual(evmAddressAbiWord(DEST_EVM));
    expect(calldata.value.words[1]).toEqual(numericAbiWord(AMOUNT));

    expect(idHex).toBe(requestIdHex(calculateRequestId(record)));

    // The send moves the started entry to the sent map under the request id, keeping its
    // ownership commitment and its index, and stamps it with the attested height.
    const requestId = requestIdBytes(idHex);
    const vault = ledger(state);
    expect(vault.startedRequests.isEmpty()).toBe(true);
    expect(vault.sentRequests.lookup(requestId)).toEqual({
      action: Action.withdraw,
      commitment: pureCircuits.indexOwnershipCommitment(VALID_WITHDRAW.inIndex, SECRET_KEY),
      inIndex: { is_some: true, value: VALID_WITHDRAW.inIndex },
    });
    expect(vault.lastSeen.lookup(requestId)).toBe(EVM_START_HEIGHT);
    expect(vault.vaultNonces.lookup(VALID_WITHDRAW.inIndex)).toBe(0n);
    expect(vault.withdrawArgsMap.member(VALID_WITHDRAW.inIndex)).toBe(true);
  });

  it("start burns the surrendered coin, principal plus fee, and mints the fee to the recipient", async () => {
    const { contract, ctx } = await deployInitialisedVault();

    const started = (
      await contract.circuits.startWithdraw(
        ctx,
        VALID_WITHDRAW.inIndex,
        VALID_WITHDRAW.withdraw,
        VALID_WITHDRAW.coin,
      )
    ).context;
    const zswap = zswapState(started);

    // The receive output's coin info must equal the spent coin's exactly: that
    // identity lets the transaction builder pair the two into a same-transaction
    // transient.
    expect(zswap.inputs).toHaveLength(1);
    const consumed = first(zswap.inputs, "consumed coin");
    expect(consumed.color).toEqual(ERC20_COLOUR);
    expect(consumed.value).toBe(AMOUNT + TOKEN_FEES.withdraw);

    expect(zswap.outputs).toHaveLength(3);
    const received = first(
      zswap.outputs.filter((output) => !output.recipient.is_left),
      "contract-owned receive output",
    );
    expect(received.recipient.right.bytes).toEqual(VAULT_ADDRESS_BYTES);
    expect(received.coinInfo).toEqual({
      nonce: consumed.nonce,
      color: consumed.color,
      value: consumed.value,
    });
    const burnOutput = burnOutputOf(zswap);
    expect(burnOutput.coinInfo.color).toEqual(ERC20_COLOUR);
    expect(burnOutput.coinInfo.value).toBe(AMOUNT + TOKEN_FEES.withdraw);
    expect(burnOutput.recipient.left.bytes).toEqual(BURN_ADDRESS_BYTES);

    // The fee: the same colour, minted to the fee recipient under the public nonce
    // the surrendered coin's nonce derives.
    const feeOutput = feeOutputOf(zswap);
    expect(feeOutput.coinInfo).toEqual({
      nonce: pureCircuits.feeMintNonce(VALID_WITHDRAW.coin.nonce),
      color: ERC20_COLOUR,
      value: TOKEN_FEES.withdraw,
    });
  });

  it("withdrawals across DIFFERENT ERC20 colours both land, at consecutive vault nonces", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const otherErc20 = bytes(20, 0xab);
    const otherColor = hexToBytes(
      rawTokenType(pureCircuits.vaultTokenDomainSeparator(otherErc20), VAULT_ADDRESS),
    );
    const otherAllowed = (await contract.circuits.addAllowedToken(ctx, otherErc20, TOKEN_FEES))
      .context;

    const startedFirst = (
      await contract.circuits.startWithdraw(
        otherAllowed,
        VALID_WITHDRAW.inIndex,
        VALID_WITHDRAW.withdraw,
        VALID_WITHDRAW.coin,
      )
    ).context;
    const startedBoth = (
      await contract.circuits.startWithdraw(
        startedFirst,
        SECOND_WITHDRAW.inIndex,
        { erc20Address: otherErc20, amount: AMOUNT, destEvmAddress: DEST_EVM },
        coin(AMOUNT + TOKEN_FEES.withdraw, otherColor, SECOND_WITHDRAW.coin.nonce),
      )
    ).context;
    const sentFirst = (await contract.circuits.sendWithdraw(startedBoth, VALID_WITHDRAW.inIndex))
      .context;
    const sentBoth = (await contract.circuits.sendWithdraw(sentFirst, SECOND_WITHDRAW.inIndex))
      .context;

    const index = evmEventIndex(ledgerOf(sentBoth).bidirectionalWithdrawMap);
    expect([...index.values()].map(({ txParams }) => [txParams.to, txParams.nonce]).sort()).toEqual(
      [
        [ERC20, 0n],
        [otherErc20, 1n],
      ],
    );
    expect(ledgerOf(sentBoth).withdrawArgsMap.size()).toBe(2n);
  });
});

describe("vault nonces", () => {
  it("initialise leaves the vault nonce at 0", async () => {
    const { ctx } = await deployInitialisedVault();
    expect(ledgerOf(ctx).vaultNonces.read()).toBe(0n);
  });

  it("two withdrawals take nonces 0 and 1 in start order, whatever order they are sent in", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const startedFirst = (
      await contract.circuits.startWithdraw(
        ctx,
        VALID_WITHDRAW.inIndex,
        VALID_WITHDRAW.withdraw,
        VALID_WITHDRAW.coin,
      )
    ).context;
    const startedBoth = (
      await contract.circuits.startWithdraw(
        startedFirst,
        SECOND_WITHDRAW.inIndex,
        SECOND_WITHDRAW.withdraw,
        SECOND_WITHDRAW.coin,
      )
    ).context;

    const sentSecond = (
      await contract.circuits.sendWithdraw(startedBoth, SECOND_WITHDRAW.inIndex)
    ).context;
    const sentBoth = (await contract.circuits.sendWithdraw(sentSecond, VALID_WITHDRAW.inIndex))
      .context;

    const state = ledgerOf(sentBoth);
    expect(state.vaultNonces.lookup(VALID_WITHDRAW.inIndex)).toBe(0n);
    expect(state.vaultNonces.lookup(SECOND_WITHDRAW.inIndex)).toBe(1n);
    expect(state.vaultNonces.read()).toBe(2n);
    expect(
      [...evmEventIndex(state.bidirectionalWithdrawMap).values()]
        .map(({ txParams }) => txParams.nonce)
        .sort(),
    ).toEqual([0n, 1n]);
  });

  it("a deposit leaves the vault nonce unchanged and signs at the depositor's own nonce", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const sent = await contract.circuits.startDeposit(
      ctx,
      5n,
      VALID_DEPOSIT.gas,
      VALID_DEPOSIT.deposit,
    );

    const state = ledgerOf(sent.context);
    expect(state.bidirectionalDepositMap.lookup(sent.result).txParams.nonce).toBe(5n);
    expect(state.vaultNonces.read()).toBe(0n);
  });

  it("a refused start takes no nonce, so the next start takes nonce 0", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    await expect(
      contract.circuits.startWithdraw(ctx, VALID_WITHDRAW.inIndex, VALID_WITHDRAW.withdraw, {
        ...VALID_WITHDRAW.coin,
        value: AMOUNT,
      }),
    ).rejects.toThrow(/Coin value must equal the withdraw amount/);

    const started = (
      await contract.circuits.startWithdraw(
        ctx,
        VALID_WITHDRAW.inIndex,
        VALID_WITHDRAW.withdraw,
        VALID_WITHDRAW.coin,
      )
    ).context;
    expect(ledgerOf(started).vaultNonces.lookup(VALID_WITHDRAW.inIndex)).toBe(0n);
  });

  it("a complete frees the request's index and keeps the counter, so the next start takes the next nonce", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const { context, requestId } = await openRequest(contract, ctx, Action.withdraw, 1n);
    const attested = (
      await contract.circuits.recordAttestation(
        context,
        attestationOf(Action.withdraw, requestId, Verdict.Executed),
      )
    ).context;
    const completed = (
      await completeRequest(contract, attested, Action.withdraw, requestId, true)
    ).context;
    expect(ledgerOf(completed).vaultNonces.member(1n)).toBe(false);

    const restarted = (await startRequest(contract, completed, Action.withdraw, 2n)).context;

    expect(ledgerOf(restarted).vaultNonces.lookup(2n)).toBe(1n);
    expect(ledgerOf(restarted).vaultNonces.read()).toBe(2n);
  });
});

/** One row of the withdraw rejection table: full inputs to expected error. */
interface WithdrawRejectionCase {
  /** Test name, completing the sentence "rejects <name>". */
  name: string;
  /** Complete call args passed to startWithdraw. */
  args: WithdrawCallArgs;
  /** Error startWithdraw must throw. */
  throws: RegExp;
}

const WITHDRAW_REJECTION_CASES: WithdrawRejectionCase[] = [
  {
    name: "a zero ERC20 address",
    args: {
      ...VALID_WITHDRAW,
      withdraw: { erc20Address: ZERO_ADDRESS, amount: AMOUNT, destEvmAddress: DEST_EVM },
    },
    throws: /ERC20 address cannot be zero/,
  },
  {
    name: "a zero destination address",
    args: {
      ...VALID_WITHDRAW,
      withdraw: { erc20Address: ERC20, amount: AMOUNT, destEvmAddress: ZERO_ADDRESS },
    },
    throws: /Destination address cannot be zero/,
  },
  {
    name: "a zero amount",
    args: {
      ...VALID_WITHDRAW,
      withdraw: { erc20Address: ERC20, amount: 0n, destEvmAddress: DEST_EVM },
      coin: vaultCoin(0n),
    },
    throws: /Amount must be positive/,
  },
  {
    name: "an amount above Uint<64> max (unrefundable)",
    args: {
      ...VALID_WITHDRAW,
      withdraw: { erc20Address: ERC20, amount: UINT64_MAX + 1n, destEvmAddress: DEST_EVM },
      coin: vaultCoin(UINT64_MAX + 1n),
    },
    throws: /Amount exceeds Uint<64> max/,
  },
  {
    name: "a coin that is not the vault token for this ERC20",
    args: { ...VALID_WITHDRAW, coin: vaultCoin(AMOUNT, bytes(32, 0x99)) },
    throws: /Coin is not the vault token for this ERC20/,
  },
  {
    name: "a coin whose value differs from the withdraw amount",
    args: { ...VALID_WITHDRAW, coin: vaultCoin(AMOUNT - 1n) },
    throws: /Coin value must equal the withdraw amount/,
  },
];

describe("withdraw validation", () => {
  it.each(WITHDRAW_REJECTION_CASES)("rejects $name", async ({ args, throws }) => {
    const { contract, ctx } = await deployInitialisedVault();
    await expect(
      contract.circuits.startWithdraw(ctx, args.inIndex, args.withdraw, args.coin),
    ).rejects.toThrow(throws);
  });

  it("rejects before initialise", async () => {
    const { contract, ctx } = await deployVault(DEPLOYER_COMMITMENT);
    await expect(
      contract.circuits.startWithdraw(
        ctx,
        VALID_WITHDRAW.inIndex,
        VALID_WITHDRAW.withdraw,
        VALID_WITHDRAW.coin,
      ),
    ).rejects.toThrow(/Not initialised/);
  });

  it("rejects an index a started withdrawal holds", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const started = (
      await contract.circuits.startWithdraw(
        ctx,
        VALID_WITHDRAW.inIndex,
        VALID_WITHDRAW.withdraw,
        VALID_WITHDRAW.coin,
      )
    ).context;
    await expect(
      contract.circuits.startWithdraw(
        started,
        VALID_WITHDRAW.inIndex,
        SECOND_WITHDRAW.withdraw,
        SECOND_WITHDRAW.coin,
      ),
    ).rejects.toThrow(/Index already in use/);
  });

  it("rejects an index another action's started request holds", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const started = (await startRequest(contract, ctx, Action.approve, VALID_WITHDRAW.inIndex))
      .context;
    await expect(
      contract.circuits.startWithdraw(
        started,
        VALID_WITHDRAW.inIndex,
        VALID_WITHDRAW.withdraw,
        VALID_WITHDRAW.coin,
      ),
    ).rejects.toThrow(/Index already in use/);
  });

  it("rejects an index a sent withdrawal still holds", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const { context } = await openRequest(contract, ctx, Action.withdraw, VALID_WITHDRAW.inIndex);
    expect(ledgerOf(context).startedRequests.member(VALID_WITHDRAW.inIndex)).toBe(false);
    await expect(
      contract.circuits.startWithdraw(
        context,
        VALID_WITHDRAW.inIndex,
        SECOND_WITHDRAW.withdraw,
        SECOND_WITHDRAW.coin,
      ),
    ).rejects.toThrow(/Index already in use/);
  });
});

describe("sendWithdraw", () => {
  it("is permissionless: a stranger sends the withdrawer's request as started", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const started = (await startRequest(contract, ctx, Action.withdraw, 1n)).context;

    const sent = (await contract.circuits.sendWithdraw(strangerContext(started), 1n)).context;

    const index = evmEventIndex(ledgerOf(sent).bidirectionalWithdrawMap);
    expect(index.size).toBe(1);
    const record = first(index.values(), "withdraw request");
    expect(record.path).toEqual(VAULT_PATH);
    expect(record.txParams.nonce).toBe(0n);
  });

  it("rejects an index nothing was started under", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const started = (await startRequest(contract, ctx, Action.withdraw, 1n)).context;
    await expect(contract.circuits.sendWithdraw(started, 999n)).rejects.toThrow(
      /Request not started/,
    );
  });

  it("rejects a second send of the same request", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const { context } = await openRequest(contract, ctx, Action.withdraw, 1n);
    await expect(contract.circuits.sendWithdraw(context, 1n)).rejects.toThrow(
      /Request not started/,
    );
  });

  it("rejects a started approval's index, and sendApprove a started withdrawal's", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const approveStarted = (await startRequest(contract, ctx, Action.approve, 1n)).context;
    const bothStarted = (await startRequest(contract, approveStarted, Action.withdraw, 2n))
      .context;

    await expect(contract.circuits.sendWithdraw(bothStarted, 1n)).rejects.toThrow(
      /Wrong action/,
    );
    await expect(contract.circuits.sendApprove(bothStarted, 2n)).rejects.toThrow(/Wrong action/);
  });
});

/** Arrange a recorded attestation of the given verdict for the sent withdrawal. */
interface WithdrawVerdictCase {
  /** Test name, completing the sentence "<name> and consumes the request". */
  name: string;
  /** The verdict the MPC attests. */
  outputKind: OutputKind;
  /** The output the MPC signs (empty under a failure kind). */
  signedOutput: Uint8Array;
  /** The EVM height the MPC attests at: a stale attestation is at or below the stamp. */
  blockHeight: bigint;
  /** The output completeWithdraw is passed. */
  presentedOutput: Uint8Array;
  /** The mints completeWithdraw must request of the ledger: mint key to amount. */
  mints: [string, bigint][];
  /** The coins those mints create, each with its nonce, colour, value and recipient. */
  coins: EncodedZswapLocalState["outputs"];
}

// The coin every refunding withdrawal complete mints: the surrendered amount, to the caller.
const WITHDRAW_REFUND = {
  coinInfo: { nonce: MINT_NONCE, color: ERC20_COLOUR, value: AMOUNT },
  recipient: TO_CALLER,
};

const WITHDRAW_VERDICT_CASES: WithdrawVerdictCase[] = [
  {
    name: "a transfer that returned true keeps the burn: mints nothing",
    outputKind: OutputKind.executed,
    signedOutput: OUTPUT_SUCCESS,
    blockHeight: ATTESTED_HEIGHT,
    presentedOutput: OUTPUT_SUCCESS,
    mints: [],
    coins: [],
  },
  {
    name: "a transfer that returned false re-mints the surrendered amount",
    outputKind: OutputKind.executed,
    signedOutput: OUTPUT_FALSE,
    blockHeight: ATTESTED_HEIGHT,
    presentedOutput: OUTPUT_FALSE,
    mints: [[VAULT_TOKEN_MINT_KEY, AMOUNT]],
    coins: [WITHDRAW_REFUND],
  },
  {
    name: "a reverted transfer (failed) re-mints the surrendered amount",
    outputKind: OutputKind.failed,
    signedOutput: OUTPUT_EMPTY,
    blockHeight: ATTESTED_HEIGHT,
    presentedOutput: OUTPUT_IGNORED,
    mints: [[VAULT_TOKEN_MINT_KEY, AMOUNT]],
    coins: [WITHDRAW_REFUND],
  },
  {
    name: "a transfer whose nonce another transaction took (unviable) re-mints the surrendered amount",
    outputKind: OutputKind.unviable,
    signedOutput: OUTPUT_EMPTY,
    blockHeight: ATTESTED_HEIGHT,
    presentedOutput: OUTPUT_IGNORED,
    mints: [[VAULT_TOKEN_MINT_KEY, AMOUNT]],
    coins: [WITHDRAW_REFUND],
  },
  {
    name: "a stale executed attestation, settled as unviable, re-mints the surrendered amount",
    outputKind: OutputKind.executed,
    signedOutput: OUTPUT_SUCCESS,
    blockHeight: EVM_START_HEIGHT,
    presentedOutput: OUTPUT_IGNORED,
    mints: [[VAULT_TOKEN_MINT_KEY, AMOUNT]],
    coins: [WITHDRAW_REFUND],
  },
];

describe("completeWithdraw settle", () => {
  it.each(WITHDRAW_VERDICT_CASES)(
    "$name and consumes the request",
    async ({ outputKind, signedOutput, blockHeight, presentedOutput, mints, coins }) => {
      const { contract, ctx } = await deployInitialisedVault();
      const { context, requestId } = await openRequest(contract, ctx, Action.withdraw, 1n);
      const attested = (
        await contract.circuits.recordAttestation(
          context,
          respond(requestId, outputKind, signedOutput, blockHeight),
        )
      ).context;

      const next = (
        await contract.circuits.completeWithdraw(attested, requestId, presentedOutput, MINT_NONCE)
      ).context;

      expect(shieldedMintsSince(attested, next)).toEqual(mints);
      expect(coinsMinted(attested, next)).toEqual(coins);
      const state = ledgerOf(next);
      expect(state.bidirectionalWithdrawMap.isEmpty()).toBe(true);
      expect(state.withdrawArgsMap.isEmpty()).toBe(true);
      expect(state.sentRequests.isEmpty()).toBe(true);
      expect(state.attestations.isEmpty()).toBe(true);
      expect(state.vaultNonces.isEmpty()).toBe(true);
    },
  );

  it.each(WITHDRAW_VERDICT_CASES)(
    "rejects a caller other than the withdrawer when $name",
    async ({ outputKind, signedOutput, blockHeight, presentedOutput }) => {
      const { contract, ctx } = await deployInitialisedVault();
      const { context, requestId } = await openRequest(contract, ctx, Action.withdraw, 1n);
      const attested = (
        await contract.circuits.recordAttestation(
          context,
          respond(requestId, outputKind, signedOutput, blockHeight),
        )
      ).context;

      await expect(
        contract.circuits.completeWithdraw(
          strangerContext(attested),
          requestId,
          presentedOutput,
          MINT_NONCE,
        ),
      ).rejects.toThrow(/Not the requester/);
    },
  );

  it("rejects a false output presented for a transfer attested as returning true", async () => {
    // Presenting the false byte would re-mint tokens that already left the vault.
    const { contract, ctx } = await deployInitialisedVault();
    const { context, requestId } = await openRequest(contract, ctx, Action.withdraw, 1n);
    const attested = (
      await contract.circuits.recordAttestation(
        context,
        respond(requestId, OutputKind.executed, OUTPUT_SUCCESS, ATTESTED_HEIGHT),
      )
    ).context;
    await expect(
      contract.circuits.completeWithdraw(attested, requestId, OUTPUT_FALSE, MINT_NONCE),
    ).rejects.toThrow(/Output does not match the attestation/);
  });

  it("rejects an attestation over the output with a trailing zero", async () => {
    // [0, 0, 1, 0] and [0, 0, 1] share an output hash: only the recorded width tells the
    // 4-byte attestation apart from the 3-byte success the settle presents.
    const { contract, ctx } = await deployInitialisedVault();
    const { context, requestId } = await openRequest(contract, ctx, Action.withdraw, 1n);
    const attested = (
      await contract.circuits.recordAttestation(
        context,
        respond(
          requestId,
          OutputKind.executed,
          Uint8Array.of(...OUTPUT_SUCCESS, 0),
          ATTESTED_HEIGHT,
        ),
      )
    ).context;
    await expect(
      contract.circuits.completeWithdraw(attested, requestId, OUTPUT_SUCCESS, MINT_NONCE),
    ).rejects.toThrow(/Output does not match the attestation/);
  });

  it("rejects a complete before the attestation is recorded", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const { context, requestId } = await openRequest(contract, ctx, Action.withdraw, 1n);
    await expect(
      contract.circuits.completeWithdraw(context, requestId, OUTPUT_SUCCESS, MINT_NONCE),
    ).rejects.toThrow(/Attestation not recorded/);
  });

  it("settles once: a second completeWithdraw for the same request rejects", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const { context, requestId } = await openRequest(contract, ctx, Action.withdraw, 1n);
    const attested = (
      await contract.circuits.recordAttestation(
        context,
        respond(requestId, OutputKind.failed, OUTPUT_EMPTY, ATTESTED_HEIGHT),
      )
    ).context;
    const next = (
      await contract.circuits.completeWithdraw(attested, requestId, OUTPUT_IGNORED, MINT_NONCE)
    ).context;
    await expect(
      contract.circuits.completeWithdraw(next, requestId, OUTPUT_IGNORED, MINT_NONCE),
    ).rejects.toThrow(/Request not sent/);
  });
});

describe("cross-action settle isolation", () => {
  it("completeWithdraw rejects a deposit's request id, and completeDeposit a withdrawal's", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const deposited = await openRequest(contract, ctx, Action.deposit, 1n);
    const withdrawn = await openRequest(contract, deposited.context, Action.withdraw, 2n);
    const depositAttested = (
      await contract.circuits.recordAttestation(
        withdrawn.context,
        respond(deposited.requestId, OutputKind.executed, OUTPUT_SUCCESS, ATTESTED_HEIGHT),
      )
    ).context;
    const attested = (
      await contract.circuits.recordAttestation(
        depositAttested,
        respond(withdrawn.requestId, OutputKind.executed, OUTPUT_SUCCESS, ATTESTED_HEIGHT),
      )
    ).context;

    await expect(
      contract.circuits.completeWithdraw(attested, deposited.requestId, OUTPUT_SUCCESS, MINT_NONCE),
    ).rejects.toThrow(/Wrong action/);
    await expect(
      contract.circuits.completeDeposit(
        attested,
        withdrawn.requestId,
        OUTPUT_SUCCESS,
        MINT_NONCE,
        CALLER_RECIPIENT,
      ),
    ).rejects.toThrow(/Wrong action/);
  });
});
