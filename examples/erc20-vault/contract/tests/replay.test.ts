// Two clients that build a transaction each against one ledger state: whether the second
// still lands once the first has, and whether it lands within the gas its builder declared.

import { OutputKind } from "@sig-net/midnight";
import { describe, expect, it } from "vitest";

import { Action, type Contract, type VaultPrivateState } from "../src/index.ts";
import {
  completeRequest,
  deployInitialisedVault,
  EVM_START_HEIGHT,
  EXECUTED_OUTPUT,
  freshContext,
  landAfter,
  landsWithinDeclaredGas,
  ledgerOf,
  openRequest,
  respond,
  sendCall,
  sentUnder,
  startRequest,
  type VaultContext,
  type VaultRun,
} from "./vault-simulator.ts";

// The step tables are read when the describes collect, so they precede them.

// The ledger's message for a transcript that exceeds the gas it declared.
const OUT_OF_GAS = "NO: ran out of gas budget";

enum Step {
  Start = "withdrawal start",
  DepositStart = "deposit start",
  Send = "withdrawal send",
  AttestationBelowFirst = "attestation, at a height below the first's,",
  AttestationAboveFirst = "attestation, at a height above the first's,",
  Complete = "withdrawal complete",
}

enum VaultState {
  Empty = "a vault with no other request",
  OthersOpen = "a vault with 40 other withdrawals open",
}

describe("two transactions proved against one state both land", () => {
  it("two withdrawal starts take the next two nonces and advance the counter past both", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const first = await startRequest(contract, freshContext(ctx), Action.withdraw, 1n);
    const second = await startRequest(contract, freshContext(ctx), Action.withdraw, 2n);

    const state = ledgerOf(landAfter(landAfter(ctx, first), second));

    expect(state.vaultNonces.lookup(1n)).toBe(0n);
    expect(state.vaultNonces.lookup(2n)).toBe(1n);
    expect(state.vaultNonces.read()).toBe(2n);
  });

  it("two deposit starts are both stamped with the attested height, which stays", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const first = await openRequest(contract, freshContext(ctx), Action.deposit, 1n);
    const second = await openRequest(contract, freshContext(ctx), Action.deposit, 2n);

    const state = ledgerOf(landAfter(landAfter(ctx, first), second));

    expect(state.lastSeen.lookup(first.requestId)).toBe(EVM_START_HEIGHT);
    expect(state.lastSeen.lookup(second.requestId)).toBe(EVM_START_HEIGHT);
    expect(state.lastSeen.read()).toBe(EVM_START_HEIGHT);
  });

  it("two withdrawal sends are both stamped with the attested height, which stays", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const started = await startBoth(contract, ctx);
    const first = await sendCall(contract, freshContext(started), Action.withdraw, 1n);
    const second = await sendCall(contract, freshContext(started), Action.withdraw, 2n);

    const state = ledgerOf(landAfter(landAfter(started, first), second));

    expect([...state.lastSeen].map(([, height]) => height)).toEqual([
      EVM_START_HEIGHT,
      EVM_START_HEIGHT,
    ]);
    expect(state.lastSeen.read()).toBe(EVM_START_HEIGHT);
    expect(state.vaultNonces.read()).toBe(2n);
  });

  it("a send that lands after an attestation raised the height is stamped with the raised height", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const started = await startBoth(contract, ctx);
    const first = await sendCall(contract, freshContext(started), Action.withdraw, 1n);
    const second = await sendCall(contract, freshContext(started), Action.withdraw, 2n);
    const firstSent = landAfter(started, first);
    const firstId = sentUnder(ledgerOf(firstSent), 1n);
    const attested = await contract.circuits.recordAttestation(
      freshContext(firstSent),
      respond(firstId, OutputKind.executed, EXECUTED_OUTPUT[Action.withdraw], 150n),
    );

    const state = ledgerOf(landAfter(landAfter(firstSent, attested), second));

    expect(state.lastSeen.lookup(firstId)).toBe(EVM_START_HEIGHT);
    expect([...state.lastSeen].map(([, height]) => height)).toContain(150n);
    expect(state.lastSeen.read()).toBe(150n);
  });

  it.each([
    { order: "the higher first", firstHeight: 150n, secondHeight: 120n },
    { order: "the lower first", firstHeight: 120n, secondHeight: 150n },
  ])(
    "two attestations land with $order, and the counter keeps the higher",
    async ({ firstHeight, secondHeight }) => {
      const { contract, ctx } = await deployInitialisedVault();
      const { context: open, requestIds } = await openBoth(contract, ctx);
      const first = await contract.circuits.recordAttestation(
        freshContext(open),
        respond(requestIds[0], OutputKind.executed, EXECUTED_OUTPUT[Action.withdraw], firstHeight),
      );
      const second = await contract.circuits.recordAttestation(
        freshContext(open),
        respond(requestIds[1], OutputKind.executed, EXECUTED_OUTPUT[Action.withdraw], secondHeight),
      );

      const state = ledgerOf(landAfter(landAfter(open, first), second));

      expect(state.attestations.size()).toBe(2n);
      expect(state.lastSeen.read()).toBe(150n);
    },
  );

  it("two withdrawal completes land and leave no key of either request", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const attested = await attestBoth(contract, ctx);
    const first = await completeRequest(
      contract,
      freshContext(attested.context),
      Action.withdraw,
      attested.requestIds[0],
      true,
    );
    const second = await completeRequest(
      contract,
      freshContext(attested.context),
      Action.withdraw,
      attested.requestIds[1],
      true,
    );

    const state = ledgerOf(landAfter(landAfter(attested.context, first), second));

    expect(state.vaultNonces.size()).toBe(0n);
    expect(state.lastSeen.size()).toBe(0n);
    expect(state.sentRequests.size()).toBe(0n);
    expect(state.attestations.size()).toBe(0n);
    expect(state.vaultNonces.read()).toBe(2n);
  });
});

