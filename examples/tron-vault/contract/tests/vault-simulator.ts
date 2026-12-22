// The simulator harness the vault's tests share: a vault deployed against a Signet signer
// the runtime serves for the start circuits' cross-contract call, the fixtures every test
// initialises it with and those several test files share, the attestation between a start
// and a complete, the landing of one call on the state another left, and readers of the coins
// a call makes.

import { readFileSync } from "node:fs";

import {
  type CircuitContext,
  createCircuitContext,
  createConstructorContext,
  type EncodedShieldedCoinInfo,
  type EncodedZswapLocalState,
  rawTokenType,
} from "@midnightntwrk/compact-runtime-v1";
import * as ledgerV9 from "@midnightntwrk/ledger-v9";
import {
  type ChargedState,
  ContractOperation,
  ContractState,
  CostModel,
  QueryContext,
} from "@midnightntwrk/onchain-runtime-v4";
import {
  bytesToHex,
  hexToBytes,
  type OutputKind,
  type RespondBidirectionalEvent,
  respondBidirectionalEventToCircuitInput,
} from "@sig-net/midnight";
import { attestRespondBidirectional, secp256k1PublicKeyOf } from "@sig-net/midnight/testing";
import * as SignetSigner from "@sig-net/midnight-signer/managed/contract/index.js";

