// Simulator-level unit tests: the contract runs entirely in-process via
// @midnightntwrk/compact-runtime-v1. No ledger, no network, no proving.

import {
  type EncodedRecipient,
  type EncodedZswapLocalState,
  rawTokenType,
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
import {
  AMOUNT,
  attestationOf,
  ATTESTED_HEIGHT,
  CALLER_RECIPIENT,
  CHAIN_ID,
  CHANGE_NONCE,
  coin,
  completeRequest,
  CPK,
  deployInitialisedVault,
  deployVault,
  DEPOSIT_GAS,
  DEST_EVM,
  ERC20,
  ERC20_COLOUR,
  ERC20_OUT,
  EVM_START_HEIGHT,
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
  startReplaceNonce,
  startRequest,
  STATA_TOKEN,
  STATA_TOKEN_COLOUR,
  STATA_TOKEN_FEES,
  STATA_UNDERLYING,
  STATA_UNDERLYING_COLOUR,
  STATA_UNDERLYING_FEES,
  stateOf,
  SWAP,
  SWAP_AMOUNT_IN_MAX,
  SWAP_AMOUNT_IN_SPENT,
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

const DEPLOYER_COMMITMENT = pureCircuits.deployerCommitment(SECRET_KEY);
const OTHER_COMMITMENT = pureCircuits.deployerCommitment(OTHER_SECRET_KEY);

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
      contract.circuits.addAllowedToken(strangerContext(ctx), UNLISTED_ERC20, TOKEN_FEES),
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
      path: USER_COMMITMENT,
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
  ])("closes $name without minting", async ({ outputKind, signedOutput, presentedOutput }) => {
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
  });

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
const vaultCoin = (value: bigint, color: Uint8Array = ERC20_COLOUR): ReturnType<typeof coin> =>
  coin(value, color, bytes(32, 0x0c));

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

    const sentSecond = (await contract.circuits.sendWithdraw(startedBoth, SECOND_WITHDRAW.inIndex))
      .context;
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
    const completed = (await completeRequest(contract, attested, Action.withdraw, requestId, true))
      .context;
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
  it("signs with the started nonce", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const startedFirst = (await startRequest(contract, ctx, Action.approve, 1n)).context;
    const startedBoth = (await startRequest(contract, startedFirst, Action.withdraw, 2n)).context;
    expect(ledgerOf(startedBoth).vaultNonces.lookup(2n)).toBe(1n);

    const sent = (await contract.circuits.sendWithdraw(startedBoth, 2n)).context;

    const record = first(
      evmEventIndex(ledgerOf(sent).bidirectionalWithdrawMap).values(),
      "withdraw request",
    );
    expect(record.txParams.nonce).toBe(1n);
  });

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
    const bothStarted = (await startRequest(contract, approveStarted, Action.withdraw, 2n)).context;

    await expect(contract.circuits.sendWithdraw(bothStarted, 1n)).rejects.toThrow(/Wrong action/);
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

// ---- Approve fixtures ----

// The ERC20 approve(address,uint256) selector: the TS mirror of the literal
// `Bytes [0x09, 0x5e, 0xa7, 0xb3]` hardcoded in erc20-vault.compact.
const APPROVE_SELECTOR = new Uint8Array([0x09, 0x5e, 0xa7, 0xb3]);

// The input index every approval fixture starts under.
const APPROVE_INDEX = 21n;

/**
 * One of the two approvals: its start circuit called with every argument, the
 * ERC20 the approve is called on and the spender it grants.
 */
interface ApprovalCase {
  /** The start circuit the row calls. */
  name: string;
  /** The start call, starting the approval under {@link APPROVE_INDEX}. */
  start: (
    contract: Contract<VaultPrivateState>,
    ctx: VaultContext,
  ) => ReturnType<Contract<VaultPrivateState>["circuits"]["startApproveStata"]>;
  /** The ERC20 the approve transaction is sent to. */
  erc20Address: Uint8Array;
  /** The spender the approve grants. */
  spender: Uint8Array;
}

const ROUTER_APPROVAL: ApprovalCase = {
  name: "startApproveRouter",
  start: (contract, ctx) => contract.circuits.startApproveRouter(ctx, APPROVE_INDEX, ERC20),
  erc20Address: ERC20,
  spender: ROUTER,
};

const STATA_APPROVAL: ApprovalCase = {
  name: "startApproveStata",
  start: (contract, ctx) => contract.circuits.startApproveStata(ctx, APPROVE_INDEX),
  erc20Address: STATA_UNDERLYING,
  spender: STATA_TOKEN,
};

const APPROVALS: ApprovalCase[] = [ROUTER_APPROVAL, STATA_APPROVAL];

// ---- Approve tests ----

describe("approve round-trip", () => {
  it.each(APPROVALS)(
    "$name records a vault-path approve(spender, unlimitedAllowance()) at the nonce its start took",
    async (approval) => {
      const { erc20Address, spender } = approval;
      const { contract, ctx } = await deployInitialisedVault();

      const started = (await approval.start(contract, ctx)).context;
      expect(ledgerOf(started).approveArgsMap.lookup(APPROVE_INDEX)).toEqual({
        request: { erc20Address, spender },
        gas: DEFAULT_VAULT_GAS,
      });
      const next = (await contract.circuits.sendApprove(started, APPROVE_INDEX)).context;
      const state = stateOf(next);

      const typedIndex = evmEventIndex(ledger(state).bidirectionalApproveMap);
      const rawLedger = readSignetRequestsLedgerFromState(state, VAULT_APPROVE_REQUESTS_PATH);
      expect(typedIndex.size).toBe(1);
      expect(rawLedger.requestsIndex).toEqual(typedIndex);
      const [idHex, record] = first(typedIndex.entries(), "indexed approve request");

      // The notification names THIS vault and the bidirectionalApproveMap.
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
        requestsPath: [...VAULT_APPROVE_REQUESTS_PATH],
      });

      expect(record.sender).toEqual({ bytes: VAULT_ADDRESS_BYTES });
      expect(record.path).toEqual(VAULT_PATH);
      const { calldata, ...envelope } = record.txParams;
      expect(envelope).toEqual({
        to: erc20Address,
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
      expect(record.respondSerializationSchema).toEqual(
        EXPECTED_ROUTING.respondSerializationSchema,
      );

      // Contract-built calldata: approve(spender, unlimitedAllowance()).
      expect(calldata.is_some).toBe(true);
      expect(calldata.value.selector).toEqual(APPROVE_SELECTOR);
      expect(calldata.value.noWords).toBe(2n);
      expect(calldata.value.words).toHaveLength(2);
      expect(calldata.value.words[0]).toEqual(evmAddressAbiWord(spender));
      expect(calldata.value.words[1]).toEqual(numericAbiWord(pureCircuits.unlimitedAllowance()));

      expect(idHex).toBe(requestIdHex(calculateRequestId(record)));

      const requestId = requestIdBytes(idHex);
      const vault = ledger(state);
      expect(vault.sentRequests.lookup(requestId)).toEqual({
        action: Action.approve,
        commitment: pureCircuits.indexOwnershipCommitment(APPROVE_INDEX, SECRET_KEY),
        inIndex: { is_some: true, value: APPROVE_INDEX },
      });
      expect(vault.lastSeen.lookup(requestId)).toBe(EVM_START_HEIGHT);
      expect(vault.vaultNonces.lookup(APPROVE_INDEX)).toBe(0n);
      expect(vault.vaultNonces.read()).toBe(1n);
      expect(vault.startedRequests.isEmpty()).toBe(true);
    },
  );

  it("unlimitedAllowance is 2^128 - 1, the largest allowance the Uint<128> word carries", () => {
    expect(pureCircuits.unlimitedAllowance()).toBe(2n ** 128n - 1n);
  });

  it.each(APPROVALS)("$name surrenders nothing: no coin enters or leaves", async ({ start }) => {
    const { contract, ctx } = await deployInitialisedVault();

    const started = (await start(contract, ctx)).context;

    expect(zswapState(started).inputs).toHaveLength(0);
    expect(zswapState(started).outputs).toHaveLength(0);
  });

  it("the router approval sends to the ERC20 it names", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const otherErc20 = bytes(20, 0xab);

    const started = (await contract.circuits.startApproveRouter(ctx, APPROVE_INDEX, otherErc20))
      .context;
    const sent = (await contract.circuits.sendApprove(started, APPROVE_INDEX)).context;

    const record = first(
      evmEventIndex(ledgerOf(sent).bidirectionalApproveMap).values(),
      "approve request",
    );
    expect(record.txParams.to).toEqual(otherErc20);
    expect(record.txParams.calldata.value.words[0]).toEqual(evmAddressAbiWord(ROUTER));
  });

  it("an approval and a withdrawal share the vault nonce: they take 0 and 1 in start order", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const startedApproval = (await ROUTER_APPROVAL.start(contract, ctx)).context;

    const startedBoth = (
      await contract.circuits.startWithdraw(
        startedApproval,
        VALID_WITHDRAW.inIndex,
        VALID_WITHDRAW.withdraw,
        VALID_WITHDRAW.coin,
      )
    ).context;

    const state = ledgerOf(startedBoth);
    expect(state.vaultNonces.lookup(APPROVE_INDEX)).toBe(0n);
    expect(state.vaultNonces.lookup(VALID_WITHDRAW.inIndex)).toBe(1n);
    expect(state.vaultNonces.read()).toBe(2n);
  });
});

describe("approve validation", () => {
  it("startApproveRouter rejects a zero ERC20 address", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    await expect(
      contract.circuits.startApproveRouter(ctx, APPROVE_INDEX, ZERO_ADDRESS),
    ).rejects.toThrow(/ERC20 address cannot be zero/);
  });

  it.each(APPROVALS)("$name rejects a caller other than the deployer", async ({ start }) => {
    const { contract, ctx } = await deployInitialisedVault();
    await expect(start(contract, strangerContext(ctx))).rejects.toThrow(/Not the deployer/);
  });

  it.each(APPROVALS)("$name rejects before initialise", async ({ start }) => {
    const { contract, ctx } = await deployVault(DEPLOYER_COMMITMENT);
    await expect(start(contract, ctx)).rejects.toThrow(/Not initialised/);
  });

  it.each(APPROVALS)("$name rejects an index a started approval holds", async ({ start }) => {
    const { contract, ctx } = await deployInitialisedVault();
    const started = (await start(contract, ctx)).context;
    await expect(start(contract, started)).rejects.toThrow(/Index already in use/);
  });

  it.each(APPROVALS)(
    "$name rejects an index another action's started request holds",
    async ({ start }) => {
      const { contract, ctx } = await deployInitialisedVault();
      const started = (await startRequest(contract, ctx, Action.withdraw, APPROVE_INDEX)).context;
      await expect(start(contract, started)).rejects.toThrow(/Index already in use/);
    },
  );

  it.each(APPROVALS)("$name rejects an index a sent approval still holds", async ({ start }) => {
    const { contract, ctx } = await deployInitialisedVault();
    const started = (await start(contract, ctx)).context;
    const sent = (await contract.circuits.sendApprove(started, APPROVE_INDEX)).context;
    expect(ledgerOf(sent).startedRequests.member(APPROVE_INDEX)).toBe(false);
    await expect(start(contract, sent)).rejects.toThrow(/Index already in use/);
  });
});

describe("sendApprove", () => {
  it("signs with the started nonce", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const startedFirst = (await startRequest(contract, ctx, Action.withdraw, 1n)).context;
    const startedBoth = (await startRequest(contract, startedFirst, Action.approve, 2n)).context;
    expect(ledgerOf(startedBoth).vaultNonces.lookup(2n)).toBe(1n);

    const sent = (await contract.circuits.sendApprove(startedBoth, 2n)).context;

    const record = first(
      evmEventIndex(ledgerOf(sent).bidirectionalApproveMap).values(),
      "approve request",
    );
    expect(record.txParams.nonce).toBe(1n);
  });

  it("is permissionless: a stranger sends the deployer's approval as started", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const started = (await ROUTER_APPROVAL.start(contract, ctx)).context;

    const sent = (await contract.circuits.sendApprove(strangerContext(started), APPROVE_INDEX))
      .context;

    const index = evmEventIndex(ledgerOf(sent).bidirectionalApproveMap);
    expect(index.size).toBe(1);
    const record = first(index.values(), "approve request");
    expect(record.path).toEqual(VAULT_PATH);
    expect(record.txParams.nonce).toBe(0n);
  });

  it("rejects an index nothing was started under", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const started = (await ROUTER_APPROVAL.start(contract, ctx)).context;
    await expect(contract.circuits.sendApprove(started, 999n)).rejects.toThrow(
      /Request not started/,
    );
  });

  it("rejects a second send of the same request", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const started = (await ROUTER_APPROVAL.start(contract, ctx)).context;
    const sent = (await contract.circuits.sendApprove(started, APPROVE_INDEX)).context;
    await expect(contract.circuits.sendApprove(sent, APPROVE_INDEX)).rejects.toThrow(
      /Request not started/,
    );
  });
});

/** One verdict the MPC can attest for an approval, and the output completeApprove is passed. */
interface ApproveVerdictCase {
  /** Test name, completing the sentence "closes <name> without minting". */
  name: string;
  /** The verdict the MPC attests. */
  outputKind: OutputKind;
  /** The output the MPC signs (empty under a failure kind). */
  signedOutput: Uint8Array;
  /** The EVM height the MPC attests at: a stale attestation is at or below the stamp. */
  blockHeight: bigint;
  /** The output completeApprove is passed. */
  presentedOutput: Uint8Array;
}

const APPROVE_VERDICT_CASES: ApproveVerdictCase[] = [
  {
    name: "an approve that returned true",
    outputKind: OutputKind.executed,
    signedOutput: OUTPUT_SUCCESS,
    blockHeight: ATTESTED_HEIGHT,
    presentedOutput: OUTPUT_SUCCESS,
  },
  {
    name: "an approve that returned false",
    outputKind: OutputKind.executed,
    signedOutput: OUTPUT_FALSE,
    blockHeight: ATTESTED_HEIGHT,
    presentedOutput: OUTPUT_FALSE,
  },
  {
    name: "a reverted approve (failed)",
    outputKind: OutputKind.failed,
    signedOutput: OUTPUT_EMPTY,
    blockHeight: ATTESTED_HEIGHT,
    presentedOutput: OUTPUT_IGNORED,
  },
  {
    name: "an approve whose nonce another transaction took (unviable)",
    outputKind: OutputKind.unviable,
    signedOutput: OUTPUT_EMPTY,
    blockHeight: ATTESTED_HEIGHT,
    presentedOutput: OUTPUT_IGNORED,
  },
  {
    name: "an approve whose stale attestation is settled as unviable",
    outputKind: OutputKind.executed,
    signedOutput: OUTPUT_SUCCESS,
    blockHeight: EVM_START_HEIGHT,
    presentedOutput: OUTPUT_IGNORED,
  },
];

describe("completeApprove settle", () => {
  it.each(APPROVE_VERDICT_CASES)(
    "closes $name without minting and consumes the request",
    async ({ outputKind, signedOutput, blockHeight, presentedOutput }) => {
      const { contract, ctx } = await deployInitialisedVault();
      const { context, requestId } = await openRequest(contract, ctx, Action.approve, 1n);
      const attested = (
        await contract.circuits.recordAttestation(
          context,
          respond(requestId, outputKind, signedOutput, blockHeight),
        )
      ).context;

      const next = (await contract.circuits.completeApprove(attested, requestId, presentedOutput))
        .context;

      expect(shieldedMintsSince(attested, next)).toEqual([]);
      const state = ledgerOf(next);
      expect(state.bidirectionalApproveMap.isEmpty()).toBe(true);
      expect(state.approveArgsMap.isEmpty()).toBe(true);
      expect(state.sentRequests.isEmpty()).toBe(true);
      expect(state.attestations.isEmpty()).toBe(true);
      expect(state.vaultNonces.isEmpty()).toBe(true);
    },
  );

  it.each(APPROVE_VERDICT_CASES)(
    "rejects a caller other than the deployer who started it, for $name",
    async ({ outputKind, signedOutput, blockHeight, presentedOutput }) => {
      const { contract, ctx } = await deployInitialisedVault();
      const { context, requestId } = await openRequest(contract, ctx, Action.approve, 1n);
      const attested = (
        await contract.circuits.recordAttestation(
          context,
          respond(requestId, outputKind, signedOutput, blockHeight),
        )
      ).context;

      await expect(
        contract.circuits.completeApprove(strangerContext(attested), requestId, presentedOutput),
      ).rejects.toThrow(/Not the requester/);
    },
  );

  it("rejects a false output presented for an approve attested as returning true", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const { context, requestId } = await openRequest(contract, ctx, Action.approve, 1n);
    const attested = (
      await contract.circuits.recordAttestation(
        context,
        respond(requestId, OutputKind.executed, OUTPUT_SUCCESS, ATTESTED_HEIGHT),
      )
    ).context;
    await expect(
      contract.circuits.completeApprove(attested, requestId, OUTPUT_FALSE),
    ).rejects.toThrow(/Output does not match the attestation/);
  });

  it("rejects an attestation over the output with a trailing zero", async () => {
    // [0, 0, 1, 0] and [0, 0, 1] share an output hash: only the recorded width tells the
    // 4-byte attestation apart from the 3-byte success the settle presents.
    const { contract, ctx } = await deployInitialisedVault();
    const { context, requestId } = await openRequest(contract, ctx, Action.approve, 1n);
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
      contract.circuits.completeApprove(attested, requestId, OUTPUT_SUCCESS),
    ).rejects.toThrow(/Output does not match the attestation/);
  });

  it("settles once: a second completeApprove for the same request rejects", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const { context, requestId } = await openRequest(contract, ctx, Action.approve, 1n);
    const attested = (
      await contract.circuits.recordAttestation(
        context,
        respond(requestId, OutputKind.executed, OUTPUT_SUCCESS, ATTESTED_HEIGHT),
      )
    ).context;
    const next = (await contract.circuits.completeApprove(attested, requestId, OUTPUT_SUCCESS))
      .context;
    await expect(
      contract.circuits.completeApprove(next, requestId, OUTPUT_SUCCESS),
    ).rejects.toThrow(/Request not sent/);
  });

  it("completeApprove rejects a withdrawal's request id, and completeWithdraw an approval's", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const approved = await openRequest(contract, ctx, Action.approve, 1n);
    const withdrawn = await openRequest(contract, approved.context, Action.withdraw, 2n);
    const approveAttested = (
      await contract.circuits.recordAttestation(
        withdrawn.context,
        respond(approved.requestId, OutputKind.executed, OUTPUT_SUCCESS, ATTESTED_HEIGHT),
      )
    ).context;
    const attested = (
      await contract.circuits.recordAttestation(
        approveAttested,
        respond(withdrawn.requestId, OutputKind.executed, OUTPUT_SUCCESS, ATTESTED_HEIGHT),
      )
    ).context;

    await expect(
      contract.circuits.completeApprove(attested, withdrawn.requestId, OUTPUT_SUCCESS),
    ).rejects.toThrow(/Wrong action/);
    await expect(
      contract.circuits.completeWithdraw(attested, approved.requestId, OUTPUT_SUCCESS, MINT_NONCE),
    ).rejects.toThrow(/Wrong action/);
  });
});

// ---- Replace nonce fixtures ----

// The gas every replacement copies at start: the vault's default fees at the
// intrinsic gas of a plain transfer.
const REPLACEMENT_GAS = { ...DEFAULT_VAULT_GAS, gasLimit: 21_000n };

