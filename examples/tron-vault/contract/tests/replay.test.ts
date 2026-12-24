// Transactions built against one ledger state land in whichever order the chain takes them:
// each test proves two calls on one state and lands the second on the state the first left.

import type { CircuitResults, EncodedShieldedCoinInfo } from "@midnightntwrk/compact-runtime-v1";
import type { ChargedState } from "@midnightntwrk/onchain-runtime-v4";
import { OutputKind } from "@sig-net/midnight";
import { describe, expect, it } from "vitest";

import {
  ApproveSpender,
  type Contract,
  ledger,
  type TxFields,
  type TxWindow,
  type VaultPrivateState,
} from "../src/index.ts";
import {
  asCaller,
  BASE_WINDOW,
  bytes,
  CALLER_RECIPIENT,
  deployPairVault,
  DEPOSIT,
  landAfter,
  landsWithinDeclaredGas,
  MINT_NONCE,
  OTHER_SECRET_KEY,
  OUTPUT_EMPTY,
  OUTPUT_IGNORED_BOOL,
  PAIR_REDEEM,
  PAIR_REDEEM_COIN,
  PAIR_SUPPLY,
  PAIR_SUPPLY_COIN,
  PAIR_UNDERLYING,
  READ_CONFLICT,
  respond,
  SECRET_KEY,
  stateOf,
  SWAP,
  SWAP_COIN,
  SWAP_ROUTER,
  TRON_START_HEIGHT,
  TRON_TX,
  type VaultContext,
  vaultContext,
  WITHDRAW,
  WITHDRAW_COIN,
} from "./vault-simulator.ts";

describe("two transactions proved against one state both land", () => {
  it.each(DIFFERENT_STARTS_CASES)(
    "$name: both land, numbered with the highest attested height, which they leave unchanged",
    async ({ first, second }) => {
      const { contract, ctx } = await deployRoutedPairVault();
      const firstRun = await first(contract, ctx);
      const secondRun = await second(contract, ctx);

      const bothLanded = ledger(landAfter(stateOf(firstRun.context), secondRun));
      expect(bothLanded.lastSeen.lookup(firstRun.result)).toBe(TRON_START_HEIGHT);
      expect(bothLanded.lastSeen.lookup(secondRun.result)).toBe(TRON_START_HEIGHT);
      expect(bothLanded.lastSeen.read()).toBe(TRON_START_HEIGHT);
      expect(bothLanded.requests.size()).toBe(2n);

      const otherOrder = ledger(landAfter(stateOf(secondRun.context), firstRun));
      expect(otherOrder.lastSeen.size()).toBe(2n);
      expect(otherOrder.lastSeen.read()).toBe(TRON_START_HEIGHT);
    },
  );

  it("a start is numbered with the height recorded when it lands, whichever proof came first", async () => {
    const { contract, ctx } = await deployPairVault();
    const open = await startDeposit(contract, ctx, 1n);
    const attested = await contract.circuits.recordAttestation(
      open.context,
      respond(open.result, OutputKind.failed, OUTPUT_EMPTY, 6_000n),
    );
    const started = await startDeposit(contract, open.context, 2n);

    const attestationFirst = ledger(landAfter(stateOf(attested.context), started));
    expect(attestationFirst.lastSeen.lookup(started.result)).toBe(6_000n);
    expect(attestationFirst.lastSeen.read()).toBe(6_000n);

    const startFirst = ledger(landAfter(stateOf(started.context), attested));
    expect(startFirst.lastSeen.lookup(started.result)).toBe(TRON_START_HEIGHT);
    expect(startFirst.lastSeen.read()).toBe(6_000n);
  });

  it("two attestations raise the height to the higher of theirs in either order", async () => {
    const { contract, ctx } = await deployPairVault();
    const { open, firstId, secondId } = await twoOpenDeposits(contract, ctx);
    const high = await contract.circuits.recordAttestation(
      open,
      respond(firstId, OutputKind.failed, OUTPUT_EMPTY, 6_000n),
    );
    const low = await contract.circuits.recordAttestation(
      open,
      respond(secondId, OutputKind.failed, OUTPUT_EMPTY, 5_500n),
    );

    const highFirst = ledger(landAfter(stateOf(high.context), low));
    expect(highFirst.lastSeen.read()).toBe(6_000n);
    expect(highFirst.attestations.lookup(secondId).outputKind).toBe(OutputKind.failed);

    const lowFirst = ledger(landAfter(stateOf(low.context), high));
    expect(lowFirst.lastSeen.read()).toBe(6_000n);
    expect(lowFirst.attestations.lookup(firstId).outputKind).toBe(OutputKind.failed);
  });

  it("two completes both land and leave no key of either request", async () => {
    const { contract, ctx } = await deployPairVault();
    const { attested, firstId, secondId } = await twoAttestedDeposits(contract, ctx);
    const first = await completeDeposit(contract, attested, firstId);
    const second = await completeDeposit(contract, attested, secondId);

    const bothLanded = ledger(landAfter(stateOf(first.context), second));
    expect(bothLanded.requests.size()).toBe(0n);
    expect(bothLanded.attestations.size()).toBe(0n);
    expect(bothLanded.lastSeen.size()).toBe(0n);
    expect(bothLanded.lastSeen.read()).toBe(6_000n);
  });
});

