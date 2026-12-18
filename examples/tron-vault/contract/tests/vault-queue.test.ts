// Tests of the flush helpers, flushPending and flushUntil, over a fake chain. Every flush
// is built for real: the compiled flushQueue runs against the ledger state the chain
// serves, and the helpers assemble the transaction as they do live. The chain lands a
// flush by running its transcript against the state it holds at that moment, so a flush
// built on a state another flush has since changed fails its fallible section, as it does
// on a node. A flush can also land between a helper's ledger read and its build, which the
// build then runs on. Proving, balancing and fees are stand-ins.

import { readFileSync } from "node:fs";

import { ProviderFailedError, TxFailedError } from "@midnightntwrk/midnight-js/contracts";
import { CompiledContract } from "@midnightntwrk/midnight-js/protocol/v9";
import {
  createLedger9MidnightProvider,
  createLedger9WalletProvider,
  createProofProviderFromHandlers,
  FailEntirely,
  FailFallible,
  type FinalizedTxRead,
  type LedgerTransaction,
  type ProofProvider,
  SerializedContractState,
  SerializedLedgerParameters,
  SerializedZswapChainState,
  SucceedEntirely,
  type TxStatus,
} from "@midnightntwrk/midnight-js/types";
import {
  ContractCall,
  ContractState as LedgerContractState,
  CostModel,
  LedgerParameters,
  type PreProof,
  QueryContext,
  Transaction,
  type UnprovenTransaction,
  ZswapChainState,
} from "@midnightntwrk/midnight-js-protocol/v9";
import { ContractState } from "@midnightntwrk/onchain-runtime-v4";
import { bytesToHex, OutputKind, respondBidirectionalEventToCircuitInput } from "@sig-net/midnight";
import { attestRespondBidirectional } from "@sig-net/midnight/testing";
import { describe, expect, it } from "vitest";

import {
  Contract,
  createVaultPrivateState,
  type FlushItems,
  flushPending,
  flushSlots,
  flushUntil,
  ledger,
  type VaultCompiledContract,
  type VaultLedgerState,
  type VaultPrivateState,
  type VaultProviders,
  witnesses,
} from "../src/index.ts";
import {
  bytes,
  CPK,
  deployVault,
  FEE_RECIPIENT_COIN_KEY,
  FEE_RECIPIENT_ENCRYPTION_KEY,
  ledgerOf,
  MPC_KEY_VERSION,
  MPC_RESPONSE_KEY,
  MPC_RESPONSE_SECRET,
  SECRET_KEY,
  TOKEN_FEES,
  TRON_START_HEIGHT,
  USDT,
  VAULT_ADDRESS,
  VAULT_TRON,
  type VaultContext,
} from "./vault-simulator.ts";

/** One flushPending selection: the vault it flushes, the items named first, the outcome. */
interface SelectionCase {
  /** What the row shows. */
  name: string;
  /** What the vault holds. */
  vault: VaultArrangement;
  /** Positions, in `vault.queued`, of the requests flushPending is told to carry first. */
  firstQueued: number[];
  /** The slots flushPending fills. */
  carried: number;
  /** Positions, in `vault.queued`, of the requests still queued after the flush lands. */
  stillQueued: number[];
  /** How many attestations are still queued after the flush lands. */
  attestationsQueued: bigint;
}