// The empty output schema at its contract-declared width: a plain transfer returns
// nothing, so the MPC attests an executed replacement over the two version bytes alone.
const REPLACE_NONCE_OUTPUT_SCHEMA = asciiPadded("[]", 2);

// An executed replacement's attested output: the empty output schema serialised, which is
// the two version bytes alone.
const OUTPUT_REPLACE_NONCE = serializeRespondOutput(pureCircuits.replaceNonceOutputSchema(), {});

// ---- Replace nonce tests ----

describe("replace nonce round-trip", () => {
  it("records an empty 21000-gas self-transfer at the replaced withdrawal's nonce, signed by the vault's account", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const withdrawn = await openRequest(contract, ctx, Action.withdraw, 1n);

    const replaced = await contract.circuits.startReplaceNonce(
      withdrawn.context,
      withdrawn.requestId,
      Action.withdraw,
    );
    const next = replaced.context;
    const state = stateOf(next);

    const typedIndex = evmEventIndex(ledger(state).bidirectionalReplaceNonceMap);
    const rawLedger = readSignetRequestsLedgerFromState(state, VAULT_REPLACE_NONCE_REQUESTS_PATH);
    expect(typedIndex.size).toBe(1);
    expect(rawLedger.requestsIndex).toEqual(typedIndex);
    const [idHex, record] = first(typedIndex.entries(), "indexed replacement request");
    expect(requestIdHex(replaced.result)).toBe(idHex);

    // The notification names THIS vault and the bidirectionalReplaceNonceMap. The
    // context's events also hold the replaced withdrawal's notification, sent first.
    const notificationEvents = decodeSignetLogEvents(next.events, SIGNET_ADDRESS);
    expect(notificationEvents).toHaveLength(2);
    const notificationEvent = notificationEvents.at(-1);
    if (notificationEvent === undefined) throw new Error("no replacement notification event");
    expect(notificationEvent.name).toBe(SignetEventName.SignBidirectionalEvent);
    const notificationPost = decodeSignBidirectionalEventNotificationPayload(
      notificationEvent.payload,
    );
    expect(requestIdHex(notificationPost.requestId)).toBe(idHex);
    expect(decodeSignBidirectionalNotification(notificationPost.event)).toEqual({
      version: 1,
      callerAddress: bytesToHex(VAULT_ADDRESS_BYTES),
      requestsPath: [...VAULT_REPLACE_NONCE_REQUESTS_PATH],
    });

    // The vault's own account signs a zero-value transfer to itself at the
    // withdrawal's nonce, with no calldata.
    expect(record.sender).toEqual({ bytes: VAULT_ADDRESS_BYTES });
    expect(record.path).toEqual(VAULT_PATH);
    const { calldata, ...envelope } = record.txParams;
    expect(envelope).toEqual({
      to: VAULT_EVM,
      chainId: CHAIN_ID,
      nonce: 0n,
      ...REPLACEMENT_GAS,
      value: 0n,
      accessListEntryCount: 0n,
      accessList: [],
    });
    expect(calldata.is_some).toBe(false);
    expect(assembleCalldata(calldata)).toBe("0x");
    expect(record.executionDest).toEqual(EXPECTED_ROUTING.executionDest);
    expect(record.keyVersion).toBe(MPC_KEY_VERSION);
    expect(record.algo).toBe(EXPECTED_ROUTING.algo);
    expect(record.signatureDest).toBe(EXPECTED_ROUTING.signatureDest);
    expect(record.params).toEqual(EXPECTED_ROUTING.params);
    expect(record.txParamType).toBe(TxParamType.evmType2);
    expect(record.outputDeserializationSchema).toEqual(REPLACE_NONCE_OUTPUT_SCHEMA);
    expect(record.respondSerializationSchema).toEqual(RESERVED_RESPOND_SCHEMA);

    expect(idHex).toBe(requestIdHex(calculateRequestId(record)));

    // The start sends: the replacement is owned through its request id and holds no index.
    const vault = ledger(state);
    expect(vault.sentRequests.lookup(replaced.result)).toEqual({
      action: Action.replaceNonce,
      commitment: pureCircuits.requestOwnershipCommitment(replaced.result, SECRET_KEY),
      inIndex: NO_INDEX,
    });
    expect(vault.lastSeen.lookup(replaced.result)).toBe(EVM_START_HEIGHT);
  });

  it("replaces a sent withdrawal's nonce without advancing the vault nonce", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const withdrawn = await openRequest(contract, ctx, Action.withdraw, 1n);

    const replaced = (
      await contract.circuits.startReplaceNonce(
        withdrawn.context,
        withdrawn.requestId,
        Action.withdraw,
      )
    ).context;

    const state = ledgerOf(replaced);
    const nonceOf = (map: Parameters<typeof toSignBidirectionalEventIndex>[0]): bigint =>
      first(evmEventIndex(map).values(), "recorded request").txParams.nonce;
    expect(nonceOf(state.bidirectionalWithdrawMap)).toBe(0n);
    expect(nonceOf(state.bidirectionalReplaceNonceMap)).toBe(0n);
    expect(state.vaultNonces.read()).toBe(1n);
    expect(state.vaultNonces.size()).toBe(1n);
  });

  it("a withdrawal started after a replacement still takes the next vault nonce", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const withdrawn = await openRequest(contract, ctx, Action.withdraw, 1n);
    const replaced = (
      await contract.circuits.startReplaceNonce(
        withdrawn.context,
        withdrawn.requestId,
        Action.withdraw,
      )
    ).context;

    const started = (await startRequest(contract, replaced, Action.withdraw, 2n)).context;

    expect(ledgerOf(started).vaultNonces.lookup(2n)).toBe(1n);
    expect(ledgerOf(started).vaultNonces.read()).toBe(2n);
  });

  it("a second replacement of the same nonce is refused while the first is open", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const withdrawn = await openRequest(contract, ctx, Action.withdraw, 1n);
    const replaced = (
      await contract.circuits.startReplaceNonce(
        withdrawn.context,
        withdrawn.requestId,
        Action.withdraw,
      )
    ).context;

    await expect(
      contract.circuits.startReplaceNonce(replaced, withdrawn.requestId, Action.withdraw),
    ).rejects.toThrow(/Request already sent/);
  });
});

describe("replace nonce validation", () => {
  it("rejects a request id the named action's map does not hold: another action's request", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const withdrawn = await openRequest(contract, ctx, Action.withdraw, 1n);
    await expect(
      contract.circuits.startReplaceNonce(withdrawn.context, withdrawn.requestId, Action.approve),
    ).rejects.toThrow(/Request not sent/);
  });

  it("rejects a deposit, which signs with the depositor's account", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const deposited = await openRequest(contract, ctx, Action.deposit, 1n);
    await expect(
      contract.circuits.startReplaceNonce(deposited.context, deposited.requestId, Action.deposit),
    ).rejects.toThrow(/Deposit has no vault nonce/);
  });

  it("rejects a request id nothing was sent under, and a started withdrawal not yet sent", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const started = (await startRequest(contract, ctx, Action.withdraw, 1n)).context;
    await expect(
      contract.circuits.startReplaceNonce(started, bytes(32, 0x5a), Action.withdraw),
    ).rejects.toThrow(/Request not sent/);
  });

  it("rejects a settled withdrawal: its complete removed the event that held the nonce", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const withdrawn = await openRequest(contract, ctx, Action.withdraw, 1n);
    const attested = (
      await contract.circuits.recordAttestation(
        withdrawn.context,
        respond(withdrawn.requestId, OutputKind.executed, OUTPUT_SUCCESS, ATTESTED_HEIGHT),
      )
    ).context;
    const settled = (
      await contract.circuits.completeWithdraw(
        attested,
        withdrawn.requestId,
        OUTPUT_SUCCESS,
        MINT_NONCE,
      )
    ).context;
    await expect(
      contract.circuits.startReplaceNonce(settled, withdrawn.requestId, Action.withdraw),
    ).rejects.toThrow(/Request not sent/);
  });

  it("is deployer-gated: a stranger is refused", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const withdrawn = await openRequest(contract, ctx, Action.withdraw, 1n);

    await expect(
      contract.circuits.startReplaceNonce(
        strangerContext(withdrawn.context),
        withdrawn.requestId,
        Action.withdraw,
      ),
    ).rejects.toThrow(/Not the deployer/);
  });

  it("rejects before initialise", async () => {
    const { contract, ctx } = await deployVault(DEPLOYER_COMMITMENT);
    await expect(
      contract.circuits.startReplaceNonce(ctx, bytes(32, 0x5a), Action.withdraw),
    ).rejects.toThrow(/Not initialised/);
  });
});

/** Arrange a recorded attestation of the given verdict for the sent replacement. */
interface ReplaceNonceVerdictCase {
  /** Test name, completing the sentence "<name>: closes the request". */
  name: string;
  /** The verdict the MPC attests. */
  outputKind: OutputKind;
  /** The output the MPC signs. */
  signedOutput: Uint8Array;
  /** The EVM height the MPC attests at: a stale attestation is at or below the stamp. */
  blockHeight: bigint;
}

const REPLACE_NONCE_VERDICT_CASES: ReplaceNonceVerdictCase[] = [
  {
    name: "an executed self-transfer, attested over the two version bytes",
    outputKind: OutputKind.executed,
    signedOutput: OUTPUT_REPLACE_NONCE,
    blockHeight: ATTESTED_HEIGHT,
  },
  {
    name: "a reverted self-transfer (failed)",
    outputKind: OutputKind.failed,
    signedOutput: OUTPUT_EMPTY,
    blockHeight: ATTESTED_HEIGHT,
  },
  {
    name: "a self-transfer whose nonce another transaction took (unviable)",
    outputKind: OutputKind.unviable,
    signedOutput: OUTPUT_EMPTY,
    blockHeight: ATTESTED_HEIGHT,
  },
  {
    name: "a self-transfer whose stale attestation is settled as unviable",
    outputKind: OutputKind.executed,
    signedOutput: OUTPUT_REPLACE_NONCE,
    blockHeight: EVM_START_HEIGHT,
  },
];

describe("completeReplaceNonce settle", () => {
  it.each(REPLACE_NONCE_VERDICT_CASES)(
    "$name: closes the request and mints nothing",
    async ({ outputKind, signedOutput, blockHeight }) => {
      const { contract, ctx } = await deployInitialisedVault();
      const withdrawn = await openRequest(contract, ctx, Action.withdraw, 1n);
      const replaced = await contract.circuits.startReplaceNonce(
        withdrawn.context,
        withdrawn.requestId,
        Action.withdraw,
      );
      const attested = (
        await contract.circuits.recordAttestation(
          replaced.context,
          respond(replaced.result, outputKind, signedOutput, blockHeight),
        )
      ).context;

      const next = (await contract.circuits.completeReplaceNonce(attested, replaced.result))
        .context;

      expect(shieldedMintsSince(attested, next)).toEqual([]);
      const state = ledgerOf(next);
      expect(state.bidirectionalReplaceNonceMap.isEmpty()).toBe(true);
      expect(state.attestations.isEmpty()).toBe(true);
      expect(state.sentRequests.member(replaced.result)).toBe(false);
      // The replaced withdrawal stays open until its own attestation settles it.
      expect(state.sentRequests.member(withdrawn.requestId)).toBe(true);
      expect(state.vaultNonces.size()).toBe(1n);
    },
  );

  it.each(REPLACE_NONCE_VERDICT_CASES)(
    "rejects a caller other than the deployer who started it: $name",
    async ({ outputKind, signedOutput, blockHeight }) => {
      const { contract, ctx } = await deployInitialisedVault();
      const withdrawn = await openRequest(contract, ctx, Action.withdraw, 1n);
      const replaced = await contract.circuits.startReplaceNonce(
        withdrawn.context,
        withdrawn.requestId,
        Action.withdraw,
      );
      const attested = (
        await contract.circuits.recordAttestation(
          replaced.context,
          respond(replaced.result, outputKind, signedOutput, blockHeight),
        )
      ).context;

      await expect(
        contract.circuits.completeReplaceNonce(strangerContext(attested), replaced.result),
      ).rejects.toThrow(/Not the requester/);
    },
  );

  // Each attestation verifies under a valid signature and is recorded: the settle checks
  // the record's width and hash against the output its verdict implies.
  it.each([
    {
      name: "an executed one over a 3-byte output",
      outputKind: OutputKind.executed,
      output: OUTPUT_SUCCESS,
    },
    {
      name: "an executed one over the empty output",
      outputKind: OutputKind.executed,
      output: OUTPUT_EMPTY,
    },
    {
      name: "a failed one over the two version bytes",
      outputKind: OutputKind.failed,
      output: OUTPUT_REPLACE_NONCE,
    },
    {
      name: "an unviable one over the two version bytes",
      outputKind: OutputKind.unviable,
      output: OUTPUT_REPLACE_NONCE,
    },
  ])("rejects $name", async ({ outputKind, output }) => {
    const { contract, ctx } = await deployInitialisedVault();
    const withdrawn = await openRequest(contract, ctx, Action.withdraw, 1n);
    const replaced = await contract.circuits.startReplaceNonce(
      withdrawn.context,
      withdrawn.requestId,
      Action.withdraw,
    );
    const attested = (
      await contract.circuits.recordAttestation(
        replaced.context,
        respond(replaced.result, outputKind, output, ATTESTED_HEIGHT),
      )
    ).context;
    await expect(contract.circuits.completeReplaceNonce(attested, replaced.result)).rejects.toThrow(
      /Output does not match the attestation/,
    );
  });

  it("rejects before initialise", async () => {
    const { contract, ctx } = await deployVault(DEPLOYER_COMMITMENT);
    await expect(contract.circuits.completeReplaceNonce(ctx, bytes(32, 0x5a))).rejects.toThrow(
      /Not initialised/,
    );
  });

  it("settles once: a second completeReplaceNonce for the same request rejects", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const withdrawn = await openRequest(contract, ctx, Action.withdraw, 1n);
    const replaced = await contract.circuits.startReplaceNonce(
      withdrawn.context,
      withdrawn.requestId,
      Action.withdraw,
    );
    const attested = (
      await contract.circuits.recordAttestation(
        replaced.context,
        respond(replaced.result, OutputKind.executed, OUTPUT_REPLACE_NONCE, ATTESTED_HEIGHT),
      )
    ).context;
    const next = (await contract.circuits.completeReplaceNonce(attested, replaced.result)).context;
    await expect(contract.circuits.completeReplaceNonce(next, replaced.result)).rejects.toThrow(
      /Request not sent/,
    );
  });

  it("the replaced withdrawal settles through its unviable attestation and re-mints", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const withdrawn = await openRequest(contract, ctx, Action.withdraw, 1n);
    const replaced = await contract.circuits.startReplaceNonce(
      withdrawn.context,
      withdrawn.requestId,
      Action.withdraw,
    );
    const replacementMined = (
      await contract.circuits.recordAttestation(
        replaced.context,
        respond(replaced.result, OutputKind.executed, OUTPUT_REPLACE_NONCE, ATTESTED_HEIGHT),
      )
    ).context;
    const replacementClosed = (
      await contract.circuits.completeReplaceNonce(replacementMined, replaced.result)
    ).context;
    // The MPC attests the replaced withdrawal unviable at the replacement's block.
    const withdrawUnviable = (
      await contract.circuits.recordAttestation(
        replacementClosed,
        respond(withdrawn.requestId, OutputKind.unviable, OUTPUT_EMPTY, ATTESTED_HEIGHT),
      )
    ).context;

    const settled = (
      await contract.circuits.completeWithdraw(
        withdrawUnviable,
        withdrawn.requestId,
        OUTPUT_IGNORED,
        MINT_NONCE,
      )
    ).context;

    expect(shieldedMintsSince(withdrawUnviable, settled)).toEqual([[VAULT_TOKEN_MINT_KEY, AMOUNT]]);
    expect(coinsMinted(withdrawUnviable, settled)).toEqual([WITHDRAW_REFUND]);
    expect(ledgerOf(settled).sentRequests.isEmpty()).toBe(true);
  });

  it("completeReplaceNonce rejects a withdrawal's request id, and completeWithdraw a replacement's", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const withdrawn = await openRequest(contract, ctx, Action.withdraw, 1n);
    const replaced = await contract.circuits.startReplaceNonce(
      withdrawn.context,
      withdrawn.requestId,
      Action.withdraw,
    );
    const withdrawAttested = (
      await contract.circuits.recordAttestation(
        replaced.context,
        respond(withdrawn.requestId, OutputKind.executed, OUTPUT_SUCCESS, ATTESTED_HEIGHT),
      )
    ).context;
    const attested = (
      await contract.circuits.recordAttestation(
        withdrawAttested,
        respond(replaced.result, OutputKind.executed, OUTPUT_REPLACE_NONCE, ATTESTED_HEIGHT),
      )
    ).context;

    await expect(
      contract.circuits.completeReplaceNonce(attested, withdrawn.requestId),
    ).rejects.toThrow(/Wrong action/);
    await expect(
      contract.circuits.completeWithdraw(attested, replaced.result, OUTPUT_SUCCESS, MINT_NONCE),
    ).rejects.toThrow(/Wrong action/);
  });
});

// ---- Swap fixtures ----

// The exactOutputSingle((address,address,uint24,address,uint256,uint256,uint160))
// selector: the TS mirror of the literal `Bytes [0x50, 0x23, 0xb4, 0xdf]` hardcoded
// in erc20-vault.compact.
const EXACT_OUTPUT_SINGLE_SELECTOR = new Uint8Array([0x50, 0x23, 0xb4, 0xdf]);

// The swap's schemas at their EXACT contract-declared widths: the round-trip test
// below is the lockstep check for these mirrors.
const EXPECTED_SWAP_OUTPUT_SCHEMA = asciiPadded('[{"name":"amountIn","type":"uint256"}]', 38);

// The vault token colour of ERC20_OUT, the ERC20 a swap buys.
const ERC20_OUT_COLOUR = hexToBytes(
  rawTokenType(pureCircuits.vaultTokenDomainSeparator(ERC20_OUT), VAULT_ADDRESS),
);

/**
 * A swap's `startSwap` arguments: the input index, the `SwapRequest` and the
 * surrendered coin. The nonce and gas are the vault's, so the caller passes neither.
 */
interface SwapCallArgs {
  inIndex: bigint;
  swap: typeof SWAP;
  coin: ReturnType<typeof coin>;
}

/**
 * Known-good swap call args, the base every test varies from.
 * Shared across tests: NEVER mutate. Build a variation as an explicit spread
 * of this base with the delta inline (see {@link SWAP_REJECTION_CASES}).
 */
const VALID_SWAP: SwapCallArgs = {
  inIndex: 41n,
  swap: SWAP,
  coin: vaultCoin(SWAP_AMOUNT_IN_MAX + TOKEN_FEES.swap),
};

// The gas every swap copies at start: the vault's default fees at its swap gas limit.
const DEFAULT_SWAP_GAS = { ...DEFAULT_VAULT_GAS, gasLimit: 700_000n };

// ---- Swap tests ----