describe("two starts of one request conflict, whichever lands first", () => {
  it.each(SAME_REQUEST_CASES)("$name", async ({ first, second }) => {
    const { contract, ctx } = await deployRoutedPairVault();
    const firstRun = await first(contract, ctx);
    const secondRun = await second(contract, ctx);
    expect(firstRun.result).toEqual(secondRun.result);

    expect(() => landAfter(stateOf(firstRun.context), secondRun)).toThrow(READ_CONFLICT);
    expect(() => landAfter(stateOf(secondRun.context), firstRun)).toThrow(READ_CONFLICT);
  });
});

// The ledger charges a write by the shape of the map it changes, so a transaction built
// before another one changed the same map can need more gas than it declared. Each row proves
// two deposits' calls of one step on one state and lands the second after the first.
// On a CI runner a row that opens 40 other requests takes 3 to 5 s, against vitest's default
// timeout of 5 s.
describe("gas declared against the state a transaction was built on", { timeout: 30_000 }, () => {
  it.each(DECLARED_GAS_CASES)(
    "$step, $vault: the second lands within its declared gas: $withinDeclaredGas",
    async ({ step, vault, withinDeclaredGas }) => {
      const { builtOn, first, second } = await raceOneStep(step, vault);

      expect(landsWithinDeclaredGas(builtOn, stateOf(first.context), second)).toBe(
        withinDeclaredGas,
      );
    },
  );
});

/** A step of a request's life that two transactions race on. */
enum Step {
  Start = "start",
  AttestationRaisingHigher = "attestation raising above the first",
  AttestationRaisingLower = "attestation raising below the first",
  Complete = "complete",
}

/** The vault state two racing transactions are built on. */
enum VaultState {
  Empty = "no other request open",
  OtherRequestsOpen = "40 other requests open",
}

interface DeclaredGasCase {
  step: Step;
  vault: VaultState;
  withinDeclaredGas: boolean;
}

// What landsWithinDeclaredGas measured for each row.
const DECLARED_GAS_CASES: DeclaredGasCase[] = [
  { step: Step.Start, vault: VaultState.Empty, withinDeclaredGas: true },
  { step: Step.Start, vault: VaultState.OtherRequestsOpen, withinDeclaredGas: true },
  { step: Step.AttestationRaisingHigher, vault: VaultState.Empty, withinDeclaredGas: true },
  {
    step: Step.AttestationRaisingHigher,
    vault: VaultState.OtherRequestsOpen,
    withinDeclaredGas: true,
  },
  { step: Step.AttestationRaisingLower, vault: VaultState.Empty, withinDeclaredGas: true },
  {
    step: Step.AttestationRaisingLower,
    vault: VaultState.OtherRequestsOpen,
    withinDeclaredGas: true,
  },
  { step: Step.Complete, vault: VaultState.Empty, withinDeclaredGas: true },
  { step: Step.Complete, vault: VaultState.OtherRequestsOpen, withinDeclaredGas: true },
];

