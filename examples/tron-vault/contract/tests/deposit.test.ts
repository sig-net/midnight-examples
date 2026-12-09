import { rawTokenType } from "@midnight-ntwrk/compact-runtime";
import {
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
  TxParamType,
} from "@sig-net/midnight";
import { attestRespondBidirectional } from "@sig-net/midnight/testing";
import { describe, expect, it } from "vitest";

import {
  type Contract,
  type DepositRequest,
  type FlushItems,
  flushSlots,
  pureCircuits,
  type TxFields,
  VAULT_DEPOSIT_REQUESTS_PATH,
  type VaultPrivateState,
} from "../src/index.ts";
import {
  asCaller,
  bytes,
  CPK,
  deployInitialisedVault,
  deployVault,
  ledgerOf,
  MPC_KEY_VERSION,
  MPC_RESPONSE_KEY,
  MPC_RESPONSE_SECRET,
  OTHER_SECRET_KEY,
  SECRET_KEY,
  SIGNET_ADDRESS,
  TRON_START_HEIGHT,
  USDT,
  VAULT_ADDRESS,
  VAULT_TRON,
  type VaultContext,
} from "./vault-simulator.ts";

describe("deposit round trip", () => {
  it("starts, flushes, sends, attests and completes a deposit, minting the coin", async () => {
    const { contract, ctx } = await deployListedVault();

    const started = (await contract.circuits.startDeposit(ctx, TRON_TX, SHIFTED_DEPOSIT)).context;
    const requestId = newRequestId(ctx, started);
    const signEvent = ledgerOf(started).bidirectionalDepositMap.lookup(requestId);
    if (!isTronRequest(signEvent)) throw new Error("expected a Tron request");
    expect(requestIdHex(calculateRequestId(signEvent))).toBe(requestIdHex(requestId));
    expect(signEvent.txParamType).toBe(TxParamType.tronTriggerSmartContract);
    expect(signEvent.path).toEqual(pureCircuits.userCommitment(SECRET_KEY));
    expect(signEvent.keyVersion).toBe(MPC_KEY_VERSION);
    expect(signEvent.algo).toBe(MPCSignatureAlgorithm.ecdsa);
    expect(signEvent.signatureDest).toBe(MPCDestination.unused);
    expect(signEvent.executionDest).toEqual(signetCircuits.tronCaip2Id());
    expect(signEvent.outputDeserializationSchema).toEqual(pureCircuits.vaultOutputSchema());
    expect(signEvent.respondSerializationSchema).toEqual(new Uint8Array(0));
    expect(signEvent.txParams).toEqual({
      ...TRON_TX,
      contractAddress: Uint8Array.of(0x41, ...SHIFTED_TRC20),
      callValue: 0n,
      calldata: {
        is_some: true,
        value: {
          selector: TRANSFER_SELECTOR,
          noWords: 2n,
          words: [evmAddressAbiWord(VAULT_TRON), numericAbiWord(AMOUNT * SHIFT_12)],
        },
      },
    });
    expect(ledgerOf(started).depositSettleViews.lookup(requestId)).toEqual(SHIFTED_DEPOSIT);
    expect(ledgerOf(started).inputRequestBuffer.lookup(requestId)).toEqual(
      pureCircuits.ownershipCommitment(requestId, SECRET_KEY),
    );

    const flushed = (
      await contract.circuits.flushQueue(
        started,
        flushSlots({ requestIds: [requestId], attestationIds: [] }),
      )
    ).context;
    expect(ledgerOf(flushed).inputRequestBuffer.isEmpty()).toBe(true);
    expect(ledgerOf(flushed).outputRequestBuffer.lookup(requestId)).toEqual({
      commitment: pureCircuits.ownershipCommitment(requestId, SECRET_KEY),
      lastSeen: TRON_START_HEIGHT,
      sent: false,
    });

    const sent = (await contract.circuits.sendDeposit(flushed, requestId)).context;
    expect(ledgerOf(sent).outputRequestBuffer.lookup(requestId).sent).toBe(true);
    const rawLedger = readSignetRequestsLedgerFromState(
      sent.callContext.currentQueryContext.state,
      VAULT_DEPOSIT_REQUESTS_PATH,
    );
    expect(rawLedger.requestsIndex.get(requestIdHex(requestId))).toEqual(signEvent);
    const notification = only(decodeSignetLogEvents(sent.events, SIGNET_ADDRESS), "notification");
    const post = decodeSignBidirectionalEventNotificationPayload(notification.payload);
    expect(requestIdHex(post.requestId)).toBe(requestIdHex(requestId));
    expect(decodeSignBidirectionalNotification(post.event)).toEqual({
      version: 1,
      callerAddress: bytesToHex(hexToBytes(VAULT_ADDRESS)),
      requestsPath: [...VAULT_DEPOSIT_REQUESTS_PATH],
    });

    const queued = (
      await contract.circuits.queueAttestation(
        sent,
        respond(requestId, OutputKind.executed, OUTPUT_TRUE, TRON_ATTESTED_HEIGHT),
      )
    ).context;
    const attested = (
      await contract.circuits.flushQueue(
        queued,
        flushSlots({ requestIds: [], attestationIds: [requestId] }),
      )
    ).context;
    expect(ledgerOf(attested).lastSeen).toBe(TRON_ATTESTED_HEIGHT);

    const completed = (
      await contract.circuits.completeDeposit(
        attested,
        requestId,
        OUTPUT_TRUE,
        MINT_NONCE,
        CALLER_RECIPIENT,
      )
    ).context;
    expect(coinsMinted(attested, completed)).toEqual([
      {
        coinInfo: {
          nonce: MINT_NONCE,
          color: colourOf(pureCircuits.coinColour(SHIFTED_TRC20, SHIFT_12)),
          value: AMOUNT,
        },
        recipient: CALLER_RECIPIENT_MINTED,
      },
    ]);
    const settled = ledgerOf(completed);
    expect(settled.bidirectionalDepositMap.isEmpty()).toBe(true);
    expect(settled.depositSettleViews.isEmpty()).toBe(true);
    expect(settled.inputRequestBuffer.isEmpty()).toBe(true);
    expect(settled.outputRequestBuffer.isEmpty()).toBe(true);
    expect(settled.inputAttestationBuffer.isEmpty()).toBe(true);
    expect(settled.outputAttestationBuffer.isEmpty()).toBe(true);
  });
});