describe("swap round-trip", () => {
  it("start takes the next vault nonce, and send records a vault-path exactOutputSingle event at it", async () => {
    const { contract, ctx } = await deployInitialisedVault();

    const started = (
      await contract.circuits.startSwap(ctx, VALID_SWAP.inIndex, VALID_SWAP.swap, VALID_SWAP.coin)
    ).context;
    expect(ledgerOf(started).swapArgsMap.lookup(VALID_SWAP.inIndex)).toEqual({
      request: VALID_SWAP.swap,
      gas: DEFAULT_SWAP_GAS,
      fee: TOKEN_FEES.swap,
    });
    const next = (await contract.circuits.sendSwap(started, VALID_SWAP.inIndex)).context;
    const state = stateOf(next);

    const typedIndex = evmEventIndex(ledger(state).bidirectionalSwapMap);
    const rawLedger = readSignetRequestsLedgerFromState(state, VAULT_SWAP_REQUESTS_PATH);
    expect(typedIndex.size).toBe(1);
    expect(rawLedger.requestsIndex).toEqual(typedIndex);
    const [idHex, record] = first(typedIndex.entries(), "indexed swap request");

    // The notification names THIS vault and the bidirectionalSwapMap.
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
      requestsPath: [...VAULT_SWAP_REQUESTS_PATH],
    });

    // The vault's own account signs a call to the pinned router, at the nonce the start
    // took and the swap gas copied at start.
    expect(record.sender).toEqual({ bytes: VAULT_ADDRESS_BYTES });
    expect(record.path).toEqual(VAULT_PATH);
    const { calldata, ...envelope } = record.txParams;
    expect(envelope).toEqual({
      to: ROUTER,
      chainId: CHAIN_ID,
      nonce: 0n,
      ...DEFAULT_SWAP_GAS,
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
    expect(record.outputDeserializationSchema).toEqual(EXPECTED_SWAP_OUTPUT_SCHEMA);
    expect(record.respondSerializationSchema).toEqual(RESERVED_RESPOND_SCHEMA);

    // Contract-built calldata: exactOutputSingle((erc20AddressIn, erc20AddressOut, fee,
    // recipient = the vault's EVM account, amountOut, amountInMaximum, no price limit)).
    expect(calldata.is_some).toBe(true);
    expect(calldata.value.selector).toEqual(EXACT_OUTPUT_SINGLE_SELECTOR);
    expect(calldata.value.noWords).toBe(7n);
    expect(calldata.value.words).toEqual([
      evmAddressAbiWord(ERC20),
      evmAddressAbiWord(ERC20_OUT),
      numericAbiWord(SWAP.fee),
      evmAddressAbiWord(VAULT_EVM),
      numericAbiWord(SWAP.amountOut),
      numericAbiWord(SWAP_AMOUNT_IN_MAX),
      numericAbiWord(0n),
    ]);

    expect(idHex).toBe(requestIdHex(calculateRequestId(record)));

    const requestId = requestIdBytes(idHex);
    const vault = ledger(state);
    expect(vault.sentRequests.lookup(requestId)).toEqual({
      action: Action.swap,
      commitment: pureCircuits.indexOwnershipCommitment(VALID_SWAP.inIndex, SECRET_KEY),
      inIndex: { is_some: true, value: VALID_SWAP.inIndex },
    });
    expect(vault.lastSeen.lookup(requestId)).toBe(EVM_START_HEIGHT);
    expect(vault.vaultNonces.lookup(VALID_SWAP.inIndex)).toBe(0n);
    expect(vault.vaultNonces.read()).toBe(1n);
    expect(vault.startedRequests.isEmpty()).toBe(true);
  });

  it("start burns the surrendered coin, principal plus fee, and mints the fee to the recipient", async () => {
    const { contract, ctx } = await deployInitialisedVault();

    const started = (
      await contract.circuits.startSwap(ctx, VALID_SWAP.inIndex, VALID_SWAP.swap, VALID_SWAP.coin)
    ).context;
    const zswap = zswapState(started);

    expect(zswap.inputs).toHaveLength(1);
    const consumed = first(zswap.inputs, "consumed coin");
    expect(consumed.color).toEqual(ERC20_COLOUR);
    expect(consumed.value).toBe(SWAP_AMOUNT_IN_MAX + TOKEN_FEES.swap);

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
    expect(burnOutput.coinInfo.value).toBe(SWAP_AMOUNT_IN_MAX + TOKEN_FEES.swap);
    expect(burnOutput.recipient.left.bytes).toEqual(BURN_ADDRESS_BYTES);

    // The fee: the same colour, minted to the fee recipient under the public nonce
    // the surrendered coin's nonce derives.
    const feeOutput = feeOutputOf(zswap);
    expect(feeOutput.coinInfo).toEqual({
      nonce: pureCircuits.feeMintNonce(VALID_SWAP.coin.nonce),
      color: ERC20_COLOUR,
      value: TOKEN_FEES.swap,
    });
  });

  it("a withdrawal and a swap started in turn take consecutive vault nonces", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const startedWithdraw = (
      await contract.circuits.startWithdraw(
        ctx,
        VALID_WITHDRAW.inIndex,
        VALID_WITHDRAW.withdraw,
        VALID_WITHDRAW.coin,
      )
    ).context;

    const startedBoth = (
      await contract.circuits.startSwap(startedWithdraw, VALID_SWAP.inIndex, VALID_SWAP.swap, {
        ...VALID_SWAP.coin,
        nonce: bytes(32, 0x0d),
      })
    ).context;

    const state = ledgerOf(startedBoth);
    expect(state.vaultNonces.lookup(VALID_WITHDRAW.inIndex)).toBe(0n);
    expect(state.vaultNonces.lookup(VALID_SWAP.inIndex)).toBe(1n);
    expect(state.vaultNonces.read()).toBe(2n);
  });
});

/** One row of the swap rejection table: full inputs to expected error. */
interface SwapRejectionCase {
  /** Test name, completing the sentence "rejects <name>". */
  name: string;
  /** Complete call args passed to startSwap. */
  args: SwapCallArgs;
  /** Error startSwap must throw. */
  throws: RegExp;
}

const SWAP_REJECTION_CASES: SwapRejectionCase[] = [
  {
    name: "a zero input ERC20 address",
    args: { ...VALID_SWAP, swap: { ...VALID_SWAP.swap, erc20AddressIn: ZERO_ADDRESS } },
    throws: /erc20AddressIn cannot be zero/,
  },
  {
    name: "a zero output ERC20 address",
    args: { ...VALID_SWAP, swap: { ...VALID_SWAP.swap, erc20AddressOut: ZERO_ADDRESS } },
    throws: /ERC20 not allowed/,
  },
  {
    name: "an output ERC20 the vault does not allow",
    args: { ...VALID_SWAP, swap: { ...VALID_SWAP.swap, erc20AddressOut: UNLISTED_ERC20 } },
    throws: /ERC20 not allowed/,
  },
  {
    name: "a zero amountOut",
    args: { ...VALID_SWAP, swap: { ...VALID_SWAP.swap, amountOut: 0n } },
    throws: /amountOut must be positive/,
  },
  {
    name: "a zero amountInMaximum",
    args: {
      ...VALID_SWAP,
      swap: { ...VALID_SWAP.swap, amountInMaximum: 0n },
      coin: vaultCoin(0n),
    },
    throws: /amountInMaximum must be positive/,
  },
  {
    name: "an amountOut above Uint<64> max (unmintable)",
    args: { ...VALID_SWAP, swap: { ...VALID_SWAP.swap, amountOut: UINT64_MAX + 1n } },
    throws: /amountOut exceeds Uint<64> max/,
  },
  {
    name: "an amountInMaximum above Uint<64> max (unrefundable)",
    args: {
      ...VALID_SWAP,
      swap: { ...VALID_SWAP.swap, amountInMaximum: UINT64_MAX + 1n },
      coin: vaultCoin(UINT64_MAX + 1n),
    },
    throws: /amountInMaximum exceeds Uint<64> max/,
  },
  {
    name: "a coin of the output ERC20's vault token",
    args: { ...VALID_SWAP, coin: vaultCoin(SWAP_AMOUNT_IN_MAX, ERC20_OUT_COLOUR) },
    throws: /Coin is not the vault token for erc20AddressIn/,
  },
  {
    name: "a coin whose value differs from amountInMaximum",
    args: { ...VALID_SWAP, coin: vaultCoin(SWAP_AMOUNT_IN_MAX + 1n) },
    throws: /Coin value must equal amountInMaximum/,
  },
];

describe("swap validation", () => {
  it.each(SWAP_REJECTION_CASES)("rejects $name", async ({ args, throws }) => {
    const { contract, ctx } = await deployInitialisedVault();
    await expect(
      contract.circuits.startSwap(ctx, args.inIndex, args.swap, args.coin),
    ).rejects.toThrow(throws);
  });

  it("rejects before initialise", async () => {
    const { contract, ctx } = await deployVault(DEPLOYER_COMMITMENT);
    await expect(
      contract.circuits.startSwap(ctx, VALID_SWAP.inIndex, VALID_SWAP.swap, VALID_SWAP.coin),
    ).rejects.toThrow(/Not initialised/);
  });

  it("accepts an output ERC20 once addAllowedToken allows it", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const unlisted = { ...VALID_SWAP.swap, erc20AddressOut: UNLISTED_ERC20 };
    await expect(
      contract.circuits.startSwap(ctx, VALID_SWAP.inIndex, unlisted, VALID_SWAP.coin),
    ).rejects.toThrow(/ERC20 not allowed/);

    const allowed = (await contract.circuits.addAllowedToken(ctx, UNLISTED_ERC20, TOKEN_FEES))
      .context;
    const started = (
      await contract.circuits.startSwap(allowed, VALID_SWAP.inIndex, unlisted, VALID_SWAP.coin)
    ).context;
    expect(ledgerOf(started).swapArgsMap.member(VALID_SWAP.inIndex)).toBe(true);
  });

  it("rejects an index a started swap holds", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const started = (
      await contract.circuits.startSwap(ctx, VALID_SWAP.inIndex, VALID_SWAP.swap, VALID_SWAP.coin)
    ).context;
    await expect(
      contract.circuits.startSwap(started, VALID_SWAP.inIndex, VALID_SWAP.swap, {
        ...VALID_SWAP.coin,
        nonce: bytes(32, 0x0d),
      }),
    ).rejects.toThrow(/Index already in use/);
  });

  it("rejects an index another action's started request holds", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const started = (await startRequest(contract, ctx, Action.withdraw, VALID_SWAP.inIndex))
      .context;
    await expect(
      contract.circuits.startSwap(started, VALID_SWAP.inIndex, VALID_SWAP.swap, VALID_SWAP.coin),
    ).rejects.toThrow(/Index already in use/);
  });

  it("rejects an index a sent swap still holds", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const { context } = await openRequest(contract, ctx, Action.swap, VALID_SWAP.inIndex);
    await expect(
      contract.circuits.startSwap(context, VALID_SWAP.inIndex, VALID_SWAP.swap, VALID_SWAP.coin),
    ).rejects.toThrow(/Index already in use/);
  });
});

describe("sendSwap", () => {
  it("signs with the started nonce", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const startedFirst = (await startRequest(contract, ctx, Action.withdraw, 1n)).context;
    const startedBoth = (await startRequest(contract, startedFirst, Action.swap, 2n)).context;
    expect(ledgerOf(startedBoth).vaultNonces.lookup(2n)).toBe(1n);

    const sent = (await contract.circuits.sendSwap(startedBoth, 2n)).context;

    const record = first(
      evmEventIndex(ledgerOf(sent).bidirectionalSwapMap).values(),
      "swap request",
    );
    expect(record.txParams.nonce).toBe(1n);
  });

  it("is permissionless: a stranger sends the swapper's request as started", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const started = (await startRequest(contract, ctx, Action.swap, 1n)).context;

    const sent = (await contract.circuits.sendSwap(strangerContext(started), 1n)).context;

    const index = evmEventIndex(ledgerOf(sent).bidirectionalSwapMap);
    expect(index.size).toBe(1);
    const record = first(index.values(), "swap request");
    expect(record.path).toEqual(VAULT_PATH);
    expect(record.txParams.nonce).toBe(0n);
  });

  it("rejects an index nothing was started under", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const started = (await startRequest(contract, ctx, Action.swap, 1n)).context;
    await expect(contract.circuits.sendSwap(started, 999n)).rejects.toThrow(/Request not started/);
  });

  it("rejects before initialise", async () => {
    const { contract, ctx } = await deployVault(DEPLOYER_COMMITMENT);
    await expect(contract.circuits.sendSwap(ctx, 1n)).rejects.toThrow(/Not initialised/);
  });

  it("rejects a second send of the same request", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const { context } = await openRequest(contract, ctx, Action.swap, 1n);
    await expect(contract.circuits.sendSwap(context, 1n)).rejects.toThrow(/Request not started/);
  });

  it("rejects a started withdrawal's index, and sendWithdraw rejects a started swap's", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const swapStarted = (await startRequest(contract, ctx, Action.swap, 1n)).context;
    const bothStarted = (await startRequest(contract, swapStarted, Action.withdraw, 2n)).context;

    await expect(contract.circuits.sendSwap(bothStarted, 2n)).rejects.toThrow(/Wrong action/);
    await expect(contract.circuits.sendWithdraw(bothStarted, 1n)).rejects.toThrow(/Wrong action/);
  });
});

/**
 * An executed swap's attested output: the spent amountIn as the MPC attests it, the
 * uint256 whole as two version bytes and 32 little-endian bytes, serialised through the
 * swap's output schema read from the COMPILED circuit.
 */
const swapOutput = (amountIn: bigint): Uint8Array =>
  serializeRespondOutput(pureCircuits.swapOutputSchema(), { amountIn });

const OUTPUT_SWAP = swapOutput(SWAP_AMOUNT_IN_SPENT);

// completeSwap takes a 34-byte output on every verdict and ignores it on a failure.
const OUTPUT_SWAP_IGNORED = new Uint8Array(34);

// The mint key of the bought ERC20's vault token. The sold ERC20's is VAULT_TOKEN_MINT_KEY.
const VAULT_TOKEN_OUT_MINT_KEY = bytesToHex(pureCircuits.vaultTokenDomainSeparator(ERC20_OUT));

// The coin every refunding swap complete mints: the surrendered amountInMaximum, to the caller.
const SWAP_REFUND = {
  coinInfo: { nonce: MINT_NONCE, color: ERC20_COLOUR, value: SWAP_AMOUNT_IN_MAX },
  recipient: TO_CALLER,
};

/** Arrange a recorded attestation of the given verdict for the sent swap. */
interface SwapVerdictCase {
  /** Test name, completing the sentence "<name> and consumes the request". */
  name: string;
  /** The verdict the MPC attests. */
  outputKind: OutputKind;
  /** The output the MPC signs (empty under a failure kind). */
  signedOutput: Uint8Array;
  /** The EVM height the MPC attests at: a stale attestation is at or below the stamp. */
  blockHeight: bigint;
  /** The output completeSwap is passed. */
  presentedOutput: Uint8Array;
  /** The mints completeSwap must request of the ledger: mint key to amount. */
  mints: [string, bigint][];
  /** The coins those mints create, each with its nonce, colour, value and recipient. */
  coins: EncodedZswapLocalState["outputs"];
}

