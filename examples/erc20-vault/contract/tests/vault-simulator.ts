// The simulator harness the vault's tests share: a vault deployed against a Signet signer
// the runtime serves for the send circuits' cross-contract call, the fixtures it is
// initialised with, a driver for each step of each of the seven actions, and the replay of
// one call's public transcript on a state other than the one it was built on.

import { readFileSync } from "node:fs";

import {
  type CircuitContext,
  createCircuitContext,
  createConstructorContext,
  type EncodedShieldedCoinInfo,
  rawTokenType,
} from "@midnightntwrk/compact-runtime-v1";
import * as Ledger from "@midnightntwrk/ledger-v9";
import {
  type ChargedState,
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
} from "@sig-net/midnight";
import { attestRespondBidirectional, secp256k1PublicKeyOf } from "@sig-net/midnight/testing";
import * as SignetSigner from "@sig-net/midnight-signer/managed/contract/index.js";

import {
  Action,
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

/** The results of a vault circuit call, of which the replay reads the context. */
export interface VaultRun {
  /** The context the call left. */
  readonly context: VaultContext;
}

/**
 * Deploy the vault as {@link SECRET_KEY}, initialise it at {@link EVM_START_HEIGHT} and
 * allow {@link ERC20} and {@link ERC20_OUT} at {@link TOKEN_FEES}.
 *
 * @returns The contract and a context over the state the set-up left.
 */
export async function deployInitialisedVault(): Promise<{
  contract: Contract<VaultPrivateState>;
  ctx: VaultContext;
}> {
  const { contract, ctx: deployed } = await deployVault(
    pureCircuits.deployerCommitment(SECRET_KEY),
  );
  const initialised = (
    await contract.circuits.initialise(
      deployed,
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
  const erc20Allowed = (await contract.circuits.addAllowedToken(initialised, ERC20, TOKEN_FEES))
    .context;
  const ctx = (await contract.circuits.addAllowedToken(erc20Allowed, ERC20_OUT, TOKEN_FEES))
    .context;
  return { contract, ctx };
}

/**
 * Deploy the vault with `deployerCommitment` as its deployer, sealing in the Signet
 * signer at {@link SIGNET_ADDRESS}, and leave it uninitialised.
 *
 * @param deployerCommitment - The `deployerCommitment` of the deployer's secret.
 * @returns The contract and a context over its deployed state, calling as {@link SECRET_KEY}.
 */
export async function deployVault(deployerCommitment: Uint8Array): Promise<{
  contract: Contract<VaultPrivateState>;
  ctx: VaultContext;
}> {
  const contract = new Contract<VaultPrivateState>(witnesses);
  const { currentContractState } = await contract.initialState(
    createConstructorContext<VaultPrivateState>(createVaultPrivateState(SECRET_KEY), CPK),
    deployerCommitment,
    { bytes: hexToBytes(SIGNET_ADDRESS) },
  );
  return { contract, ctx: vaultContext(currentContractState, SECRET_KEY) };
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
 * A fresh context over the state `ctx` left, calling as {@link SECRET_KEY}: what a second
 * client builds on when it reads the same ledger.
 *
 * @param ctx - The context whose ledger state the new context sees.
 * @returns The context.
 */
export const freshContext = (ctx: VaultContext): VaultContext =>
  vaultContext(stateOf(ctx), SECRET_KEY);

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
 * Start a request of `action` as {@link SECRET_KEY}. A deposit's start sends it, so it
 * returns its request id. `n` tells requests of one action apart: it is the inIndex, the
 * surrendered coin's nonce byte, and a deposit's EVM nonce.
 *
 * @param contract - The vault.
 * @param ctx - The context to start in.
 * @param action - Any action but the nonce replacement, which {@link startReplaceNonce} starts.
 * @param n - The request's distinguishing number, below 256.
 * @returns The context the start left, and a deposit's request id.
 * @throws When `action` is the nonce replacement.
 */
export async function startRequest(
  contract: Contract<VaultPrivateState>,
  ctx: VaultContext,
  action: Action,
  n: bigint,
): Promise<{ context: VaultContext; requestId: Uint8Array | undefined }> {
  const coinNonce = bytes(32, Number(n));
  switch (action) {
    case Action.deposit: {
      const run = await contract.circuits.startDeposit(ctx, n, DEPOSIT_GAS, {
        erc20Address: ERC20,
        amount: AMOUNT,
      });
      return { context: run.context, requestId: run.result };
    }
    case Action.withdraw: {
      const run = await contract.circuits.startWithdraw(
        ctx,
        n,
        { erc20Address: ERC20, amount: AMOUNT, destEvmAddress: DEST_EVM },
        coin(AMOUNT + TOKEN_FEES.withdraw, ERC20_COLOUR, coinNonce),
      );
      return { context: run.context, requestId: undefined };
    }
    case Action.swap: {
      const run = await contract.circuits.startSwap(
        ctx,
        n,
        SWAP,
        coin(SWAP_AMOUNT_IN_MAX + TOKEN_FEES.swap, ERC20_COLOUR, coinNonce),
      );
      return { context: run.context, requestId: undefined };
    }
    case Action.supply: {
      const run = await contract.circuits.startSupply(
        ctx,
        n,
        { amount: AMOUNT },
        coin(AMOUNT + STATA_UNDERLYING_FEES.supply, STATA_UNDERLYING_COLOUR, coinNonce),
      );
      return { context: run.context, requestId: undefined };
    }
    case Action.redeem: {
      const run = await contract.circuits.startRedeem(
        ctx,
        n,
        { shares: AMOUNT },
        coin(AMOUNT + STATA_TOKEN_FEES.redeem, STATA_TOKEN_COLOUR, coinNonce),
      );
      return { context: run.context, requestId: undefined };
    }
    case Action.approve: {
      const run = await contract.circuits.startApproveRouter(ctx, n, ERC20);
      return { context: run.context, requestId: undefined };
    }
    case Action.replaceNonce:
      throw new Error("a nonce replacement names the request it replaces: use startReplaceNonce");
  }
}

/**
 * Send the vault-signed request of `action` started under `inIndex`.
 *
 * @param contract - The vault.
 * @param ctx - A context in which the request is started.
 * @param action - A vault-signed action.
 * @param inIndex - The index it was started under.
 * @returns The context the send left, and the request id it sent.
 * @throws When `action` is not vault-signed.
 */
export async function sendRequest(
  contract: Contract<VaultPrivateState>,
  ctx: VaultContext,
  action: Action,
  inIndex: bigint,
): Promise<{ context: VaultContext; requestId: Uint8Array }> {
  const { context } = await sendCall(contract, ctx, action, inIndex);
  return { context, requestId: sentUnder(ledgerOf(context), inIndex) };
}

/**
 * Call the send circuit of `action` for the request started under `inIndex`.
 *
 * @param contract - The vault.
 * @param ctx - A context in which the request is started.
 * @param action - A vault-signed action.
 * @param inIndex - The index it was started under.
 * @returns The results of the send.
 * @throws When `action` has no send circuit.
 */
export async function sendCall(
  contract: Contract<VaultPrivateState>,
  ctx: VaultContext,
  action: Action,
  inIndex: bigint,
): Promise<VaultRun> {
  switch (action) {
    case Action.withdraw:
      return contract.circuits.sendWithdraw(ctx, inIndex);
    case Action.swap:
      return contract.circuits.sendSwap(ctx, inIndex);
    case Action.supply:
      return contract.circuits.sendSupply(ctx, inIndex);
    case Action.redeem:
      return contract.circuits.sendRedeem(ctx, inIndex);
    case Action.approve:
      return contract.circuits.sendApprove(ctx, inIndex);
    case Action.deposit:
    case Action.replaceNonce:
      throw new Error(`${Action[action]} sends at its start`);
  }
}

/**
 * The request id the vault-signed request started under `inIndex` was sent with.
 *
 * @param state - The vault's ledger.
 * @param inIndex - The index the request was started under.
 * @returns The request id.
 * @throws When no sent request carries the index.
 */
export function sentUnder(state: VaultLedgerState, inIndex: bigint): Uint8Array {
  for (const [requestId, sent] of state.sentRequests) {
    if (sent.inIndex.is_some && sent.inIndex.value === inIndex) return requestId;
  }
  throw new Error(`no sent request carries input index ${String(inIndex)}`);
}

/**
 * Open a request of `action` through every step before its attestation: its start, and
 * its send when it has one.
 *
 * @param contract - The vault.
 * @param ctx - The context to open it in.
 * @param action - Any action but the nonce replacement.
 * @param n - The request's distinguishing number, as {@link startRequest} takes it.
 * @returns The context the last step left, and the request id.
 */
export async function openRequest(
  contract: Contract<VaultPrivateState>,
  ctx: VaultContext,
  action: Action,
  n: bigint,
): Promise<{ context: VaultContext; requestId: Uint8Array }> {
  const started = await startRequest(contract, ctx, action, n);
  if (started.requestId) return { context: started.context, requestId: started.requestId };
  return sendRequest(contract, started.context, action, n);
}

/**
 * Start a nonce replacement of the sent request `replacedId` as {@link SECRET_KEY}, the
 * deployer.
 *
 * @param contract - The vault.
 * @param ctx - A context in which the replaced request is sent.
 * @param replacedId - The request id it replaces.
 * @param replacedAction - That request's action.
 * @returns The context the start left, and the replacement's request id.
 */
export async function startReplaceNonce(
  contract: Contract<VaultPrivateState>,
  ctx: VaultContext,
  replacedId: Uint8Array,
  replacedAction: Action,
): Promise<{ context: VaultContext; requestId: Uint8Array }> {
  const run = await contract.circuits.startReplaceNonce(ctx, replacedId, replacedAction);
  return { context: run.context, requestId: run.result };
}

/**
 * An attestation {@link MPC_RESPONSE_SECRET} signs, in the shape `recordAttestation` takes.
 *
 * @param requestId - The request it settles.
 * @param outputKind - The verdict.
 * @param serializedOutput - The output it attests.
 * @param blockHeight - The EVM height it was observed at.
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

/** What the MPC attests of a request, as the clean-up and replay tests name it. */
export enum Verdict {
  Executed = "executed",
  Failed = "failed",
  Unviable = "unviable",
  Stale = "stale",
}

/**
 * The attestation of `verdict` for the request `requestId` of `action`: executed with the
 * action's {@link EXECUTED_OUTPUT} at {@link ATTESTED_HEIGHT}, failed or unviable with
 * the empty output there, and stale as an executed attestation from the block the request
 * was stamped with.
 *
 * @param action - The request's action.
 * @param requestId - The request id.
 * @param verdict - The verdict.
 * @returns The attestation.
 */
export function attestationOf(
  action: Action,
  requestId: Uint8Array,
  verdict: Verdict,
): RespondBidirectionalEvent {
  switch (verdict) {
    case Verdict.Executed:
      return respond(requestId, OutputKind.executed, EXECUTED_OUTPUT[action], ATTESTED_HEIGHT);
    case Verdict.Failed:
      return respond(requestId, OutputKind.failed, new Uint8Array(0), ATTESTED_HEIGHT);
    case Verdict.Unviable:
      return respond(requestId, OutputKind.unviable, new Uint8Array(0), ATTESTED_HEIGHT);
    case Verdict.Stale:
      return respond(requestId, OutputKind.executed, EXECUTED_OUTPUT[action], EVM_START_HEIGHT);
  }
}

/**
 * Complete the request `requestId` of `action` as {@link SECRET_KEY}, re-supplying the
 * action's {@link EXECUTED_OUTPUT} when `executed`, and zero bytes of its width otherwise.
 *
 * @param contract - The vault.
 * @param ctx - A context in which the request's attestation is recorded.
 * @param action - The request's action.
 * @param requestId - The request id.
 * @param executed - Whether the recorded attestation is an executed verdict.
 * @returns The results of the complete.
 */
export async function completeRequest(
  contract: Contract<VaultPrivateState>,
  ctx: VaultContext,
  action: Action,
  requestId: Uint8Array,
  executed: boolean,
): Promise<VaultRun> {
  const output = executed
    ? EXECUTED_OUTPUT[action]
    : new Uint8Array(EXECUTED_OUTPUT[action].length);
  switch (action) {
    case Action.deposit:
      return contract.circuits.completeDeposit(
        ctx,
        requestId,
        output,
        MINT_NONCE,
        CALLER_RECIPIENT,
      );
    case Action.withdraw:
      return contract.circuits.completeWithdraw(ctx, requestId, output, MINT_NONCE);
    case Action.swap:
      return contract.circuits.completeSwap(ctx, requestId, output, MINT_NONCE, CHANGE_NONCE);
    case Action.supply:
      return contract.circuits.completeSupply(ctx, requestId, output, MINT_NONCE);
    case Action.redeem:
      return contract.circuits.completeRedeem(ctx, requestId, output, MINT_NONCE);
    case Action.approve:
      return contract.circuits.completeApprove(ctx, requestId, output);
    case Action.replaceNonce:
      return contract.circuits.completeReplaceNonce(ctx, requestId);
  }
}

/**
 * The state `run`'s vault call leaves when it lands on the state `landsOn` left, with a
 * budget no call reaches, as a context calling as {@link SECRET_KEY}.
 *
 * @param landsOn - The context whose state the call lands on.
 * @param run - The results of a vault circuit call built on any state.
 * @returns A context over the state it left.
 * @throws When `run` made no vault call, or the ledger refuses its transcript there.
 */
export function landAfter(landsOn: VaultContext, run: VaultRun): VaultContext {
  const call = vaultCallOf(run);
  const query = new QueryContext(stateOf(landsOn), VAULT_ADDRESS);
  query.block = call.initialQueryContext.block;
  const landed = query.runTranscript(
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
  );
  return vaultContext(landed.state, SECRET_KEY);
}

/**
 * Whether `run`'s vault call, with the gas the transaction builder declares for it on the
 * state `builtOn` left, lands on the state `landsOn` left: `yes`, or `NO: ` and the
 * ledger's message.
 *
 * @param builtOn - The context the call was built on.
 * @param landsOn - The context whose state it lands on.
 * @param run - The results of the call.
 * @returns The verdict.
 * @throws When `run` made no vault call, or the partition holds no transcript to land.
 */
export function landsWithinDeclaredGas(
  builtOn: VaultContext,
  landsOn: VaultContext,
  run: VaultRun,
): string {
  const call = vaultCallOf(run);
  const [partitioned] = Ledger.partitionTranscripts(
    [new Ledger.PreTranscript(ledgerQuery(builtOn), call.publicTranscript)],
    Ledger.LedgerParameters.initialParameters(),
  );
  const transcripts: Ledger.Transcript<Ledger.AlignedValue>[] = [];
  for (const transcript of partitioned ?? []) {
    if (transcript) transcripts.push(transcript);
  }
  if (transcripts.length === 0) throw new Error("the partition holds no transcript to land");
  let query = ledgerQuery(landsOn);
  for (const transcript of transcripts) {
    try {
      query = query.runTranscript(transcript, Ledger.CostModel.initialCostModel());
    } catch (e) {
      return `NO: ${e instanceof Error ? e.message : String(e)}`;
    }
  }
  return "yes";
}

// The runtime's query context crosses into the ledger package's own classes through bytes.
function ledgerQuery(ctx: VaultContext): Ledger.QueryContext {
  const state = Ledger.StateValue.decode(stateOf(ctx).state.encode());
  return new Ledger.QueryContext(new Ledger.ChargedState(state), VAULT_ADDRESS);
}

// A trace entry is labelled with the circuit the context was made for, whatever ran, so
// the vault's call is told apart from the Signet signer's by its address.
function vaultCallOf(run: VaultRun): VaultContext["callProofDataTrace"][number] {
  const call = run.context.callProofDataTrace
    .filter((traced) => traced.contractAddress === VAULT_ADDRESS)
    .at(-1);
  if (!call) throw new Error("expected a vault call in the run");
  return call;
}

/**
 * The Signet signer's deployed state as a cross-contract callee: its initial state with the
 * shipped verifier keys, which the runtime matches against the callee module's own.
 *
 * @returns The signer's state.
 */
async function deployedSignetState(): Promise<ContractState> {
  const signet = new SignetSigner.Contract({});
  const { currentContractState } = await signet.initialState(
    createConstructorContext(undefined, CPK),
  );
  const state = ContractState.deserialize(currentContractState.serialize());
  for (const [circuitId, signature] of Object.entries(SignetSigner.circuitSignatures)) {
    if (!signature.provable) continue;
    const operation = new ContractOperation();
    operation.verifierKey = readFileSync(
      new URL(`../src/managed/SignetSigner/keys/${circuitId}.verifier`, import.meta.url),
    );
    state.setOperation(circuitId, operation);
  }
  return state;
}

/**
 * A surrendered vault coin.
 *
 * @param value - Its value.
 * @param color - Its colour.
 * @param nonce - Its nonce, distinct per coin a threaded context receives.
 * @returns The coin.
 */
export const coin = (
  value: bigint,
  color: Uint8Array,
  nonce: Uint8Array,
): EncodedShieldedCoinInfo => ({ nonce, color, value });

/**
 * `length` bytes, each `fill`.
 *
 * @param length - How many bytes.
 * @param fill - The value of each.
 * @returns The bytes.
 */
export const bytes = (length: number, fill: number): Uint8Array =>
  new Uint8Array(length).fill(fill);

/** The coin public key of every simulated caller, where ownPublicKey() mints. */
export const CPK = "c0".repeat(32);
/**
 * The simulated vault's contract address, fixed because the request ids cover it, and
 * whether a raced complete lands within its declared gas varies with the request ids.
 */
export const VAULT_ADDRESS = "5a".repeat(32);
/** The Signet signer's contract address the vault seals in. */
export const SIGNET_ADDRESS = "5e".repeat(32);
/** The deployer's secret, which every test also calls as. */
export const SECRET_KEY = bytes(32, 7);
/** The test MPC's response secret. */
export const MPC_RESPONSE_SECRET = bytes(32, 0x42);
/** The response key initialise() pins. */
export const MPC_RESPONSE_KEY = secp256k1PublicKeyOf(MPC_RESPONSE_SECRET);
/** The MPC key version initialise() pins. */
export const MPC_KEY_VERSION = 2n;
/** The EVM height initialise() sets the last seen counter to. */
export const EVM_START_HEIGHT = 100n;
/** The height a fresh attestation is observed at: above every stamp. */
export const ATTESTED_HEIGHT = 101n;
/** The EIP-155 chain id initialise() pins. */
export const CHAIN_ID = 11155111n;
/** The vault's EVM address. */
export const VAULT_EVM = bytes(20, 0xee);
/** The pinned Uniswap router. */
export const ROUTER = bytes(20, 0x11);
/** The ERC20 the tests deposit, withdraw and sell. */
export const ERC20 = bytes(20, 0xaa);
/** The ERC20 a swap buys. */
export const ERC20_OUT = bytes(20, 0xbb);
/** The pinned stata underlying, which a supply surrenders. */
export const STATA_UNDERLYING = bytes(20, 0xdd);
/** The pinned stata wrapper, which a redeem surrenders. */
export const STATA_TOKEN = bytes(20, 0xcc);
/** A withdrawal's EVM destination. */
export const DEST_EVM = bytes(20, 0x77);
/** The fees addAllowedToken() gives {@link ERC20} and {@link ERC20_OUT}. */
export const TOKEN_FEES = { withdraw: 11n, swap: 13n, supply: 17n, redeem: 19n };
/** The fees initialise() gives {@link STATA_UNDERLYING}. */
export const STATA_UNDERLYING_FEES = { withdraw: 31n, swap: 37n, supply: 41n, redeem: 43n };
/** The fees initialise() gives {@link STATA_TOKEN}. */
export const STATA_TOKEN_FEES = { withdraw: 53n, swap: 59n, supply: 61n, redeem: 67n };
/** The fee recipient's coin public key. */
export const FEE_RECIPIENT_CPK = bytes(32, 0xfe);
/** The fee recipient's encryption public key. */
export const FEE_RECIPIENT_EPK = bytes(32, 0xef);
/** The amount every request moves. */
export const AMOUNT = 1_000_000n;
/** The gas envelope of every deposit. */
export const DEPOSIT_GAS = {
  gasLimit: 100_000n,
  maxFeePerGas: 30_000_000_000n,
  maxPriorityFeePerGas: 2_000_000_000n,
};
/** The most a swap sells. */
export const SWAP_AMOUNT_IN_MAX = AMOUNT;
/** What an executed swap is attested to have sold. */
export const SWAP_AMOUNT_IN_SPENT = 990_000n;
/** Every swap's request. */
export const SWAP = {
  erc20AddressIn: ERC20,
  erc20AddressOut: ERC20_OUT,
  fee: 500n,
  amountOut: 995_000n,
  amountInMaximum: SWAP_AMOUNT_IN_MAX,
};
/** The vault token colour of {@link ERC20}. */
export const ERC20_COLOUR = hexToBytes(
  rawTokenType(pureCircuits.vaultTokenDomainSeparator(ERC20), VAULT_ADDRESS),
);
/** The vault token colour of {@link STATA_UNDERLYING}. */
export const STATA_UNDERLYING_COLOUR = hexToBytes(
  rawTokenType(pureCircuits.vaultTokenDomainSeparator(STATA_UNDERLYING), VAULT_ADDRESS),
);
/** The vault token colour of {@link STATA_TOKEN}. */
export const STATA_TOKEN_COLOUR = hexToBytes(
  rawTokenType(pureCircuits.vaultTokenDomainSeparator(STATA_TOKEN), VAULT_ADDRESS),
);
/** The nonce every settle mints under. */
export const MINT_NONCE = bytes(32, 0x2e);
/** The nonce a swap's change is minted under. */
export const CHANGE_NONCE = bytes(32, 0x2f);
/** A deposit's recipient argument naming none: the mint goes to the caller. */
export const CALLER_RECIPIENT = {
  is_some: false,
  value: {
    is_left: true,
    left: { bytes: new Uint8Array(32) },
    right: { bytes: new Uint8Array(32) },
  },
};

/** The output an executed request of each action is attested with, serialised as the MPC does. */
export const EXECUTED_OUTPUT: Record<Action, Uint8Array> = {
  [Action.deposit]: serializeRespondOutput(pureCircuits.vaultOutputSchema(), { success: true }),
  [Action.withdraw]: serializeRespondOutput(pureCircuits.vaultOutputSchema(), { success: true }),
  [Action.approve]: serializeRespondOutput(pureCircuits.vaultOutputSchema(), { success: true }),
  [Action.swap]: serializeRespondOutput(pureCircuits.swapOutputSchema(), {
    amountIn: SWAP_AMOUNT_IN_SPENT,
  }),
  [Action.supply]: serializeRespondOutput(pureCircuits.supplyOutputSchema(), { shares: AMOUNT }),
  [Action.redeem]: serializeRespondOutput(pureCircuits.redeemOutputSchema(), { assets: AMOUNT }),
  [Action.replaceNonce]: serializeRespondOutput(pureCircuits.replaceNonceOutputSchema(), {}),
};