describe("flushPending: which items a flush carries", () => {
  const SELECTION_CASES: SelectionCase[] = [
    {
      name: "carries every waiting request when they fit the width",
      vault: { ...EMPTY_VAULT, queued: 3 },
      firstQueued: [],
      carried: 3,
      stillQueued: [],
      attestationsQueued: 0n,
    },
    {
      name: "caps the flush at the width, leaving the rest queued",
      vault: { ...EMPTY_VAULT, queued: 12 },
      firstQueued: [2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
      carried: 10,
      stillQueued: [0, 1],
      attestationsQueued: 0n,
    },
    {
      name: "carries a queued attestation ahead of the requests not named first",
      vault: { ...EMPTY_VAULT, attested: 1, queued: 10 },
      firstQueued: [1, 2, 3, 4, 5, 6, 7, 8, 9],
      carried: 10,
      stillQueued: [0],
      attestationsQueued: 0n,
    },
    {
      name: "leaves a queued attestation behind when the items named first fill the width",
      vault: { ...EMPTY_VAULT, attested: 1, queued: 10 },
      firstQueued: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
      carried: 10,
      stillQueued: [],
      attestationsQueued: 1n,
    },
    {
      name: "carries an item named first twice in one slot",
      vault: { ...EMPTY_VAULT, queued: 1 },
      firstQueued: [0, 0],
      carried: 1,
      stillQueued: [],
      attestationsQueued: 0n,
    },
    {
      name: "leaves a sent request where it is",
      vault: { ...EMPTY_VAULT, open: 2, queued: 1 },
      firstQueued: [],
      carried: 1,
      stillQueued: [],
      attestationsQueued: 0n,
    },
  ];

  it.each(SELECTION_CASES)(
    "$name",
    async ({ vault, firstQueued, carried, stillQueued, attestationsQueued }) => {
      const { ctx, queuedIds, serve } = await arrangeVault(vault);
      const chain = fakeChain(serve(ctx));

      const filled = await flushPending(chain.providers, VAULT_COMPILED_CONTRACT, VAULT_ADDRESS, {
        requestIds: firstQueued.map((position) => at(queuedIds, position)),
        attestationIds: [],
      });

      expect(filled).toBe(carried);
      expect(chain.statuses).toEqual([SucceedEntirely]);
      const after = chain.ledgerNow();
      expect(queuedHex(after)).toEqual(
        stillQueued.map((position) => bytesToHex(at(queuedIds, position))).sort(),
      );
      expect(after.inputAttestationBuffer.size()).toBe(attestationsQueued);
    },
  );

  it("passes over a request named first that nothing is queued under", async () => {
    const { ctx, serve } = await arrangeVault({ ...EMPTY_VAULT, queued: 1 });
    const chain = fakeChain(serve(ctx));

    const filled = await flushPending(chain.providers, VAULT_COMPILED_CONTRACT, VAULT_ADDRESS, {
      requestIds: [UNQUEUED_ID],
      attestationIds: [UNQUEUED_ID],
    });

    expect(filled).toBe(1);
    expect(queuedHex(chain.ledgerNow())).toEqual([]);
  });

  it("carries the items named first ahead of the rest, even the one the ledger lists last", async () => {
    const { ctx, serve } = await arrangeVault({ ...EMPTY_VAULT, queued: 11 });
    const leftOutUnnamed = fakeChain(serve(ctx));
    await flushPending(leftOutUnnamed.providers, VAULT_COMPILED_CONTRACT, VAULT_ADDRESS);
    const lastListed = [...leftOutUnnamed.ledgerNow().inputRequestBuffer].map(([id]) => id);
    expect(lastListed).toHaveLength(1);

    const chain = fakeChain(serve(ctx));
    const filled = await flushPending(chain.providers, VAULT_COMPILED_CONTRACT, VAULT_ADDRESS, {
      requestIds: lastListed,
      attestationIds: [],
    });

    expect(filled).toBe(10);
    const stillQueued = queuedHex(chain.ledgerNow());
    expect(stillQueued).toHaveLength(1);
    expect(stillQueued).not.toEqual(lastListed.map(bytesToHex));
  });
});

describe("flushPending: a flush that loses its race", () => {
  it("throws a TxFailedError with status FailFallible", async () => {
    const { contract, ctx, attestedIds, serve } = await arrangeVault(AWAITED_VAULT);
    const competitor = serve(
      (
        await contract.circuits.flushQueue(
          ctx,
          flushSlots({ requestIds: [], attestationIds: attestedIds }),
        )
      ).context,
    );
    const chain = fakeChain(serve(ctx), [{ kind: LandingKind.RunsAfterCompetitor, competitor }]);

    const flushed = flushPending(chain.providers, VAULT_COMPILED_CONTRACT, VAULT_ADDRESS);

    await expect(flushed).rejects.toThrow(TxFailedError);
    await expect(flushed).rejects.toMatchObject({ record: { status: FailFallible } });
    expect(chain.statuses).toEqual([FailFallible]);
  });
});

describe("flushPending: a flush that lands between the ledger read and the build", () => {
  it("fails the build on flushQueue's assert and submits nothing", async () => {
    const { contract, ctx, queuedIds, serve } = await arrangeVault(AWAITED_VAULT);
    const competitor = serve(
      (
        await contract.circuits.flushQueue(
          ctx,
          flushSlots({ requestIds: queuedIds, attestationIds: [] }),
        )
      ).context,
    );
    const chain = fakeChain(serve(ctx), [], [competitor]);

    await expect(
      flushPending(chain.providers, VAULT_COMPILED_CONTRACT, VAULT_ADDRESS, {
        requestIds: queuedIds,
        attestationIds: [],
      }),
    ).rejects.toThrow("failed assert: Request not queued");
    expect(chain.statuses).toEqual([]);
  });
});

describe("flushPending: nothing to move", () => {
  it.each([
    { name: "an empty vault", vault: EMPTY_VAULT, first: NOTHING_FIRST },
    {
      name: "a vault whose requests are all sent",
      vault: { ...EMPTY_VAULT, open: 2 },
      first: NOTHING_FIRST,
    },
    {
      name: "items named first that nothing is queued under",
      vault: EMPTY_VAULT,
      first: { requestIds: [UNQUEUED_ID], attestationIds: [UNQUEUED_ID] },
    },
  ])("submits no flush for $name, and returns 0", async ({ vault, first }) => {
    const { ctx, serve } = await arrangeVault(vault);
    const chain = fakeChain(serve(ctx));

    const filled = await flushPending(
      chain.providers,
      VAULT_COMPILED_CONTRACT,
      VAULT_ADDRESS,
      first,
    );

    expect(filled).toBe(0);
    expect(chain.statuses).toEqual([]);
  });
});

describe("flushUntil", () => {
  it("returns at once, submitting nothing, when the ledger already shows the awaited item", async () => {
    const { ctx, queuedIds, serve } = await arrangeVault(AWAITED_VAULT);
    const awaitedId = at(queuedIds, 0);
    const chain = fakeChain(serve(ctx));

    const state = await flushUntil(
      chain.providers,
      VAULT_COMPILED_CONTRACT,
      VAULT_ADDRESS,
      (ledgerState) => ledgerState.inputRequestBuffer.member(awaitedId),
      { requestIds: [awaitedId], attestationIds: [] },
    );

    expect(state.inputRequestBuffer.member(awaitedId)).toBe(true);
    expect(chain.statuses).toEqual([]);
  });

  it("flushes once and returns the ledger showing the awaited item moved", async () => {
    const { ctx, queuedIds, serve } = await arrangeVault(AWAITED_VAULT);
    const awaitedId = at(queuedIds, 0);
    const chain = fakeChain(serve(ctx));

    const state = await flushUntil(
      chain.providers,
      VAULT_COMPILED_CONTRACT,
      VAULT_ADDRESS,
      (ledgerState) => ledgerState.outputRequestBuffer.member(awaitedId),
      { requestIds: [awaitedId], attestationIds: [] },
    );

    expect(state.outputRequestBuffer.member(awaitedId)).toBe(true);
    expect(chain.statuses).toEqual([SucceedEntirely]);
  });

  it("retries a flush that lost its race (FailFallible), and the retry moves the awaited item", async () => {
    const { contract, ctx, queuedIds, attestedIds, serve } = await arrangeVault(AWAITED_VAULT);
    const awaitedId = at(queuedIds, 0);
    // Another flusher folds the attestation first: the awaited flush, which carries the
    // attestation too, then finds its record gone.
    const competitor = serve(
      (
        await contract.circuits.flushQueue(
          ctx,
          flushSlots({ requestIds: [], attestationIds: attestedIds }),
        )
      ).context,
    );
    const chain = fakeChain(serve(ctx), [{ kind: LandingKind.RunsAfterCompetitor, competitor }]);

    const state = await flushUntil(
      chain.providers,
      VAULT_COMPILED_CONTRACT,
      VAULT_ADDRESS,
      (ledgerState) => ledgerState.outputRequestBuffer.member(awaitedId),
      { requestIds: [awaitedId], attestationIds: [] },
    );

    expect(chain.statuses).toEqual([FailFallible, SucceedEntirely]);
    expect(state.outputRequestBuffer.member(awaitedId)).toBe(true);
    expect(state.lastSeen).toBe(ATTESTED_HEIGHT);
    expect(state.outputRequestBuffer.lookup(awaitedId).lastSeen).toBe(ATTESTED_HEIGHT);
  });

  it("retries a flush whose build found an item another flush moved, and the retry moves the awaited item", async () => {
    const { contract, ctx, queuedIds, attestedIds, serve } = await arrangeVault(AWAITED_VAULT);
    const awaitedId = at(queuedIds, 0);
    // Another flusher folds the attestation after flushPending chose it with the awaited
    // request: the build's attestation slot then names a record that is gone.
    const competitor = serve(
      (
        await contract.circuits.flushQueue(
          ctx,
          flushSlots({ requestIds: [], attestationIds: attestedIds }),
        )
      ).context,
    );
    const chain = fakeChain(serve(ctx), [], [competitor]);

    const state = await flushUntil(
      chain.providers,
      VAULT_COMPILED_CONTRACT,
      VAULT_ADDRESS,
      (ledgerState) => ledgerState.outputRequestBuffer.member(awaitedId),
      { requestIds: [awaitedId], attestationIds: [] },
    );

    expect(chain.statuses).toEqual([SucceedEntirely]);
    expect(state.outputRequestBuffer.member(awaitedId)).toBe(true);
    expect(state.lastSeen).toBe(ATTESTED_HEIGHT);
  });

  it("returns without another flush when the flush that won the race moved the awaited item", async () => {
    const { contract, ctx, queuedIds, serve } = await arrangeVault(AWAITED_VAULT);
    const awaitedId = at(queuedIds, 0);
    const competitor = serve(
      (
        await contract.circuits.flushQueue(
          ctx,
          flushSlots({ requestIds: [awaitedId], attestationIds: [] }),
        )
      ).context,
    );
    const chain = fakeChain(serve(ctx), [{ kind: LandingKind.RunsAfterCompetitor, competitor }]);

    const state = await flushUntil(
      chain.providers,
      VAULT_COMPILED_CONTRACT,
      VAULT_ADDRESS,
      (ledgerState) => ledgerState.outputRequestBuffer.member(awaitedId),
      { requestIds: [awaitedId], attestationIds: [] },
    );

    expect(chain.statuses).toEqual([FailFallible]);
    expect(state.outputRequestBuffer.member(awaitedId)).toBe(true);
  });

  it.each([
    {
      name: "a flush that fails entirely",
      landing: { kind: LandingKind.EndsWith, status: FailEntirely } satisfies Landing,
      throws: TxFailedError,
      statuses: [FailEntirely],
    },
    {
      name: "a prover that throws",
      landing: {
        kind: LandingKind.ProverThrows,
        error: new Error("proof server unavailable"),
      } satisfies Landing,
      throws: ProviderFailedError,
      statuses: [],
    },
  ])("throws, without retrying, on $name", async ({ landing, throws, statuses }) => {
    const { ctx, queuedIds, serve } = await arrangeVault(AWAITED_VAULT);
    const awaitedId = at(queuedIds, 0);
    const chain = fakeChain(serve(ctx), [landing]);

    await expect(
      flushUntil(
        chain.providers,
        VAULT_COMPILED_CONTRACT,
        VAULT_ADDRESS,
        (ledgerState) => ledgerState.outputRequestBuffer.member(awaitedId),
        { requestIds: [awaitedId], attestationIds: [] },
      ),
    ).rejects.toThrow(throws);
    expect(chain.statuses).toEqual(statuses);
  });

  it("throws when nothing it could flush would move the awaited item", async () => {
    const { ctx, openIds, serve } = await arrangeVault({ ...EMPTY_VAULT, open: 1 });
    const awaitedId = at(openIds, 0);
    const chain = fakeChain(serve(ctx));

    await expect(
      flushUntil(
        chain.providers,
        VAULT_COMPILED_CONTRACT,
        VAULT_ADDRESS,
        (ledgerState) => ledgerState.outputAttestationBuffer.member(awaitedId),
        { requestIds: [], attestationIds: [awaitedId] },
      ),
    ).rejects.toThrow(/nothing to flush/);
    expect(chain.statuses).toEqual([]);
  });

  it("returns the ledger a flush on its last attempt produced", async () => {
    const { ctx, queuedIds, serve } = await arrangeVault(AWAITED_VAULT);
    const awaitedId = at(queuedIds, 0);
    const chain = fakeChain(serve(ctx));

    const state = await flushUntil(
      chain.providers,
      VAULT_COMPILED_CONTRACT,
      VAULT_ADDRESS,
      (ledgerState) => ledgerState.outputRequestBuffer.member(awaitedId),
      { requestIds: [awaitedId], attestationIds: [] },
      1,
    );

    expect(chain.statuses).toEqual([SucceedEntirely]);
    expect(state.outputRequestBuffer.member(awaitedId)).toBe(true);
  });

  it("gives up after its attempts when every flush loses its race", async () => {
    const { ctx, queuedIds, serve } = await arrangeVault(AWAITED_VAULT);
    const awaitedId = at(queuedIds, 0);
    const lost: Landing = { kind: LandingKind.EndsWith, status: FailFallible };
    const chain = fakeChain(serve(ctx), [lost, lost, lost]);

    await expect(
      flushUntil(
        chain.providers,
        VAULT_COMPILED_CONTRACT,
        VAULT_ADDRESS,
        (ledgerState) => ledgerState.outputRequestBuffer.member(awaitedId),
        { requestIds: [awaitedId], attestationIds: [] },
        3,
      ),
    ).rejects.toThrow("still not flushed after 3 flush attempts");
    expect(chain.statuses).toEqual([FailFallible, FailFallible, FailFallible]);
  });
});

// ---- Fixtures ----

const NETWORK_ID = "undeployed";
// The protocol version the fake chain reports: any 2.x node runs the v9 ledger.
const PROTOCOL_VERSION = 2_000_000;
const TOKEN = bytes(20, 0x7a);
const ATTESTED_HEIGHT = TRON_START_HEIGHT + 150n;
const UNQUEUED_ID = bytes(32, 0x3c);
const NOTHING_FIRST: FlushItems = { requestIds: [], attestationIds: [] };

/** How many deposits of each kind the vault holds before any flush under test. */
interface VaultArrangement {
  /** Deposits sent whose executed attestations are queued, not yet flushed. */
  attested: number;
  /** Deposits sent and still open, with no attestation. */
  open: number;
  /** Deposits started, not yet flushed. */
  queued: number;
}

const EMPTY_VAULT: VaultArrangement = { attested: 0, open: 0, queued: 0 };

// A request a flusher waits for, queued beside one attested deposit.
const AWAITED_VAULT: VaultArrangement = { ...EMPTY_VAULT, attested: 1, queued: 1 };

// The helpers hash flushQueue's on-chain verifier key into the call's key location, so
// the served state must hold a key the ledger parses. The chain never checks a proof,
// so any well-formed key serves: this one ships with the Signet signer.
const STAND_IN_VERIFIER_KEY = new Uint8Array(
  readFileSync(
    new URL(
      import.meta.resolve("@sig-net/midnight-signer/managed/keys/signBidirectional.verifier"),
    ),
  ),
);

// midnight-js refuses a call unless the zk config provider names the runtime the vault
// was compiled against, which the compiler records beside the generated contract.
const ARTIFACT_RUNTIME_VERSION = (
  JSON.parse(
    readFileSync(
      new URL("../src/managed/tron-vault/compiler/contract-info.json", import.meta.url),
      "utf8",
    ),
  ) as { "runtime-version": string }
)["runtime-version"];

const VAULT_WITH_WITNESSES = CompiledContract.withWitnesses(
  CompiledContract.make<Contract<VaultPrivateState>>("tron-vault", Contract),
  witnesses,
);
const VAULT_COMPILED_CONTRACT: VaultCompiledContract = CompiledContract.withCompiledFileAssets(
  VAULT_WITH_WITNESSES,
  new URL("../src/managed/tron-vault", import.meta.url).pathname,
);

// ---- Harness: the vault, built with the simulator ----

/**
 * Deploy and initialise the vault, list a token and hold the deposits `arrangement`
 * names, each with its own amount. Returns the context, the request ids of each kind in
 * the order they were started, and `serve`, which turns a context into the contract
 * state a chain serves.
 */
async function arrangeVault(arrangement: VaultArrangement) {
  const { contract, ctx: deployed, deployedState } = await deployVault(SECRET_KEY);
  const flushOperation = deployedState.operation("flushQueue");
  if (!flushOperation) {
    throw new Error("the deployed vault has no flushQueue operation");
  }
  flushOperation.verifierKey = STAND_IN_VERIFIER_KEY;
  deployedState.setOperation("flushQueue", flushOperation);
  const serve = (served: VaultContext): ContractState => {
    const state = ContractState.deserialize(deployedState.serialize());
    state.data = served.callContext.currentQueryContext.state;
    return state;
  };

  let ctx = (
    await contract.circuits.initialise(
      deployed,
      VAULT_TRON,
      MPC_RESPONSE_KEY,
      MPC_KEY_VERSION,
      TRON_START_HEIGHT,
      USDT,
      FEE_RECIPIENT_COIN_KEY,
      FEE_RECIPIENT_ENCRYPTION_KEY,
    )
  ).context;
  ctx = (await contract.circuits.addAllowedToken(ctx, TOKEN, TOKEN_FEES, 1n)).context;

  let amount = 1n;
  const start = async (): Promise<Uint8Array> => {
    const before = ledgerOf(ctx).inputRequestBuffer;
    ctx = (
      await contract.circuits.startDeposit(
        ctx,
        {
          refBlockBytes: Uint8Array.of(0x12, 0x34),
          refBlockHash: bytes(8, 0x56),
          timestamp: 1_700_000_000_000n,
          expiration: 1_700_003_600_000n,
          feeLimit: 100_000_000n,
        },
        { tokenAddress: TOKEN, amount },
      )
    ).context;
    amount += 1n;
    const started = [...ledgerOf(ctx).inputRequestBuffer].filter(([id]) => !before.member(id));
    return at(
      started.map(([id]) => id),
      0,
    );
  };
  const send = async (): Promise<Uint8Array> => {
    const requestId = await start();
    ctx = (
      await contract.circuits.flushQueue(
        ctx,
        flushSlots({ requestIds: [requestId], attestationIds: [] }),
      )
    ).context;
    ctx = (await contract.circuits.sendDeposit(ctx, requestId)).context;
    return requestId;
  };

  const attestedIds: Uint8Array[] = [];
  for (let i = 0; i < arrangement.attested; i += 1) {
    const requestId = await send();
    const attestation = respondBidirectionalEventToCircuitInput(
      attestRespondBidirectional(
        {
          requestId,
          blockHeight: ATTESTED_HEIGHT,
          outputKind: OutputKind.executed,
          serializedOutput: Uint8Array.of(0, 0, 1),
        },
        MPC_RESPONSE_SECRET,
      ),
    );
    ctx = (await contract.circuits.queueAttestation(ctx, attestation)).context;
    attestedIds.push(requestId);
  }
  const openIds: Uint8Array[] = [];
  for (let i = 0; i < arrangement.open; i += 1) openIds.push(await send());
  const queuedIds: Uint8Array[] = [];
  for (let i = 0; i < arrangement.queued; i += 1) queuedIds.push(await start());
  return { contract, ctx, attestedIds, openIds, queuedIds, serve };
}

/** The request ids still queued, as sorted hex. */
function queuedHex(state: VaultLedgerState): string[] {
  return [...state.inputRequestBuffer].map(([id]) => bytesToHex(id)).sort();
}

function at(ids: readonly Uint8Array[], position: number): Uint8Array {
  const id = ids.at(position);
  if (id === undefined) throw new Error(`no request id at position ${String(position)}`);
  return id;
}

// ---- Harness: the chain ----

/** What the chain does with a submitted flush. */
enum LandingKind {
  /** Runs the flush's transcript on the chain's state: it succeeds or fails as it reads. */
  Runs,
  /** Another flush lands first, then the submitted one runs on the state it left. */
  RunsAfterCompetitor,
  /** Lands with the given status and leaves the state as it was. */
  EndsWith,
  /** The prover throws before anything lands. */
  ProverThrows,
}

type Landing =
  | { kind: LandingKind.Runs }
  | { kind: LandingKind.RunsAfterCompetitor; competitor: ContractState }
  | { kind: LandingKind.EndsWith; status: TxStatus }
  | { kind: LandingKind.ProverThrows; error: Error };

/** The fake chain's provider set and what it records of the flushes submitted to it. */
interface FakeChain {
  providers: VaultProviders;
  /** The status each flush landed with, in submission order. */
  statuses: TxStatus[];
  /** The ledger the chain holds now. */
  ledgerNow: () => VaultLedgerState;
}

function unused(): never {
  throw new Error("the flush helpers must not call this provider member");
}

/**
 * The status a flush lands with on `state`, and the state it leaves: its guaranteed
 * transcript must apply or nothing lands, and a fallible transcript that fails on the
 * state leaves it as the guaranteed one left it.
 */
function runFlush(
  state: ContractState,
  tx: UnprovenTransaction,
): { status: TxStatus; state: ContractState } {
  const ledgerState = LedgerContractState.deserialize(state.serialize());
  const run = (transcript: ContractCall<PreProof>["fallibleTranscript"]): boolean => {
    if (!transcript) return true;
    try {
      ledgerState.data = new QueryContext(ledgerState.data, VAULT_ADDRESS).runTranscript(
        transcript,
        CostModel.initialCostModel(),
      ).state;
      return true;
    } catch {
      return false;
    }
  };
  const calls = [...(tx.intents?.values() ?? [])].flatMap((intent) =>
    intent.actions.filter((action) => action instanceof ContractCall),
  );
  if (!calls.every((call) => run(call.guaranteedTranscript))) {
    return { status: FailEntirely, state };
  }
  const fallibleApplied = calls.every((call) => run(call.fallibleTranscript));
  return {
    status: fallibleApplied ? SucceedEntirely : FailFallible,
    state: ContractState.deserialize(ledgerState.serialize()),
  };
}

/**
 * A chain serving `initial`, landing the n-th submitted flush as `landings[n]` says, and
 * every flush past the script as {@link LandingKind.Runs}. The n-th flush built reads
 * `landedBeforeBuild[n]` when one is given: the state another flush left after the
 * helper read the ledger.
 */
function fakeChain(
  initial: ContractState,
  landings: Landing[] = [],
  landedBeforeBuild: ContractState[] = [],
): FakeChain {
  let state = initial;
  const statuses: TxStatus[] = [];
  const landed = new Map<string, { tx: LedgerTransaction<"Finalized", "v9">; status: TxStatus }>();
  let pendingStatus: TxStatus = SucceedEntirely;
  let submitted = 0;
  let built = 0;

  const contractStateRead = () => ({
    protocolVersion: PROTOCOL_VERSION,
    contractState: SerializedContractState.fromBytes("v9", state.serialize()),
    ledgerParameters: SerializedLedgerParameters.fromBytes(
      "v9",
      LedgerParameters.initialParameters().serialize(),
    ),
  });

  const proofProvider: ProofProvider = createProofProviderFromHandlers({
    v8: undefined,
    v9: async (unproven) => {
      const landing = landings[submitted] ?? { kind: LandingKind.Runs };
      submitted += 1;
      if (landing.kind === LandingKind.ProverThrows) {
        throw landing.error;
      }
      if (landing.kind === LandingKind.EndsWith) {
        pendingStatus = landing.status;
      } else {
        if (landing.kind === LandingKind.RunsAfterCompetitor) state = landing.competitor;
        const ran = runFlush(state, unproven.deserialize({ v9: Transaction }));
        state = ran.state;
        pendingStatus = ran.status;
      }
      statuses.push(pendingStatus);
      return Transaction.fromParts(NETWORK_ID).prove(
        { check: unused, prove: unused, lookupKey: unused },
        CostModel.initialCostModel(),
      );
    },
  });

  const providers: VaultProviders = {
    publicDataProvider: {
      queryContractState: () => Promise.resolve(contractStateRead()),
      queryZSwapAndContractState: () => {
        state = landedBeforeBuild[built] ?? state;
        built += 1;
        return Promise.resolve({
          ...contractStateRead(),
          zswapChainState: SerializedZswapChainState.fromBytes(
            "v9",
            new ZswapChainState().serialize(),
          ),
        });
      },
      queryBlock: () =>
        Promise.resolve({ hash: "00".repeat(32), height: 1, protocolVersion: PROTOCOL_VERSION }),
      queryLatestProtocolVersion: () => Promise.resolve(PROTOCOL_VERSION),
      watchForTxData: (txId): Promise<FinalizedTxRead> => {
        const entry = landed.get(txId);
        if (!entry) throw new Error(`no flush landed as ${txId}`);
        return Promise.resolve({
          era: "v9",
          tx: entry.tx,
          status: entry.status,
          txId,
          identifiers: [txId],
          txHash: txId,
          blockHash: "00".repeat(32),
          blockHeight: 1,
          blockTimestamp: 0,
          blockAuthor: null,
          indexerId: 0,
          protocolVersion: PROTOCOL_VERSION,
          fees: { paidFees: "0", estimatedFees: "0" },
          segmentStatusMap: undefined,
          unshielded: { created: [], spent: [] },
        });
      },
      queryDeployContractState: unused,
      queryUnshieldedBalances: unused,
      watchForContractState: unused,
      watchForUnshieldedBalances: unused,
      watchForDeployTxData: unused,
      contractStateObservable: unused,
      unshieldedBalancesObservable: unused,
      queryContractEvents: unused,
      contractEventsObservable: unused,
    },
    privateStateProvider: {
      forContract: (contractAddress) => ({
        contractAddress,
        get: () => Promise.resolve(createVaultPrivateState(SECRET_KEY)),
        set: unused,
        remove: unused,
        clear: unused,
        exportPrivateStates: unused,
        importPrivateStates: unused,
      }),
      clearAll: unused,
      setSigningKey: unused,
      getSigningKey: unused,
      removeSigningKey: unused,
      clearSigningKeys: unused,
      exportSigningKeys: unused,
      importSigningKeys: unused,
    },
    zkConfigProvider: {
      getArtifactRuntimeVersion: () => Promise.resolve(ARTIFACT_RUNTIME_VERSION),
      getZKIR: unused,
      getProverKey: unused,
      getVerifierKey: unused,
      getVerifierKeys: unused,
      get: unused,
      asKeyMaterialProvider: unused,
    },
    proofProvider,
    walletProvider: createLedger9WalletProvider({
      balanceTx: (unbound) => Promise.resolve(unbound.deserialize({ v9: Transaction }).bind()),
      getCoinPublicKey: () => CPK,
      getEncryptionPublicKey: () => "11".repeat(32),
    }),
    midnightProvider: createLedger9MidnightProvider((tx) => {
      const txId = `flush-${String(statuses.length)}`;
      landed.set(txId, { tx, status: pendingStatus });
      return Promise.resolve(txId);
    }),
    config: { networkId: NETWORK_ID, ttlSeconds: 300 },
  };
  return { providers, statuses, ledgerNow: () => ledger(state.data) };
}