const SWAP_VERDICT_CASES: SwapVerdictCase[] = [
  {
    name: "an executed swap mints amountOut of the bought token and the unspent change",
    outputKind: OutputKind.executed,
    signedOutput: OUTPUT_SWAP,
    blockHeight: ATTESTED_HEIGHT,
    presentedOutput: OUTPUT_SWAP,
    mints: [
      [VAULT_TOKEN_OUT_MINT_KEY, SWAP.amountOut],
      [VAULT_TOKEN_MINT_KEY, SWAP_AMOUNT_IN_MAX - SWAP_AMOUNT_IN_SPENT],
    ],
    coins: [
      {
        coinInfo: { nonce: MINT_NONCE, color: ERC20_OUT_COLOUR, value: SWAP.amountOut },
        recipient: TO_CALLER,
      },
      {
        coinInfo: {
          nonce: CHANGE_NONCE,
          color: ERC20_COLOUR,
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
    blockHeight: ATTESTED_HEIGHT,
    presentedOutput: swapOutput(SWAP_AMOUNT_IN_MAX),
    // The zero-value change mint leaves the per-token totals unchanged: the coin list
    // below is what shows it.
    mints: [[VAULT_TOKEN_OUT_MINT_KEY, SWAP.amountOut]],
    coins: [
      {
        coinInfo: { nonce: MINT_NONCE, color: ERC20_OUT_COLOUR, value: SWAP.amountOut },
        recipient: TO_CALLER,
      },
      {
        coinInfo: { nonce: CHANGE_NONCE, color: ERC20_COLOUR, value: 0n },
        recipient: TO_CALLER,
      },
    ],
  },
  {
    name: "a reverted swap (failed) re-mints the surrendered amountInMaximum",
    outputKind: OutputKind.failed,
    signedOutput: OUTPUT_EMPTY,
    blockHeight: ATTESTED_HEIGHT,
    presentedOutput: OUTPUT_SWAP_IGNORED,
    mints: [[VAULT_TOKEN_MINT_KEY, SWAP_AMOUNT_IN_MAX]],
    coins: [SWAP_REFUND],
  },
  {
    name: "a swap whose nonce another transaction took (unviable) re-mints the surrendered amountInMaximum",
    outputKind: OutputKind.unviable,
    signedOutput: OUTPUT_EMPTY,
    blockHeight: ATTESTED_HEIGHT,
    presentedOutput: OUTPUT_SWAP_IGNORED,
    mints: [[VAULT_TOKEN_MINT_KEY, SWAP_AMOUNT_IN_MAX]],
    coins: [SWAP_REFUND],
  },
  {
    name: "a stale executed attestation, settled as unviable, re-mints the surrendered amountInMaximum",
    outputKind: OutputKind.executed,
    signedOutput: OUTPUT_SWAP,
    blockHeight: EVM_START_HEIGHT,
    presentedOutput: OUTPUT_SWAP_IGNORED,
    mints: [[VAULT_TOKEN_MINT_KEY, SWAP_AMOUNT_IN_MAX]],
    coins: [SWAP_REFUND],
  },
];

describe("swapAmountIn", () => {
  it.each([
    { name: "zero", amountIn: 0n },
    { name: "one base unit", amountIn: 1n },
    { name: "a typical spend", amountIn: SWAP_AMOUNT_IN_SPENT },
    { name: "the Uint<64> maximum", amountIn: UINT64_MAX },
  ])("narrows $name from the 32 little-endian bytes after the version bytes", ({ amountIn }) => {
    const output = swapOutput(amountIn);
    expect(output).toEqual(
      Uint8Array.of(0, 0, ...Uint8Array.from(numericAbiWord(amountIn)).reverse()),
    );
    expect(pureCircuits.swapAmountIn(output)).toBe(amountIn);
  });

  it.each(UINT64_OVERFLOW_CASES)("refuses $name in-circuit", ({ value, error }) => {
    expect(() => pureCircuits.swapAmountIn(swapOutput(value))).toThrow(error);
  });
});

describe("completeSwap settle", () => {
  it("settles an executed swap on the attested two version bytes and the little-endian uint256", async () => {
    // SWAP_AMOUNT_IN_SPENT is 990_000, 0x0f1b30.
    const pinned = Uint8Array.of(0, 0, 0x30, 0x1b, 0x0f, ...new Uint8Array(29));
    expect(OUTPUT_SWAP).toEqual(pinned);
    const { contract, ctx } = await deployInitialisedVault();
    const { context, requestId } = await openRequest(contract, ctx, Action.swap, 1n);
    const attested = (
      await contract.circuits.recordAttestation(
        context,
        respond(requestId, OutputKind.executed, pinned, ATTESTED_HEIGHT),
      )
    ).context;

    const next = (
      await contract.circuits.completeSwap(attested, requestId, pinned, MINT_NONCE, CHANGE_NONCE)
    ).context;

    expect(new Map(shieldedMintsSince(attested, next))).toEqual(
      new Map([
        [VAULT_TOKEN_OUT_MINT_KEY, SWAP.amountOut],
        [VAULT_TOKEN_MINT_KEY, SWAP_AMOUNT_IN_MAX - 990_000n],
      ]),
    );
  });

  it.each(SWAP_VERDICT_CASES)(
    "$name and consumes the request",
    async ({ outputKind, signedOutput, blockHeight, presentedOutput, mints, coins }) => {
      const { contract, ctx } = await deployInitialisedVault();
      const { context, requestId } = await openRequest(contract, ctx, Action.swap, 1n);
      const attested = (
        await contract.circuits.recordAttestation(
          context,
          respond(requestId, outputKind, signedOutput, blockHeight),
        )
      ).context;

      const next = (
        await contract.circuits.completeSwap(
          attested,
          requestId,
          presentedOutput,
          MINT_NONCE,
          CHANGE_NONCE,
        )
      ).context;

      // The effects map indexes the mints by token, not in the order the circuit minted them.
      expect(new Map(shieldedMintsSince(attested, next))).toEqual(new Map(mints));
      expect(coinsMinted(attested, next)).toEqual(coins);
      const state = ledgerOf(next);
      expect(state.bidirectionalSwapMap.isEmpty()).toBe(true);
      expect(state.swapArgsMap.isEmpty()).toBe(true);
      expect(state.sentRequests.isEmpty()).toBe(true);
      expect(state.attestations.isEmpty()).toBe(true);
      expect(state.vaultNonces.isEmpty()).toBe(true);
    },
  );

  it.each(SWAP_VERDICT_CASES)(
    "rejects a caller other than the swapper when $name",
    async ({ outputKind, signedOutput, blockHeight, presentedOutput }) => {
      const { contract, ctx } = await deployInitialisedVault();
      const { context, requestId } = await openRequest(contract, ctx, Action.swap, 1n);
      const attested = (
        await contract.circuits.recordAttestation(
          context,
          respond(requestId, outputKind, signedOutput, blockHeight),
        )
      ).context;

      await expect(
        contract.circuits.completeSwap(
          strangerContext(attested),
          requestId,
          presentedOutput,
          MINT_NONCE,
          CHANGE_NONCE,
        ),
      ).rejects.toThrow(/Not the requester/);
    },
  );

  it("rejects an amountIn other than the attested one", async () => {
    // Presenting a smaller amountIn would mint more change than the swap left.
    const { contract, ctx } = await deployInitialisedVault();
    const { context, requestId } = await openRequest(contract, ctx, Action.swap, 1n);
    const attested = (
      await contract.circuits.recordAttestation(
        context,
        respond(requestId, OutputKind.executed, OUTPUT_SWAP, ATTESTED_HEIGHT),
      )
    ).context;
    await expect(
      contract.circuits.completeSwap(attested, requestId, swapOutput(1n), MINT_NONCE, CHANGE_NONCE),
    ).rejects.toThrow(/Output does not match the attestation/);
  });

  it("rejects an attestation over the output with a trailing zero", async () => {
    // A 35-byte output ending in zero shares the 34-byte output's hash: only the
    // recorded width tells the attestation apart from the output the settle presents.
    const { contract, ctx } = await deployInitialisedVault();
    const { context, requestId } = await openRequest(contract, ctx, Action.swap, 1n);
    const attested = (
      await contract.circuits.recordAttestation(
        context,
        respond(requestId, OutputKind.executed, Uint8Array.of(...OUTPUT_SWAP, 0), ATTESTED_HEIGHT),
      )
    ).context;
    await expect(
      contract.circuits.completeSwap(attested, requestId, OUTPUT_SWAP, MINT_NONCE, CHANGE_NONCE),
    ).rejects.toThrow(/Output does not match the attestation/);
  });

  it("rejects a changeNonce equal to mintNonce on an executed swap", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const { context, requestId } = await openRequest(contract, ctx, Action.swap, 1n);
    const attested = (
      await contract.circuits.recordAttestation(
        context,
        respond(requestId, OutputKind.executed, OUTPUT_SWAP, ATTESTED_HEIGHT),
      )
    ).context;
    await expect(
      contract.circuits.completeSwap(attested, requestId, OUTPUT_SWAP, MINT_NONCE, MINT_NONCE),
    ).rejects.toThrow(/changeNonce must differ from mintNonce/);
  });

  it("a failed swap re-mints under mintNonce alone, whatever changeNonce is", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const { context, requestId } = await openRequest(contract, ctx, Action.swap, 1n);
    const attested = (
      await contract.circuits.recordAttestation(
        context,
        respond(requestId, OutputKind.failed, OUTPUT_EMPTY, ATTESTED_HEIGHT),
      )
    ).context;
    const next = (
      await contract.circuits.completeSwap(
        attested,
        requestId,
        OUTPUT_SWAP_IGNORED,
        MINT_NONCE,
        MINT_NONCE,
      )
    ).context;
    expect(shieldedMintsSince(attested, next)).toEqual([
      [VAULT_TOKEN_MINT_KEY, SWAP_AMOUNT_IN_MAX],
    ]);
    expect(coinsMinted(attested, next)).toEqual([SWAP_REFUND]);
  });

  it("rejects before initialise", async () => {
    const { contract, ctx } = await deployVault(DEPLOYER_COMMITMENT);
    await expect(
      contract.circuits.completeSwap(
        ctx,
        bytes(32, 0x5a),
        OUTPUT_SWAP_IGNORED,
        MINT_NONCE,
        CHANGE_NONCE,
      ),
    ).rejects.toThrow(/Not initialised/);
  });

  it("settles once: a second completeSwap for the same request rejects", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const { context, requestId } = await openRequest(contract, ctx, Action.swap, 1n);
    const attested = (
      await contract.circuits.recordAttestation(
        context,
        respond(requestId, OutputKind.failed, OUTPUT_EMPTY, ATTESTED_HEIGHT),
      )
    ).context;
    const next = (
      await contract.circuits.completeSwap(
        attested,
        requestId,
        OUTPUT_SWAP_IGNORED,
        MINT_NONCE,
        CHANGE_NONCE,
      )
    ).context;
    await expect(
      contract.circuits.completeSwap(
        next,
        requestId,
        OUTPUT_SWAP_IGNORED,
        MINT_NONCE,
        CHANGE_NONCE,
      ),
    ).rejects.toThrow(/Request not sent/);
  });

  it("completeSwap rejects a withdrawal's request id, and completeWithdraw a swap's", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const withdrawn = await openRequest(contract, ctx, Action.withdraw, 1n);
    const swapped = await openRequest(contract, withdrawn.context, Action.swap, 2n);
    const withdrawAttested = (
      await contract.circuits.recordAttestation(
        swapped.context,
        respond(withdrawn.requestId, OutputKind.executed, OUTPUT_SUCCESS, ATTESTED_HEIGHT),
      )
    ).context;
    const attested = (
      await contract.circuits.recordAttestation(
        withdrawAttested,
        respond(swapped.requestId, OutputKind.executed, OUTPUT_SWAP, ATTESTED_HEIGHT),
      )
    ).context;

    await expect(
      contract.circuits.completeSwap(
        attested,
        withdrawn.requestId,
        OUTPUT_SWAP,
        MINT_NONCE,
        CHANGE_NONCE,
      ),
    ).rejects.toThrow(/Wrong action/);
    await expect(
      contract.circuits.completeWithdraw(attested, swapped.requestId, OUTPUT_SUCCESS, MINT_NONCE),
    ).rejects.toThrow(/Wrong action/);
  });
});

// ---- Supply fixtures ----

// The ERC-4626 deposit(uint256,address) selector: the TS mirror of the literal
// `Bytes [0x6e, 0x55, 0x3f, 0x65]` hardcoded in erc20-vault.compact.
const STATA_DEPOSIT_SELECTOR = new Uint8Array([0x6e, 0x55, 0x3f, 0x65]);

// The supply's output schema at its exact contract-declared width: the round trip below
// is the lockstep check for the compiled supplyOutputSchema.
const SUPPLY_OUTPUT_SCHEMA = asciiPadded('[{"name":"shares","type":"uint256"}]', 36);

// The mint keys completeSupply mints the shares, or re-mints the underlying, under.
const STATA_TOKEN_MINT_KEY = bytesToHex(pureCircuits.vaultTokenDomainSeparator(STATA_TOKEN));
const STATA_UNDERLYING_MINT_KEY = bytesToHex(
  pureCircuits.vaultTokenDomainSeparator(STATA_UNDERLYING),
);

// The shares an executed supply is attested with, the uint256 whole as two version bytes
// and 32 little-endian bytes, serialised through the compiled output schema the way the MPC
// serialises them.
const SUPPLY_SHARES = 360_679n;
const supplyOutput = (shares: bigint): Uint8Array =>
  serializeRespondOutput(pureCircuits.supplyOutputSchema(), { shares });
const OUTPUT_SUPPLY = supplyOutput(SUPPLY_SHARES);

// completeSupply takes a 34-byte output on every verdict and ignores it on a failure.
const OUTPUT_SUPPLY_IGNORED = new Uint8Array(34);

/**
 * A supply's `startSupply` arguments: the input index, the `SupplyRequest` and the
 * surrendered underlying coin. The nonce and gas are the vault's, and the contract
 * pins both token addresses, so the caller passes none of them.
 */
interface SupplyCallArgs {
  inIndex: bigint;
  supply: { amount: bigint };
  coin: ReturnType<typeof coin>;
}

/**
 * Known-good supply call args, the base every test varies from.
 * Shared across tests: NEVER mutate. Build a variation as an explicit spread
 * of this base with the delta inline (see {@link SUPPLY_REJECTION_CASES}).
 */
const VALID_SUPPLY: SupplyCallArgs = {
  inIndex: 51n,
  supply: { amount: AMOUNT },
  coin: vaultCoin(AMOUNT + STATA_UNDERLYING_FEES.supply, STATA_UNDERLYING_COLOUR),
};

// The gas every supply copies at start: the vault's default fees at its supply limit.
const DEFAULT_SUPPLY_GAS = { ...DEFAULT_VAULT_GAS, gasLimit: 500_000n };

// ---- Supply tests ----

describe("supply round-trip", () => {
  it("start takes the next vault nonce, and send records a vault-path stataToken deposit at it", async () => {
    const { contract, ctx } = await deployInitialisedVault();

    const started = (
      await contract.circuits.startSupply(
        ctx,
        VALID_SUPPLY.inIndex,
        VALID_SUPPLY.supply,
        VALID_SUPPLY.coin,
      )
    ).context;
    expect(ledgerOf(started).supplyArgsMap.lookup(VALID_SUPPLY.inIndex)).toEqual({
      request: VALID_SUPPLY.supply,
      gas: DEFAULT_SUPPLY_GAS,
      fee: STATA_UNDERLYING_FEES.supply,
    });
    const next = (await contract.circuits.sendSupply(started, VALID_SUPPLY.inIndex)).context;
    const state = stateOf(next);

    const typedIndex = evmEventIndex(ledger(state).bidirectionalSupplyMap);
    const rawLedger = readSignetRequestsLedgerFromState(state, VAULT_SUPPLY_REQUESTS_PATH);
    expect(typedIndex.size).toBe(1);
    expect(rawLedger.requestsIndex).toEqual(typedIndex);
    const [idHex, record] = first(typedIndex.entries(), "indexed supply request");

    // The notification names THIS vault and the bidirectionalSupplyMap.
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
      requestsPath: [...VAULT_SUPPLY_REQUESTS_PATH],
    });

    // The vault's own account signs a call to the pinned wrapper at the nonce the start
    // took, under the vault's supply gas copied at start.
    expect(record.sender).toEqual({ bytes: VAULT_ADDRESS_BYTES });
    expect(record.path).toEqual(VAULT_PATH);
    const { calldata, ...envelope } = record.txParams;
    expect(envelope).toEqual({
      to: STATA_TOKEN,
      chainId: CHAIN_ID,
      nonce: 0n,
      ...DEFAULT_SUPPLY_GAS,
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
    expect(record.outputDeserializationSchema).toEqual(SUPPLY_OUTPUT_SCHEMA);
    expect(record.respondSerializationSchema).toEqual(RESERVED_RESPOND_SCHEMA);

    // Contract-built calldata: deposit(amount, receiver = the vault's own account).
    expect(calldata.is_some).toBe(true);
    expect(calldata.value.selector).toEqual(STATA_DEPOSIT_SELECTOR);
    expect(calldata.value.noWords).toBe(2n);
    expect(calldata.value.words).toHaveLength(2);
    expect(calldata.value.words[0]).toEqual(numericAbiWord(AMOUNT));
    expect(calldata.value.words[1]).toEqual(evmAddressAbiWord(VAULT_EVM));

    expect(idHex).toBe(requestIdHex(calculateRequestId(record)));

    const requestId = requestIdBytes(idHex);
    const vault = ledger(state);
    expect(vault.sentRequests.lookup(requestId)).toEqual({
      action: Action.supply,
      commitment: pureCircuits.indexOwnershipCommitment(VALID_SUPPLY.inIndex, SECRET_KEY),
      inIndex: { is_some: true, value: VALID_SUPPLY.inIndex },
    });
    expect(vault.lastSeen.lookup(requestId)).toBe(EVM_START_HEIGHT);
    expect(vault.vaultNonces.lookup(VALID_SUPPLY.inIndex)).toBe(0n);
    expect(vault.vaultNonces.read()).toBe(1n);
    expect(vault.startedRequests.isEmpty()).toBe(true);
  });

  it("start burns the surrendered underlying coin, principal plus fee, and mints the fee to the recipient", async () => {
    const { contract, ctx } = await deployInitialisedVault();

    const started = (
      await contract.circuits.startSupply(
        ctx,
        VALID_SUPPLY.inIndex,
        VALID_SUPPLY.supply,
        VALID_SUPPLY.coin,
      )
    ).context;
    const zswap = zswapState(started);

    expect(zswap.inputs).toHaveLength(1);
    const consumed = first(zswap.inputs, "consumed coin");
    expect(consumed.color).toEqual(STATA_UNDERLYING_COLOUR);
    expect(consumed.value).toBe(AMOUNT + STATA_UNDERLYING_FEES.supply);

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
    expect(burnOutput.coinInfo.color).toEqual(STATA_UNDERLYING_COLOUR);
    expect(burnOutput.coinInfo.value).toBe(AMOUNT + STATA_UNDERLYING_FEES.supply);
    expect(burnOutput.recipient.left.bytes).toEqual(BURN_ADDRESS_BYTES);

    // The fee: the same colour, minted to the fee recipient under the public nonce
    // the surrendered coin's nonce derives.
    const feeOutput = feeOutputOf(zswap);
    expect(feeOutput.coinInfo).toEqual({
      nonce: pureCircuits.feeMintNonce(VALID_SUPPLY.coin.nonce),
      color: STATA_UNDERLYING_COLOUR,
      value: STATA_UNDERLYING_FEES.supply,
    });
  });

  it("a supply started behind a withdrawal takes the next vault nonce", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const startedWithdraw = (
      await contract.circuits.startWithdraw(
        ctx,
        VALID_WITHDRAW.inIndex,
        VALID_WITHDRAW.withdraw,
        VALID_WITHDRAW.coin,
      )
    ).context;

    const startedBoth = (
      await contract.circuits.startSupply(
        startedWithdraw,
        VALID_SUPPLY.inIndex,
        VALID_SUPPLY.supply,
        {
          ...VALID_SUPPLY.coin,
          nonce: bytes(32, 0x0d),
        },
      )
    ).context;

    const state = ledgerOf(startedBoth);
    expect(state.vaultNonces.lookup(VALID_WITHDRAW.inIndex)).toBe(0n);
    expect(state.vaultNonces.lookup(VALID_SUPPLY.inIndex)).toBe(1n);
    expect(state.vaultNonces.read()).toBe(2n);
  });
});

/** One row of the supply rejection table: full inputs to expected error. */
interface SupplyRejectionCase {
  /** Test name, completing the sentence "rejects <name>". */
  name: string;
  /** Complete call args passed to startSupply. */
  args: SupplyCallArgs;
  /** Error startSupply must throw. */
  throws: RegExp;
}

const SUPPLY_REJECTION_CASES: SupplyRejectionCase[] = [
  {
    name: "a zero amount",
    args: {
      ...VALID_SUPPLY,
      supply: { amount: 0n },
      coin: vaultCoin(0n, STATA_UNDERLYING_COLOUR),
    },
    throws: /Amount must be positive/,
  },
  {
    name: "an amount above Uint<64> max (unrefundable)",
    args: {
      ...VALID_SUPPLY,
      supply: { amount: UINT64_MAX + 1n },
      coin: vaultCoin(UINT64_MAX + 1n, STATA_UNDERLYING_COLOUR),
    },
    throws: /Amount exceeds Uint<64> max/,
  },
  {
    name: "a coin of the wrapper's colour, not the underlying's",
    args: { ...VALID_SUPPLY, coin: vaultCoin(AMOUNT, STATA_TOKEN_COLOUR) },
    throws: /Coin is not the vault token for the underlying/,
  },
  {
    name: "a coin whose value differs from the supply amount",
    args: { ...VALID_SUPPLY, coin: vaultCoin(AMOUNT - 1n, STATA_UNDERLYING_COLOUR) },
    throws: /Coin value must equal the supply amount/,
  },
];

describe("supply validation", () => {
  it.each(SUPPLY_REJECTION_CASES)("rejects $name", async ({ args, throws }) => {
    const { contract, ctx } = await deployInitialisedVault();
    await expect(
      contract.circuits.startSupply(ctx, args.inIndex, args.supply, args.coin),
    ).rejects.toThrow(throws);
  });

  it("rejects before initialise", async () => {
    const { contract, ctx } = await deployVault(DEPLOYER_COMMITMENT);
    await expect(
      contract.circuits.startSupply(
        ctx,
        VALID_SUPPLY.inIndex,
        VALID_SUPPLY.supply,
        VALID_SUPPLY.coin,
      ),
    ).rejects.toThrow(/Not initialised/);
  });

  it("rejects an index a started supply holds", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const started = (
      await contract.circuits.startSupply(
        ctx,
        VALID_SUPPLY.inIndex,
        VALID_SUPPLY.supply,
        VALID_SUPPLY.coin,
      )
    ).context;
    await expect(
      contract.circuits.startSupply(started, VALID_SUPPLY.inIndex, VALID_SUPPLY.supply, {
        ...VALID_SUPPLY.coin,
        nonce: bytes(32, 0x0d),
      }),
    ).rejects.toThrow(/Index already in use/);
  });

  it("rejects an index another action's started request holds", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const started = (await startRequest(contract, ctx, Action.withdraw, VALID_SUPPLY.inIndex))
      .context;
    await expect(
      contract.circuits.startSupply(
        started,
        VALID_SUPPLY.inIndex,
        VALID_SUPPLY.supply,
        VALID_SUPPLY.coin,
      ),
    ).rejects.toThrow(/Index already in use/);
  });

  it("rejects an index a sent supply still holds", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const { context } = await openRequest(contract, ctx, Action.supply, VALID_SUPPLY.inIndex);
    await expect(
      contract.circuits.startSupply(
        context,
        VALID_SUPPLY.inIndex,
        VALID_SUPPLY.supply,
        VALID_SUPPLY.coin,
      ),
    ).rejects.toThrow(/Index already in use/);
  });
});