interface StartRejectionCase {
  name: string;
  tronTx: TxFields;
  deposit: DepositRequest;
  throws: RegExp;
}

interface DistinctRequestCase {
  name: string;
  tronTx: TxFields;
  deposit: DepositRequest;
  callerSecretKey: Uint8Array;
}

describe("startDeposit", () => {
  const START_REJECTION_CASES: StartRejectionCase[] = [
    {
      name: "a token the vault does not allow",
      tronTx: TRON_TX,
      deposit: { tokenAddress: UNLISTED_TRC20, amount: AMOUNT },
      throws: /Token not allowed/,
    },
    {
      name: "a zero amount",
      tronTx: TRON_TX,
      deposit: { tokenAddress: TRC20, amount: 0n },
      throws: /Amount must be positive/,
    },
    {
      name: "an amount above the Uint<64> maximum",
      tronTx: TRON_TX,
      deposit: { tokenAddress: TRC20, amount: UINT64_MAX + 1n },
      throws: /Amount exceeds Uint<64> max/,
    },
    {
      name: "a zero fee limit",
      tronTx: { ...TRON_TX, feeLimit: 0n },
      deposit: DEPOSIT,
      throws: /Fee limit must be positive/,
    },
    {
      name: "a fee limit past int64",
      tronTx: { ...TRON_TX, feeLimit: INT64_MAX + 1n },
      deposit: DEPOSIT,
      throws: /Fee limit exceeds int64/,
    },
    {
      name: "an expiration equal to the timestamp",
      tronTx: { ...TRON_TX, expiration: TRON_TX.timestamp },
      deposit: DEPOSIT,
      throws: /Expiration must follow timestamp/,
    },
    {
      name: "an expiration past int64",
      tronTx: { ...TRON_TX, expiration: INT64_MAX + 1n },
      deposit: DEPOSIT,
      throws: /Expiration exceeds int64/,
    },
  ];

  const DISTINCT_REQUEST_CASES: DistinctRequestCase[] = [
    {
      name: "refBlockBytes",
      tronTx: { ...TRON_TX, refBlockBytes: Uint8Array.of(0x12, 0x35) },
      deposit: DEPOSIT,
      callerSecretKey: SECRET_KEY,
    },
    {
      name: "refBlockHash",
      tronTx: { ...TRON_TX, refBlockHash: bytes(8, 0x57) },
      deposit: DEPOSIT,
      callerSecretKey: SECRET_KEY,
    },
    {
      name: "timestamp",
      tronTx: { ...TRON_TX, timestamp: TRON_TX.timestamp + 1n },
      deposit: DEPOSIT,
      callerSecretKey: SECRET_KEY,
    },
    {
      name: "expiration",
      tronTx: { ...TRON_TX, expiration: TRON_TX.expiration + 1n },
      deposit: DEPOSIT,
      callerSecretKey: SECRET_KEY,
    },
    {
      name: "feeLimit",
      tronTx: { ...TRON_TX, feeLimit: TRON_TX.feeLimit + 1n },
      deposit: DEPOSIT,
      callerSecretKey: SECRET_KEY,
    },
    {
      name: "amount",
      tronTx: TRON_TX,
      deposit: { tokenAddress: TRC20, amount: AMOUNT + 1n },
      callerSecretKey: SECRET_KEY,
    },
    {
      name: "caller",
      tronTx: TRON_TX,
      deposit: DEPOSIT,
      callerSecretKey: OTHER_SECRET_KEY,
    },
  ];

  it.each(START_REJECTION_CASES)("rejects $name", async ({ tronTx, deposit, throws }) => {
    const { contract, ctx } = await deployListedVault();
    await expect(contract.circuits.startDeposit(ctx, tronTx, deposit)).rejects.toThrow(throws);
  });

  it("rejects before initialise", async () => {
    const { contract, ctx } = await deployVault(SECRET_KEY);
    await expect(contract.circuits.startDeposit(ctx, TRON_TX, DEPOSIT)).rejects.toThrow(
      /Not initialised/,
    );
  });

  it("refuses an identical request from start until complete, and takes it again after", async () => {
    const { contract, ctx } = await deployListedVault();
    const started = (await contract.circuits.startDeposit(ctx, TRON_TX, DEPOSIT)).context;
    await expect(contract.circuits.startDeposit(started, TRON_TX, DEPOSIT)).rejects.toThrow(
      /Identical request in flight/,
    );
    const { context: sent, requestId } = await sentDeposit(contract, ctx, TRON_TX, DEPOSIT);
    await expect(contract.circuits.startDeposit(sent, TRON_TX, DEPOSIT)).rejects.toThrow(
      /Identical request in flight/,
    );
    const attested = await attest(
      contract,
      sent,
      respond(requestId, OutputKind.executed, OUTPUT_TRUE, TRON_ATTESTED_HEIGHT),
    );
    await expect(contract.circuits.startDeposit(attested, TRON_TX, DEPOSIT)).rejects.toThrow(
      /Identical request in flight/,
    );
    const completed = (
      await contract.circuits.completeDeposit(
        attested,
        requestId,
        OUTPUT_TRUE,
        MINT_NONCE,
        CALLER_RECIPIENT,
      )
    ).context;
    const restarted = (await contract.circuits.startDeposit(completed, TRON_TX, DEPOSIT)).context;
    expect(newRequestId(completed, restarted)).toEqual(requestId);
  });

  it.each(DISTINCT_REQUEST_CASES)(
    "gives a deposit differing only in its $name its own request id",
    async ({ tronTx, deposit, callerSecretKey }) => {
      const { contract, ctx } = await deployListedVault();
      const first = (await contract.circuits.startDeposit(ctx, TRON_TX, DEPOSIT)).context;
      const second = (
        await contract.circuits.startDeposit(asCaller(first, callerSecretKey), tronTx, deposit)
      ).context;
      expect(ledgerOf(second).bidirectionalDepositMap.size()).toBe(2n);
      expect(ledgerOf(second).inputRequestBuffer.size()).toBe(2n);
    },
  );
});