const OTHER_OPEN_REQUESTS = 40n;

/**
 * Two deposits' calls of `step`, proved on one state of a vault in `vault`.
 *
 * @returns The state both were built on and the two runs.
 */
async function raceOneStep(
  step: Step,
  vault: VaultState,
): Promise<{
  builtOn: ChargedState;
  first: { context: VaultContext };
  second: { context: VaultContext };
}> {
  const { contract, ctx } = await deployPairVault();
  let base = ctx;
  if (vault === VaultState.OtherRequestsOpen) {
    for (let offset = 100n; offset < 100n + OTHER_OPEN_REQUESTS; offset += 1n) {
      base = (await startDeposit(contract, base, offset)).context;
    }
  }
  base = vaultContext(stateOf(base), SECRET_KEY);

  switch (step) {
    case Step.Start:
      return {
        builtOn: stateOf(base),
        first: await startDeposit(contract, base, 1n),
        second: await startDeposit(contract, base, 2n),
      };
    case Step.AttestationRaisingHigher:
    case Step.AttestationRaisingLower: {
      const { open, firstId, secondId } = await twoOpenDeposits(contract, base);
      const [firstHeight, secondHeight] =
        step === Step.AttestationRaisingHigher ? [5_500n, 6_000n] : [6_000n, 5_500n];
      return {
        builtOn: stateOf(open),
        first: await contract.circuits.recordAttestation(
          open,
          respond(firstId, OutputKind.failed, OUTPUT_EMPTY, firstHeight),
        ),
        second: await contract.circuits.recordAttestation(
          open,
          respond(secondId, OutputKind.failed, OUTPUT_EMPTY, secondHeight),
        ),
      };
    }
    case Step.Complete: {
      const { attested, firstId, secondId } = await twoAttestedDeposits(contract, base);
      return {
        builtOn: stateOf(attested),
        first: await completeDeposit(contract, attested, firstId),
        second: await completeDeposit(contract, attested, secondId),
      };
    }
  }
}

/**
 * Two deposits started one after the other, as separate transactions.
 *
 * @returns A fresh context over the state both left, and their request ids.
 */
async function twoOpenDeposits(
  contract: Contract<VaultPrivateState>,
  ctx: VaultContext,
): Promise<{ open: VaultContext; firstId: Uint8Array; secondId: Uint8Array }> {
  const first = await startDeposit(contract, ctx, 1n);
  const second = await startDeposit(contract, first.context, 2n);
  return {
    open: vaultContext(stateOf(second.context), SECRET_KEY),
    firstId: first.result,
    secondId: second.result,
  };
}

/**
 * {@link twoOpenDeposits} with a failed attestation of each recorded, at 6000 then 5500.
 *
 * @returns A fresh context over the state the attestations left, and the request ids.
 */
async function twoAttestedDeposits(
  contract: Contract<VaultPrivateState>,
  ctx: VaultContext,
): Promise<{ attested: VaultContext; firstId: Uint8Array; secondId: Uint8Array }> {
  const { open, firstId, secondId } = await twoOpenDeposits(contract, ctx);
  let attested = (
    await contract.circuits.recordAttestation(
      open,
      respond(firstId, OutputKind.failed, OUTPUT_EMPTY, 6_000n),
    )
  ).context;
  attested = (
    await contract.circuits.recordAttestation(
      attested,
      respond(secondId, OutputKind.failed, OUTPUT_EMPTY, 5_500n),
    )
  ).context;
  return { attested: vaultContext(stateOf(attested), SECRET_KEY), firstId, secondId };
}