describe("sendSupply", () => {
  it("signs with the started nonce", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const startedFirst = (await startRequest(contract, ctx, Action.withdraw, 1n)).context;
    const startedBoth = (await startRequest(contract, startedFirst, Action.supply, 2n)).context;
    expect(ledgerOf(startedBoth).vaultNonces.lookup(2n)).toBe(1n);

    const sent = (await contract.circuits.sendSupply(startedBoth, 2n)).context;

    const record = first(
      evmEventIndex(ledgerOf(sent).bidirectionalSupplyMap).values(),
      "supply request",
    );
    expect(record.txParams.nonce).toBe(1n);
  });

  it("is permissionless: a stranger sends the supplier's request as started", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const started = (await startRequest(contract, ctx, Action.supply, 1n)).context;

    const sent = (await contract.circuits.sendSupply(strangerContext(started), 1n)).context;

    const index = evmEventIndex(ledgerOf(sent).bidirectionalSupplyMap);
    expect(index.size).toBe(1);
    const record = first(index.values(), "supply request");
    expect(record.path).toEqual(VAULT_PATH);
    expect(record.txParams.nonce).toBe(0n);
  });

  it("rejects an index nothing was started under", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const started = (await startRequest(contract, ctx, Action.supply, 1n)).context;
    await expect(contract.circuits.sendSupply(started, 999n)).rejects.toThrow(
      /Request not started/,
    );
  });

  it("rejects before initialise", async () => {
    const { contract, ctx } = await deployVault(DEPLOYER_COMMITMENT);
    await expect(contract.circuits.sendSupply(ctx, 1n)).rejects.toThrow(/Not initialised/);
  });

  it("rejects a second send of the same request", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const { context } = await openRequest(contract, ctx, Action.supply, 1n);
    await expect(contract.circuits.sendSupply(context, 1n)).rejects.toThrow(/Request not started/);
  });

  it("rejects a started withdrawal's index, and sendWithdraw rejects a started supply's", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const withdrawStarted = (await startRequest(contract, ctx, Action.withdraw, 1n)).context;
    const bothStarted = (await startRequest(contract, withdrawStarted, Action.supply, 2n)).context;

    await expect(contract.circuits.sendSupply(bothStarted, 1n)).rejects.toThrow(/Wrong action/);
    await expect(contract.circuits.sendWithdraw(bothStarted, 2n)).rejects.toThrow(/Wrong action/);
  });
});

describe("recordAttestation", () => {
  it("records the verified attestation under its request id and raises the attested height", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const { context, requestId } = await openRequest(contract, ctx, Action.supply, 1n);
    const attestation = respond(requestId, OutputKind.executed, OUTPUT_SUPPLY, ATTESTED_HEIGHT);

    const recorded = (await contract.circuits.recordAttestation(context, attestation)).context;

    const state = ledgerOf(recorded);
    expect(state.attestations.lookup(requestId)).toEqual({
      blockHeight: ATTESTED_HEIGHT,
      outputKind: OutputKind.executed,
      serializedOutputLength: BigInt(OUTPUT_SUPPLY.length),
      outputHash: attestation.outputHash,
    });
    expect(state.lastSeen.read()).toBe(ATTESTED_HEIGHT);
    // The request keeps the height it was stamped with.
    expect(state.lastSeen.lookup(requestId)).toBe(EVM_START_HEIGHT);
  });

  it.each([
    { name: "at the stamp", blockHeight: EVM_START_HEIGHT },
    { name: "below the stamp", blockHeight: EVM_START_HEIGHT - 1n },
  ])(
    "records an attestation from a block $name as unviable over the empty output",
    async ({ blockHeight }) => {
      const { contract, ctx } = await deployInitialisedVault();
      const { context, requestId } = await openRequest(contract, ctx, Action.supply, 1n);

      const recorded = (
        await contract.circuits.recordAttestation(
          context,
          respond(requestId, OutputKind.executed, OUTPUT_SUPPLY, blockHeight),
        )
      ).context;

      const state = ledgerOf(recorded);
      expect(state.attestations.lookup(requestId)).toEqual({
        blockHeight,
        outputKind: OutputKind.unviable,
        serializedOutputLength: 0n,
        outputHash: calculateAttestedOutputHash(OUTPUT_EMPTY),
      });
      expect(state.lastSeen.read()).toBe(EVM_START_HEIGHT);
    },
  );

  it("an attestation from a lower block than one recorded before leaves the attested height", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const supplied = await openRequest(contract, ctx, Action.supply, 1n);
    const second = await openRequest(contract, supplied.context, Action.withdraw, 2n);
    const higher = (
      await contract.circuits.recordAttestation(
        second.context,
        respond(supplied.requestId, OutputKind.executed, OUTPUT_SUPPLY, 150n),
      )
    ).context;

    const lower = (
      await contract.circuits.recordAttestation(
        higher,
        respond(second.requestId, OutputKind.executed, OUTPUT_SUCCESS, 120n),
      )
    ).context;

    expect(ledgerOf(lower).lastSeen.read()).toBe(150n);
    expect(ledgerOf(lower).attestations.lookup(second.requestId).outputKind).toBe(
      OutputKind.executed,
    );
  });

  it("is permissionless: a stranger records the attestation", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const { context, requestId } = await openRequest(contract, ctx, Action.supply, 1n);

    const recorded = (
      await contract.circuits.recordAttestation(
        strangerContext(context),
        respond(requestId, OutputKind.executed, OUTPUT_SUPPLY, ATTESTED_HEIGHT),
      )
    ).context;

    expect(ledgerOf(recorded).attestations.member(requestId)).toBe(true);
  });

  it("rejects a second attestation of the same request", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const { context, requestId } = await openRequest(contract, ctx, Action.supply, 1n);
    const recorded = (
      await contract.circuits.recordAttestation(
        context,
        respond(requestId, OutputKind.executed, OUTPUT_SUPPLY, ATTESTED_HEIGHT),
      )
    ).context;

    await expect(
      contract.circuits.recordAttestation(
        recorded,
        respond(requestId, OutputKind.failed, OUTPUT_EMPTY, ATTESTED_HEIGHT + 1n),
      ),
    ).rejects.toThrow(/Attestation already recorded/);
  });

  it("rejects a genuinely signed id this vault never sent", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const { context } = await openRequest(contract, ctx, Action.supply, 1n);
    await expect(
      contract.circuits.recordAttestation(
        context,
        respond(bytes(32, 0xab), OutputKind.executed, OUTPUT_SUPPLY, ATTESTED_HEIGHT),
      ),
    ).rejects.toThrow(/Request not sent/);
  });

  it("rejects a started request not yet sent", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const started = (await startRequest(contract, ctx, Action.supply, 1n)).context;
    const unsent = await openRequest(contract, ctx, Action.supply, 1n);
    await expect(
      contract.circuits.recordAttestation(
        started,
        respond(unsent.requestId, OutputKind.executed, OUTPUT_SUPPLY, ATTESTED_HEIGHT),
      ),
    ).rejects.toThrow(/Request not sent/);
  });

  it("rejects an attestation not signed by the pinned MPC response key", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const { context, requestId } = await openRequest(contract, ctx, Action.supply, 1n);
    await expect(
      contract.circuits.recordAttestation(
        context,
        respondBidirectionalEventToCircuitInput(
          attestRespondBidirectional(
            {
              requestId,
              blockHeight: ATTESTED_HEIGHT,
              outputKind: OutputKind.executed,
              serializedOutput: OUTPUT_SUPPLY,
            },
            IMPOSTER_SECRET,
          ),
        ),
      ),
    ).rejects.toThrow(/Invalid attestation signature/);
  });

  it("rejects an output hash other than the one the MPC signed", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const { context, requestId } = await openRequest(contract, ctx, Action.supply, 1n);
    const signed = respond(requestId, OutputKind.executed, OUTPUT_SUPPLY, ATTESTED_HEIGHT);
    await expect(
      contract.circuits.recordAttestation(context, {
        ...signed,
        outputHash: calculateAttestedOutputHash(supplyOutput(SUPPLY_SHARES + 1n)),
      }),
    ).rejects.toThrow(/Invalid attestation signature/);
  });

  it("rejects before initialise", async () => {
    const { contract, ctx } = await deployVault(DEPLOYER_COMMITMENT);
    await expect(
      contract.circuits.recordAttestation(
        ctx,
        respond(bytes(32, 0x5a), OutputKind.executed, OUTPUT_SUPPLY, ATTESTED_HEIGHT),
      ),
    ).rejects.toThrow(/Not initialised/);
  });
});

// The coin every refunding supply complete mints: the surrendered underlying, to the caller.
const SUPPLY_REFUND = {
  coinInfo: { nonce: MINT_NONCE, color: STATA_UNDERLYING_COLOUR, value: AMOUNT },
  recipient: TO_CALLER,
};

/** Arrange a recorded attestation of the given verdict for the sent supply. */
interface SupplyVerdictCase {
  /** Test name, completing the sentence "<name> and consumes the request". */
  name: string;
  /** The verdict the MPC attests. */
  outputKind: OutputKind;
  /** The output the MPC signs (empty under a failure kind). */
  signedOutput: Uint8Array;
  /** The EVM height the MPC attests at: a stale attestation is at or below the stamp. */
  blockHeight: bigint;
  /** The output completeSupply is passed. */
  presentedOutput: Uint8Array;
  /** The mints completeSupply must request of the ledger: mint key to amount. */
  mints: [string, bigint][];
  /** The coins those mints create, each with its nonce, colour, value and recipient. */
  coins: EncodedZswapLocalState["outputs"];
}

const SUPPLY_VERDICT_CASES: SupplyVerdictCase[] = [
  {
    name: "an executed deposit mints the attested shares as the wrapper's vault token",
    outputKind: OutputKind.executed,
    signedOutput: OUTPUT_SUPPLY,
    blockHeight: ATTESTED_HEIGHT,
    presentedOutput: OUTPUT_SUPPLY,
    mints: [[STATA_TOKEN_MINT_KEY, SUPPLY_SHARES]],
    coins: [
      {
        coinInfo: { nonce: MINT_NONCE, color: STATA_TOKEN_COLOUR, value: SUPPLY_SHARES },
        recipient: TO_CALLER,
      },
    ],
  },
  {
    name: "a reverted deposit (failed) re-mints the surrendered underlying",
    outputKind: OutputKind.failed,
    signedOutput: OUTPUT_EMPTY,
    blockHeight: ATTESTED_HEIGHT,
    presentedOutput: OUTPUT_SUPPLY_IGNORED,
    mints: [[STATA_UNDERLYING_MINT_KEY, AMOUNT]],
    coins: [SUPPLY_REFUND],
  },
  {
    name: "a deposit whose nonce another transaction took (unviable) re-mints the surrendered underlying",
    outputKind: OutputKind.unviable,
    signedOutput: OUTPUT_EMPTY,
    blockHeight: ATTESTED_HEIGHT,
    presentedOutput: OUTPUT_SUPPLY_IGNORED,
    mints: [[STATA_UNDERLYING_MINT_KEY, AMOUNT]],
    coins: [SUPPLY_REFUND],
  },
  {
    name: "a stale executed attestation, settled as unviable, re-mints the surrendered underlying",
    outputKind: OutputKind.executed,
    signedOutput: OUTPUT_SUPPLY,
    blockHeight: EVM_START_HEIGHT,
    presentedOutput: OUTPUT_SUPPLY_IGNORED,
    mints: [[STATA_UNDERLYING_MINT_KEY, AMOUNT]],
    coins: [SUPPLY_REFUND],
  },
];

describe("supplyShares", () => {
  it.each([
    { name: "zero", shares: 0n },
    { name: "one share", shares: 1n },
    { name: "a typical share count", shares: SUPPLY_SHARES },
    { name: "the Uint<64> maximum", shares: UINT64_MAX },
  ])("narrows $name from the 32 little-endian bytes after the version bytes", ({ shares }) => {
    const output = supplyOutput(shares);
    expect(output).toEqual(
      Uint8Array.of(0, 0, ...Uint8Array.from(numericAbiWord(shares)).reverse()),
    );
    expect(pureCircuits.supplyShares(output)).toBe(shares);
  });

  it.each(UINT64_OVERFLOW_CASES)("refuses $name in-circuit", ({ value, error }) => {
    expect(() => pureCircuits.supplyShares(supplyOutput(value))).toThrow(error);
  });
});

describe("completeSupply settle", () => {
  it.each(SUPPLY_VERDICT_CASES)(
    "$name and consumes the request",
    async ({ outputKind, signedOutput, blockHeight, presentedOutput, mints, coins }) => {
      const { contract, ctx } = await deployInitialisedVault();
      const { context, requestId } = await openRequest(contract, ctx, Action.supply, 1n);
      const attested = (
        await contract.circuits.recordAttestation(
          context,
          respond(requestId, outputKind, signedOutput, blockHeight),
        )
      ).context;

      const next = (
        await contract.circuits.completeSupply(attested, requestId, presentedOutput, MINT_NONCE)
      ).context;

      expect(shieldedMintsSince(attested, next)).toEqual(mints);
      expect(coinsMinted(attested, next)).toEqual(coins);
      const state = ledgerOf(next);
      expect(state.bidirectionalSupplyMap.isEmpty()).toBe(true);
      expect(state.supplyArgsMap.isEmpty()).toBe(true);
      expect(state.sentRequests.isEmpty()).toBe(true);
      expect(state.attestations.isEmpty()).toBe(true);
      expect(state.vaultNonces.isEmpty()).toBe(true);
    },
  );

  it.each(SUPPLY_VERDICT_CASES)(
    "rejects a caller other than the supplier when $name",
    async ({ outputKind, signedOutput, blockHeight, presentedOutput }) => {
      const { contract, ctx } = await deployInitialisedVault();
      const { context, requestId } = await openRequest(contract, ctx, Action.supply, 1n);
      const attested = (
        await contract.circuits.recordAttestation(
          context,
          respond(requestId, outputKind, signedOutput, blockHeight),
        )
      ).context;

      await expect(
        contract.circuits.completeSupply(
          strangerContext(attested),
          requestId,
          presentedOutput,
          MINT_NONCE,
        ),
      ).rejects.toThrow(/Not the requester/);
    },
  );

  it("rejects a share count other than the one the execution was attested with", async () => {
    // Presenting more shares would mint wrapper tokens the vault account never received.
    const { contract, ctx } = await deployInitialisedVault();
    const { context, requestId } = await openRequest(contract, ctx, Action.supply, 1n);
    const attested = (
      await contract.circuits.recordAttestation(
        context,
        respond(requestId, OutputKind.executed, OUTPUT_SUPPLY, ATTESTED_HEIGHT),
      )
    ).context;
    await expect(
      contract.circuits.completeSupply(
        attested,
        requestId,
        supplyOutput(SUPPLY_SHARES + 1n),
        MINT_NONCE,
      ),
    ).rejects.toThrow(/Output does not match the attestation/);
  });

  it("rejects an attestation over the output with a trailing zero", async () => {
    // A 35-byte output ending in zero shares the 34-byte output's hash: only the
    // recorded width tells the attestation apart from the output the settle presents.
    const { contract, ctx } = await deployInitialisedVault();
    const { context, requestId } = await openRequest(contract, ctx, Action.supply, 1n);
    const attested = (
      await contract.circuits.recordAttestation(
        context,
        respond(
          requestId,
          OutputKind.executed,
          Uint8Array.of(...OUTPUT_SUPPLY, 0),
          ATTESTED_HEIGHT,
        ),
      )
    ).context;
    await expect(
      contract.circuits.completeSupply(attested, requestId, OUTPUT_SUPPLY, MINT_NONCE),
    ).rejects.toThrow(/Output does not match the attestation/);
  });

  it("rejects before initialise", async () => {
    const { contract, ctx } = await deployVault(DEPLOYER_COMMITMENT);
    await expect(
      contract.circuits.completeSupply(ctx, bytes(32, 0x5a), OUTPUT_SUPPLY_IGNORED, MINT_NONCE),
    ).rejects.toThrow(/Not initialised/);
  });

  it("settles once: a second completeSupply for the same request rejects", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const { context, requestId } = await openRequest(contract, ctx, Action.supply, 1n);
    const attested = (
      await contract.circuits.recordAttestation(
        context,
        respond(requestId, OutputKind.executed, OUTPUT_SUPPLY, ATTESTED_HEIGHT),
      )
    ).context;
    const next = (
      await contract.circuits.completeSupply(attested, requestId, OUTPUT_SUPPLY, MINT_NONCE)
    ).context;
    await expect(
      contract.circuits.completeSupply(next, requestId, OUTPUT_SUPPLY, MINT_NONCE),
    ).rejects.toThrow(/Request not sent/);
  });

  it("completeSupply rejects a withdrawal's request id, and completeWithdraw a supply's", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const withdrawn = await openRequest(contract, ctx, Action.withdraw, 1n);
    const supplied = await openRequest(contract, withdrawn.context, Action.supply, 2n);
    const withdrawAttested = (
      await contract.circuits.recordAttestation(
        supplied.context,
        respond(withdrawn.requestId, OutputKind.failed, OUTPUT_EMPTY, ATTESTED_HEIGHT),
      )
    ).context;
    const attested = (
      await contract.circuits.recordAttestation(
        withdrawAttested,
        respond(supplied.requestId, OutputKind.failed, OUTPUT_EMPTY, ATTESTED_HEIGHT),
      )
    ).context;

    await expect(
      contract.circuits.completeSupply(
        attested,
        withdrawn.requestId,
        OUTPUT_SUPPLY_IGNORED,
        MINT_NONCE,
      ),
    ).rejects.toThrow(/Wrong action/);
    await expect(
      contract.circuits.completeWithdraw(attested, supplied.requestId, OUTPUT_IGNORED, MINT_NONCE),
    ).rejects.toThrow(/Wrong action/);
  });
});

// ---- Redeem fixtures ----

// The ERC-4626 redeem(uint256,address,address) selector: the TS mirror of the literal
// `Bytes [0xba, 0x08, 0x76, 0x52]` hardcoded in erc20-vault.compact.
const STATA_REDEEM_SELECTOR = new Uint8Array([0xba, 0x08, 0x76, 0x52]);

// The redeem's output schema at its exact contract-declared width: the round trip below
// is the lockstep check for the compiled redeemOutputSchema.
const REDEEM_OUTPUT_SCHEMA = asciiPadded('[{"name":"assets","type":"uint256"}]', 36);

// The shares a redeem surrenders, distinct from AMOUNT so the round trip shows the
// request's own field reaching the calldata.
const REDEEM_SHARES = 360_679n;

// The underlying assets an executed redeem is attested with (principal plus accrued
// interest), the uint256 whole as two version bytes and 32 little-endian bytes, serialised
// through the compiled output schema the way the MPC serialises them.
const REDEEM_ASSETS = 2_780_944n;
const redeemOutput = (assets: bigint): Uint8Array =>
  serializeRespondOutput(pureCircuits.redeemOutputSchema(), { assets });
const OUTPUT_REDEEM = redeemOutput(REDEEM_ASSETS);

// completeRedeem takes a 34-byte output on every verdict and ignores it on a failure.
const OUTPUT_REDEEM_IGNORED = new Uint8Array(34);

/**
 * A redeem's `startRedeem` arguments: the input index, the `RedeemRequest` and the
 * surrendered wrapper coin. The nonce and gas are the vault's, and the contract
 * pins both token addresses, so the caller passes none of them.
 */
interface RedeemCallArgs {
  inIndex: bigint;
  redeem: { shares: bigint };
  coin: ReturnType<typeof coin>;
}

/**
 * Known-good redeem call args, the base every test varies from.
 * Shared across tests: NEVER mutate. Build a variation as an explicit spread
 * of this base with the delta inline (see {@link REDEEM_REJECTION_CASES}).
 */