describe("flushQueue", () => {
  it.each([
    {
      name: "a request slot naming no queued request",
      items: { requestIds: [UNKNOWN_REQUEST_ID], attestationIds: [] },
      throws: /Request not queued/,
    },
    {
      name: "an attestation slot naming no queued attestation",
      items: { requestIds: [], attestationIds: [UNKNOWN_REQUEST_ID] },
      throws: /Attestation not queued/,
    },
  ])("fails on $name", async ({ items, throws }) => {
    const { contract, ctx } = await deployListedVault();
    await expect(contract.circuits.flushQueue(ctx, flushSlots(items))).rejects.toThrow(throws);
  });

  it("refuses before initialise", async () => {
    const { contract, ctx } = await deployVault(SECRET_KEY);
    await expect(
      contract.circuits.flushQueue(ctx, flushSlots({ requestIds: [], attestationIds: [] })),
    ).rejects.toThrow(/Not initialised/);
  });

  it("leaves lastSeen where it is when it moves only requests", async () => {
    const { contract, ctx } = await deployListedVault();
    const first = (await contract.circuits.startDeposit(ctx, TRON_TX, DEPOSIT)).context;
    const second = (await contract.circuits.startDeposit(first, TRON_TX, OTHER_DEPOSIT)).context;
    const requestIds = [...ledgerOf(second).inputRequestBuffer].map(([requestId]) => requestId);
    const flushed = await flush(contract, second, { requestIds, attestationIds: [] });
    expect(ledgerOf(flushed).inputRequestBuffer.isEmpty()).toBe(true);
    expect(ledgerOf(flushed).lastSeen).toBe(TRON_START_HEIGHT);
  });

  it("raises lastSeen to an attestation's height, and a lower one leaves it", async () => {
    const { contract, ctx } = await deployListedVault();
    const higher = await sentDeposit(contract, ctx, TRON_TX, DEPOSIT);
    const lower = await sentDeposit(contract, higher.context, TRON_TX, OTHER_DEPOSIT);
    const raised = await attest(
      contract,
      lower.context,
      respond(higher.requestId, OutputKind.executed, OUTPUT_TRUE, TRON_ATTESTED_HEIGHT + 100n),
    );
    expect(ledgerOf(raised).lastSeen).toBe(TRON_ATTESTED_HEIGHT + 100n);
    const lowerFolded = await attest(
      contract,
      raised,
      respond(lower.requestId, OutputKind.executed, OUTPUT_TRUE, TRON_ATTESTED_HEIGHT),
    );
    expect(ledgerOf(lowerFolded).outputAttestationBuffer.lookup(lower.requestId).blockHeight).toBe(
      TRON_ATTESTED_HEIGHT,
    );
    expect(ledgerOf(lowerFolded).lastSeen).toBe(TRON_ATTESTED_HEIGHT + 100n);
  });

  it("gives a request flushed behind an attestation that attestation's height as its lastSeen", async () => {
    const { contract, ctx } = await deployListedVault();
    const earlier = await sentDeposit(contract, ctx, TRON_TX, DEPOSIT);
    const queuedAttestation = (
      await contract.circuits.queueAttestation(
        earlier.context,
        respond(earlier.requestId, OutputKind.executed, OUTPUT_TRUE, TRON_ATTESTED_HEIGHT),
      )
    ).context;
    const started = (
      await contract.circuits.startDeposit(queuedAttestation, TRON_TX, OTHER_DEPOSIT)
    ).context;
    const laterId = newRequestId(queuedAttestation, started);
    const flushed = await flush(contract, started, {
      requestIds: [laterId],
      attestationIds: [earlier.requestId],
    });
    expect(ledgerOf(flushed).outputRequestBuffer.lookup(laterId).lastSeen).toBe(
      TRON_ATTESTED_HEIGHT,
    );
  });
});