/** {@link DEPOSIT} in {@link TRON_TX} with its timestamp moved by `offset`. */
function startDeposit(
  contract: Contract<VaultPrivateState>,
  ctx: VaultContext,
  offset: bigint,
): Promise<CircuitResults<VaultPrivateState, Uint8Array>> {
  const tronTx: TxFields = { ...TRON_TX, timestamp: TRON_TX.timestamp + offset };
  return contract.circuits.startDeposit(ctx, tronTx, DEPOSIT);
}

/** Completes the deposit on its failed verdict. */
function completeDeposit(
  contract: Contract<VaultPrivateState>,
  ctx: VaultContext,
  requestId: Uint8Array,
): Promise<CircuitResults<VaultPrivateState, []>> {
  return contract.circuits.completeDeposit(
    ctx,
    requestId,
    OUTPUT_IGNORED_BOOL,
    MINT_NONCE,
    CALLER_RECIPIENT,
  );
}

/**
 * A pair vault with {@link SWAP_ROUTER} set, so that every start of the tables below admits it.
 *
 * @returns The contract and a fresh context over the routed state.
 */
async function deployRoutedPairVault(): Promise<{
  contract: Contract<VaultPrivateState>;
  ctx: VaultContext;
}> {
  const { contract, ctx } = await deployPairVault();
  const routed = (await contract.circuits.setSwapRouter(ctx, SWAP_ROUTER)).context;
  return { contract, ctx: vaultContext(stateOf(routed), SECRET_KEY) };
}

interface StartPairCase {
  name: string;
  first: StartCall;
  second: StartCall;
}

type StartCall = (
  contract: Contract<VaultPrivateState>,
  ctx: VaultContext,
) => Promise<CircuitResults<VaultPrivateState, Uint8Array>>;

const LATER_WINDOW: TxWindow = { ...BASE_WINDOW, timestamp: BASE_WINDOW.timestamp + 1n };

const WITHDRAW_COPY_COIN: EncodedShieldedCoinInfo = { ...WITHDRAW_COIN, nonce: bytes(32, 0x1c) };
const SWAP_COPY_COIN: EncodedShieldedCoinInfo = { ...SWAP_COIN, nonce: bytes(32, 0x1f) };
const PAIR_SUPPLY_COPY_COIN: EncodedShieldedCoinInfo = {
  ...PAIR_SUPPLY_COIN,
  nonce: bytes(32, 0x1d),
};
const PAIR_REDEEM_COPY_COIN: EncodedShieldedCoinInfo = {
  ...PAIR_REDEEM_COIN,
  nonce: bytes(32, 0x1e),
};

// A second start differs from the first only in its window's timestamp, which the request id
// covers, and is made by a stranger wherever the circuit admits one.
const DIFFERENT_STARTS_CASES: StartPairCase[] = [
  {
    name: "startDeposit, depositor and stranger",
    first: (contract, ctx) => contract.circuits.startDeposit(ctx, TRON_TX, DEPOSIT),
    second: (contract, ctx) =>
      contract.circuits.startDeposit(
        asCaller(ctx, OTHER_SECRET_KEY),
        { ...TRON_TX, timestamp: LATER_WINDOW.timestamp },
        DEPOSIT,
      ),
  },
  {
    name: "startWithdraw, withdrawer and stranger",
    first: (contract, ctx) =>
      contract.circuits.startWithdraw(ctx, WITHDRAW, BASE_WINDOW, WITHDRAW_COIN),
    second: (contract, ctx) =>
      contract.circuits.startWithdraw(
        asCaller(ctx, OTHER_SECRET_KEY),
        WITHDRAW,
        LATER_WINDOW,
        WITHDRAW_COPY_COIN,
      ),
  },
  {
    name: "startSwap, swapper and stranger",
    first: (contract, ctx) => contract.circuits.startSwap(ctx, SWAP, BASE_WINDOW, SWAP_COIN),
    second: (contract, ctx) =>
      contract.circuits.startSwap(
        asCaller(ctx, OTHER_SECRET_KEY),
        SWAP,
        LATER_WINDOW,
        SWAP_COPY_COIN,
      ),
  },
  {
    name: "startApprove, twice by the deployer",
    first: (contract, ctx) =>
      contract.circuits.startApprove(
        ctx,
        BASE_WINDOW,
        PAIR_UNDERLYING,
        ApproveSpender.lendShareToken,
      ),
    second: (contract, ctx) =>
      contract.circuits.startApprove(
        ctx,
        LATER_WINDOW,
        PAIR_UNDERLYING,
        ApproveSpender.lendShareToken,
      ),
  },
  {
    name: "startSupply, supplier and stranger",
    first: (contract, ctx) =>
      contract.circuits.startSupply(ctx, PAIR_SUPPLY, BASE_WINDOW, PAIR_SUPPLY_COIN),
    second: (contract, ctx) =>
      contract.circuits.startSupply(
        asCaller(ctx, OTHER_SECRET_KEY),
        PAIR_SUPPLY,
        LATER_WINDOW,
        PAIR_SUPPLY_COPY_COIN,
      ),
  },
  {
    name: "startRedeem, redeemer and stranger",
    first: (contract, ctx) =>
      contract.circuits.startRedeem(ctx, PAIR_REDEEM, BASE_WINDOW, PAIR_REDEEM_COIN),
    second: (contract, ctx) =>
      contract.circuits.startRedeem(
        asCaller(ctx, OTHER_SECRET_KEY),
        PAIR_REDEEM,
        LATER_WINDOW,
        PAIR_REDEEM_COPY_COIN,
      ),
  },
];