// On a CI runner a row that opens 40 other withdrawals takes 3 to 5 s, against vitest's default
// timeout of 5 s.
describe("gas declared against the state a transaction was built on", { timeout: 30_000 }, () => {
  it.each([
    { step: Step.Start, state: VaultState.Empty, lands: OUT_OF_GAS },
    { step: Step.DepositStart, state: VaultState.Empty, lands: OUT_OF_GAS },
    { step: Step.Send, state: VaultState.Empty, lands: OUT_OF_GAS },
    { step: Step.AttestationBelowFirst, state: VaultState.Empty, lands: OUT_OF_GAS },
    { step: Step.AttestationAboveFirst, state: VaultState.Empty, lands: "yes" },
    { step: Step.Complete, state: VaultState.Empty, lands: OUT_OF_GAS },
    { step: Step.Start, state: VaultState.OthersOpen, lands: OUT_OF_GAS },
    { step: Step.DepositStart, state: VaultState.OthersOpen, lands: OUT_OF_GAS },
    { step: Step.Send, state: VaultState.OthersOpen, lands: OUT_OF_GAS },
    { step: Step.AttestationBelowFirst, state: VaultState.OthersOpen, lands: "yes" },
    { step: Step.AttestationAboveFirst, state: VaultState.OthersOpen, lands: "yes" },
    { step: Step.Complete, state: VaultState.OthersOpen, lands: "yes" },
  ])(
    "the second $step on $state lands within its declared gas: $lands",
    async ({ step, state, lands }) => {
      const { contract, ctx } = await deployInitialisedVault();
      const vault = state === VaultState.Empty ? ctx : await withOthersOpen(contract, ctx);
      const { builtOn, first, second } = await racedPair(contract, vault, step);

      expect(landsWithinDeclaredGas(builtOn, landAfter(builtOn, first), second)).toBe(lands);
    },
  );
});