describe("sendDeposit", () => {
  it("is permissionless and refuses a second send", async () => {
    const { contract, ctx } = await deployListedVault();
    const started = (await contract.circuits.startDeposit(ctx, TRON_TX, DEPOSIT)).context;
    const requestId = newRequestId(ctx, started);
    const flushed = await flush(contract, started, { requestIds: [requestId], attestationIds: [] });
    const sent = (
      await contract.circuits.sendDeposit(asCaller(flushed, OTHER_SECRET_KEY), requestId)
    ).context;
    expect(ledgerOf(sent).outputRequestBuffer.lookup(requestId).sent).toBe(true);
    await expect(contract.circuits.sendDeposit(sent, requestId)).rejects.toThrow(
      /Request already sent/,
    );
  });

  it("refuses a request the flush has not moved", async () => {
    const { contract, ctx } = await deployListedVault();
    const started = (await contract.circuits.startDeposit(ctx, TRON_TX, DEPOSIT)).context;
    await expect(
      contract.circuits.sendDeposit(started, newRequestId(ctx, started)),
    ).rejects.toThrow(/Request not flushed/);
  });

  it("refuses a request id the vault never started", async () => {
    const { contract, ctx } = await deployListedVault();
    await expect(contract.circuits.sendDeposit(ctx, UNKNOWN_REQUEST_ID)).rejects.toThrow(
      /Request not flushed/,
    );
  });
});

describe("queueAttestation", () => {
  it("refuses an attestation another key signed", async () => {
    const { contract, ctx } = await deployListedVault();
    const { context: sent, requestId } = await sentDeposit(contract, ctx, TRON_TX, DEPOSIT);
    const forged = respondBidirectionalEventToCircuitInput(
      attestRespondBidirectional(
        {
          requestId,
          blockHeight: TRON_ATTESTED_HEIGHT,
          outputKind: OutputKind.executed,
          serializedOutput: OUTPUT_TRUE,
        },
        bytes(32, 0x43),
      ),
    );
    await expect(contract.circuits.queueAttestation(sent, forged)).rejects.toThrow(
      /Invalid attestation signature/,
    );
  });

  it("refuses a request flushed but not sent", async () => {
    const { contract, ctx } = await deployListedVault();
    const started = (await contract.circuits.startDeposit(ctx, TRON_TX, DEPOSIT)).context;
    const requestId = newRequestId(ctx, started);
    const flushed = await flush(contract, started, { requestIds: [requestId], attestationIds: [] });
    await expect(
      contract.circuits.queueAttestation(
        flushed,
        respond(requestId, OutputKind.executed, OUTPUT_TRUE, TRON_ATTESTED_HEIGHT),
      ),
    ).rejects.toThrow(/Request not sent/);
  });

  it("refuses a request id the vault never started", async () => {
    const { contract, ctx } = await deployListedVault();
    await expect(
      contract.circuits.queueAttestation(
        ctx,
        respond(UNKNOWN_REQUEST_ID, OutputKind.executed, OUTPUT_TRUE, TRON_ATTESTED_HEIGHT),
      ),
    ).rejects.toThrow(/Request not sent/);
  });

  it("refuses a second attestation while the first is queued, and after it is flushed", async () => {
    const { contract, ctx } = await deployListedVault();
    const { context: sent, requestId } = await sentDeposit(contract, ctx, TRON_TX, DEPOSIT);
    const attestation = respond(requestId, OutputKind.executed, OUTPUT_TRUE, TRON_ATTESTED_HEIGHT);
    const queued = (await contract.circuits.queueAttestation(sent, attestation)).context;
    await expect(contract.circuits.queueAttestation(queued, attestation)).rejects.toThrow(
      /Attestation already queued/,
    );
    const flushed = await flush(contract, queued, {
      requestIds: [],
      attestationIds: [requestId],
    });
    await expect(contract.circuits.queueAttestation(flushed, attestation)).rejects.toThrow(
      /Attestation already flushed/,
    );
  });

  // A request flushed at TRON_START_HEIGHT records that height as its lastSeen.
  it.each([
    {
      name: "below the request's lastSeen as unviable",
      height: TRON_START_HEIGHT - 1n,
      recorded: OutputKind.unviable,
    },
    {
      name: "at the request's lastSeen as unviable",
      height: TRON_START_HEIGHT,
      recorded: OutputKind.unviable,
    },
    {
      name: "above the request's lastSeen as executed",
      height: TRON_START_HEIGHT + 1n,
      recorded: OutputKind.executed,
    },
  ])("records an executed attestation $name", async ({ height, recorded }) => {
    const { contract, ctx } = await deployListedVault();
    const { context: sent, requestId } = await sentDeposit(contract, ctx, TRON_TX, DEPOSIT);
    const queued = (
      await contract.circuits.queueAttestation(
        sent,
        respond(requestId, OutputKind.executed, OUTPUT_TRUE, height),
      )
    ).context;
    expect(ledgerOf(queued).inputAttestationBuffer.lookup(requestId)).toEqual({
      blockHeight: height,
      outputKind: recorded,
      serializedOutputLength: 1n,
      outputHash: expect.any(Uint8Array) as Uint8Array,
    });
  });

  it("lets a stale executed attestation complete the request without minting", async () => {
    const { contract, ctx } = await deployListedVault();
    const { context: sent, requestId } = await sentDeposit(contract, ctx, TRON_TX, DEPOSIT);
    const attested = await attest(
      contract,
      sent,
      respond(requestId, OutputKind.executed, OUTPUT_TRUE, TRON_START_HEIGHT),
    );
    const settled = (
      await contract.circuits.completeDeposit(
        attested,
        requestId,
        OUTPUT_TRUE,
        MINT_NONCE,
        CALLER_RECIPIENT,
      )
    ).context;
    expect(coinsMinted(attested, settled)).toEqual([]);
    expect(ledgerOf(settled).bidirectionalDepositMap.isEmpty()).toBe(true);
    expect(ledgerOf(settled).outputRequestBuffer.isEmpty()).toBe(true);
  });

  it.each([
    { name: "failed", outputKind: OutputKind.failed },
    { name: "unviable", outputKind: OutputKind.unviable },
  ])("records a stale attestation signed $name as unviable", async ({ outputKind }) => {
    const { contract, ctx } = await deployListedVault();
    const { context: sent, requestId } = await sentDeposit(contract, ctx, TRON_TX, DEPOSIT);
    const queued = (
      await contract.circuits.queueAttestation(
        sent,
        respond(requestId, outputKind, OUTPUT_EMPTY, TRON_START_HEIGHT),
      )
    ).context;
    expect(ledgerOf(queued).inputAttestationBuffer.lookup(requestId)).toEqual({
      blockHeight: TRON_START_HEIGHT,
      outputKind: OutputKind.unviable,
      serializedOutputLength: 0n,
      outputHash: expect.any(Uint8Array) as Uint8Array,
    });
  });

  it("records the replayed attestation of a twin restarted after completion as unviable, minting nothing", async () => {
    const { contract, ctx } = await deployListedVault();
    const first = await sentDeposit(contract, ctx, TRON_TX, DEPOSIT);
    const attestation = respond(
      first.requestId,
      OutputKind.executed,
      OUTPUT_TRUE,
      TRON_ATTESTED_HEIGHT,
    );
    const attested = await attest(contract, first.context, attestation);
    const completed = (
      await contract.circuits.completeDeposit(
        attested,
        first.requestId,
        OUTPUT_TRUE,
        MINT_NONCE,
        CALLER_RECIPIENT,
      )
    ).context;
    const twin = await sentDeposit(contract, completed, TRON_TX, DEPOSIT);
    expect(twin.requestId).toEqual(first.requestId);
    expect(ledgerOf(twin.context).outputRequestBuffer.lookup(twin.requestId).lastSeen).toBe(
      TRON_ATTESTED_HEIGHT,
    );
    const replayed = await attest(contract, twin.context, attestation);
    expect(ledgerOf(replayed).outputAttestationBuffer.lookup(twin.requestId).outputKind).toBe(
      OutputKind.unviable,
    );
    const settled = (
      await contract.circuits.completeDeposit(
        replayed,
        twin.requestId,
        OUTPUT_TRUE,
        MINT_NONCE,
        CALLER_RECIPIENT,
      )
    ).context;
    expect(coinsMinted(replayed, settled)).toEqual([]);
    expect(ledgerOf(settled).bidirectionalDepositMap.isEmpty()).toBe(true);
    expect(ledgerOf(settled).outputRequestBuffer.isEmpty()).toBe(true);
  });
});