const VALID_REDEEM: RedeemCallArgs = {
  inIndex: 61n,
  redeem: { shares: REDEEM_SHARES },
  coin: vaultCoin(REDEEM_SHARES + STATA_TOKEN_FEES.redeem, STATA_TOKEN_COLOUR),
};

// The gas every redeem copies at start: the vault's default fees at its redeem limit.
const DEFAULT_REDEEM_GAS = { ...DEFAULT_VAULT_GAS, gasLimit: 500_000n };

// ---- Redeem tests ----

describe("redeem round-trip", () => {
  it("start takes the next vault nonce, and send records a vault-path stataToken redeem at it", async () => {
    const { contract, ctx } = await deployInitialisedVault();

    const started = (
      await contract.circuits.startRedeem(
        ctx,
        VALID_REDEEM.inIndex,
        VALID_REDEEM.redeem,
        VALID_REDEEM.coin,
      )
    ).context;
    expect(ledgerOf(started).redeemArgsMap.lookup(VALID_REDEEM.inIndex)).toEqual({
      request: VALID_REDEEM.redeem,
      gas: DEFAULT_REDEEM_GAS,
      fee: STATA_TOKEN_FEES.redeem,
    });
    const next = (await contract.circuits.sendRedeem(started, VALID_REDEEM.inIndex)).context;
    const state = stateOf(next);

    const typedIndex = evmEventIndex(ledger(state).bidirectionalRedeemMap);
    const rawLedger = readSignetRequestsLedgerFromState(state, VAULT_REDEEM_REQUESTS_PATH);
    expect(typedIndex.size).toBe(1);
    expect(rawLedger.requestsIndex).toEqual(typedIndex);
    const [idHex, record] = first(typedIndex.entries(), "indexed redeem request");

    // The notification names THIS vault and the bidirectionalRedeemMap.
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
      requestsPath: [...VAULT_REDEEM_REQUESTS_PATH],
    });

    // The vault's own account signs a call to the pinned wrapper at the nonce the start
    // took, under the vault's redeem gas copied at start.
    expect(record.sender).toEqual({ bytes: VAULT_ADDRESS_BYTES });
    expect(record.path).toEqual(VAULT_PATH);
    const { calldata, ...envelope } = record.txParams;
    expect(envelope).toEqual({
      to: STATA_TOKEN,
      chainId: CHAIN_ID,
      nonce: 0n,
      ...DEFAULT_REDEEM_GAS,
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
    expect(record.outputDeserializationSchema).toEqual(REDEEM_OUTPUT_SCHEMA);
    expect(record.respondSerializationSchema).toEqual(RESERVED_RESPOND_SCHEMA);

    // Contract-built calldata: redeem(shares, receiver = owner = the vault's own account).
    expect(calldata.is_some).toBe(true);
    expect(calldata.value.selector).toEqual(STATA_REDEEM_SELECTOR);
    expect(calldata.value.noWords).toBe(3n);
    expect(calldata.value.words).toHaveLength(3);
    expect(calldata.value.words[0]).toEqual(numericAbiWord(REDEEM_SHARES));
    expect(calldata.value.words[1]).toEqual(evmAddressAbiWord(VAULT_EVM));
    expect(calldata.value.words[2]).toEqual(evmAddressAbiWord(VAULT_EVM));

    expect(idHex).toBe(requestIdHex(calculateRequestId(record)));

    const requestId = requestIdBytes(idHex);
    const vault = ledger(state);
    expect(vault.sentRequests.lookup(requestId)).toEqual({
      action: Action.redeem,
      commitment: pureCircuits.indexOwnershipCommitment(VALID_REDEEM.inIndex, SECRET_KEY),
      inIndex: { is_some: true, value: VALID_REDEEM.inIndex },
    });
    expect(vault.lastSeen.lookup(requestId)).toBe(EVM_START_HEIGHT);
    expect(vault.vaultNonces.lookup(VALID_REDEEM.inIndex)).toBe(0n);
    expect(vault.vaultNonces.read()).toBe(1n);
    expect(vault.startedRequests.isEmpty()).toBe(true);
  });

  it("start burns the surrendered wrapper coin, principal plus fee, and mints the fee to the recipient", async () => {
    const { contract, ctx } = await deployInitialisedVault();

    const started = (
      await contract.circuits.startRedeem(
        ctx,
        VALID_REDEEM.inIndex,
        VALID_REDEEM.redeem,
        VALID_REDEEM.coin,
      )
    ).context;
    const zswap = zswapState(started);

    expect(zswap.inputs).toHaveLength(1);
    const consumed = first(zswap.inputs, "consumed coin");
    expect(consumed.color).toEqual(STATA_TOKEN_COLOUR);
    expect(consumed.value).toBe(REDEEM_SHARES + STATA_TOKEN_FEES.redeem);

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
    expect(burnOutput.coinInfo.color).toEqual(STATA_TOKEN_COLOUR);
    expect(burnOutput.coinInfo.value).toBe(REDEEM_SHARES + STATA_TOKEN_FEES.redeem);
    expect(burnOutput.recipient.left.bytes).toEqual(BURN_ADDRESS_BYTES);

    // The fee: the same colour, minted to the fee recipient under the public nonce
    // the surrendered coin's nonce derives.
    const feeOutput = feeOutputOf(zswap);
    expect(feeOutput.coinInfo).toEqual({
      nonce: pureCircuits.feeMintNonce(VALID_REDEEM.coin.nonce),
      color: STATA_TOKEN_COLOUR,
      value: STATA_TOKEN_FEES.redeem,
    });
  });

  it("a redeem started behind a supply takes the next vault nonce, and its send signs at it", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const startedSupply = (
      await contract.circuits.startSupply(
        ctx,
        VALID_SUPPLY.inIndex,
        VALID_SUPPLY.supply,
        VALID_SUPPLY.coin,
      )
    ).context;
    const startedBoth = (
      await contract.circuits.startRedeem(
        startedSupply,
        VALID_REDEEM.inIndex,
        VALID_REDEEM.redeem,
        VALID_REDEEM.coin,
      )
    ).context;
    expect(ledgerOf(startedBoth).vaultNonces.lookup(VALID_SUPPLY.inIndex)).toBe(0n);
    expect(ledgerOf(startedBoth).vaultNonces.lookup(VALID_REDEEM.inIndex)).toBe(1n);

    const sent = (await contract.circuits.sendRedeem(startedBoth, VALID_REDEEM.inIndex)).context;

    const record = first(
      evmEventIndex(ledgerOf(sent).bidirectionalRedeemMap).values(),
      "redeem request",
    );
    expect(record.txParams.nonce).toBe(1n);
  });
});

/** One row of the redeem rejection table: full inputs to expected error. */
interface RedeemRejectionCase {
  /** Test name, completing the sentence "rejects <name>". */
  name: string;
  /** Complete call args passed to startRedeem. */
  args: RedeemCallArgs;
  /** Error startRedeem must throw. */
  throws: RegExp;
}

const REDEEM_REJECTION_CASES: RedeemRejectionCase[] = [
  {
    name: "zero shares",
    args: {
      ...VALID_REDEEM,
      redeem: { shares: 0n },
      coin: vaultCoin(0n, STATA_TOKEN_COLOUR),
    },
    throws: /shares must be positive/,
  },
  {
    name: "shares above Uint<64> max (unrefundable)",
    args: {
      ...VALID_REDEEM,
      redeem: { shares: UINT64_MAX + 1n },
      coin: vaultCoin(UINT64_MAX + 1n, STATA_TOKEN_COLOUR),
    },
    throws: /shares exceeds Uint<64> max/,
  },
  {
    name: "a coin of the underlying's colour, not the wrapper's",
    args: { ...VALID_REDEEM, coin: vaultCoin(REDEEM_SHARES, STATA_UNDERLYING_COLOUR) },
    throws: /Coin is not the vault token for the wrapper/,
  },
  {
    name: "a coin whose value differs from the shares",
    args: { ...VALID_REDEEM, coin: vaultCoin(REDEEM_SHARES + 1n, STATA_TOKEN_COLOUR) },
    throws: /Coin value must equal shares/,
  },
];

describe("redeem validation", () => {
  it.each(REDEEM_REJECTION_CASES)("rejects $name", async ({ args, throws }) => {
    const { contract, ctx } = await deployInitialisedVault();
    await expect(
      contract.circuits.startRedeem(ctx, args.inIndex, args.redeem, args.coin),
    ).rejects.toThrow(throws);
  });

  it("rejects before initialise", async () => {
    const { contract, ctx } = await deployVault(DEPLOYER_COMMITMENT);
    await expect(
      contract.circuits.startRedeem(
        ctx,
        VALID_REDEEM.inIndex,
        VALID_REDEEM.redeem,
        VALID_REDEEM.coin,
      ),
    ).rejects.toThrow(/Not initialised/);
  });

  it("rejects an index a started redeem holds", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const started = (
      await contract.circuits.startRedeem(
        ctx,
        VALID_REDEEM.inIndex,
        VALID_REDEEM.redeem,
        VALID_REDEEM.coin,
      )
    ).context;
    await expect(
      contract.circuits.startRedeem(started, VALID_REDEEM.inIndex, VALID_REDEEM.redeem, {
        ...VALID_REDEEM.coin,
        nonce: bytes(32, 0x0d),
      }),
    ).rejects.toThrow(/Index already in use/);
  });

  it("rejects an index another action's started request holds", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const started = (await startRequest(contract, ctx, Action.supply, VALID_REDEEM.inIndex))
      .context;
    await expect(
      contract.circuits.startRedeem(
        started,
        VALID_REDEEM.inIndex,
        VALID_REDEEM.redeem,
        VALID_REDEEM.coin,
      ),
    ).rejects.toThrow(/Index already in use/);
  });

  it("rejects an index a sent redeem still holds", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const { context } = await openRequest(contract, ctx, Action.redeem, VALID_REDEEM.inIndex);
    await expect(
      contract.circuits.startRedeem(
        context,
        VALID_REDEEM.inIndex,
        VALID_REDEEM.redeem,
        VALID_REDEEM.coin,
      ),
    ).rejects.toThrow(/Index already in use/);
  });
});

describe("sendRedeem", () => {
  it("signs with the started nonce", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const startedFirst = (await startRequest(contract, ctx, Action.withdraw, 1n)).context;
    const startedBoth = (await startRequest(contract, startedFirst, Action.redeem, 2n)).context;
    expect(ledgerOf(startedBoth).vaultNonces.lookup(2n)).toBe(1n);

    const sent = (await contract.circuits.sendRedeem(startedBoth, 2n)).context;

    const record = first(
      evmEventIndex(ledgerOf(sent).bidirectionalRedeemMap).values(),
      "redeem request",
    );
    expect(record.txParams.nonce).toBe(1n);
  });

  it("is permissionless: a stranger sends the redeemer's request as started", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const started = (await startRequest(contract, ctx, Action.redeem, 1n)).context;

    const sent = (await contract.circuits.sendRedeem(strangerContext(started), 1n)).context;

    const index = evmEventIndex(ledgerOf(sent).bidirectionalRedeemMap);
    expect(index.size).toBe(1);
    const record = first(index.values(), "redeem request");
    expect(record.path).toEqual(VAULT_PATH);
    expect(record.txParams.nonce).toBe(0n);
  });

  it("rejects an index nothing was started under", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const started = (await startRequest(contract, ctx, Action.redeem, 1n)).context;
    await expect(contract.circuits.sendRedeem(started, 999n)).rejects.toThrow(
      /Request not started/,
    );
  });

  it("rejects before initialise", async () => {
    const { contract, ctx } = await deployVault(DEPLOYER_COMMITMENT);
    await expect(contract.circuits.sendRedeem(ctx, 1n)).rejects.toThrow(/Not initialised/);
  });

  it("rejects a second send of the same request", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const { context } = await openRequest(contract, ctx, Action.redeem, 1n);
    await expect(contract.circuits.sendRedeem(context, 1n)).rejects.toThrow(/Request not started/);
  });

  it("rejects a started supply's index, and sendSupply rejects a started redeem's", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const supplyStarted = (await startRequest(contract, ctx, Action.supply, 1n)).context;
    const bothStarted = (await startRequest(contract, supplyStarted, Action.redeem, 2n)).context;

    await expect(contract.circuits.sendRedeem(bothStarted, 1n)).rejects.toThrow(/Wrong action/);
    await expect(contract.circuits.sendSupply(bothStarted, 2n)).rejects.toThrow(/Wrong action/);
  });
});

// The coin every refunding redeem complete mints: the surrendered shares, to the caller.
const REDEEM_REFUND = {
  coinInfo: { nonce: MINT_NONCE, color: STATA_TOKEN_COLOUR, value: AMOUNT },
  recipient: TO_CALLER,
};

/** Arrange a recorded attestation of the given verdict for the sent redeem. */
interface RedeemVerdictCase {
  /** Test name, completing the sentence "<name> and consumes the request". */
  name: string;
  /** The verdict the MPC attests. */
  outputKind: OutputKind;
  /** The output the MPC signs (empty under a failure kind). */
  signedOutput: Uint8Array;
  /** The EVM height the MPC attests at: a stale attestation is at or below the stamp. */
  blockHeight: bigint;
  /** The output completeRedeem is passed. */
  presentedOutput: Uint8Array;
  /** The mints completeRedeem must request of the ledger: mint key to amount. */
  mints: [string, bigint][];
  /** The coins those mints create, each with its nonce, colour, value and recipient. */
  coins: EncodedZswapLocalState["outputs"];
}

const REDEEM_VERDICT_CASES: RedeemVerdictCase[] = [
  {
    name: "an executed redeem mints the attested assets as the underlying's vault token",
    outputKind: OutputKind.executed,
    signedOutput: OUTPUT_REDEEM,
    blockHeight: ATTESTED_HEIGHT,
    presentedOutput: OUTPUT_REDEEM,
    mints: [[STATA_UNDERLYING_MINT_KEY, REDEEM_ASSETS]],
    coins: [
      {
        coinInfo: { nonce: MINT_NONCE, color: STATA_UNDERLYING_COLOUR, value: REDEEM_ASSETS },
        recipient: TO_CALLER,
      },
    ],
  },
  {
    name: "a reverted redeem (failed) re-mints the surrendered shares",
    outputKind: OutputKind.failed,
    signedOutput: OUTPUT_EMPTY,
    blockHeight: ATTESTED_HEIGHT,
    presentedOutput: OUTPUT_REDEEM_IGNORED,
    mints: [[STATA_TOKEN_MINT_KEY, AMOUNT]],
    coins: [REDEEM_REFUND],
  },
  {
    name: "a redeem whose nonce another transaction took (unviable) re-mints the surrendered shares",
    outputKind: OutputKind.unviable,
    signedOutput: OUTPUT_EMPTY,
    blockHeight: ATTESTED_HEIGHT,
    presentedOutput: OUTPUT_REDEEM_IGNORED,
    mints: [[STATA_TOKEN_MINT_KEY, AMOUNT]],
    coins: [REDEEM_REFUND],
  },
  {
    name: "a stale executed attestation, settled as unviable, re-mints the surrendered shares",
    outputKind: OutputKind.executed,
    signedOutput: OUTPUT_REDEEM,
    blockHeight: EVM_START_HEIGHT,
    presentedOutput: OUTPUT_REDEEM_IGNORED,
    mints: [[STATA_TOKEN_MINT_KEY, AMOUNT]],
    coins: [REDEEM_REFUND],
  },
];

describe("redeemAssets", () => {
  it.each([
    { name: "zero", assets: 0n },
    { name: "one base unit", assets: 1n },
    { name: "a typical asset amount", assets: REDEEM_ASSETS },
    { name: "the Uint<64> maximum", assets: UINT64_MAX },
  ])("narrows $name from the 32 little-endian bytes after the version bytes", ({ assets }) => {
    const output = redeemOutput(assets);
    expect(output).toEqual(
      Uint8Array.of(0, 0, ...Uint8Array.from(numericAbiWord(assets)).reverse()),
    );
    expect(pureCircuits.redeemAssets(output)).toBe(assets);
  });

  it.each(UINT64_OVERFLOW_CASES)("refuses $name in-circuit", ({ value, error }) => {
    expect(() => pureCircuits.redeemAssets(redeemOutput(value))).toThrow(error);
  });
});

describe("completeRedeem settle", () => {
  it.each(REDEEM_VERDICT_CASES)(
    "$name and consumes the request",
    async ({ outputKind, signedOutput, blockHeight, presentedOutput, mints, coins }) => {
      const { contract, ctx } = await deployInitialisedVault();
      const { context, requestId } = await openRequest(contract, ctx, Action.redeem, 1n);
      const attested = (
        await contract.circuits.recordAttestation(
          context,
          respond(requestId, outputKind, signedOutput, blockHeight),
        )
      ).context;

      const next = (
        await contract.circuits.completeRedeem(attested, requestId, presentedOutput, MINT_NONCE)
      ).context;

      expect(shieldedMintsSince(attested, next)).toEqual(mints);
      expect(coinsMinted(attested, next)).toEqual(coins);
      const state = ledgerOf(next);
      expect(state.bidirectionalRedeemMap.isEmpty()).toBe(true);
      expect(state.redeemArgsMap.isEmpty()).toBe(true);
      expect(state.sentRequests.isEmpty()).toBe(true);
      expect(state.attestations.isEmpty()).toBe(true);
      expect(state.vaultNonces.isEmpty()).toBe(true);
    },
  );

  it.each(REDEEM_VERDICT_CASES)(
    "rejects a caller other than the redeemer when $name",
    async ({ outputKind, signedOutput, blockHeight, presentedOutput }) => {
      const { contract, ctx } = await deployInitialisedVault();
      const { context, requestId } = await openRequest(contract, ctx, Action.redeem, 1n);
      const attested = (
        await contract.circuits.recordAttestation(
          context,
          respond(requestId, outputKind, signedOutput, blockHeight),
        )
      ).context;

      await expect(
        contract.circuits.completeRedeem(
          strangerContext(attested),
          requestId,
          presentedOutput,
          MINT_NONCE,
        ),
      ).rejects.toThrow(/Not the requester/);
    },
  );

  it("rejects an asset amount other than the one the execution was attested with", async () => {
    // Presenting more assets would mint underlying the vault account never received.
    const { contract, ctx } = await deployInitialisedVault();
    const { context, requestId } = await openRequest(contract, ctx, Action.redeem, 1n);
    const attested = (
      await contract.circuits.recordAttestation(
        context,
        respond(requestId, OutputKind.executed, OUTPUT_REDEEM, ATTESTED_HEIGHT),
      )
    ).context;
    await expect(
      contract.circuits.completeRedeem(
        attested,
        requestId,
        redeemOutput(REDEEM_ASSETS + 1n),
        MINT_NONCE,
      ),
    ).rejects.toThrow(/Output does not match the attestation/);
  });

  it("rejects an attestation over the output with a trailing zero", async () => {
    // A 35-byte output ending in zero shares the 34-byte output's hash: only the
    // recorded width tells the attestation apart from the output the settle presents.
    const { contract, ctx } = await deployInitialisedVault();
    const { context, requestId } = await openRequest(contract, ctx, Action.redeem, 1n);
    const attested = (
      await contract.circuits.recordAttestation(
        context,
        respond(
          requestId,
          OutputKind.executed,
          Uint8Array.of(...OUTPUT_REDEEM, 0),
          ATTESTED_HEIGHT,
        ),
      )
    ).context;
    await expect(
      contract.circuits.completeRedeem(attested, requestId, OUTPUT_REDEEM, MINT_NONCE),
    ).rejects.toThrow(/Output does not match the attestation/);
  });

  it("rejects before initialise", async () => {
    const { contract, ctx } = await deployVault(DEPLOYER_COMMITMENT);
    await expect(
      contract.circuits.completeRedeem(ctx, bytes(32, 0x5a), OUTPUT_REDEEM_IGNORED, MINT_NONCE),
    ).rejects.toThrow(/Not initialised/);
  });

  it("settles once: a second completeRedeem for the same request rejects", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const { context, requestId } = await openRequest(contract, ctx, Action.redeem, 1n);
    const attested = (
      await contract.circuits.recordAttestation(
        context,
        respond(requestId, OutputKind.executed, OUTPUT_REDEEM, ATTESTED_HEIGHT),
      )
    ).context;
    const next = (
      await contract.circuits.completeRedeem(attested, requestId, OUTPUT_REDEEM, MINT_NONCE)
    ).context;
    await expect(
      contract.circuits.completeRedeem(next, requestId, OUTPUT_REDEEM, MINT_NONCE),
    ).rejects.toThrow(/Request not sent/);
  });

  it("completeRedeem rejects a supply's request id, and completeSupply a redeem's", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const supplied = await openRequest(contract, ctx, Action.supply, 1n);
    const redeemed = await openRequest(contract, supplied.context, Action.redeem, 2n);
    const supplyAttested = (
      await contract.circuits.recordAttestation(
        redeemed.context,
        respond(supplied.requestId, OutputKind.executed, OUTPUT_SUPPLY, ATTESTED_HEIGHT),
      )
    ).context;
    const attested = (
      await contract.circuits.recordAttestation(
        supplyAttested,
        respond(redeemed.requestId, OutputKind.executed, OUTPUT_REDEEM, ATTESTED_HEIGHT),
      )
    ).context;

    await expect(
      contract.circuits.completeRedeem(attested, supplied.requestId, OUTPUT_SUPPLY, MINT_NONCE),
    ).rejects.toThrow(/Wrong action/);
    await expect(
      contract.circuits.completeSupply(attested, redeemed.requestId, OUTPUT_REDEEM, MINT_NONCE),
    ).rejects.toThrow(/Wrong action/);
  });
});