// Opens the 40 other withdrawals, under indexes no raced request uses, each on a fresh
// context: a context threaded through every call slows with each call it carries.
async function withOthersOpen(
  contract: Contract<VaultPrivateState>,
  ctx: VaultContext,
): Promise<VaultContext> {
  let next = ctx;
  for (let n = 100n; n < 140n; n++) {
    next = freshContext((await openRequest(contract, next, Action.withdraw, n)).context);
  }
  return next;
}

// Two calls of `step` built on one state, which holds what the step needs of requests 1
// and 2.
async function racedPair(
  contract: Contract<VaultPrivateState>,
  vault: VaultContext,
  step: Step,
): Promise<{ builtOn: VaultContext; first: VaultRun; second: VaultRun }> {
  switch (step) {
    case Step.Start:
    case Step.DepositStart: {
      const action = step === Step.Start ? Action.withdraw : Action.deposit;
      return {
        builtOn: vault,
        first: await startRequest(contract, freshContext(vault), action, 1n),
        second: await startRequest(contract, freshContext(vault), action, 2n),
      };
    }
    case Step.Send: {
      const started = await startBoth(contract, vault);
      return {
        builtOn: started,
        first: await sendCall(contract, freshContext(started), Action.withdraw, 1n),
        second: await sendCall(contract, freshContext(started), Action.withdraw, 2n),
      };
    }
    case Step.AttestationBelowFirst:
    case Step.AttestationAboveFirst: {
      const [firstHeight, secondHeight] =
        step === Step.AttestationBelowFirst ? [150n, 120n] : [120n, 150n];
      const { context: open, requestIds } = await openBoth(contract, vault);
      return {
        builtOn: open,
        first: await contract.circuits.recordAttestation(
          freshContext(open),
          respond(
            requestIds[0],
            OutputKind.executed,
            EXECUTED_OUTPUT[Action.withdraw],
            firstHeight,
          ),
        ),
        second: await contract.circuits.recordAttestation(
          freshContext(open),
          respond(
            requestIds[1],
            OutputKind.executed,
            EXECUTED_OUTPUT[Action.withdraw],
            secondHeight,
          ),
        ),
      };
    }
    case Step.Complete: {
      const { context: attested, requestIds } = await attestBoth(contract, vault);
      return {
        builtOn: attested,
        first: await completeRequest(
          contract,
          freshContext(attested),
          Action.withdraw,
          requestIds[0],
          true,
        ),
        second: await completeRequest(
          contract,
          freshContext(attested),
          Action.withdraw,
          requestIds[1],
          true,
        ),
      };
    }
  }
}

// Withdrawals 1 and 2 started, each surrendering a coin of its own.
async function startBoth(
  contract: Contract<VaultPrivateState>,
  ctx: VaultContext,
): Promise<VaultContext> {
  const first = await startRequest(contract, ctx, Action.withdraw, 1n);
  return (await startRequest(contract, first.context, Action.withdraw, 2n)).context;
}

// Withdrawals 1 and 2 sent.
async function openBoth(
  contract: Contract<VaultPrivateState>,
  ctx: VaultContext,
): Promise<{ context: VaultContext; requestIds: [Uint8Array, Uint8Array] }> {
  const first = await openRequest(contract, ctx, Action.withdraw, 1n);
  const second = await openRequest(contract, first.context, Action.withdraw, 2n);
  return { context: second.context, requestIds: [first.requestId, second.requestId] };
}

// Withdrawals 1 and 2 sent, and each one's executed attestation recorded.
async function attestBoth(
  contract: Contract<VaultPrivateState>,
  ctx: VaultContext,
): Promise<{ context: VaultContext; requestIds: [Uint8Array, Uint8Array] }> {
  const { context: open, requestIds } = await openBoth(contract, ctx);
  let next = open;
  for (const requestId of requestIds) {
    next = (
      await contract.circuits.recordAttestation(
        next,
        respond(requestId, OutputKind.executed, EXECUTED_OUTPUT[Action.withdraw], 150n),
      )
    ).context;
  }
  return { context: next, requestIds };
}