describe("completeDeposit", () => {
  it.each([
    {
      name: "no recipient: mints to the caller",
      recipient: CALLER_RECIPIENT,
      mintedTo: CALLER_RECIPIENT_MINTED,
    },
    {
      name: "a named wallet: mints to it",
      recipient: OTHER_WALLET_RECIPIENT,
      mintedTo: OTHER_WALLET_RECIPIENT.value,
    },
  ])("executed, $name, and clears the request", async ({ recipient, mintedTo }) => {
    const { contract, ctx } = await deployListedVault();
    const { context: sent, requestId } = await sentDeposit(contract, ctx, TRON_TX, DEPOSIT);
    const attested = await attest(
      contract,
      sent,
      respond(requestId, OutputKind.executed, OUTPUT_TRUE, TRON_ATTESTED_HEIGHT),
    );
    const settled = (
      await contract.circuits.completeDeposit(
        attested,
        requestId,
        OUTPUT_TRUE,
        MINT_NONCE,
        recipient,
      )
    ).context;
    expect(coinsMinted(attested, settled)).toEqual([
      {
        coinInfo: {
          nonce: MINT_NONCE,
          color: colourOf(pureCircuits.coinColour(TRC20, UNSHIFTED)),
          value: AMOUNT,
        },
        recipient: mintedTo,
      },
    ]);
    const state = ledgerOf(settled);
    expect(state.bidirectionalDepositMap.isEmpty()).toBe(true);
    expect(state.depositSettleViews.isEmpty()).toBe(true);
    expect(state.outputRequestBuffer.isEmpty()).toBe(true);
    expect(state.outputAttestationBuffer.isEmpty()).toBe(true);
  });

  it.each([OutputKind.failed, OutputKind.unviable])(
    "closes the request without minting on verdict %s",
    async (outputKind) => {
      const { contract, ctx } = await deployListedVault();
      const { context: sent, requestId } = await sentDeposit(contract, ctx, TRON_TX, DEPOSIT);
      const attested = await attest(
        contract,
        sent,
        respond(requestId, outputKind, OUTPUT_EMPTY, TRON_ATTESTED_HEIGHT),
      );
      const settled = (
        await contract.circuits.completeDeposit(
          attested,
          requestId,
          OUTPUT_FALSE,
          MINT_NONCE,
          CALLER_RECIPIENT,
        )
      ).context;
      expect(coinsMinted(attested, settled)).toEqual([]);
      expect(ledgerOf(settled).bidirectionalDepositMap.isEmpty()).toBe(true);
      expect(ledgerOf(settled).outputRequestBuffer.isEmpty()).toBe(true);
    },
  );

  it.each([
    { name: "a tampered output", attested: OUTPUT_TRUE, presented: OUTPUT_FALSE },
    { name: "an output over an empty attestation", attested: OUTPUT_EMPTY, presented: OUTPUT_TRUE },
  ])("rejects $name", async ({ attested: attestedOutput, presented }) => {
    const { contract, ctx } = await deployListedVault();
    const { context: sent, requestId } = await sentDeposit(contract, ctx, TRON_TX, DEPOSIT);
    const attested = await attest(
      contract,
      sent,
      respond(requestId, OutputKind.executed, attestedOutput, TRON_ATTESTED_HEIGHT),
    );
    await expect(
      contract.circuits.completeDeposit(
        attested,
        requestId,
        presented,
        MINT_NONCE,
        CALLER_RECIPIENT,
      ),
    ).rejects.toThrow(/Output does not match the attestation/);
  });

  it("rejects a caller other than the depositor, even one naming themselves recipient", async () => {
    const { contract, ctx } = await deployListedVault();
    const { context: sent, requestId } = await sentDeposit(contract, ctx, TRON_TX, DEPOSIT);
    const attested = await attest(
      contract,
      sent,
      respond(requestId, OutputKind.executed, OUTPUT_TRUE, TRON_ATTESTED_HEIGHT),
    );
    await expect(
      contract.circuits.completeDeposit(
        asCaller(attested, OTHER_SECRET_KEY),
        requestId,
        OUTPUT_TRUE,
        MINT_NONCE,
        OTHER_WALLET_RECIPIENT,
      ),
    ).rejects.toThrow(/Not the requester/);
  });

  it("claims once: a second claim for the same request rejects", async () => {
    const { contract, ctx } = await deployListedVault();
    const { context: sent, requestId } = await sentDeposit(contract, ctx, TRON_TX, DEPOSIT);
    const attested = await attest(
      contract,
      sent,
      respond(requestId, OutputKind.executed, OUTPUT_TRUE, TRON_ATTESTED_HEIGHT),
    );
    const settled = (
      await contract.circuits.completeDeposit(
        attested,
        requestId,
        OUTPUT_TRUE,
        MINT_NONCE,
        CALLER_RECIPIENT,
      )
    ).context;
    await expect(
      contract.circuits.completeDeposit(
        settled,
        requestId,
        OUTPUT_TRUE,
        MINT_NONCE,
        CALLER_RECIPIENT,
      ),
    ).rejects.toThrow(/Request not sent/);
  });

  it("rejects while the attestation waits in the queue", async () => {
    const { contract, ctx } = await deployListedVault();
    const { context: sent, requestId } = await sentDeposit(contract, ctx, TRON_TX, DEPOSIT);
    const queued = (
      await contract.circuits.queueAttestation(
        sent,
        respond(requestId, OutputKind.executed, OUTPUT_TRUE, TRON_ATTESTED_HEIGHT),
      )
    ).context;
    await expect(
      contract.circuits.completeDeposit(
        queued,
        requestId,
        OUTPUT_TRUE,
        MINT_NONCE,
        CALLER_RECIPIENT,
      ),
    ).rejects.toThrow(/Attestation not flushed/);
  });
});