/** One vault-signed action: how a test sends one, and the map its event lands in. */
interface ReplaceableRequestCase {
  /** The action whose sent request the row replaces. */
  action: Action;
  /** Send one request of the action on `ctx`, returning its request id. */
  open: (
    contract: Contract<VaultPrivateState>,
    ctx: VaultContext,
  ) => Promise<{ context: VaultContext; requestId: Uint8Array }>;
  /** The event map the sent request's nonce is read from. */
  map: (state: VaultLedgerState) => Parameters<typeof toSignBidirectionalEventIndex>[0];
}

const REPLACEABLE_REQUEST_CASES: ReplaceableRequestCase[] = [
  {
    action: Action.withdraw,
    open: (contract, ctx) => openRequest(contract, ctx, Action.withdraw, 1n),
    map: (state) => state.bidirectionalWithdrawMap,
  },
  {
    action: Action.approve,
    open: (contract, ctx) => openRequest(contract, ctx, Action.approve, 1n),
    map: (state) => state.bidirectionalApproveMap,
  },
  {
    action: Action.swap,
    open: (contract, ctx) => openRequest(contract, ctx, Action.swap, 1n),
    map: (state) => state.bidirectionalSwapMap,
  },
  {
    action: Action.supply,
    open: (contract, ctx) => openRequest(contract, ctx, Action.supply, 1n),
    map: (state) => state.bidirectionalSupplyMap,
  },
  {
    action: Action.redeem,
    open: (contract, ctx) => openRequest(contract, ctx, Action.redeem, 1n),
    map: (state) => state.bidirectionalRedeemMap,
  },
];

describe("replace nonce: the requests it can replace", () => {
  it.each(REPLACEABLE_REQUEST_CASES.map((row) => ({ ...row, name: Action[row.action] })))(
    "replaces the nonce a sent $name request holds, read from its own event",
    async ({ action, open, map }) => {
      const { contract, ctx } = await deployInitialisedVault();
      const { context, requestId } = await open(contract, ctx);
      const sentNonce = first(evmEventIndex(map(ledgerOf(context))).values(), "sent request")
        .txParams.nonce;

      const replaced = await contract.circuits.startReplaceNonce(context, requestId, action);

      const replacement = ledgerOf(replaced.context).bidirectionalReplaceNonceMap.lookup(
        replaced.result,
      );
      expect(replacement.txParams.nonce).toBe(sentNonce);
    },
  );

  it("a replacement of an open replacement names the same transaction and is refused", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const withdrawn = await openRequest(contract, ctx, Action.withdraw, 1n);
    const replaced = await startReplaceNonce(
      contract,
      withdrawn.context,
      withdrawn.requestId,
      Action.withdraw,
    );

    await expect(
      contract.circuits.startReplaceNonce(
        replaced.context,
        replaced.requestId,
        Action.replaceNonce,
      ),
    ).rejects.toThrow(/Request already sent/);
  });
});

describe("attested block heights", () => {
  it("initialise seals the start height as the last seen height", async () => {
    const { ctx } = await deployInitialisedVault();
    expect(ledgerOf(ctx).lastSeen.read()).toBe(EVM_START_HEIGHT);
  });

  it("recording an attestation raises the last seen height to its block", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const { context, requestId } = await openRequest(contract, ctx, Action.deposit, 1n);
    const attested = (
      await contract.circuits.recordAttestation(
        context,
        respond(requestId, OutputKind.executed, OUTPUT_SUCCESS, 150n),
      )
    ).context;
    expect(ledgerOf(attested).lastSeen.read()).toBe(150n);
  });

  it("a re-issued deposit cannot reuse the attestation of its first execution", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const { context, requestId } = await openRequest(contract, ctx, Action.deposit, 1n);
    const attestation = respond(requestId, OutputKind.executed, OUTPUT_SUCCESS, 150n);
    const attested = (await contract.circuits.recordAttestation(context, attestation)).context;
    const settled = (
      await contract.circuits.completeDeposit(
        attested,
        requestId,
        OUTPUT_SUCCESS,
        MINT_NONCE,
        CALLER_RECIPIENT,
      )
    ).context;

    const reissued = await openRequest(contract, settled, Action.deposit, 1n);
    expect(reissued.requestId).toEqual(requestId);
    expect(ledgerOf(reissued.context).lastSeen.lookup(requestId)).toBe(150n);
    const replayed = (await contract.circuits.recordAttestation(reissued.context, attestation))
      .context;

    expect(ledgerOf(replayed).attestations.lookup(requestId).outputKind).toBe(OutputKind.unviable);
    const closed = (
      await contract.circuits.completeDeposit(
        replayed,
        requestId,
        OUTPUT_IGNORED,
        MINT_NONCE,
        CALLER_RECIPIENT,
      )
    ).context;
    expect(shieldedMintsSince(replayed, closed)).toEqual([]);
  });
});

// A request index or id no request holds: the circuits below refuse before reading it.
const UNKNOWN_KEY = bytes(32, 0x5a);

describe("before initialise", () => {
  it.each([
    {
      name: "addAllowedToken",
      call: (contract: Contract<VaultPrivateState>, ctx: VaultContext) =>
        contract.circuits.addAllowedToken(ctx, ERC20, TOKEN_FEES),
    },
    {
      name: "setTokenFees",
      call: (contract: Contract<VaultPrivateState>, ctx: VaultContext) =>
        contract.circuits.setTokenFees(ctx, ERC20, TOKEN_FEES),
    },
    {
      name: "setFeeRecipient",
      call: (contract: Contract<VaultPrivateState>, ctx: VaultContext) =>
        contract.circuits.setFeeRecipient(ctx, { bytes: FEE_RECIPIENT_CPK }, FEE_RECIPIENT_EPK),
    },
    {
      name: "recordAttestation over an empty output",
      call: (contract: Contract<VaultPrivateState>, ctx: VaultContext) =>
        contract.circuits.recordAttestation(
          ctx,
          respond(UNKNOWN_KEY, OutputKind.failed, OUTPUT_EMPTY, ATTESTED_HEIGHT),
        ),
    },
    {
      name: "recordAttestation over a 3-byte output",
      call: (contract: Contract<VaultPrivateState>, ctx: VaultContext) =>
        contract.circuits.recordAttestation(
          ctx,
          respond(UNKNOWN_KEY, OutputKind.executed, OUTPUT_SUCCESS, ATTESTED_HEIGHT),
        ),
    },
    {
      name: "completeDeposit",
      call: (contract: Contract<VaultPrivateState>, ctx: VaultContext) =>
        contract.circuits.completeDeposit(
          ctx,
          UNKNOWN_KEY,
          OUTPUT_IGNORED,
          MINT_NONCE,
          CALLER_RECIPIENT,
        ),
    },
    {
      name: "sendWithdraw",
      call: (contract: Contract<VaultPrivateState>, ctx: VaultContext) =>
        contract.circuits.sendWithdraw(ctx, 1n),
    },
    {
      name: "completeWithdraw",
      call: (contract: Contract<VaultPrivateState>, ctx: VaultContext) =>
        contract.circuits.completeWithdraw(ctx, UNKNOWN_KEY, OUTPUT_IGNORED, MINT_NONCE),
    },
    {
      name: "sendApprove",
      call: (contract: Contract<VaultPrivateState>, ctx: VaultContext) =>
        contract.circuits.sendApprove(ctx, 1n),
    },
    {
      name: "completeApprove",
      call: (contract: Contract<VaultPrivateState>, ctx: VaultContext) =>
        contract.circuits.completeApprove(ctx, UNKNOWN_KEY, OUTPUT_IGNORED),
    },
  ])("$name refuses an uninitialised vault", async ({ call }) => {
    const { contract, ctx } = await deployVault(DEPLOYER_COMMITMENT);
    await expect(call(contract, ctx)).rejects.toThrow(/Not initialised/);
  });
});

const DEFAULT_MAX_FEE_PER_GAS = 150_000_000_000n;
const DEFAULT_MAX_PRIORITY_FEE_PER_GAS = 1_000_000_000n;
const DEFAULT_WITHDRAW_GAS_LIMIT = 200_000n;
const DEFAULT_APPROVE_GAS_LIMIT = 200_000n;
const DEFAULT_SWAP_GAS_LIMIT = 700_000n;
const DEFAULT_SUPPLY_GAS_LIMIT = 500_000n;
const DEFAULT_REDEEM_GAS_LIMIT = 500_000n;

const NEW_MAX_FEE_PER_GAS = 750_000_000_000n;
const NEW_MAX_PRIORITY_FEE_PER_GAS = 3_000_000_000n;
const NEW_WITHDRAW_GAS_LIMIT = 111_000n;
const NEW_APPROVE_GAS_LIMIT = 122_000n;
const NEW_SWAP_GAS_LIMIT = 733_000n;
const NEW_SUPPLY_GAS_LIMIT = 544_000n;
const NEW_REDEEM_GAS_LIMIT = 555_000n;

interface GasParamArgs {
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  withdrawGasLimit: bigint;
  approveGasLimit: bigint;
  swapGasLimit: bigint;
  supplyGasLimit: bigint;
  redeemGasLimit: bigint;
}

const NEW_GAS_PARAMS: GasParamArgs = {
  maxFeePerGas: NEW_MAX_FEE_PER_GAS,
  maxPriorityFeePerGas: NEW_MAX_PRIORITY_FEE_PER_GAS,
  withdrawGasLimit: NEW_WITHDRAW_GAS_LIMIT,
  approveGasLimit: NEW_APPROVE_GAS_LIMIT,
  swapGasLimit: NEW_SWAP_GAS_LIMIT,
  supplyGasLimit: NEW_SUPPLY_GAS_LIMIT,
  redeemGasLimit: NEW_REDEEM_GAS_LIMIT,
};

const setGasParams = (
  contract: Contract<VaultPrivateState>,
  ctx: Parameters<Contract<VaultPrivateState>["circuits"]["setGasParams"]>[0],
  args: GasParamArgs,
) =>
  contract.circuits.setGasParams(
    ctx,
    args.maxFeePerGas,
    args.maxPriorityFeePerGas,
    args.withdrawGasLimit,
    args.approveGasLimit,
    args.swapGasLimit,
    args.supplyGasLimit,
    args.redeemGasLimit,
  );

const envelopeOf = (
  map: Parameters<typeof toSignBidirectionalEventIndex>[0],
): { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint; gasLimit: bigint } => {
  const index = evmEventIndex(map);
  expect(index.size).toBe(1);
  const { txParams } = first(index.values(), "recorded request");
  return {
    maxFeePerGas: txParams.maxFeePerGas,
    maxPriorityFeePerGas: txParams.maxPriorityFeePerGas,
    gasLimit: txParams.gasLimit,
  };
};

// ---- Fee fixtures ----

// New fees for the stata underlying, distinct from TOKEN_FEES so a repricing shows.
const REPRICED_FEES = { withdraw: 101n, swap: 103n, supply: 107n, redeem: 109n };
// A second fee recipient, distinct from FEE_RECIPIENT_CPK / FEE_RECIPIENT_EPK.
const OTHER_RECIPIENT_CPK = bytes(32, 0xfd);
const OTHER_RECIPIENT_EPK = bytes(32, 0xdf);

/** Deploy, initialise and allow ERC20 and ERC20_OUT, then zero every fee of ERC20. */
const deployWithFreeErc20 = async () => {
  const { contract, ctx } = await deployInitialisedVault();
  const next = (await contract.circuits.setTokenFees(ctx, ERC20, NO_FEES)).context;
  return { contract, ctx: next };
};

describe("setTokenFees", () => {
  it("the deployer reprices an allowed token, and a later start reads the new fee", async () => {
    const { contract, ctx } = await deployInitialisedVault();

    const repriced = (await contract.circuits.setTokenFees(ctx, ERC20, REPRICED_FEES)).context;
    expect(ledgerOf(repriced).allowedTokens.lookup(ERC20)).toEqual({ fees: REPRICED_FEES });

    await expect(
      contract.circuits.startWithdraw(
        repriced,
        VALID_WITHDRAW.inIndex,
        VALID_WITHDRAW.withdraw,
        VALID_WITHDRAW.coin,
      ),
    ).rejects.toThrow(/Coin value must equal the withdraw amount plus fee/);
    const started = (
      await contract.circuits.startWithdraw(
        repriced,
        VALID_WITHDRAW.inIndex,
        VALID_WITHDRAW.withdraw,
        vaultCoin(AMOUNT + REPRICED_FEES.withdraw),
      )
    ).context;
    expect(ledgerOf(started).withdrawArgsMap.lookup(VALID_WITHDRAW.inIndex).fee).toBe(
      REPRICED_FEES.withdraw,
    );
    expect(feeOutputOf(zswapState(started)).coinInfo.value).toBe(REPRICED_FEES.withdraw);
  });

  it("a started request keeps the fee it was started with", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const started = (
      await contract.circuits.startWithdraw(
        ctx,
        VALID_WITHDRAW.inIndex,
        VALID_WITHDRAW.withdraw,
        VALID_WITHDRAW.coin,
      )
    ).context;
    const repriced = (await contract.circuits.setTokenFees(started, ERC20, REPRICED_FEES)).context;
    expect(ledgerOf(repriced).withdrawArgsMap.lookup(VALID_WITHDRAW.inIndex).fee).toBe(
      TOKEN_FEES.withdraw,
    );
  });

  it("refuses a token the vault does not allow", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    await expect(
      contract.circuits.setTokenFees(ctx, UNLISTED_ERC20, REPRICED_FEES),
    ).rejects.toThrow(/ERC20 not allowed/);
  });

  it("is deployer-gated", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    await expect(
      contract.circuits.setTokenFees(strangerContext(ctx), ERC20, REPRICED_FEES),
    ).rejects.toThrow(/Not the deployer/);
  });
});

describe("setFeeRecipient", () => {
  it("the deployer moves the fee recipient, and a later start mints the fee there", async () => {
    const { contract, ctx } = await deployInitialisedVault();

    const moved = (
      await contract.circuits.setFeeRecipient(
        ctx,
        { bytes: OTHER_RECIPIENT_CPK },
        OTHER_RECIPIENT_EPK,
      )
    ).context;
    const state = ledgerOf(moved);
    expect(state.feeRecipientCoinPublicKey).toEqual({ bytes: OTHER_RECIPIENT_CPK });
    expect(state.feeRecipientEncryptionPublicKey).toEqual(OTHER_RECIPIENT_EPK);

    const started = (
      await contract.circuits.startWithdraw(
        moved,
        VALID_WITHDRAW.inIndex,
        VALID_WITHDRAW.withdraw,
        VALID_WITHDRAW.coin,
      )
    ).context;
    const recipients = zswapState(started)
      .outputs.filter((output) => output.recipient.is_left)
      .map((output) => bytesToHex(output.recipient.left.bytes));
    expect(recipients).toContain(bytesToHex(OTHER_RECIPIENT_CPK));
    expect(recipients).not.toContain(bytesToHex(FEE_RECIPIENT_CPK));
  });

  it("is deployer-gated", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    await expect(
      contract.circuits.setFeeRecipient(
        strangerContext(ctx),
        { bytes: OTHER_RECIPIENT_CPK },
        OTHER_RECIPIENT_EPK,
      ),
    ).rejects.toThrow(/Not the deployer/);
  });
});