// The second start names the same request with another coin and by a stranger, except an
// approval, which only the deployer starts and which carries no coin.
const SAME_REQUEST_CASES: StartPairCase[] = [
  {
    name: "startWithdraw, withdrawer and stranger",
    first: (contract, ctx) =>
      contract.circuits.startWithdraw(ctx, WITHDRAW, BASE_WINDOW, WITHDRAW_COIN),
    second: (contract, ctx) =>
      contract.circuits.startWithdraw(
        asCaller(ctx, OTHER_SECRET_KEY),
        WITHDRAW,
        BASE_WINDOW,
        WITHDRAW_COPY_COIN,
      ),
  },
  {
    name: "startSwap, swapper and stranger",
    first: (contract, ctx) => contract.circuits.startSwap(ctx, SWAP, BASE_WINDOW, SWAP_COIN),
    second: (contract, ctx) =>
      contract.circuits.startSwap(
        asCaller(ctx, OTHER_SECRET_KEY),
        SWAP,
        BASE_WINDOW,
        SWAP_COPY_COIN,
      ),
  },
  {
    name: "startApprove, twice by the deployer",
    first: (contract, ctx) =>
      contract.circuits.startApprove(
        ctx,
        BASE_WINDOW,
        PAIR_UNDERLYING,
        ApproveSpender.lendShareToken,
      ),
    second: (contract, ctx) =>
      contract.circuits.startApprove(
        ctx,
        BASE_WINDOW,
        PAIR_UNDERLYING,
        ApproveSpender.lendShareToken,
      ),
  },
  {
    name: "startSupply, supplier and stranger",
    first: (contract, ctx) =>
      contract.circuits.startSupply(ctx, PAIR_SUPPLY, BASE_WINDOW, PAIR_SUPPLY_COIN),
    second: (contract, ctx) =>
      contract.circuits.startSupply(
        asCaller(ctx, OTHER_SECRET_KEY),
        PAIR_SUPPLY,
        BASE_WINDOW,
        PAIR_SUPPLY_COPY_COIN,
      ),
  },
  {
    name: "startRedeem, redeemer and stranger",
    first: (contract, ctx) =>
      contract.circuits.startRedeem(ctx, PAIR_REDEEM, BASE_WINDOW, PAIR_REDEEM_COIN),
    second: (contract, ctx) =>
      contract.circuits.startRedeem(
        asCaller(ctx, OTHER_SECRET_KEY),
        PAIR_REDEEM,
        BASE_WINDOW,
        PAIR_REDEEM_COPY_COIN,
      ),
  },
];