// USDT's transfer returns false on success, every other TRC-20's true.
describe("completeDeposit expected transfer result", () => {
  it.each([
    { name: "USDT returning false mints", token: USDT, output: OUTPUT_FALSE, mints: true },
    { name: "USDT returning true mints nothing", token: USDT, output: OUTPUT_TRUE, mints: false },
    { name: "another TRC-20 returning true mints", token: TRC20, output: OUTPUT_TRUE, mints: true },
    {
      name: "another TRC-20 returning false mints nothing",
      token: TRC20,
      output: OUTPUT_FALSE,
      mints: false,
    },
  ])("$name and closes the request", async ({ token, output, mints }) => {
    const { contract, ctx } = await deployListedVault();
    const { context: sent, requestId } = await sentDeposit(contract, ctx, TRON_TX, {
      tokenAddress: token,
      amount: AMOUNT,
    });
    const attested = await attest(
      contract,
      sent,
      respond(requestId, OutputKind.executed, output, TRON_ATTESTED_HEIGHT),
    );
    const settled = (
      await contract.circuits.completeDeposit(
        attested,
        requestId,
        output,
        MINT_NONCE,
        CALLER_RECIPIENT,
      )
    ).context;
    expect(coinsMinted(attested, settled).map(({ coinInfo }) => coinInfo)).toEqual(
      mints
        ? [
            {
              nonce: MINT_NONCE,
              color: colourOf(pureCircuits.tokenDomainSeparator(token)),
              value: AMOUNT,
            },
          ]
        : [],
    );
    expect(ledgerOf(settled).bidirectionalDepositMap.isEmpty()).toBe(true);
    expect(ledgerOf(settled).outputRequestBuffer.isEmpty()).toBe(true);
  });

  it("with the zero address as USDT, every TRC-20 must return true", async () => {
    const { contract, ctx } = await deployVault(SECRET_KEY);
    const initialised = (
      await contract.circuits.initialise(
        ctx,
        VAULT_TRON,
        MPC_RESPONSE_KEY,
        MPC_KEY_VERSION,
        TRON_START_HEIGHT,
        new Uint8Array(20),
      )
    ).context;
    const listed = (await contract.circuits.addAllowedToken(initialised, USDT, UNSHIFTED)).context;
    const { context: sent, requestId } = await sentDeposit(contract, listed, TRON_TX, {
      tokenAddress: USDT,
      amount: AMOUNT,
    });
    const attested = await attest(
      contract,
      sent,
      respond(requestId, OutputKind.executed, OUTPUT_FALSE, TRON_ATTESTED_HEIGHT),
    );
    const settled = (
      await contract.circuits.completeDeposit(
        attested,
        requestId,
        OUTPUT_FALSE,
        MINT_NONCE,
        CALLER_RECIPIENT,
      )
    ).context;
    expect(coinsMinted(attested, settled)).toEqual([]);
  });
});