describe("fee arithmetic at start", () => {
  /** One row: the surrendered coin's value against the principal and fee it must equal. */
  interface CoinValueCase {
    /** Test name, completing the sentence "rejects a coin worth <name>". */
    name: string;
    /** The coin's value. */
    value: bigint;
  }

  const WRONG_WITHDRAW_COIN_VALUES: CoinValueCase[] = [
    { name: "the principal alone", value: AMOUNT },
    { name: "the fee alone", value: TOKEN_FEES.withdraw },
    { name: "one base unit short of principal plus fee", value: AMOUNT + TOKEN_FEES.withdraw - 1n },
    { name: "one base unit over principal plus fee", value: AMOUNT + TOKEN_FEES.withdraw + 1n },
  ];

  it.each(WRONG_WITHDRAW_COIN_VALUES)("rejects a coin worth $name", async ({ value }) => {
    const { contract, ctx } = await deployInitialisedVault();
    await expect(
      contract.circuits.startWithdraw(
        ctx,
        VALID_WITHDRAW.inIndex,
        VALID_WITHDRAW.withdraw,
        vaultCoin(value),
      ),
    ).rejects.toThrow(/Coin value must equal the withdraw amount plus fee/);
  });

  it("a zero fee takes the principal alone and mints nothing", async () => {
    const { contract, ctx } = await deployWithFreeErc20();
    const started = (
      await contract.circuits.startWithdraw(
        ctx,
        VALID_WITHDRAW.inIndex,
        VALID_WITHDRAW.withdraw,
        vaultCoin(AMOUNT),
      )
    ).context;
    const zswap = zswapState(started);
    expect(zswap.outputs).toHaveLength(2);
    expect(burnOutputOf(zswap).coinInfo.value).toBe(AMOUNT);
    expect(() => feeOutputOf(zswap)).toThrow(/expected at least one fee output/);
    expect(shieldedMintsSince(ctx, started)).toEqual([]);
    expect(ledgerOf(started).withdrawArgsMap.lookup(VALID_WITHDRAW.inIndex).fee).toBe(0n);
  });

  it("a fee of one base unit is taken from the coin and minted to the recipient", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const priced = (await contract.circuits.setTokenFees(ctx, ERC20, UNIT_FEES)).context;
    const started = (
      await contract.circuits.startWithdraw(
        priced,
        VALID_WITHDRAW.inIndex,
        VALID_WITHDRAW.withdraw,
        vaultCoin(AMOUNT + 1n),
      )
    ).context;
    const zswap = zswapState(started);
    expect(zswap.outputs).toHaveLength(3);
    expect(burnOutputOf(zswap).coinInfo.value).toBe(AMOUNT + 1n);
    expect(feeOutputOf(zswap).coinInfo.value).toBe(1n);
    expect(shieldedMintsSince(priced, started)).toEqual([[VAULT_TOKEN_MINT_KEY, 1n]]);
    expect(ledgerOf(started).withdrawArgsMap.lookup(VALID_WITHDRAW.inIndex).fee).toBe(1n);
  });

  it("a zero fee still refuses a coin carrying one", async () => {
    const { contract, ctx } = await deployWithFreeErc20();
    await expect(
      contract.circuits.startWithdraw(
        ctx,
        VALID_WITHDRAW.inIndex,
        VALID_WITHDRAW.withdraw,
        VALID_WITHDRAW.coin,
      ),
    ).rejects.toThrow(/Coin value must equal the withdraw amount plus fee/);
  });

  it("each action reads its own fee from the surrendered coin's token", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const swapStarted = (
      await contract.circuits.startSwap(ctx, VALID_SWAP.inIndex, VALID_SWAP.swap, VALID_SWAP.coin)
    ).context;
    const supplyStarted = (
      await contract.circuits.startSupply(
        swapStarted,
        VALID_SUPPLY.inIndex,
        VALID_SUPPLY.supply,
        VALID_SUPPLY.coin,
      )
    ).context;
    const redeemStarted = (
      await contract.circuits.startRedeem(
        supplyStarted,
        VALID_REDEEM.inIndex,
        VALID_REDEEM.redeem,
        VALID_REDEEM.coin,
      )
    ).context;
    const state = ledgerOf(redeemStarted);
    expect(state.swapArgsMap.lookup(VALID_SWAP.inIndex).fee).toBe(TOKEN_FEES.swap);
    expect(state.supplyArgsMap.lookup(VALID_SUPPLY.inIndex).fee).toBe(STATA_UNDERLYING_FEES.supply);
    expect(state.redeemArgsMap.lookup(VALID_REDEEM.inIndex).fee).toBe(STATA_TOKEN_FEES.redeem);
    expect(new Map(shieldedMintsSince(ctx, redeemStarted))).toEqual(
      new Map([
        [VAULT_TOKEN_MINT_KEY, TOKEN_FEES.swap],
        [
          bytesToHex(pureCircuits.vaultTokenDomainSeparator(STATA_UNDERLYING)),
          STATA_UNDERLYING_FEES.supply,
        ],
        [bytesToHex(pureCircuits.vaultTokenDomainSeparator(STATA_TOKEN)), STATA_TOKEN_FEES.redeem],
      ]),
    );
  });

  it("the fee is kept on a failed withdrawal: only the principal is re-minted", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const { context, requestId } = await openRequest(contract, ctx, Action.withdraw, 1n);
    const attested = (
      await contract.circuits.recordAttestation(
        context,
        respond(requestId, OutputKind.failed, OUTPUT_EMPTY, ATTESTED_HEIGHT),
      )
    ).context;
    const settled = (
      await contract.circuits.completeWithdraw(attested, requestId, OUTPUT_IGNORED, MINT_NONCE)
    ).context;
    expect(shieldedMintsSince(attested, settled)).toEqual([[VAULT_TOKEN_MINT_KEY, AMOUNT]]);
  });
});

describe("feeMintNonce", () => {
  it("is a 32-byte function of the surrendered coin's nonce alone", () => {
    const nonce = pureCircuits.feeMintNonce(VALID_WITHDRAW.coin.nonce);
    expect(nonce).toHaveLength(32);
    expect(nonce).toEqual(pureCircuits.feeMintNonce(VALID_WITHDRAW.coin.nonce));
    expect(nonce).not.toEqual(pureCircuits.feeMintNonce(bytes(32, 0x0d)));
    expect(nonce).not.toEqual(VALID_WITHDRAW.coin.nonce);
    expect(nonce).not.toEqual(new Uint8Array(32));
  });

  it("names the fee coin a start minted, so the coin is recomputable from the chain", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const started = (
      await contract.circuits.startSwap(ctx, VALID_SWAP.inIndex, VALID_SWAP.swap, VALID_SWAP.coin)
    ).context;
    expect(feeOutputOf(zswapState(started)).coinInfo.nonce).toEqual(
      pureCircuits.feeMintNonce(VALID_SWAP.coin.nonce),
    );
  });

  it("differs between two starts that reuse an index under different coins", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const startedFirst = (
      await contract.circuits.startWithdraw(
        ctx,
        VALID_WITHDRAW.inIndex,
        VALID_WITHDRAW.withdraw,
        VALID_WITHDRAW.coin,
      )
    ).context;
    const second = (
      await contract.circuits.startWithdraw(
        startedFirst,
        SECOND_WITHDRAW.inIndex,
        SECOND_WITHDRAW.withdraw,
        SECOND_WITHDRAW.coin,
      )
    ).context;
    const nonces = zswapState(second)
      .outputs.filter(
        (output) =>
          output.recipient.is_left &&
          bytesToHex(output.recipient.left.bytes) === bytesToHex(FEE_RECIPIENT_CPK),
      )
      .map((output) => bytesToHex(output.coinInfo.nonce));
    expect(nonces).toEqual([
      bytesToHex(pureCircuits.feeMintNonce(VALID_WITHDRAW.coin.nonce)),
      bytesToHex(pureCircuits.feeMintNonce(SECOND_WITHDRAW.coin.nonce)),
    ]);
  });
});

describe("gas parameters: initialise defaults", () => {
  it("stores a fee ceiling and a gas limit per kind", async () => {
    const { ctx } = await deployInitialisedVault();
    const state = ledgerOf(ctx);

    expect(state.vaultMaxFeePerGas).toBe(DEFAULT_MAX_FEE_PER_GAS);
    expect(state.vaultMaxPriorityFeePerGas).toBe(DEFAULT_MAX_PRIORITY_FEE_PER_GAS);
    expect(state.vaultGasLimits.withdraw).toBe(DEFAULT_WITHDRAW_GAS_LIMIT);
    expect(state.vaultGasLimits.approve).toBe(DEFAULT_APPROVE_GAS_LIMIT);
    expect(state.vaultGasLimits.swap).toBe(DEFAULT_SWAP_GAS_LIMIT);
    expect(state.vaultGasLimits.supply).toBe(DEFAULT_SUPPLY_GAS_LIMIT);
    expect(state.vaultGasLimits.redeem).toBe(DEFAULT_REDEEM_GAS_LIMIT);
  });

  it("the default cap clears the highest base fee of the last year", async () => {
    const { ctx } = await deployInitialisedVault();
    const state = ledgerOf(ctx);

    expect(state.vaultMaxFeePerGas).toBeGreaterThan(100_000_000_000n);
    expect(state.vaultMaxFeePerGas * state.vaultGasLimits.swap).toBeLessThan(10n ** 18n);
  });

  it("the cap is at or above the tip, as EIP-1559 requires", async () => {
    const { ctx } = await deployInitialisedVault();
    const state = ledgerOf(ctx);

    expect(state.vaultMaxFeePerGas).toBeGreaterThanOrEqual(state.vaultMaxPriorityFeePerGas);
  });
});

describe("setGasParams", () => {
  it("is deployer-gated", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const stranger = strangerContext(ctx);

    await expect(setGasParams(contract, stranger, NEW_GAS_PARAMS)).rejects.toThrow(
      /Not the deployer/,
    );
  });

  it("leaves the stored values untouched when a non-deployer is rejected", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const stranger = strangerContext(ctx);

    await expect(setGasParams(contract, stranger, NEW_GAS_PARAMS)).rejects.toThrow();

    const state = ledgerOf(ctx);
    expect(state.vaultMaxFeePerGas).toBe(DEFAULT_MAX_FEE_PER_GAS);
    expect(state.vaultGasLimits.swap).toBe(DEFAULT_SWAP_GAS_LIMIT);
  });

  it("rejects before initialise", async () => {
    const { contract, ctx } = await deployVault(DEPLOYER_COMMITMENT);

    await expect(setGasParams(contract, ctx, NEW_GAS_PARAMS)).rejects.toThrow(/Not initialised/);
  });

  it("the deployer updates every value", async () => {
    const { contract, ctx } = await deployInitialisedVault();

    const next = (await setGasParams(contract, ctx, NEW_GAS_PARAMS)).context;
    const state = ledgerOf(next);

    expect(state.vaultMaxFeePerGas).toBe(NEW_MAX_FEE_PER_GAS);
    expect(state.vaultMaxPriorityFeePerGas).toBe(NEW_MAX_PRIORITY_FEE_PER_GAS);
    expect(state.vaultGasLimits.withdraw).toBe(NEW_WITHDRAW_GAS_LIMIT);
    expect(state.vaultGasLimits.approve).toBe(NEW_APPROVE_GAS_LIMIT);
    expect(state.vaultGasLimits.swap).toBe(NEW_SWAP_GAS_LIMIT);
    expect(state.vaultGasLimits.supply).toBe(NEW_SUPPLY_GAS_LIMIT);
    expect(state.vaultGasLimits.redeem).toBe(NEW_REDEEM_GAS_LIMIT);
  });

  it("is repeatable: the fee envelope tracks the market, unlike one-shot initialise", async () => {
    const { contract, ctx } = await deployInitialisedVault();

    const once = (await setGasParams(contract, ctx, NEW_GAS_PARAMS)).context;
    const twice = (
      await setGasParams(contract, once, { ...NEW_GAS_PARAMS, maxFeePerGas: 900_000_000_000n })
    ).context;

    expect(ledgerOf(twice).vaultMaxFeePerGas).toBe(900_000_000_000n);
  });

  it.each([
    ["a zero withdraw gas limit", { withdrawGasLimit: 0n }, /Gas limit must be positive/],
    ["a zero approve gas limit", { approveGasLimit: 0n }, /Gas limit must be positive/],
    ["a zero swap gas limit", { swapGasLimit: 0n }, /Gas limit must be positive/],
    ["a zero supply gas limit", { supplyGasLimit: 0n }, /Gas limit must be positive/],
    ["a zero redeem gas limit", { redeemGasLimit: 0n }, /Gas limit must be positive/],
    ["a zero fee cap", { maxFeePerGas: 0n }, /maxFeePerGas must be positive/],
    [
      "a tip above the cap",
      { maxFeePerGas: 1_000_000_000n, maxPriorityFeePerGas: 2_000_000_000n },
      /maxPriorityFeePerGas cannot exceed maxFeePerGas/,
    ],
  ] as const)("rejects %s", async (_name, delta, throws) => {
    const { contract, ctx } = await deployInitialisedVault();

    await expect(setGasParams(contract, ctx, { ...NEW_GAS_PARAMS, ...delta })).rejects.toThrow(
      throws,
    );
  });
});

describe("gas parameters reach the constructed transaction", () => {
  it("sendWithdraw carries the updated fee envelope and the WITHDRAW gas limit", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const configured = (await setGasParams(contract, ctx, NEW_GAS_PARAMS)).context;

    const next = (await openRequest(contract, configured, Action.withdraw, VALID_WITHDRAW.inIndex))
      .context;

    expect(envelopeOf(ledgerOf(next).bidirectionalWithdrawMap)).toEqual({
      maxFeePerGas: NEW_MAX_FEE_PER_GAS,
      maxPriorityFeePerGas: NEW_MAX_PRIORITY_FEE_PER_GAS,
      gasLimit: NEW_WITHDRAW_GAS_LIMIT,
    });
  });

  it("a withdrawal keeps the gas it was started with when setGasParams runs before its send", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const started = (await startRequest(contract, ctx, Action.withdraw, VALID_WITHDRAW.inIndex))
      .context;
    const reconfigured = (await setGasParams(contract, started, NEW_GAS_PARAMS)).context;

    const sent = (await contract.circuits.sendWithdraw(reconfigured, VALID_WITHDRAW.inIndex))
      .context;

    expect(envelopeOf(ledgerOf(sent).bidirectionalWithdrawMap)).toEqual({
      maxFeePerGas: DEFAULT_MAX_FEE_PER_GAS,
      maxPriorityFeePerGas: DEFAULT_MAX_PRIORITY_FEE_PER_GAS,
      gasLimit: DEFAULT_WITHDRAW_GAS_LIMIT,
    });
  });

  it.each(APPROVALS)(
    "$name carries the updated fee envelope and the APPROVE gas limit",
    async (approval) => {
      const { contract, ctx } = await deployInitialisedVault();
      const configured = (await setGasParams(contract, ctx, NEW_GAS_PARAMS)).context;

      const started = (await approval.start(contract, configured)).context;
      const next = (await contract.circuits.sendApprove(started, APPROVE_INDEX)).context;

      expect(envelopeOf(ledgerOf(next).bidirectionalApproveMap)).toEqual({
        maxFeePerGas: NEW_MAX_FEE_PER_GAS,
        maxPriorityFeePerGas: NEW_MAX_PRIORITY_FEE_PER_GAS,
        gasLimit: NEW_APPROVE_GAS_LIMIT,
      });
    },
  );

  it("an approval keeps the gas it was started with when setGasParams runs before its send", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const started = (await ROUTER_APPROVAL.start(contract, ctx)).context;
    const reconfigured = (await setGasParams(contract, started, NEW_GAS_PARAMS)).context;

    const sent = (await contract.circuits.sendApprove(reconfigured, APPROVE_INDEX)).context;

    expect(envelopeOf(ledgerOf(sent).bidirectionalApproveMap)).toEqual({
      maxFeePerGas: DEFAULT_MAX_FEE_PER_GAS,
      maxPriorityFeePerGas: DEFAULT_MAX_PRIORITY_FEE_PER_GAS,
      gasLimit: DEFAULT_APPROVE_GAS_LIMIT,
    });
  });

  it("startReplaceNonce carries the updated fee envelope at the fixed 21000 gas limit", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const withdrawn = await openRequest(contract, ctx, Action.withdraw, 1n);
    const configured = (await setGasParams(contract, withdrawn.context, NEW_GAS_PARAMS)).context;

    const next = (
      await contract.circuits.startReplaceNonce(configured, withdrawn.requestId, Action.withdraw)
    ).context;

    expect(envelopeOf(ledgerOf(next).bidirectionalReplaceNonceMap)).toEqual({
      maxFeePerGas: NEW_MAX_FEE_PER_GAS,
      maxPriorityFeePerGas: NEW_MAX_PRIORITY_FEE_PER_GAS,
      gasLimit: 21_000n,
    });
  });

  it("sendSwap carries the updated fee envelope and the SWAP gas limit", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const configured = (await setGasParams(contract, ctx, NEW_GAS_PARAMS)).context;

    const next = (await openRequest(contract, configured, Action.swap, VALID_SWAP.inIndex)).context;

    expect(envelopeOf(ledgerOf(next).bidirectionalSwapMap)).toEqual({
      maxFeePerGas: NEW_MAX_FEE_PER_GAS,
      maxPriorityFeePerGas: NEW_MAX_PRIORITY_FEE_PER_GAS,
      gasLimit: NEW_SWAP_GAS_LIMIT,
    });
  });

  it("a swap keeps the gas it was started with when setGasParams runs before its send", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const started = (await startRequest(contract, ctx, Action.swap, VALID_SWAP.inIndex)).context;
    const reconfigured = (await setGasParams(contract, started, NEW_GAS_PARAMS)).context;

    const sent = (await contract.circuits.sendSwap(reconfigured, VALID_SWAP.inIndex)).context;

    expect(envelopeOf(ledgerOf(sent).bidirectionalSwapMap)).toEqual({
      maxFeePerGas: DEFAULT_MAX_FEE_PER_GAS,
      maxPriorityFeePerGas: DEFAULT_MAX_PRIORITY_FEE_PER_GAS,
      gasLimit: DEFAULT_SWAP_GAS_LIMIT,
    });
  });

  it("sendSupply carries the updated fee envelope and the SUPPLY gas limit", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const configured = (await setGasParams(contract, ctx, NEW_GAS_PARAMS)).context;

    const next = (await openRequest(contract, configured, Action.supply, VALID_SUPPLY.inIndex))
      .context;

    expect(envelopeOf(ledgerOf(next).bidirectionalSupplyMap)).toEqual({
      maxFeePerGas: NEW_MAX_FEE_PER_GAS,
      maxPriorityFeePerGas: NEW_MAX_PRIORITY_FEE_PER_GAS,
      gasLimit: NEW_SUPPLY_GAS_LIMIT,
    });
  });

  it("a supply keeps the gas it was started with when setGasParams runs before its send", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const started = (await startRequest(contract, ctx, Action.supply, VALID_SUPPLY.inIndex))
      .context;
    const reconfigured = (await setGasParams(contract, started, NEW_GAS_PARAMS)).context;

    const sent = (await contract.circuits.sendSupply(reconfigured, VALID_SUPPLY.inIndex)).context;

    expect(envelopeOf(ledgerOf(sent).bidirectionalSupplyMap)).toEqual({
      maxFeePerGas: DEFAULT_MAX_FEE_PER_GAS,
      maxPriorityFeePerGas: DEFAULT_MAX_PRIORITY_FEE_PER_GAS,
      gasLimit: DEFAULT_SUPPLY_GAS_LIMIT,
    });
  });

  it("sendRedeem carries the updated fee envelope and the REDEEM gas limit", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const configured = (await setGasParams(contract, ctx, NEW_GAS_PARAMS)).context;

    const next = (await openRequest(contract, configured, Action.redeem, VALID_REDEEM.inIndex))
      .context;

    expect(envelopeOf(ledgerOf(next).bidirectionalRedeemMap)).toEqual({
      maxFeePerGas: NEW_MAX_FEE_PER_GAS,
      maxPriorityFeePerGas: NEW_MAX_PRIORITY_FEE_PER_GAS,
      gasLimit: NEW_REDEEM_GAS_LIMIT,
    });
  });

  it("a redeem keeps the gas it was started with when setGasParams runs before its send", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const started = (await startRequest(contract, ctx, Action.redeem, VALID_REDEEM.inIndex))
      .context;
    const reconfigured = (await setGasParams(contract, started, NEW_GAS_PARAMS)).context;

    const sent = (await contract.circuits.sendRedeem(reconfigured, VALID_REDEEM.inIndex)).context;

    expect(envelopeOf(ledgerOf(sent).bidirectionalRedeemMap)).toEqual({
      maxFeePerGas: DEFAULT_MAX_FEE_PER_GAS,
      maxPriorityFeePerGas: DEFAULT_MAX_PRIORITY_FEE_PER_GAS,
      gasLimit: DEFAULT_REDEEM_GAS_LIMIT,
    });
  });

  it("startDeposit is UNAFFECTED: the deposit carries the CALLER's own gas arguments", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const configured = (await setGasParams(contract, ctx, NEW_GAS_PARAMS)).context;

    const next = (
      await contract.circuits.startDeposit(
        configured,
        VALID_DEPOSIT.evmNonce,
        VALID_DEPOSIT.gas,
        VALID_DEPOSIT.deposit,
      )
    ).context;

    expect(envelopeOf(ledgerOf(next).bidirectionalDepositMap)).toEqual(VALID_DEPOSIT.gas);
  });
});