import {
  ApproveSpender,
  Contract,
  createVaultPrivateState,
  type DepositRequest,
  ledger,
  pureCircuits,
  type RedeemRequest,
  type SupplyRequest,
  type SwapRequest,
  type TxFields,
  type TxWindow,
  type VaultFeeLimits,
  type VaultLedgerState,
  type VaultPrivateState,
  type WithdrawRequest,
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
    pureCircuits.deployerCommitment(deployerSecretKey),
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
  vaultContext(stateOf(ctx), secretKey);

/**
 * The vault's ledger state as `ctx` left it.
 *
 * @param ctx - A context a circuit call returned.
 * @returns The ledger state.
 */
export const stateOf = (ctx: VaultContext): ChargedState =>
  ctx.callContext.currentQueryContext.state;

/**
 * The vault's decoded ledger as `ctx` left it.
 *
 * @param ctx - A context a circuit call returned.
 * @returns The decoded ledger.
 */
export const ledgerOf = (ctx: VaultContext): VaultLedgerState => ledger(stateOf(ctx));

/**
 * Land the vault call of `run` on `state`, as the ledger lands a transaction built on another
 * state: it re-runs the call's public transcript, which fails when a value it read differs.
 *
 * @param state - The ledger state the call lands on.
 * @param run - The results of a vault circuit call.
 * @returns The ledger state after the call.
 * @throws When `run` made no vault call, or with the ledger's message when the call does not
 *   land on `state`.
 */
export function landAfter(state: ChargedState, run: { context: VaultContext }): ChargedState {
  const call = vaultCall(run);
  const query = new QueryContext(state, VAULT_ADDRESS);
  query.block = call.initialQueryContext.block;
  return query.runTranscript(
    {
      gas: {
        readTime: 10n ** 15n,
        computeTime: 10n ** 15n,
        bytesWritten: 10n ** 12n,
        bytesDeleted: 0n,
      },
      effects: call.finalQueryContext.effects,
      program: call.publicTranscript,
    },
    CostModel.initialCostModel(),
  ).state;
}

/** The message {@link landAfter} throws when a value the call read differs: a lost race. */
export const READ_CONFLICT = /mismatch between expected /;

/**
 * Whether the vault call of `run` lands on `landsOn` within the gas it declares, which is fixed
 * by measuring its transcript against `builtOn`, the state it was built on, as midnight-js
 * partitions every call.
 *
 * @param builtOn - The ledger state the call was built on.
 * @param landsOn - The ledger state the call lands on.
 * @param run - The results of a vault circuit call.
 * @returns Whether it lands within its declared gas.
 * @throws When `run` made no vault call, or its partition holds no transcript.
 */
export function landsWithinDeclaredGas(
  builtOn: ChargedState,
  landsOn: ChargedState,
  run: { context: VaultContext },
): boolean {
  const toLedger = (state: ChargedState): ledgerV9.QueryContext =>
    new ledgerV9.QueryContext(
      new ledgerV9.ChargedState(ledgerV9.StateValue.decode(state.state.encode())),
      VAULT_ADDRESS,
    );
  const partitioned = ledgerV9.partitionTranscripts(
    [new ledgerV9.PreTranscript(toLedger(builtOn), vaultCall(run).publicTranscript)],
    ledgerV9.LedgerParameters.initialParameters(),
  );
  const transcripts: ledgerV9.Transcript<ledgerV9.AlignedValue>[] = [];
  for (const transcript of partitioned.at(0) ?? []) {
    if (transcript !== undefined) transcripts.push(transcript);
  }
  if (transcripts.length === 0) throw new Error("the partition holds no transcript to land");
  let query = toLedger(landsOn);
  for (const transcript of transcripts) {
    try {
      query = query.runTranscript(transcript, ledgerV9.CostModel.initialCostModel());
    } catch {
      return false;
    }
  }
  return true;
}

// The last call the run made to the vault: a threaded context also traces the calls before
// it, and a start's trace holds its call to the Signet signer.
function vaultCall(run: { context: VaultContext }): VaultContext["callProofDataTrace"][number] {
  const call = run.context.callProofDataTrace
    .filter((traced) => traced.contractAddress === VAULT_ADDRESS)
    .at(-1);
  if (!call) throw new Error("expected a vault call in the run");
  return call;
}

/**
 * An attestation {@link MPC_RESPONSE_SECRET} signs, in the shape `recordAttestation` takes.
 *
 * @param requestId - The request it settles.
 * @param outputKind - The verdict.
 * @param serializedOutput - The output it attests.
 * @param blockHeight - The Tron height it was observed at.
 * @returns The attestation.
 */
export function respond(
  requestId: Uint8Array,
  outputKind: OutputKind,
  serializedOutput: Uint8Array,
  blockHeight: bigint,
): RespondBidirectionalEvent {
  return respondBidirectionalEventToCircuitInput(
    attestRespondBidirectional(
      { requestId, blockHeight, outputKind, serializedOutput },
      MPC_RESPONSE_SECRET,
    ),
  );
}

/**
 * Record `attestation`, so a complete circuit can settle its request.
 *
 * @param contract - The vault.
 * @param ctx - A context in which the request is open.
 * @param attestation - The attestation to record.
 * @returns The context `recordAttestation` left.
 */
export async function attest(
  contract: Contract<VaultPrivateState>,
  ctx: VaultContext,
  attestation: RespondBidirectionalEvent,
): Promise<VaultContext> {
  return (await contract.circuits.recordAttestation(ctx, attestation)).context;
}

/** The vault's request actions, each with its own start and complete circuit. */
export enum Action {
  Deposit = "Deposit",
  Withdraw = "Withdraw",
  Swap = "Swap",
  Approve = "Approve",
  Supply = "Supply",
  Redeem = "Redeem",
}

/**
 * The vault initialised, with {@link TRC20}, {@link PAIR_UNDERLYING} and {@link PAIR_SHARE_TOKEN}
 * listed unshifted at {@link TOKEN_FEES} and the last two set as its lend pair.
 *
 * @returns The contract and the context the set-up left.
 */
export async function deployPairVault(): Promise<{
  contract: Contract<VaultPrivateState>;
  ctx: VaultContext;
}> {
  const { contract, ctx } = await deployInitialisedVault();
  let next = (await contract.circuits.addAllowedToken(ctx, TRC20, TOKEN_FEES, UNSHIFTED)).context;
  next = (await contract.circuits.addAllowedToken(next, PAIR_UNDERLYING, TOKEN_FEES, UNSHIFTED))
    .context;
  next = (await contract.circuits.addAllowedToken(next, PAIR_SHARE_TOKEN, TOKEN_FEES, UNSHIFTED))
    .context;
  next = (
    await contract.circuits.setLendPair(next, PAIR_UNDERLYING, PAIR_SHARE_TOKEN, PAIR_MIN_SUPPLY)
  ).context;
  return { contract, ctx: next };
}

/**
 * {@link deployPairVault} with the swap router set, holding one open request of each action.
 *
 * @returns The contract, the context the last start left, and each action's request id.
 */
export async function openRequestOfEveryAction(): Promise<{
  contract: Contract<VaultPrivateState>;
  ctx: VaultContext;
  requestIds: Record<Action, Uint8Array>;
}> {
  const { contract, ctx } = await deployPairVault();
  const next = (await contract.circuits.setSwapRouter(ctx, SWAP_ROUTER)).context;

  const deposit = await contract.circuits.startDeposit(next, TRON_TX, DEPOSIT);
  const withdraw = await contract.circuits.startWithdraw(
    deposit.context,
    WITHDRAW,
    BASE_WINDOW,
    WITHDRAW_COIN,
  );
  const swap = await contract.circuits.startSwap(withdraw.context, SWAP, BASE_WINDOW, SWAP_COIN);
  const approve = await contract.circuits.startApprove(
    swap.context,
    BASE_WINDOW,
    PAIR_UNDERLYING,
    ApproveSpender.lendShareToken,
  );
  const supply = await contract.circuits.startSupply(
    approve.context,
    PAIR_SUPPLY,
    BASE_WINDOW,
    PAIR_SUPPLY_COIN,
  );
  const redeem = await contract.circuits.startRedeem(
    supply.context,
    PAIR_REDEEM,
    BASE_WINDOW,
    PAIR_REDEEM_COIN,
  );
  const requestIds: Record<Action, Uint8Array> = {
    [Action.Deposit]: deposit.result,
    [Action.Withdraw]: withdraw.result,
    [Action.Swap]: swap.result,
    [Action.Approve]: approve.result,
    [Action.Supply]: supply.result,
    [Action.Redeem]: redeem.result,
  };
  return { contract, ctx: redeem.context, requestIds };
}

/**
 * A vault whose `unitsOfBase` witness returns the floor quotient plus `offset`, so a complete
 * that floors an attested amount meets a dishonest quotient.
 *
 * @param offset - What the witness adds to the floor quotient.
 * @returns The contract.
 */
export function offsetQuotient(offset: bigint): Contract<VaultPrivateState> {
  return new Contract<VaultPrivateState>({
    ...witnesses,
    unitsOfBase: ({ privateState }, base, factor): [VaultPrivateState, bigint] => [
      privateState,
      base / factor + offset,
    ],
  });
}

/**
 * The zswap outputs of the transaction `ctx` belongs to, in the order the calls made them.
 *
 * @param ctx - A context a circuit call returned.
 * @returns The outputs.
 * @throws When the context carries no zswap local state.
 */
export function zswapOutputs(ctx: VaultContext): EncodedZswapLocalState["outputs"] {
  const state = ctx.callContext.currentZswapLocalState;
  if (!state) throw new Error("expected zswap local state on the circuit context");
  return state.outputs;
}

/**
 * The zswap outputs the calls between `before` and `after` made.
 *
 * @param before - The context before the calls.
 * @param after - The context the last call returned.
 * @returns The outputs `after` holds beyond those of `before`.
 */
export function coinsMinted(
  before: VaultContext,
  after: VaultContext,
): EncodedZswapLocalState["outputs"] {
  return zswapOutputs(after).slice(zswapOutputs(before).length);
}

/**
 * The burn and the fee coin a start circuit's `takeFee` leaves among the zswap outputs: the
 * burn goes to the all-zero burn address, the fee to {@link FEE_RECIPIENT_COIN_KEY}.
 *
 * @param ctx - The context the start returned.
 * @returns The burned coin and the fee coin.
 * @throws When there is not exactly one of each.
 */
export function burnAndFee(ctx: VaultContext): {
  burn: EncodedShieldedCoinInfo;
  fee: EncodedShieldedCoinInfo;
} {
  const outputs = zswapOutputs(ctx);
  const burn = only(
    outputs.filter((o) => o.recipient.is_left && o.recipient.left.bytes.every((b) => b === 0)),
    "burn output",
  );
  const fee = only(
    outputs.filter(
      (o) =>
        o.recipient.is_left &&
        bytesToHex(o.recipient.left.bytes) === bytesToHex(FEE_RECIPIENT_COIN_KEY.bytes),
    ),
    "fee output",
  );
  return { burn: burn.coinInfo, fee: fee.coinInfo };
}

/**
 * A vault coin's raw token type.
 *
 * @param domainSeparator - The domain separator a token's listing stores as its colour.
 * @returns The colour a coin minted under it carries.
 */
export function colourOf(domainSeparator: Uint8Array): Uint8Array {
  return hexToBytes(rawTokenType(domainSeparator, VAULT_ADDRESS));
}

/**
 * The one element of `items`.
 *
 * @param items - The items, which must hold exactly one.
 * @param what - What the item is, for the error.
 * @returns The element.
 * @throws When `items` holds none or several.
 */
export function only<T>(items: Iterable<T>, what: string): T {
  const all = [...items];
  const item = all.at(0);
  if (all.length !== 1 || item === undefined) {
    throw new Error(`expected exactly one ${what}; got ${String(all.length)}`);
  }
  return item;
}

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
/**
 * The address the vault runs at, fixed because whether a raced call lands within its declared
 * gas varies with it.
 */
export const VAULT_ADDRESS = "5a".repeat(32);
/** The SunSwap V3 router `setSwapRouter` pins. */
export const SWAP_ROUTER = bytes(20, 0x5e);
/** The address the Signet signer runs at. */
export const SIGNET_ADDRESS = "5e".repeat(32);

/** The deployer's secret, which every test calls as unless it names another. */
export const SECRET_KEY = bytes(32, 7);
/** A caller who is neither the deployer nor the depositor. */
export const OTHER_SECRET_KEY = bytes(32, 8);
/** The secret of the MPC response key, which signs every attestation. */
export const MPC_RESPONSE_SECRET = bytes(32, 0x42);
/** The MPC response key `initialise` stores. */
export const MPC_RESPONSE_KEY = secp256k1PublicKeyOf(MPC_RESPONSE_SECRET);
/** The MPC key version `initialise` stores. */
export const MPC_KEY_VERSION = 2n;
/** The Tron height `initialise` raises `lastSeen`'s counter to. */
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
export const TOKEN_FEES = { withdraw: 1_000n, swap: 1_500n, supply: 2_000n, redeem: 3_000n };

/** An unshifted TRC-20 the tests list: its coin unit is its base unit. */
export const TRC20 = bytes(20, 0x7a);
/** The factor of an unshifted token. */
export const UNSHIFTED = 1n;
/** The colour of a {@link TRC20} coin. */
export const TRC20_COLOUR = colourOf(pureCircuits.coinColour(TRC20, UNSHIFTED));
/** The amount a test request moves, in coin units. */
export const AMOUNT = 1_000_000n;
/** The largest `Uint<64>`. */
export const UINT64_MAX = 18446744073709551615n;
/** The largest `Int<64>`. */
export const INT64_MAX = 9223372036854775807n;
/** A Tron height above {@link TRON_START_HEIGHT}, so an attestation at it is viable. */
export const TRON_ATTESTED_HEIGHT = TRON_START_HEIGHT + 1n;
/** A request id no start has issued. */
export const UNKNOWN_REQUEST_ID = bytes(32, 0x3c);
/** Fee limits that differ per action, so a transaction built with another action's limit shows. */
export const DISTINCT_FEE_LIMITS: VaultFeeLimits = {
  withdraw: 11_000_000n,
  approve: 22_000_000n,
  swap: 27_000_000n,
  supply: 33_000_000n,
  redeem: 44_000_000n,
};
/** The Tron reference block and validity window a test transaction is built in. */
export const BASE_WINDOW: TxWindow = {
  refBlockBytes: Uint8Array.of(0x12, 0x34),
  refBlockHash: bytes(8, 0x56),
  timestamp: 1_700_000_000_000n,
  expiration: 1_700_003_600_000n,
};
/** {@link BASE_WINDOW} with the fee limit a deposit's transaction names. */
export const TRON_TX: TxFields = { ...BASE_WINDOW, feeLimit: 100_000_000n };
/** A withdraw's Tron recipient. */
export const DEST_TRON = bytes(20, 0x77);
/** A deposit of {@link AMOUNT} of {@link TRC20}. */
export const DEPOSIT: DepositRequest = { tokenAddress: TRC20, amount: AMOUNT };
/** A withdraw of {@link AMOUNT} of {@link TRC20} to {@link DEST_TRON}. */
export const WITHDRAW: WithdrawRequest = {
  tokenAddress: TRC20,
  amount: AMOUNT,
  destAddress: DEST_TRON,
};
/** The coin a {@link WITHDRAW} burns: its amount and the withdraw fee of {@link TOKEN_FEES}. */
export const WITHDRAW_COIN: EncodedShieldedCoinInfo = {
  nonce: bytes(32, 0x0c),
  color: TRC20_COLOUR,
  value: AMOUNT + TOKEN_FEES.withdraw,
};

/** The nonce a complete mints its coin with. */
export const MINT_NONCE = bytes(32, 0x2e);
/** The nonce an executed swap's complete mints its change with. */
export const CHANGE_NONCE = bytes(32, 0x2f);
/** An empty output. */
export const OUTPUT_EMPTY = new Uint8Array(0);
/** A transfer or approval output of true: the two version bytes, then the bool. */
export const OUTPUT_TRUE = Uint8Array.of(0, 0, 1);
/** A transfer or approval output of false: the two version bytes, then the bool. */
export const OUTPUT_FALSE = Uint8Array.of(0, 0, 0);
/** A boolean output a caller presents where the complete does not read it. */
export const OUTPUT_IGNORED_BOOL = new Uint8Array(3);
/** An amount output a caller presents where the complete does not read it. */
export const OUTPUT_IGNORED_AMOUNT = new Uint8Array(34);
/** A deposit's recipient argument that names no wallet, so the caller is minted to. */
export const CALLER_RECIPIENT = {
  is_some: false,
  value: {
    is_left: true,
    left: { bytes: new Uint8Array(32) },
    right: { bytes: new Uint8Array(32) },
  },
};
/** The recipient of a coin minted to the caller, who runs as {@link CPK}. */
export const CALLER_MINTED = {
  is_left: true,
  left: { bytes: hexToBytes(CPK) },
  right: { bytes: new Uint8Array(32) },
};

/** The underlying of the lend pair {@link deployPairVault} sets. */
export const PAIR_UNDERLYING = bytes(20, 0x8a);
/** The share token of the lend pair {@link deployPairVault} sets. */
const PAIR_SHARE_TOKEN = bytes(20, 0x9a);
const PAIR_MIN_SUPPLY = 1n;
/** A supply of {@link AMOUNT} of {@link PAIR_UNDERLYING}. */
export const PAIR_SUPPLY: SupplyRequest = { amount: AMOUNT };
/** A redeem of {@link AMOUNT} shares of {@link PAIR_SHARE_TOKEN}. */
export const PAIR_REDEEM: RedeemRequest = { shares: AMOUNT };
/** The coin a {@link PAIR_SUPPLY} burns: its amount and the supply fee of {@link TOKEN_FEES}. */
export const PAIR_SUPPLY_COIN: EncodedShieldedCoinInfo = {
  nonce: bytes(32, 0x0d),
  color: colourOf(pureCircuits.coinColour(PAIR_UNDERLYING, UNSHIFTED)),
  value: AMOUNT + TOKEN_FEES.supply,
};
/** The coin a {@link PAIR_REDEEM} burns: its shares and the redeem fee of {@link TOKEN_FEES}. */
export const PAIR_REDEEM_COIN: EncodedShieldedCoinInfo = {
  nonce: bytes(32, 0x0e),
  color: colourOf(pureCircuits.coinColour(PAIR_SHARE_TOKEN, UNSHIFTED)),
  value: AMOUNT + TOKEN_FEES.redeem,
};
/** A swap selling {@link TRC20} for {@link PAIR_UNDERLYING}, {@link AMOUNT} each way. */
export const SWAP: SwapRequest = {
  tokenIn: TRC20,
  tokenOut: PAIR_UNDERLYING,
  poolFee: 3_000n,
  amountOut: AMOUNT,
  amountInMaximum: AMOUNT,
};
/** The coin a {@link SWAP} burns: its maximum input and the swap fee of {@link TOKEN_FEES}. */
export const SWAP_COIN: EncodedShieldedCoinInfo = {
  nonce: bytes(32, 0x0f),
  color: TRC20_COLOUR,
  value: AMOUNT + TOKEN_FEES.swap,
};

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