// A shifted token's amount is in coin units: the transfer moves amount·factor base units,
// and the settle mints amount coin units in the token's listed colour.
describe("deposit of a shifted token", () => {
  it.each([
    {
      name: "an unshifted token moves the amount and keeps its colour",
      token: TRC20,
      base: AMOUNT,
      colour: colourOf(pureCircuits.tokenDomainSeparator(TRC20)),
    },
    {
      name: "a 10^6-shifted token moves amount·10^6",
      token: MICRO_SHIFTED_TRC20,
      base: AMOUNT * SHIFT_6,
      colour: colourOf(pureCircuits.coinColour(MICRO_SHIFTED_TRC20, SHIFT_6)),
    },
    {
      name: "a 10^12-shifted token moves amount·10^12",
      token: SHIFTED_TRC20,
      base: AMOUNT * SHIFT_12,
      colour: colourOf(pureCircuits.coinColour(SHIFTED_TRC20, SHIFT_12)),
    },
  ])("$name and mints the amount in coin units", async ({ token, base, colour }) => {
    const { contract, ctx } = await deployListedVault();
    const { context: sent, requestId } = await sentDeposit(contract, ctx, TRON_TX, {
      tokenAddress: token,
      amount: AMOUNT,
    });
    expect(ledgerOf(sent).bidirectionalDepositMap.lookup(requestId).txParams.calldata).toEqual({
      is_some: true,
      value: {
        selector: TRANSFER_SELECTOR,
        noWords: 2n,
        words: [evmAddressAbiWord(VAULT_TRON), numericAbiWord(base)],
      },
    });
    const attested = await attest(
      contract,
      sent,
      respond(requestId, OutputKind.executed, OUTPUT_TRUE, TRON_ATTESTED_HEIGHT),
    );
    const settled = (
      await contract.circuits.completeDeposit(
        attested,
        requestId,
        OUTPUT_TRUE,
        MINT_NONCE,
        CALLER_RECIPIENT,
      )
    ).context;
    expect(coinsMinted(attested, settled).map(({ coinInfo }) => coinInfo)).toEqual([
      { nonce: MINT_NONCE, color: colour, value: AMOUNT },
    ]);
  });

  it("mints a shifted token in neither its unshifted colour nor another factor's", async () => {
    const { contract, ctx } = await deployListedVault();
    const { context: sent, requestId } = await sentDeposit(contract, ctx, TRON_TX, SHIFTED_DEPOSIT);
    const attested = await attest(
      contract,
      sent,
      respond(requestId, OutputKind.executed, OUTPUT_TRUE, TRON_ATTESTED_HEIGHT),
    );
    const settled = (
      await contract.circuits.completeDeposit(
        attested,
        requestId,
        OUTPUT_TRUE,
        MINT_NONCE,
        CALLER_RECIPIENT,
      )
    ).context;
    const minted = only(coinsMinted(attested, settled), "minted coin").coinInfo.color;
    expect(minted).not.toEqual(colourOf(pureCircuits.tokenDomainSeparator(SHIFTED_TRC20)));
    expect(minted).not.toEqual(colourOf(pureCircuits.coinColour(SHIFTED_TRC20, SHIFT_6)));
  });

  it("moves the largest mintable amount at the 10^12 shift", async () => {
    const { contract, ctx } = await deployListedVault();
    const { context: sent, requestId } = await sentDeposit(contract, ctx, TRON_TX, {
      tokenAddress: SHIFTED_TRC20,
      amount: UINT64_MAX,
    });
    expect(
      ledgerOf(sent).bidirectionalDepositMap.lookup(requestId).txParams.calldata.value.words,
    ).toEqual([evmAddressAbiWord(VAULT_TRON), numericAbiWord(UINT64_MAX * SHIFT_12)]);
  });
});

const TRC20 = bytes(20, 0x7a);
const UNLISTED_TRC20 = bytes(20, 0x99);
// Tokens whose coins count 10^12 and 10^6 base units each.
const SHIFTED_TRC20 = bytes(20, 0x5a);
const MICRO_SHIFTED_TRC20 = bytes(20, 0x6b);
const UNSHIFTED = 1n;
const SHIFT_6 = 10n ** 6n;
const SHIFT_12 = 10n ** 12n;
const AMOUNT = 1_000_000n;
const UINT64_MAX = 18446744073709551615n;
const INT64_MAX = 9223372036854775807n;
const TRON_ATTESTED_HEIGHT = TRON_START_HEIGHT + 1n;
const TRANSFER_SELECTOR = Uint8Array.of(0xa9, 0x05, 0x9c, 0xbb);
const UNKNOWN_REQUEST_ID = bytes(32, 0x3c);

const TRON_TX: TxFields = {
  refBlockBytes: Uint8Array.of(0x12, 0x34),
  refBlockHash: bytes(8, 0x56),
  timestamp: 1_700_000_000_000n,
  expiration: 1_700_003_600_000n,
  feeLimit: 100_000_000n,
};
const DEPOSIT: DepositRequest = { tokenAddress: TRC20, amount: AMOUNT };
const OTHER_DEPOSIT: DepositRequest = { tokenAddress: TRC20, amount: AMOUNT + 1n };
const SHIFTED_DEPOSIT: DepositRequest = { tokenAddress: SHIFTED_TRC20, amount: AMOUNT };

const MINT_NONCE = bytes(32, 0x2e);
const OUTPUT_EMPTY = new Uint8Array(0);
const OUTPUT_TRUE = Uint8Array.of(1);
const OUTPUT_FALSE = Uint8Array.of(0);
const CALLER_RECIPIENT = {
  is_some: false,
  value: {
    is_left: true,
    left: { bytes: new Uint8Array(32) },
    right: { bytes: new Uint8Array(32) },
  },
};
const CALLER_RECIPIENT_MINTED = {
  is_left: true,
  left: { bytes: hexToBytes(CPK) },
  right: { bytes: new Uint8Array(32) },
};
const OTHER_WALLET_RECIPIENT = {
  is_some: true,
  value: { is_left: true, left: { bytes: bytes(32, 0x21) }, right: { bytes: new Uint8Array(32) } },
};

/** The vault initialised, with every token the deposit tests use listed. */
async function deployListedVault(): Promise<{
  contract: Contract<VaultPrivateState>;
  ctx: VaultContext;
}> {
  const { contract, ctx } = await deployInitialisedVault();
  let next = (await contract.circuits.addAllowedToken(ctx, TRC20, UNSHIFTED)).context;
  next = (await contract.circuits.addAllowedToken(next, USDT, UNSHIFTED)).context;
  next = (await contract.circuits.addAllowedToken(next, SHIFTED_TRC20, SHIFT_12)).context;
  next = (await contract.circuits.addAllowedToken(next, MICRO_SHIFTED_TRC20, SHIFT_6)).context;
  return { contract, ctx: next };
}

/** The request id the call from `before` to `after` started. */
function newRequestId(before: VaultContext, after: VaultContext): Uint8Array {
  const known = ledgerOf(before).bidirectionalDepositMap;
  const started = [...ledgerOf(after).bidirectionalDepositMap].filter(
    ([requestId]) => !known.member(requestId),
  );
  return only(started, "started request")[0];
}

async function flush(
  contract: Contract<VaultPrivateState>,
  ctx: VaultContext,
  items: FlushItems,
): Promise<VaultContext> {
  return (await contract.circuits.flushQueue(ctx, flushSlots(items))).context;
}

/** Start, flush and send one deposit, returning the context and its request id. */
async function sentDeposit(
  contract: Contract<VaultPrivateState>,
  ctx: VaultContext,
  tronTx: TxFields,
  deposit: DepositRequest,
): Promise<{ context: VaultContext; requestId: Uint8Array }> {
  const started = (await contract.circuits.startDeposit(ctx, tronTx, deposit)).context;
  const requestId = newRequestId(ctx, started);
  const flushed = await flush(contract, started, { requestIds: [requestId], attestationIds: [] });
  const sent = (await contract.circuits.sendDeposit(flushed, requestId)).context;
  return { context: sent, requestId };
}

/** An attestation the MPC response key signs, in the shape the circuit takes. */
function respond(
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

/** Queue the attestation and flush it. */
async function attest(
  contract: Contract<VaultPrivateState>,
  ctx: VaultContext,
  attestation: RespondBidirectionalEvent,
): Promise<VaultContext> {
  const queued = (await contract.circuits.queueAttestation(ctx, attestation)).context;
  return flush(contract, queued, { requestIds: [], attestationIds: [attestation.requestId] });
}

function coinsMinted(before: VaultContext, after: VaultContext) {
  const beforeState = before.callContext.currentZswapLocalState;
  const afterState = after.callContext.currentZswapLocalState;
  if (!beforeState || !afterState) {
    throw new Error("expected zswap local state on the circuit context");
  }
  return afterState.outputs.slice(beforeState.outputs.length);
}

/** A vault coin's raw token type, from the domain separator its listing stores. */
function colourOf(domainSeparator: Uint8Array): Uint8Array {
  return hexToBytes(rawTokenType(domainSeparator, VAULT_ADDRESS));
}

function only<T>(items: Iterable<T>, what: string): T {
  const all = [...items];
  const item = all.at(0);
  if (all.length !== 1 || item === undefined) {
    throw new Error(`expected exactly one ${what}; got ${String(all.length)}`);
  }
  return item;
}
