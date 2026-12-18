import type { EncodedShieldedCoinInfo } from "@midnightntwrk/compact-runtime-v1";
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
  serializeRespondOutput,
  TxParamType,
} from "@sig-net/midnight";
import { describe, expect, it } from "vitest";

import {
  ApproveSpender,
  type Contract,
  pureCircuits,
  type RedeemRequest,
  type SupplyRequest,
  type TokenFees,
  type TxWindow,
  VAULT_APPROVE_REQUESTS_PATH,
  VAULT_PATH_BYTES,
  VAULT_REDEEM_REQUESTS_PATH,
  VAULT_SUPPLY_REQUESTS_PATH,
  type VaultFeeLimits,
  type VaultPrivateState,
} from "../src/index.ts";
import {
  asCaller,
  attest,
  BASE_WINDOW,
  burnAndFee,
  bytes,
  CALLER_MINTED,
  coinsMinted,
  colourOf,
  deployInitialisedVault,
  deployVault,
  DEST_TRON,
  DISTINCT_FEE_LIMITS,
  flush,
  INT64_MAX,
  ledgerOf,
  MINT_NONCE,
  MPC_KEY_VERSION,
  offsetQuotient,
  only,
  OTHER_SECRET_KEY,
  OUTPUT_EMPTY,
  OUTPUT_FALSE,
  OUTPUT_IGNORED_AMOUNT,
  OUTPUT_IGNORED_BOOL,
  OUTPUT_TRUE,
  respond,
  SECRET_KEY,
  SIGNET_ADDRESS,
  SWAP_ROUTER,
  TRON_ATTESTED_HEIGHT,
  TRON_START_HEIGHT,
  UINT64_MAX,
  UNKNOWN_REQUEST_ID,
  UNSHIFTED,
  VAULT_ADDRESS,
  VAULT_TRON,
  type VaultContext,
  zswapOutputs,
} from "./vault-simulator.ts";

describe("setLendPair", () => {
  it("records the pair and the minimum supply", async () => {
    const { contract, ctx } = await deployListedVault();
    const paired = (
      await contract.circuits.setLendPair(ctx, SHIFTED_UNDERLYING, SHARE_TOKEN, MIN_SUPPLY)
    ).context;
    const state = ledgerOf(paired);
    expect(state.lendUnderlying).toEqual(SHIFTED_UNDERLYING);
    expect(state.lendShareToken).toEqual(SHARE_TOKEN);
    expect(state.lendMinSupply).toBe(MIN_SUPPLY);
  });

  it("is deployer-gated", async () => {
    const { contract, ctx } = await deployListedVault();
    await expect(
      contract.circuits.setLendPair(
        asCaller(ctx, OTHER_SECRET_KEY),
        SHIFTED_UNDERLYING,
        SHARE_TOKEN,
        MIN_SUPPLY,
      ),
    ).rejects.toThrow(/Not the deployer/);
  });

  it("is one-shot: a second pair is refused, keeping the first", async () => {
    const { contract, ctx } = await deployPairedVault(SHIFTED_UNDERLYING);
    await expect(
      contract.circuits.setLendPair(ctx, PLAIN_UNDERLYING, SHARE_TOKEN, 1n),
    ).rejects.toThrow(/Lend pair already set/);
    expect(ledgerOf(ctx).lendUnderlying).toEqual(SHIFTED_UNDERLYING);
    expect(ledgerOf(ctx).lendMinSupply).toBe(MIN_SUPPLY);
  });

  it.each([
    {
      name: "a zero underlying",
      underlying: ZERO_ADDRESS,
      shareToken: SHARE_TOKEN,
      minSupply: MIN_SUPPLY,
      throws: /Underlying cannot be zero/,
    },
    {
      name: "a zero share token",
      underlying: SHIFTED_UNDERLYING,
      shareToken: ZERO_ADDRESS,
      minSupply: MIN_SUPPLY,
      throws: /Share token cannot be zero/,
    },
    {
      name: "an identical underlying and share token",
      underlying: SHARE_TOKEN,
      shareToken: SHARE_TOKEN,
      minSupply: MIN_SUPPLY,
      throws: /Underlying and share token must differ/,
    },
    {
      name: "an unlisted underlying",
      underlying: UNLISTED_TOKEN,
      shareToken: SHARE_TOKEN,
      minSupply: MIN_SUPPLY,
      throws: /Token not allowed/,
    },
    {
      name: "an unlisted share token",
      underlying: SHIFTED_UNDERLYING,
      shareToken: UNLISTED_TOKEN,
      minSupply: MIN_SUPPLY,
      throws: /Token not allowed/,
    },
    {
      name: "a zero minimum supply",
      underlying: SHIFTED_UNDERLYING,
      shareToken: SHARE_TOKEN,
      minSupply: 0n,
      throws: /Minimum supply must be positive/,
    },
  ])("refuses $name", async ({ underlying, shareToken, minSupply, throws }) => {
    const { contract, ctx } = await deployListedVault();
    await expect(
      contract.circuits.setLendPair(ctx, underlying, shareToken, minSupply),
    ).rejects.toThrow(throws);
  });

  it("refuses before initialise", async () => {
    const { contract, ctx } = await deployVault(SECRET_KEY);
    await expect(
      contract.circuits.setLendPair(ctx, SHIFTED_UNDERLYING, SHARE_TOKEN, MIN_SUPPLY),
    ).rejects.toThrow(/Not initialised/);
  });
});

describe("approve round trip", () => {
  it.each([
    {
      name: "the share token's approval of the underlying",
      deploy: () => deployPairedVault(SHIFTED_UNDERLYING),
      token: SHIFTED_UNDERLYING,
      spender: ApproveSpender.lendShareToken,
      spenderAddress: SHARE_TOKEN,
    },
    {
      name: "the router's approval of a listed token",
      deploy: deployRoutedVault,
      token: PLAIN_UNDERLYING,
      spender: ApproveSpender.swapRouter,
      spenderAddress: SWAP_ROUTER,
    },
  ])(
    "starts, flushes, sends, attests and completes $name, minting nothing",
    async ({ deploy, token, spender, spenderAddress }) => {
      const { contract, ctx } = await deploy();

      const { context: started, result: requestId } = await contract.circuits.startApprove(
        ctx,
        BASE_WINDOW,
        token,
        spender,
      );
      const signEvent = ledgerOf(started).bidirectionalApproveMap.lookup(requestId);
      if (!isTronRequest(signEvent)) throw new Error("expected a Tron request");
      expect(requestIdHex(calculateRequestId(signEvent))).toBe(requestIdHex(requestId));
      expect(signEvent.txParamType).toBe(TxParamType.tronTriggerSmartContract);
      expect(signEvent.path).toEqual(VAULT_PATH_BYTES);
      expect(signEvent.keyVersion).toBe(MPC_KEY_VERSION);
      expect(signEvent.algo).toBe(MPCSignatureAlgorithm.ecdsa);
      expect(signEvent.signatureDest).toBe(MPCDestination.unused);
      expect(signEvent.executionDest).toEqual(signetCircuits.tronCaip2Id());
      expect(signEvent.outputDeserializationSchema).toEqual(pureCircuits.vaultOutputSchema());
      expect(signEvent.respondSerializationSchema).toEqual(new Uint8Array(0));
      expect(signEvent.txParams).toEqual({
        ...BASE_WINDOW,
        feeLimit: DEFAULT_FEE_LIMITS.approve,
        contractAddress: Uint8Array.of(0x41, ...token),
        callValue: 0n,
        calldata: {
          is_some: true,
          value: {
            selector: pureCircuits.approveSelector(),
            noWords: 2n,
            words: [
              evmAddressAbiWord(spenderAddress),
              numericAbiWord(pureCircuits.unlimitedAllowance()),
            ],
          },
        },
      });
      expect(ledgerOf(started).inputRequestBuffer.lookup(requestId)).toEqual(
        pureCircuits.ownershipCommitment(requestId, SECRET_KEY),
      );
      expect(zswapOutputs(started)).toEqual([]);

      const flushed = await flush(contract, started, {
        requestIds: [requestId],
        attestationIds: [],
      });
      const sent = (await contract.circuits.sendApprove(flushed, requestId)).context;
      expect(ledgerOf(sent).outputRequestBuffer.lookup(requestId).sent).toBe(true);
      const rawLedger = readSignetRequestsLedgerFromState(
        sent.callContext.currentQueryContext.state,
        VAULT_APPROVE_REQUESTS_PATH,
      );
      expect(rawLedger.requestsIndex.get(requestIdHex(requestId))).toEqual(signEvent);
      const notification = only(decodeSignetLogEvents(sent.events, SIGNET_ADDRESS), "notification");
      const post = decodeSignBidirectionalEventNotificationPayload(notification.payload);
      expect(requestIdHex(post.requestId)).toBe(requestIdHex(requestId));
      expect(decodeSignBidirectionalNotification(post.event)).toEqual({
        version: 1,
        callerAddress: bytesToHex(hexToBytes(VAULT_ADDRESS)),
        requestsPath: [...VAULT_APPROVE_REQUESTS_PATH],
      });

      const attested = await attest(
        contract,
        sent,
        respond(requestId, OutputKind.executed, OUTPUT_TRUE, TRON_ATTESTED_HEIGHT),
      );
      const completed = (await contract.circuits.completeApprove(attested, requestId, OUTPUT_TRUE))
        .context;
      expect(coinsMinted(attested, completed)).toEqual([]);
      const settled = ledgerOf(completed);
      expect(settled.bidirectionalApproveMap.isEmpty()).toBe(true);
      expect(settled.inputRequestBuffer.isEmpty()).toBe(true);
      expect(settled.outputRequestBuffer.isEmpty()).toBe(true);
      expect(settled.inputAttestationBuffer.isEmpty()).toBe(true);
      expect(settled.outputAttestationBuffer.isEmpty()).toBe(true);
    },
  );
});

describe("startApprove", () => {
  it.each([
    { name: "the share token", spender: ApproveSpender.lendShareToken },
    { name: "the router", spender: ApproveSpender.swapRouter },
  ])(
    "signs $name's approval under the approve fee limit setFeeLimits last set",
    async ({ spender }) => {
      const { contract, ctx } = await deployPairedRoutedVault();
      const limited = (await contract.circuits.setFeeLimits(ctx, DISTINCT_FEE_LIMITS)).context;
      const { context: started, result: requestId } = await contract.circuits.startApprove(
        limited,
        BASE_WINDOW,
        SHIFTED_UNDERLYING,
        spender,
      );
      expect(ledgerOf(started).bidirectionalApproveMap.lookup(requestId).txParams.feeLimit).toBe(
        DISTINCT_FEE_LIMITS.approve,
      );
    },
  );

  it.each([
    { name: "the lend underlying", token: SHIFTED_UNDERLYING },
    { name: "a listed token outside the lend pair", token: PLAIN_UNDERLYING },
    { name: "the share token", token: SHARE_TOKEN },
  ])("lets the router spend $name", async ({ token }) => {
    const { contract, ctx } = await deployRoutedVault();
    const { context: started, result: requestId } = await contract.circuits.startApprove(
      ctx,
      BASE_WINDOW,
      token,
      ApproveSpender.swapRouter,
    );
    const { txParams } = ledgerOf(started).bidirectionalApproveMap.lookup(requestId);
    expect(txParams.contractAddress).toEqual(Uint8Array.of(0x41, ...token));
    expect(txParams.calldata.value.words).toEqual([
      evmAddressAbiWord(SWAP_ROUTER),
      numericAbiWord(pureCircuits.unlimitedAllowance()),
    ]);
  });

  it.each([
    {
      name: "the router's approval before the router is set",
      token: SHIFTED_UNDERLYING,
      spender: ApproveSpender.swapRouter,
      throws: /Swap router not set/,
    },
    {
      name: "the router's approval of an unlisted token",
      token: UNLISTED_TOKEN,
      spender: ApproveSpender.swapRouter,
      throws: /Token not allowed/,
    },
    {
      name: "the share token's approval of an unlisted token",
      token: UNLISTED_TOKEN,
      spender: ApproveSpender.lendShareToken,
      throws: /Token not allowed/,
    },
    {
      name: "the share token's approval of a listed token other than the underlying",
      token: PLAIN_UNDERLYING,
      spender: ApproveSpender.lendShareToken,
      throws: /The share token may spend only the underlying/,
    },
    {
      name: "the share token's approval of itself",
      token: SHARE_TOKEN,
      spender: ApproveSpender.lendShareToken,
      throws: /The share token may spend only the underlying/,
    },
  ])("refuses $name", async ({ token, spender, throws }) => {
    const { contract, ctx } = await deployPairedVault(SHIFTED_UNDERLYING);
    await expect(contract.circuits.startApprove(ctx, BASE_WINDOW, token, spender)).rejects.toThrow(
      throws,
    );
  });

  it.each([
    { name: "the share token", spender: ApproveSpender.lendShareToken },
    { name: "the router", spender: ApproveSpender.swapRouter },
  ])("is deployer-gated for $name's approval", async ({ spender }) => {
    const { contract, ctx } = await deployPairedRoutedVault();
    await expect(
      contract.circuits.startApprove(
        asCaller(ctx, OTHER_SECRET_KEY),
        BASE_WINDOW,
        SHIFTED_UNDERLYING,
        spender,
      ),
    ).rejects.toThrow(/Not the deployer/);
  });

  it("refuses the share token's approval before the pair is set", async () => {
    const { contract, ctx } = await deployRoutedVault();
    await expect(
      contract.circuits.startApprove(
        ctx,
        BASE_WINDOW,
        SHIFTED_UNDERLYING,
        ApproveSpender.lendShareToken,
      ),
    ).rejects.toThrow(/Lend pair not set/);
  });

  it.each([
    { name: "the share token", spender: ApproveSpender.lendShareToken },
    { name: "the router", spender: ApproveSpender.swapRouter },
  ])("refuses $name's approval before initialise", async ({ spender }) => {
    const { contract, ctx } = await deployVault(SECRET_KEY);
    await expect(
      contract.circuits.startApprove(ctx, BASE_WINDOW, SHIFTED_UNDERLYING, spender),
    ).rejects.toThrow(/Not initialised/);
  });

  it.each([
    {
      name: "a timestamp past int64",
      window: { ...BASE_WINDOW, timestamp: INT64_MAX + 1n, expiration: INT64_MAX + 2n },
      throws: /Tron timestamp exceeds int64/,
    },
    {
      name: "an expiration past int64",
      window: { ...BASE_WINDOW, expiration: INT64_MAX + 1n },
      throws: /Tron expiration exceeds int64/,
    },
    {
      name: "an expiration equal to the timestamp",
      window: { ...BASE_WINDOW, expiration: BASE_WINDOW.timestamp },
      throws: /Tron expiration must follow its timestamp/,
    },
  ])("refuses $name", async ({ window, throws }) => {
    const { contract, ctx } = await deployPairedVault(SHIFTED_UNDERLYING);
    await expect(
      contract.circuits.startApprove(
        ctx,
        window,
        SHIFTED_UNDERLYING,
        ApproveSpender.lendShareToken,
      ),
    ).rejects.toThrow(throws);
  });

  it("refuses an identical approval from start until complete", async () => {
    const { contract, ctx } = await deployPairedVault(SHIFTED_UNDERLYING);
    const { context: started, result: requestId } = await contract.circuits.startApprove(
      ctx,
      BASE_WINDOW,
      SHIFTED_UNDERLYING,
      ApproveSpender.lendShareToken,
    );
    await expect(
      contract.circuits.startApprove(
        started,
        BASE_WINDOW,
        SHIFTED_UNDERLYING,
        ApproveSpender.lendShareToken,
      ),
    ).rejects.toThrow(/Identical request in flight/);
    const flushed = await flush(contract, started, { requestIds: [requestId], attestationIds: [] });
    const sent = (await contract.circuits.sendApprove(flushed, requestId)).context;
    const attested = await attest(
      contract,
      sent,
      respond(requestId, OutputKind.executed, OUTPUT_TRUE, TRON_ATTESTED_HEIGHT),
    );
    await expect(
      contract.circuits.startApprove(
        attested,
        BASE_WINDOW,
        SHIFTED_UNDERLYING,
        ApproveSpender.lendShareToken,
      ),
    ).rejects.toThrow(/Identical request in flight/);
    const settled = (await contract.circuits.completeApprove(attested, requestId, OUTPUT_TRUE))
      .context;
    const again = (
      await contract.circuits.startApprove(
        settled,
        BASE_WINDOW,
        SHIFTED_UNDERLYING,
        ApproveSpender.lendShareToken,
      )
    ).context;
    expect(ledgerOf(again).bidirectionalApproveMap.size()).toBe(1n);
  });

  it("refuses an identical router approval in flight", async () => {
    const { contract, ctx } = await deployRoutedVault();
    const started = (
      await contract.circuits.startApprove(
        ctx,
        BASE_WINDOW,
        SHIFTED_UNDERLYING,
        ApproveSpender.swapRouter,
      )
    ).context;
    await expect(
      contract.circuits.startApprove(
        started,
        BASE_WINDOW,
        SHIFTED_UNDERLYING,
        ApproveSpender.swapRouter,
      ),
    ).rejects.toThrow(/Identical request in flight/);
  });

  it("accepts an approval that differs from one in flight only in its spender", async () => {
    const { contract, ctx } = await deployPairedRoutedVault();
    const first = (
      await contract.circuits.startApprove(
        ctx,
        BASE_WINDOW,
        SHIFTED_UNDERLYING,
        ApproveSpender.lendShareToken,
      )
    ).context;
    const second = (
      await contract.circuits.startApprove(
        first,
        BASE_WINDOW,
        SHIFTED_UNDERLYING,
        ApproveSpender.swapRouter,
      )
    ).context;
    expect(ledgerOf(second).bidirectionalApproveMap.size()).toBe(2n);
  });

  it.each([
    { name: "timestamp", window: { ...BASE_WINDOW, timestamp: BASE_WINDOW.timestamp - 1n } },
    { name: "reference block hash", window: { ...BASE_WINDOW, refBlockHash: bytes(8, 0x57) } },
  ])(
    "accepts an approval that differs from one in flight only in its $name",
    async ({ window }) => {
      const { contract, ctx } = await deployPairedVault(SHIFTED_UNDERLYING);
      const first = (
        await contract.circuits.startApprove(
          ctx,
          BASE_WINDOW,
          SHIFTED_UNDERLYING,
          ApproveSpender.lendShareToken,
        )
      ).context;
      const second = (
        await contract.circuits.startApprove(
          first,
          window,
          SHIFTED_UNDERLYING,
          ApproveSpender.lendShareToken,
        )
      ).context;
      expect(ledgerOf(second).bidirectionalApproveMap.size()).toBe(2n);
    },
  );

  it("accepts an approval that differs from one in flight only in the fee limit set between", async () => {
    const { contract, ctx } = await deployPairedVault(SHIFTED_UNDERLYING);
    const first = (
      await contract.circuits.startApprove(
        ctx,
        BASE_WINDOW,
        SHIFTED_UNDERLYING,
        ApproveSpender.lendShareToken,
      )
    ).context;
    const limited = (await contract.circuits.setFeeLimits(first, DISTINCT_FEE_LIMITS)).context;
    const second = (
      await contract.circuits.startApprove(
        limited,
        BASE_WINDOW,
        SHIFTED_UNDERLYING,
        ApproveSpender.lendShareToken,
      )
    ).context;
    expect(ledgerOf(second).bidirectionalApproveMap.size()).toBe(2n);
  });
});

describe("sendApprove", () => {
  it("is permissionless and refuses a second send", async () => {
    const { contract, ctx } = await deployPairedVault(SHIFTED_UNDERLYING);
    const { context: started, result: requestId } = await contract.circuits.startApprove(
      ctx,
      BASE_WINDOW,
      SHIFTED_UNDERLYING,
      ApproveSpender.lendShareToken,
    );
    const flushed = await flush(contract, started, { requestIds: [requestId], attestationIds: [] });
    const sent = (
      await contract.circuits.sendApprove(asCaller(flushed, OTHER_SECRET_KEY), requestId)
    ).context;
    expect(ledgerOf(sent).outputRequestBuffer.lookup(requestId).sent).toBe(true);
    await expect(contract.circuits.sendApprove(sent, requestId)).rejects.toThrow(
      /Request already sent/,
    );
  });

  it("refuses a request the flush has not moved", async () => {
    const { contract, ctx } = await deployPairedVault(SHIFTED_UNDERLYING);
    const started = await contract.circuits.startApprove(
      ctx,
      BASE_WINDOW,
      SHIFTED_UNDERLYING,
      ApproveSpender.lendShareToken,
    );
    await expect(contract.circuits.sendApprove(started.context, started.result)).rejects.toThrow(
      /Request not flushed/,
    );
  });

  it("refuses before initialise", async () => {
    const { contract, ctx } = await deployVault(SECRET_KEY);
    await expect(contract.circuits.sendApprove(ctx, UNKNOWN_REQUEST_ID)).rejects.toThrow(
      /Not initialised/,
    );
  });
});

describe("completeApprove", () => {
  // An approval surrendered nothing, so every verdict only closes the request.
  it.each([
    {
      name: "an executed approve returning true",
      outputKind: OutputKind.executed,
      signedOutput: OUTPUT_TRUE,
      presentedOutput: OUTPUT_TRUE,
    },
    {
      name: "an executed approve returning false",
      outputKind: OutputKind.executed,
      signedOutput: OUTPUT_FALSE,
      presentedOutput: OUTPUT_FALSE,
    },
    {
      name: "a failed approve",
      outputKind: OutputKind.failed,
      signedOutput: OUTPUT_EMPTY,
      presentedOutput: OUTPUT_IGNORED_BOOL,
    },
    {
      name: "an unviable approve",
      outputKind: OutputKind.unviable,
      signedOutput: OUTPUT_EMPTY,
      presentedOutput: OUTPUT_IGNORED_BOOL,
    },
  ])("closes $name, minting nothing", async ({ outputKind, signedOutput, presentedOutput }) => {
    const { contract, ctx } = await deployPairedVault(SHIFTED_UNDERLYING);
    const { context: sent, requestId } = await sentApprove(contract, ctx);
    const attested = await attest(
      contract,
      sent,
      respond(requestId, outputKind, signedOutput, TRON_ATTESTED_HEIGHT),
    );
    const settled = (await contract.circuits.completeApprove(attested, requestId, presentedOutput))
      .context;
    expect(coinsMinted(attested, settled)).toEqual([]);
    expect(ledgerOf(settled).bidirectionalApproveMap.isEmpty()).toBe(true);
    expect(ledgerOf(settled).outputRequestBuffer.isEmpty()).toBe(true);
    expect(ledgerOf(settled).outputAttestationBuffer.isEmpty()).toBe(true);
  });

  it("closes an approval whose executed attestation at lastSeen is stale", async () => {
    const { contract, ctx } = await deployPairedVault(SHIFTED_UNDERLYING);
    const { context: sent, requestId } = await sentApprove(contract, ctx);
    const queued = (
      await contract.circuits.queueAttestation(
        sent,
        respond(requestId, OutputKind.executed, OUTPUT_TRUE, TRON_START_HEIGHT),
      )
    ).context;
    expect(ledgerOf(queued).inputAttestationBuffer.lookup(requestId).outputKind).toBe(
      OutputKind.unviable,
    );
    const attested = await flush(contract, queued, { requestIds: [], attestationIds: [requestId] });
    const settled = (
      await contract.circuits.completeApprove(attested, requestId, OUTPUT_IGNORED_BOOL)
    ).context;
    expect(coinsMinted(attested, settled)).toEqual([]);
    expect(ledgerOf(settled).bidirectionalApproveMap.isEmpty()).toBe(true);
  });

  it("rejects an output other than the attested one", async () => {
    const { contract, ctx } = await deployPairedVault(SHIFTED_UNDERLYING);
    const { context: sent, requestId } = await sentApprove(contract, ctx);
    const attested = await attest(
      contract,
      sent,
      respond(requestId, OutputKind.executed, OUTPUT_TRUE, TRON_ATTESTED_HEIGHT),
    );
    await expect(
      contract.circuits.completeApprove(attested, requestId, OUTPUT_FALSE),
    ).rejects.toThrow(/Output does not match the attestation/);
  });

  it("rejects a caller other than the deployer who started it", async () => {
    const { contract, ctx } = await deployPairedVault(SHIFTED_UNDERLYING);
    const { context: sent, requestId } = await sentApprove(contract, ctx);
    const attested = await attest(
      contract,
      sent,
      respond(requestId, OutputKind.failed, OUTPUT_EMPTY, TRON_ATTESTED_HEIGHT),
    );
    await expect(
      contract.circuits.completeApprove(
        asCaller(attested, OTHER_SECRET_KEY),
        requestId,
        OUTPUT_IGNORED_BOOL,
      ),
    ).rejects.toThrow(/Not the requester/);
  });

  it("settles once: a second complete for the same request is refused as the wrong action", async () => {
    const { contract, ctx } = await deployPairedVault(SHIFTED_UNDERLYING);
    const { context: sent, requestId } = await sentApprove(contract, ctx);
    const attested = await attest(
      contract,
      sent,
      respond(requestId, OutputKind.failed, OUTPUT_EMPTY, TRON_ATTESTED_HEIGHT),
    );
    const settled = (
      await contract.circuits.completeApprove(attested, requestId, OUTPUT_IGNORED_BOOL)
    ).context;
    await expect(
      contract.circuits.completeApprove(settled, requestId, OUTPUT_IGNORED_BOOL),
    ).rejects.toThrow(/Wrong action/);
  });

  it("rejects before initialise", async () => {
    const { contract, ctx } = await deployVault(SECRET_KEY);
    await expect(
      contract.circuits.completeApprove(ctx, UNKNOWN_REQUEST_ID, OUTPUT_IGNORED_BOOL),
    ).rejects.toThrow(/Not initialised/);
  });
});

describe("supply round trip", () => {
  it("starts, flushes, sends, attests and completes a supply, minting the floored shares", async () => {
    const { contract, ctx } = await deployPairedVault(SHIFTED_UNDERLYING);

    const { context: started, result: requestId } = await contract.circuits.startSupply(
      ctx,
      SUPPLY,
      BASE_WINDOW,
      SHIFTED_SUPPLY_COIN,
    );
    const signEvent = ledgerOf(started).bidirectionalSupplyMap.lookup(requestId);
    if (!isTronRequest(signEvent)) throw new Error("expected a Tron request");
    expect(requestIdHex(calculateRequestId(signEvent))).toBe(requestIdHex(requestId));
    expect(signEvent.txParamType).toBe(TxParamType.tronTriggerSmartContract);
    expect(signEvent.path).toEqual(VAULT_PATH_BYTES);
    expect(signEvent.keyVersion).toBe(MPC_KEY_VERSION);
    expect(signEvent.executionDest).toEqual(signetCircuits.tronCaip2Id());
    expect(signEvent.outputDeserializationSchema).toEqual(pureCircuits.supplyOutputSchema());
    expect(signEvent.respondSerializationSchema).toEqual(new Uint8Array(0));
    expect(signEvent.txParams).toEqual({
      ...BASE_WINDOW,
      feeLimit: DEFAULT_FEE_LIMITS.supply,
      contractAddress: Uint8Array.of(0x41, ...SHARE_TOKEN),
      callValue: 0n,
      calldata: {
        is_some: true,
        value: {
          selector: pureCircuits.depositSelector(),
          noWords: 2n,
          words: [
            numericAbiWord(SUPPLY_AMOUNT * SHIFTED_UNDERLYING_FACTOR),
            evmAddressAbiWord(VAULT_TRON),
          ],
        },
      },
    });
    expect(ledgerOf(started).supplySettleViews.lookup(requestId)).toEqual({
      amount: SUPPLY_AMOUNT,
    });
    expect(ledgerOf(started).inputRequestBuffer.lookup(requestId)).toEqual(
      pureCircuits.ownershipCommitment(requestId, SECRET_KEY),
    );

    const flushed = await flush(contract, started, { requestIds: [requestId], attestationIds: [] });
    const sent = (await contract.circuits.sendSupply(flushed, requestId)).context;
    const rawLedger = readSignetRequestsLedgerFromState(
      sent.callContext.currentQueryContext.state,
      VAULT_SUPPLY_REQUESTS_PATH,
    );
    expect(rawLedger.requestsIndex.get(requestIdHex(requestId))).toEqual(signEvent);
    const notification = only(decodeSignetLogEvents(sent.events, SIGNET_ADDRESS), "notification");
    const post = decodeSignBidirectionalEventNotificationPayload(notification.payload);
    expect(requestIdHex(post.requestId)).toBe(requestIdHex(requestId));
    expect(decodeSignBidirectionalNotification(post.event)).toEqual({
      version: 1,
      callerAddress: bytesToHex(hexToBytes(VAULT_ADDRESS)),
      requestsPath: [...VAULT_SUPPLY_REQUESTS_PATH],
    });

    const attested = await attest(
      contract,
      sent,
      respond(requestId, OutputKind.executed, sharesOutput(SUPPLY_SHARES), TRON_ATTESTED_HEIGHT),
    );
    const completed = (
      await contract.circuits.completeSupply(
        attested,
        requestId,
        sharesOutput(SUPPLY_SHARES),
        MINT_NONCE,
      )
    ).context;
    expect(coinsMinted(attested, completed)).toEqual([
      {
        coinInfo: { nonce: MINT_NONCE, color: SHARE_COLOUR, value: SUPPLY_SHARE_UNITS },
        recipient: CALLER_MINTED,
      },
    ]);
    const settled = ledgerOf(completed);
    expect(settled.bidirectionalSupplyMap.isEmpty()).toBe(true);
    expect(settled.supplySettleViews.isEmpty()).toBe(true);
    expect(settled.inputRequestBuffer.isEmpty()).toBe(true);
    expect(settled.outputRequestBuffer.isEmpty()).toBe(true);
    expect(settled.inputAttestationBuffer.isEmpty()).toBe(true);
    expect(settled.outputAttestationBuffer.isEmpty()).toBe(true);
  });
});

interface SupplyRejectionCase {
  name: string;
  supply: SupplyRequest;
  window: TxWindow;
  coin: EncodedShieldedCoinInfo;
  throws: RegExp;
}

describe("startSupply", () => {
  const START_REJECTION_CASES: SupplyRejectionCase[] = [
    {
      name: "an amount one below the minimum supply",
      supply: { amount: MIN_SUPPLY - 1n },
      window: BASE_WINDOW,
      coin: { ...SHIFTED_SUPPLY_COIN, value: MIN_SUPPLY - 1n + UNDERLYING_FEES.supply },
      throws: /Amount below the minimum supply/,
    },
    {
      name: "a zero amount",
      supply: { amount: 0n },
      window: BASE_WINDOW,
      coin: { ...SHIFTED_SUPPLY_COIN, value: UNDERLYING_FEES.supply },
      throws: /Amount below the minimum supply/,
    },
    {
      name: "an amount above the Uint<64> maximum",
      supply: { amount: UINT64_MAX + 1n },
      window: BASE_WINDOW,
      coin: { ...SHIFTED_SUPPLY_COIN, value: UINT64_MAX + 1n + UNDERLYING_FEES.supply },
      throws: /Amount exceeds Uint<64> max/,
    },
    {
      name: "an expiration equal to the timestamp",
      supply: SUPPLY,
      window: { ...BASE_WINDOW, expiration: BASE_WINDOW.timestamp },
      coin: SHIFTED_SUPPLY_COIN,
      throws: /Tron expiration must follow its timestamp/,
    },
    {
      name: "a coin of the share token's colour",
      supply: SUPPLY,
      window: BASE_WINDOW,
      coin: { ...SHIFTED_SUPPLY_COIN, color: SHARE_COLOUR },
      throws: /Coin is not the vault token for the underlying/,
    },
    {
      name: "a coin of the underlying's colour at another factor",
      supply: SUPPLY,
      window: BASE_WINDOW,
      coin: {
        ...SHIFTED_SUPPLY_COIN,
        color: colourOf(pureCircuits.coinColour(SHIFTED_UNDERLYING, 1n)),
      },
      throws: /Coin is not the vault token for the underlying/,
    },
    {
      name: "a coin without the fee",
      supply: SUPPLY,
      window: BASE_WINDOW,
      coin: { ...SHIFTED_SUPPLY_COIN, value: SUPPLY_AMOUNT },
      throws: /Coin value must equal the supply amount plus fee/,
    },
    {
      name: "a coin carrying the share token's supply fee",
      supply: SUPPLY,
      window: BASE_WINDOW,
      coin: { ...SHIFTED_SUPPLY_COIN, value: SUPPLY_AMOUNT + SHARE_FEES.supply },
      throws: /Coin value must equal the supply amount plus fee/,
    },
    {
      name: "a coin above amount plus fee",
      supply: SUPPLY,
      window: BASE_WINDOW,
      coin: { ...SHIFTED_SUPPLY_COIN, value: SUPPLY_AMOUNT + UNDERLYING_FEES.supply + 1n },
      throws: /Coin value must equal the supply amount plus fee/,
    },
  ];

  const UNSHIFTED_REJECTION_CASES: SupplyRejectionCase[] = [
    {
      name: "its token at the shifted factor",
      supply: SUPPLY,
      window: BASE_WINDOW,
      coin: {
        ...PLAIN_SUPPLY_COIN,
        color: colourOf(pureCircuits.coinColour(PLAIN_UNDERLYING, SHIFTED_UNDERLYING_FACTOR)),
      },
      throws: /Coin is not the vault token for the underlying/,
    },
    {
      name: "a coin of the shifted underlying",
      supply: SUPPLY,
      window: BASE_WINDOW,
      coin: { ...PLAIN_SUPPLY_COIN, color: SHIFTED_UNDERLYING_COLOUR },
      throws: /Coin is not the vault token for the underlying/,
    },
    {
      name: "a coin without the fee",
      supply: SUPPLY,
      window: BASE_WINDOW,
      coin: { ...PLAIN_SUPPLY_COIN, value: SUPPLY_AMOUNT },
      throws: /Coin value must equal the supply amount plus fee/,
    },
    {
      name: "a coin above amount plus fee",
      supply: SUPPLY,
      window: BASE_WINDOW,
      coin: { ...PLAIN_SUPPLY_COIN, value: SUPPLY_AMOUNT + UNDERLYING_FEES.supply + 1n },
      throws: /Coin value must equal the supply amount plus fee/,
    },
  ];

  it("burns the coin whole and mints the underlying's supply fee in its colour", async () => {
    const { contract, ctx } = await deployPairedVault(SHIFTED_UNDERLYING);
    const started = (
      await contract.circuits.startSupply(ctx, SUPPLY, BASE_WINDOW, SHIFTED_SUPPLY_COIN)
    ).context;
    const { burn, fee } = burnAndFee(started);
    expect(burn.color).toEqual(SHIFTED_UNDERLYING_COLOUR);
    expect(burn.value).toBe(SUPPLY_AMOUNT + UNDERLYING_FEES.supply);
    expect(fee).toEqual({
      nonce: pureCircuits.feeMintNonce(SHIFTED_SUPPLY_COIN.nonce),
      color: SHIFTED_UNDERLYING_COLOUR,
      value: UNDERLYING_FEES.supply,
    });
  });

  it("accepts the minimum supply", async () => {
    const { contract, ctx } = await deployPairedVault(SHIFTED_UNDERLYING);
    const { context: started, result: requestId } = await contract.circuits.startSupply(
      ctx,
      { amount: MIN_SUPPLY },
      BASE_WINDOW,
      { ...SHIFTED_SUPPLY_COIN, value: MIN_SUPPLY + UNDERLYING_FEES.supply },
    );
    expect(ledgerOf(started).supplySettleViews.lookup(requestId).amount).toBe(MIN_SUPPLY);
  });

  it("takes the supply fee setTokenFees last set on the underlying", async () => {
    const { contract, ctx } = await deployPairedVault(SHIFTED_UNDERLYING);
    const repriced = (
      await contract.circuits.setTokenFees(ctx, SHIFTED_UNDERLYING, {
        ...UNDERLYING_FEES,
        supply: 5n,
      })
    ).context;
    await expect(
      contract.circuits.startSupply(repriced, SUPPLY, BASE_WINDOW, SHIFTED_SUPPLY_COIN),
    ).rejects.toThrow(/Coin value must equal the supply amount plus fee/);
    const started = (
      await contract.circuits.startSupply(repriced, SUPPLY, BASE_WINDOW, {
        ...SHIFTED_SUPPLY_COIN,
        value: SUPPLY_AMOUNT + 5n,
      })
    ).context;
    expect(burnAndFee(started).fee.value).toBe(5n);
  });

  it("signs under the supply fee limit setFeeLimits last set", async () => {
    const { contract, ctx } = await deployPairedVault(SHIFTED_UNDERLYING);
    const limited = (await contract.circuits.setFeeLimits(ctx, DISTINCT_FEE_LIMITS)).context;
    const { context: started, result: requestId } = await contract.circuits.startSupply(
      limited,
      SUPPLY,
      BASE_WINDOW,
      SHIFTED_SUPPLY_COIN,
    );
    expect(ledgerOf(started).bidirectionalSupplyMap.lookup(requestId).txParams.feeLimit).toBe(
      DISTINCT_FEE_LIMITS.supply,
    );
  });

  it.each(START_REJECTION_CASES)("rejects $name", async ({ supply, window, coin, throws }) => {
    const { contract, ctx } = await deployPairedVault(SHIFTED_UNDERLYING);
    await expect(contract.circuits.startSupply(ctx, supply, window, coin)).rejects.toThrow(throws);
  });

  it.each(UNSHIFTED_REJECTION_CASES)(
    "rejects $name on an unshifted underlying",
    async ({ supply, window, coin, throws }) => {
      const { contract, ctx } = await deployPairedVault(PLAIN_UNDERLYING);
      await expect(contract.circuits.startSupply(ctx, supply, window, coin)).rejects.toThrow(
        throws,
      );
    },
  );

  it("burns an unshifted underlying's coin whole and mints its supply fee in its colour", async () => {
    const { contract, ctx } = await deployPairedVault(PLAIN_UNDERLYING);
    const started = (
      await contract.circuits.startSupply(ctx, SUPPLY, BASE_WINDOW, PLAIN_SUPPLY_COIN)
    ).context;
    const { burn, fee } = burnAndFee(started);
    expect(burn.color).toEqual(PLAIN_UNDERLYING_COLOUR);
    expect(burn.value).toBe(SUPPLY_AMOUNT + UNDERLYING_FEES.supply);
    expect(fee).toEqual({
      nonce: pureCircuits.feeMintNonce(PLAIN_SUPPLY_COIN.nonce),
      color: PLAIN_UNDERLYING_COLOUR,
      value: UNDERLYING_FEES.supply,
    });
  });

  it("rejects before the pair is set", async () => {
    const { contract, ctx } = await deployListedVault();
    await expect(
      contract.circuits.startSupply(ctx, SUPPLY, BASE_WINDOW, SHIFTED_SUPPLY_COIN),
    ).rejects.toThrow(/Lend pair not set/);
  });

  it("rejects before initialise", async () => {
    const { contract, ctx } = await deployVault(SECRET_KEY);
    await expect(
      contract.circuits.startSupply(ctx, SUPPLY, BASE_WINDOW, SHIFTED_SUPPLY_COIN),
    ).rejects.toThrow(/Not initialised/);
  });

  // The copy comes from another caller with a coin the start would refuse on both colour
  // and value, so the message shows the twin check runs first.
  it("refuses an identical supply in flight before it looks at the coin", async () => {
    const { contract, ctx } = await deployPairedVault(SHIFTED_UNDERLYING);
    const started = (
      await contract.circuits.startSupply(ctx, SUPPLY, BASE_WINDOW, SHIFTED_SUPPLY_COIN)
    ).context;
    await expect(
      contract.circuits.startSupply(asCaller(started, OTHER_SECRET_KEY), SUPPLY, BASE_WINDOW, {
        ...SHIFTED_SUPPLY_COPY_COIN,
        color: SHARE_COLOUR,
        value: 1n,
      }),
    ).rejects.toThrow(/Identical request in flight/);
  });

  it("refuses an identical supply after the deployer changed the supply fee", async () => {
    const { contract, ctx } = await deployPairedVault(SHIFTED_UNDERLYING);
    const started = (
      await contract.circuits.startSupply(ctx, SUPPLY, BASE_WINDOW, SHIFTED_SUPPLY_COIN)
    ).context;
    const repriced = (
      await contract.circuits.setTokenFees(started, SHIFTED_UNDERLYING, {
        ...UNDERLYING_FEES,
        supply: UNDERLYING_FEES.supply + 1n,
      })
    ).context;
    await expect(
      contract.circuits.startSupply(asCaller(repriced, OTHER_SECRET_KEY), SUPPLY, BASE_WINDOW, {
        ...SHIFTED_SUPPLY_COPY_COIN,
        value: SUPPLY_AMOUNT + UNDERLYING_FEES.supply + 1n,
      }),
    ).rejects.toThrow(/Identical request in flight/);
  });

  it.each([
    {
      name: "amount",
      supply: { amount: SUPPLY_AMOUNT + 1n },
      window: BASE_WINDOW,
      coin: { ...SHIFTED_SUPPLY_COPY_COIN, value: SUPPLY_AMOUNT + 1n + UNDERLYING_FEES.supply },
    },
    {
      name: "timestamp",
      supply: SUPPLY,
      window: { ...BASE_WINDOW, timestamp: BASE_WINDOW.timestamp - 1n },
      coin: SHIFTED_SUPPLY_COPY_COIN,
    },
    {
      name: "reference block bytes",
      supply: SUPPLY,
      window: { ...BASE_WINDOW, refBlockBytes: Uint8Array.of(0x12, 0x35) },
      coin: SHIFTED_SUPPLY_COPY_COIN,
    },
  ])(
    "accepts a supply that differs from one in flight only in its $name",
    async ({ supply, window, coin }) => {
      const { contract, ctx } = await deployPairedVault(SHIFTED_UNDERLYING);
      const first = (
        await contract.circuits.startSupply(ctx, SUPPLY, BASE_WINDOW, SHIFTED_SUPPLY_COIN)
      ).context;
      const second = (
        await contract.circuits.startSupply(asCaller(first, OTHER_SECRET_KEY), supply, window, coin)
      ).context;
      expect(ledgerOf(second).bidirectionalSupplyMap.size()).toBe(2n);
      expect(ledgerOf(second).supplySettleViews.size()).toBe(2n);
    },
  );

  it("accepts a supply that differs from one in flight only in the fee limit set between", async () => {
    const { contract, ctx } = await deployPairedVault(SHIFTED_UNDERLYING);
    const first = (
      await contract.circuits.startSupply(ctx, SUPPLY, BASE_WINDOW, SHIFTED_SUPPLY_COIN)
    ).context;
    const limited = (await contract.circuits.setFeeLimits(first, DISTINCT_FEE_LIMITS)).context;
    const second = (
      await contract.circuits.startSupply(
        asCaller(limited, OTHER_SECRET_KEY),
        SUPPLY,
        BASE_WINDOW,
        SHIFTED_SUPPLY_COPY_COIN,
      )
    ).context;
    expect(ledgerOf(second).bidirectionalSupplyMap.size()).toBe(2n);
  });

  // Tron took the transaction once, so the copy's only answer is the original's, at the
  // height the copy's flush recorded as its lastSeen: stale, queued unviable, refunded.
  it("accepts an identical supply once the first completed, and refunds it on the stale answer", async () => {
    const { contract, ctx } = await deployPairedVault(SHIFTED_UNDERLYING);
    const original = await sentSupply(contract, ctx, SUPPLY, SHIFTED_SUPPLY_COIN);
    const attestation = respond(
      original.requestId,
      OutputKind.executed,
      sharesOutput(SUPPLY_SHARES),
      TRON_ATTESTED_HEIGHT,
    );
    const originalAttested = await attest(contract, original.context, attestation);
    const originalSettled = (
      await contract.circuits.completeSupply(
        originalAttested,
        original.requestId,
        sharesOutput(SUPPLY_SHARES),
        MINT_NONCE,
      )
    ).context;

    const copy = await sentSupply(
      contract,
      asCaller(originalSettled, OTHER_SECRET_KEY),
      SUPPLY,
      SHIFTED_SUPPLY_COPY_COIN,
    );
    expect(copy.requestId).toEqual(original.requestId);
    const queued = (await contract.circuits.queueAttestation(copy.context, attestation)).context;
    expect(ledgerOf(queued).inputAttestationBuffer.lookup(copy.requestId).outputKind).toBe(
      OutputKind.unviable,
    );
    const copyAttested = asCaller(
      await flush(contract, queued, { requestIds: [], attestationIds: [copy.requestId] }),
      OTHER_SECRET_KEY,
    );
    const copySettled = (
      await contract.circuits.completeSupply(
        copyAttested,
        copy.requestId,
        OUTPUT_IGNORED_AMOUNT,
        MINT_NONCE,
      )
    ).context;
    expect(coinsMinted(copyAttested, copySettled)).toEqual([
      {
        coinInfo: { nonce: MINT_NONCE, color: SHIFTED_UNDERLYING_COLOUR, value: SUPPLY_AMOUNT },
        recipient: CALLER_MINTED,
      },
    ]);
    expect(ledgerOf(copySettled).bidirectionalSupplyMap.isEmpty()).toBe(true);
    expect(ledgerOf(copySettled).supplySettleViews.isEmpty()).toBe(true);
  });
});

describe("sendSupply", () => {
  it("is permissionless and refuses a second send", async () => {
    const { contract, ctx } = await deployPairedVault(SHIFTED_UNDERLYING);
    const { context: started, result: requestId } = await contract.circuits.startSupply(
      ctx,
      SUPPLY,
      BASE_WINDOW,
      SHIFTED_SUPPLY_COIN,
    );
    const flushed = await flush(contract, started, { requestIds: [requestId], attestationIds: [] });
    const sent = (
      await contract.circuits.sendSupply(asCaller(flushed, OTHER_SECRET_KEY), requestId)
    ).context;
    expect(ledgerOf(sent).outputRequestBuffer.lookup(requestId).sent).toBe(true);
    await expect(contract.circuits.sendSupply(sent, requestId)).rejects.toThrow(
      /Request already sent/,
    );
  });

  it("refuses a request the flush has not moved", async () => {
    const { contract, ctx } = await deployPairedVault(SHIFTED_UNDERLYING);
    const started = await contract.circuits.startSupply(
      ctx,
      SUPPLY,
      BASE_WINDOW,
      SHIFTED_SUPPLY_COIN,
    );
    await expect(contract.circuits.sendSupply(started.context, started.result)).rejects.toThrow(
      /Request not flushed/,
    );
  });

  it("refuses before initialise", async () => {
    const { contract, ctx } = await deployVault(SECRET_KEY);
    await expect(contract.circuits.sendSupply(ctx, UNKNOWN_REQUEST_ID)).rejects.toThrow(
      /Not initialised/,
    );
  });
});

describe("completeSupply", () => {
  // An executed supply mints floor(shares / 10^12) share coin units: the remainder stays in
  // the vault's Tron account.
  it.each([
    {
      name: "shares with a remainder floor to whole share coin units",
      shares: SUPPLY_SHARES,
      minted: SUPPLY_SHARE_UNITS,
    },
    {
      name: "an exact multiple of the factor mints it whole",
      shares: SUPPLY_SHARE_UNITS * SHARE_FACTOR,
      minted: SUPPLY_SHARE_UNITS,
    },
    {
      name: "the largest remainder is floored away",
      shares: (SUPPLY_SHARE_UNITS + 1n) * SHARE_FACTOR - 1n,
      minted: SUPPLY_SHARE_UNITS,
    },
    {
      name: "the largest coin's shares mint the Uint<64> maximum",
      shares: UINT64_MAX * SHARE_FACTOR + SHARE_FACTOR - 1n,
      minted: UINT64_MAX,
    },
    {
      name: "shares under one share coin unit mint a zero coin",
      shares: SHARE_FACTOR - 1n,
      minted: 0n,
    },
  ])("executed: $name, to the caller", async ({ shares, minted }) => {
    const { contract, ctx } = await deployPairedVault(SHIFTED_UNDERLYING);
    const { context: sent, requestId } = await sentSupply(
      contract,
      ctx,
      SUPPLY,
      SHIFTED_SUPPLY_COIN,
    );
    const attested = await attest(
      contract,
      sent,
      respond(requestId, OutputKind.executed, sharesOutput(shares), TRON_ATTESTED_HEIGHT),
    );
    const settled = (
      await contract.circuits.completeSupply(attested, requestId, sharesOutput(shares), MINT_NONCE)
    ).context;
    expect(coinsMinted(attested, settled)).toEqual([
      {
        coinInfo: { nonce: MINT_NONCE, color: SHARE_COLOUR, value: minted },
        recipient: CALLER_MINTED,
      },
    ]);
    expect(ledgerOf(settled).bidirectionalSupplyMap.isEmpty()).toBe(true);
    expect(ledgerOf(settled).supplySettleViews.isEmpty()).toBe(true);
    expect(ledgerOf(settled).outputRequestBuffer.isEmpty()).toBe(true);
    expect(ledgerOf(settled).outputAttestationBuffer.isEmpty()).toBe(true);
  });

  it.each([
    {
      name: "a shifted",
      underlying: SHIFTED_UNDERLYING,
      coin: SHIFTED_SUPPLY_COIN,
      colour: SHIFTED_UNDERLYING_COLOUR,
      outputKind: OutputKind.failed,
    },
    {
      name: "a shifted",
      underlying: SHIFTED_UNDERLYING,
      coin: SHIFTED_SUPPLY_COIN,
      colour: SHIFTED_UNDERLYING_COLOUR,
      outputKind: OutputKind.unviable,
    },
    {
      name: "an unshifted",
      underlying: PLAIN_UNDERLYING,
      coin: PLAIN_SUPPLY_COIN,
      colour: PLAIN_UNDERLYING_COLOUR,
      outputKind: OutputKind.failed,
    },
    {
      name: "an unshifted",
      underlying: PLAIN_UNDERLYING,
      coin: PLAIN_SUPPLY_COIN,
      colour: PLAIN_UNDERLYING_COLOUR,
      outputKind: OutputKind.unviable,
    },
  ])(
    "re-mints $name underlying's amount, never the fee, on verdict $outputKind",
    async ({ underlying, coin, colour, outputKind }) => {
      const { contract, ctx } = await deployPairedVault(underlying);
      const { context: sent, requestId } = await sentSupply(contract, ctx, SUPPLY, coin);
      const attested = await attest(
        contract,
        sent,
        respond(requestId, outputKind, OUTPUT_EMPTY, TRON_ATTESTED_HEIGHT),
      );
      const settled = (
        await contract.circuits.completeSupply(
          attested,
          requestId,
          OUTPUT_IGNORED_AMOUNT,
          MINT_NONCE,
        )
      ).context;
      expect(coinsMinted(attested, settled)).toEqual([
        {
          coinInfo: { nonce: MINT_NONCE, color: colour, value: SUPPLY_AMOUNT },
          recipient: CALLER_MINTED,
        },
      ]);
      expect(ledgerOf(settled).bidirectionalSupplyMap.isEmpty()).toBe(true);
      expect(ledgerOf(settled).supplySettleViews.isEmpty()).toBe(true);
    },
  );

  // The flush records TRON_START_HEIGHT as the request's lastSeen: an attestation at or below
  // it is queued unviable whatever kind the MPC signed, and re-mints the underlying.
  it.each([
    {
      name: "an executed deposit at lastSeen",
      height: TRON_START_HEIGHT,
      outputKind: OutputKind.executed,
      queuedKind: OutputKind.unviable,
      presentedOutput: OUTPUT_IGNORED_AMOUNT,
      minted: { nonce: MINT_NONCE, color: SHIFTED_UNDERLYING_COLOUR, value: SUPPLY_AMOUNT },
    },
    {
      name: "an executed deposit below lastSeen",
      height: TRON_START_HEIGHT - 1n,
      outputKind: OutputKind.executed,
      queuedKind: OutputKind.unviable,
      presentedOutput: OUTPUT_IGNORED_AMOUNT,
      minted: { nonce: MINT_NONCE, color: SHIFTED_UNDERLYING_COLOUR, value: SUPPLY_AMOUNT },
    },
    {
      name: "a failed deposit at lastSeen",
      height: TRON_START_HEIGHT,
      outputKind: OutputKind.failed,
      queuedKind: OutputKind.unviable,
      presentedOutput: OUTPUT_IGNORED_AMOUNT,
      minted: { nonce: MINT_NONCE, color: SHIFTED_UNDERLYING_COLOUR, value: SUPPLY_AMOUNT },
    },
    {
      name: "an executed deposit one block above lastSeen",
      height: TRON_START_HEIGHT + 1n,
      outputKind: OutputKind.executed,
      queuedKind: OutputKind.executed,
      presentedOutput: sharesOutput(SUPPLY_SHARES),
      minted: { nonce: MINT_NONCE, color: SHARE_COLOUR, value: SUPPLY_SHARE_UNITS },
    },
  ])(
    "queues $name with its settling kind and settles it",
    async ({ height, outputKind, queuedKind, presentedOutput, minted }) => {
      const { contract, ctx } = await deployPairedVault(SHIFTED_UNDERLYING);
      const { context: sent, requestId } = await sentSupply(
        contract,
        ctx,
        SUPPLY,
        SHIFTED_SUPPLY_COIN,
      );
      const queued = (
        await contract.circuits.queueAttestation(
          sent,
          respond(requestId, outputKind, sharesOutput(SUPPLY_SHARES), height),
        )
      ).context;
      expect(ledgerOf(queued).inputAttestationBuffer.lookup(requestId).outputKind).toBe(queuedKind);
      const attested = await flush(contract, queued, {
        requestIds: [],
        attestationIds: [requestId],
      });
      const settled = (
        await contract.circuits.completeSupply(attested, requestId, presentedOutput, MINT_NONCE)
      ).context;
      expect(coinsMinted(attested, settled).map(({ coinInfo }) => coinInfo)).toEqual([minted]);
    },
  );

  it.each([
    { name: "one too many share units", offset: 1n, throws: /Quotient too large/ },
    { name: "one too few share units", offset: -1n, throws: /Quotient too small/ },
  ])("rejects a witness quotient of $name", async ({ offset, throws }) => {
    const { contract, ctx } = await deployPairedVault(SHIFTED_UNDERLYING);
    const { context: sent, requestId } = await sentSupply(
      contract,
      ctx,
      SUPPLY,
      SHIFTED_SUPPLY_COIN,
    );
    const attested = await attest(
      contract,
      sent,
      respond(requestId, OutputKind.executed, sharesOutput(SUPPLY_SHARES), TRON_ATTESTED_HEIGHT),
    );
    await expect(
      offsetQuotient(offset).circuits.completeSupply(
        attested,
        requestId,
        sharesOutput(SUPPLY_SHARES),
        MINT_NONCE,
      ),
    ).rejects.toThrow(throws);
  });

  it("rejects a witness quotient of the Uint<64> maximum for 2^64 share coin units", async () => {
    const shares = (UINT64_MAX + 1n) * SHARE_FACTOR;
    const { contract, ctx } = await deployPairedVault(SHIFTED_UNDERLYING);
    const { context: sent, requestId } = await sentSupply(
      contract,
      ctx,
      SUPPLY,
      SHIFTED_SUPPLY_COIN,
    );
    const attested = await attest(
      contract,
      sent,
      respond(requestId, OutputKind.executed, sharesOutput(shares), TRON_ATTESTED_HEIGHT),
    );
    await expect(
      offsetQuotient(-1n).circuits.completeSupply(
        attested,
        requestId,
        sharesOutput(shares),
        MINT_NONCE,
      ),
    ).rejects.toThrow(/Quotient too small/);
  });

  it.each([
    { name: "2^128", value: 2n ** 128n, throws: /exceeds maximum value \d+ of Uint<0\.\./ },
    { name: "the uint256 maximum", value: 2n ** 256n - 1n, throws: /Value exceeds Uint<128>/ },
    {
      name: "2^64 share coin units",
      value: (UINT64_MAX + 1n) * SHARE_FACTOR,
      throws: /unitsOfBase return value .* expected value of type Uint<0\.\.18446744073709551616>/,
    },
  ])("rejects an attested share count of $name", async ({ value, throws }) => {
    const { contract, ctx } = await deployPairedVault(SHIFTED_UNDERLYING);
    const { context: sent, requestId } = await sentSupply(
      contract,
      ctx,
      SUPPLY,
      SHIFTED_SUPPLY_COIN,
    );
    const attested = await attest(
      contract,
      sent,
      respond(requestId, OutputKind.executed, sharesOutput(value), TRON_ATTESTED_HEIGHT),
    );
    await expect(
      contract.circuits.completeSupply(attested, requestId, sharesOutput(value), MINT_NONCE),
    ).rejects.toThrow(throws);
  });

  it.each([
    { name: "one share base unit more", presented: SUPPLY_SHARES + 1n },
    {
      name: "the same share units without the remainder",
      presented: SUPPLY_SHARE_UNITS * SHARE_FACTOR,
    },
  ])("rejects a presented output of $name than attested", async ({ presented }) => {
    const { contract, ctx } = await deployPairedVault(SHIFTED_UNDERLYING);
    const { context: sent, requestId } = await sentSupply(
      contract,
      ctx,
      SUPPLY,
      SHIFTED_SUPPLY_COIN,
    );
    const attested = await attest(
      contract,
      sent,
      respond(requestId, OutputKind.executed, sharesOutput(SUPPLY_SHARES), TRON_ATTESTED_HEIGHT),
    );
    await expect(
      contract.circuits.completeSupply(attested, requestId, sharesOutput(presented), MINT_NONCE),
    ).rejects.toThrow(/Output does not match the attestation/);
  });

  it("rejects a caller other than the supplier", async () => {
    const { contract, ctx } = await deployPairedVault(SHIFTED_UNDERLYING);
    const { context: sent, requestId } = await sentSupply(
      contract,
      ctx,
      SUPPLY,
      SHIFTED_SUPPLY_COIN,
    );
    const attested = await attest(
      contract,
      sent,
      respond(requestId, OutputKind.failed, OUTPUT_EMPTY, TRON_ATTESTED_HEIGHT),
    );
    await expect(
      contract.circuits.completeSupply(
        asCaller(attested, OTHER_SECRET_KEY),
        requestId,
        OUTPUT_IGNORED_AMOUNT,
        MINT_NONCE,
      ),
    ).rejects.toThrow(/Not the requester/);
  });

  it("settles once: a second complete for the same request is refused as the wrong action", async () => {
    const { contract, ctx } = await deployPairedVault(SHIFTED_UNDERLYING);
    const { context: sent, requestId } = await sentSupply(
      contract,
      ctx,
      SUPPLY,
      SHIFTED_SUPPLY_COIN,
    );
    const attested = await attest(
      contract,
      sent,
      respond(requestId, OutputKind.failed, OUTPUT_EMPTY, TRON_ATTESTED_HEIGHT),
    );
    const settled = (
      await contract.circuits.completeSupply(attested, requestId, OUTPUT_IGNORED_AMOUNT, MINT_NONCE)
    ).context;
    await expect(
      contract.circuits.completeSupply(settled, requestId, OUTPUT_IGNORED_AMOUNT, MINT_NONCE),
    ).rejects.toThrow(/Wrong action/);
  });

  it("rejects before initialise", async () => {
    const { contract, ctx } = await deployVault(SECRET_KEY);
    await expect(
      contract.circuits.completeSupply(ctx, UNKNOWN_REQUEST_ID, OUTPUT_IGNORED_AMOUNT, MINT_NONCE),
    ).rejects.toThrow(/Not initialised/);
  });
});

describe("redeem round trip", () => {
  it("starts, flushes, sends, attests and completes a redeem, minting the floored assets", async () => {
    const { contract, ctx } = await deployPairedVault(SHIFTED_UNDERLYING);

    const { context: started, result: requestId } = await contract.circuits.startRedeem(
      ctx,
      REDEEM,
      BASE_WINDOW,
      REDEEM_COIN,
    );
    const signEvent = ledgerOf(started).bidirectionalRedeemMap.lookup(requestId);
    if (!isTronRequest(signEvent)) throw new Error("expected a Tron request");
    expect(requestIdHex(calculateRequestId(signEvent))).toBe(requestIdHex(requestId));
    expect(signEvent.txParamType).toBe(TxParamType.tronTriggerSmartContract);
    expect(signEvent.path).toEqual(VAULT_PATH_BYTES);
    expect(signEvent.keyVersion).toBe(MPC_KEY_VERSION);
    expect(signEvent.executionDest).toEqual(signetCircuits.tronCaip2Id());
    expect(signEvent.outputDeserializationSchema).toEqual(pureCircuits.redeemOutputSchema());
    expect(signEvent.respondSerializationSchema).toEqual(new Uint8Array(0));
    expect(signEvent.txParams).toEqual({
      ...BASE_WINDOW,
      feeLimit: DEFAULT_FEE_LIMITS.redeem,
      contractAddress: Uint8Array.of(0x41, ...SHARE_TOKEN),
      callValue: 0n,
      calldata: {
        is_some: true,
        value: {
          selector: pureCircuits.redeemSelector(),
          noWords: 3n,
          words: [
            numericAbiWord(REDEEM_SHARES * SHARE_FACTOR),
            evmAddressAbiWord(VAULT_TRON),
            evmAddressAbiWord(VAULT_TRON),
          ],
        },
      },
    });
    expect(ledgerOf(started).redeemSettleViews.lookup(requestId)).toEqual({
      shares: REDEEM_SHARES,
    });
    expect(ledgerOf(started).inputRequestBuffer.lookup(requestId)).toEqual(
      pureCircuits.ownershipCommitment(requestId, SECRET_KEY),
    );

    const flushed = await flush(contract, started, { requestIds: [requestId], attestationIds: [] });
    const sent = (await contract.circuits.sendRedeem(flushed, requestId)).context;
    const rawLedger = readSignetRequestsLedgerFromState(
      sent.callContext.currentQueryContext.state,
      VAULT_REDEEM_REQUESTS_PATH,
    );
    expect(rawLedger.requestsIndex.get(requestIdHex(requestId))).toEqual(signEvent);
    const notification = only(decodeSignetLogEvents(sent.events, SIGNET_ADDRESS), "notification");
    const post = decodeSignBidirectionalEventNotificationPayload(notification.payload);
    expect(requestIdHex(post.requestId)).toBe(requestIdHex(requestId));
    expect(decodeSignBidirectionalNotification(post.event)).toEqual({
      version: 1,
      callerAddress: bytesToHex(hexToBytes(VAULT_ADDRESS)),
      requestsPath: [...VAULT_REDEEM_REQUESTS_PATH],
    });

    const attested = await attest(
      contract,
      sent,
      respond(requestId, OutputKind.executed, assetsOutput(REDEEM_ASSETS), TRON_ATTESTED_HEIGHT),
    );
    const completed = (
      await contract.circuits.completeRedeem(
        attested,
        requestId,
        assetsOutput(REDEEM_ASSETS),
        MINT_NONCE,
      )
    ).context;
    expect(coinsMinted(attested, completed)).toEqual([
      {
        coinInfo: {
          nonce: MINT_NONCE,
          color: SHIFTED_UNDERLYING_COLOUR,
          value: REDEEM_ASSET_UNITS,
        },
        recipient: CALLER_MINTED,
      },
    ]);
    const settled = ledgerOf(completed);
    expect(settled.bidirectionalRedeemMap.isEmpty()).toBe(true);
    expect(settled.redeemSettleViews.isEmpty()).toBe(true);
    expect(settled.inputRequestBuffer.isEmpty()).toBe(true);
    expect(settled.outputRequestBuffer.isEmpty()).toBe(true);
    expect(settled.inputAttestationBuffer.isEmpty()).toBe(true);
    expect(settled.outputAttestationBuffer.isEmpty()).toBe(true);
  });
});

interface RedeemRejectionCase {
  name: string;
  redeem: RedeemRequest;
  coin: EncodedShieldedCoinInfo;
  throws: RegExp;
}

describe("startRedeem", () => {
  const START_REJECTION_CASES: RedeemRejectionCase[] = [
    {
      name: "zero shares",
      redeem: { shares: 0n },
      coin: { ...REDEEM_COIN, value: SHARE_FEES.redeem },
      throws: /shares must be positive/,
    },
    {
      name: "shares above the Uint<64> maximum",
      redeem: { shares: UINT64_MAX + 1n },
      coin: { ...REDEEM_COIN, value: UINT64_MAX + 1n + SHARE_FEES.redeem },
      throws: /shares exceeds Uint<64> max/,
    },
    {
      name: "a coin of the underlying's colour",
      redeem: REDEEM,
      coin: { ...REDEEM_COIN, color: SHIFTED_UNDERLYING_COLOUR },
      throws: /Coin is not the vault token for the share token/,
    },
    {
      name: "a coin of the share token's colour at another factor",
      redeem: REDEEM,
      coin: { ...REDEEM_COIN, color: colourOf(pureCircuits.coinColour(SHARE_TOKEN, 1n)) },
      throws: /Coin is not the vault token for the share token/,
    },
    {
      name: "a coin without the fee",
      redeem: REDEEM,
      coin: { ...REDEEM_COIN, value: REDEEM_SHARES },
      throws: /Coin value must equal shares plus fee/,
    },
    {
      name: "a coin carrying the underlying's redeem fee",
      redeem: REDEEM,
      coin: { ...REDEEM_COIN, value: REDEEM_SHARES + UNDERLYING_FEES.redeem },
      throws: /Coin value must equal shares plus fee/,
    },
  ];

  it("burns the coin whole and mints the share token's redeem fee in its colour", async () => {
    const { contract, ctx } = await deployPairedVault(SHIFTED_UNDERLYING);
    const started = (await contract.circuits.startRedeem(ctx, REDEEM, BASE_WINDOW, REDEEM_COIN))
      .context;
    const { burn, fee } = burnAndFee(started);
    expect(burn.color).toEqual(SHARE_COLOUR);
    expect(burn.value).toBe(REDEEM_SHARES + SHARE_FEES.redeem);
    expect(fee).toEqual({
      nonce: pureCircuits.feeMintNonce(REDEEM_COIN.nonce),
      color: SHARE_COLOUR,
      value: SHARE_FEES.redeem,
    });
  });

  it("takes the redeem fee setTokenFees last set on the share token", async () => {
    const { contract, ctx } = await deployPairedVault(SHIFTED_UNDERLYING);
    const repriced = (
      await contract.circuits.setTokenFees(ctx, SHARE_TOKEN, { ...SHARE_FEES, redeem: 5n })
    ).context;
    await expect(
      contract.circuits.startRedeem(repriced, REDEEM, BASE_WINDOW, REDEEM_COIN),
    ).rejects.toThrow(/Coin value must equal shares plus fee/);
    const started = (
      await contract.circuits.startRedeem(repriced, REDEEM, BASE_WINDOW, {
        ...REDEEM_COIN,
        value: REDEEM_SHARES + 5n,
      })
    ).context;
    expect(burnAndFee(started).fee.value).toBe(5n);
  });

  it("signs under the redeem fee limit setFeeLimits last set", async () => {
    const { contract, ctx } = await deployPairedVault(SHIFTED_UNDERLYING);
    const limited = (await contract.circuits.setFeeLimits(ctx, DISTINCT_FEE_LIMITS)).context;
    const { context: started, result: requestId } = await contract.circuits.startRedeem(
      limited,
      REDEEM,
      BASE_WINDOW,
      REDEEM_COIN,
    );
    expect(ledgerOf(started).bidirectionalRedeemMap.lookup(requestId).txParams.feeLimit).toBe(
      DISTINCT_FEE_LIMITS.redeem,
    );
  });

  it.each(START_REJECTION_CASES)("rejects $name", async ({ redeem, coin, throws }) => {
    const { contract, ctx } = await deployPairedVault(SHIFTED_UNDERLYING);
    await expect(contract.circuits.startRedeem(ctx, redeem, BASE_WINDOW, coin)).rejects.toThrow(
      throws,
    );
  });

  it("rejects before the pair is set", async () => {
    const { contract, ctx } = await deployListedVault();
    await expect(
      contract.circuits.startRedeem(ctx, REDEEM, BASE_WINDOW, REDEEM_COIN),
    ).rejects.toThrow(/Lend pair not set/);
  });

  it("rejects before initialise", async () => {
    const { contract, ctx } = await deployVault(SECRET_KEY);
    await expect(
      contract.circuits.startRedeem(ctx, REDEEM, BASE_WINDOW, REDEEM_COIN),
    ).rejects.toThrow(/Not initialised/);
  });

  // The copy comes from another caller with a coin the start would refuse on both colour
  // and value, so the message shows the twin check runs first.
  it("refuses an identical redeem in flight before it looks at the coin", async () => {
    const { contract, ctx } = await deployPairedVault(SHIFTED_UNDERLYING);
    const started = (await contract.circuits.startRedeem(ctx, REDEEM, BASE_WINDOW, REDEEM_COIN))
      .context;
    await expect(
      contract.circuits.startRedeem(asCaller(started, OTHER_SECRET_KEY), REDEEM, BASE_WINDOW, {
        ...REDEEM_COPY_COIN,
        color: SHIFTED_UNDERLYING_COLOUR,
        value: 1n,
      }),
    ).rejects.toThrow(/Identical request in flight/);
  });

  it.each([
    {
      name: "shares",
      redeem: { shares: REDEEM_SHARES + 1n },
      window: BASE_WINDOW,
      coin: { ...REDEEM_COPY_COIN, value: REDEEM_SHARES + 1n + SHARE_FEES.redeem },
    },
    {
      name: "expiration",
      redeem: REDEEM,
      window: { ...BASE_WINDOW, expiration: BASE_WINDOW.expiration + 1n },
      coin: REDEEM_COPY_COIN,
    },
  ])(
    "accepts a redeem that differs from one in flight only in its $name",
    async ({ redeem, window, coin }) => {
      const { contract, ctx } = await deployPairedVault(SHIFTED_UNDERLYING);
      const first = (await contract.circuits.startRedeem(ctx, REDEEM, BASE_WINDOW, REDEEM_COIN))
        .context;
      const second = (
        await contract.circuits.startRedeem(asCaller(first, OTHER_SECRET_KEY), redeem, window, coin)
      ).context;
      expect(ledgerOf(second).bidirectionalRedeemMap.size()).toBe(2n);
      expect(ledgerOf(second).redeemSettleViews.size()).toBe(2n);
    },
  );
});

describe("sendRedeem", () => {
  it("is permissionless and refuses a second send", async () => {
    const { contract, ctx } = await deployPairedVault(SHIFTED_UNDERLYING);
    const { context: started, result: requestId } = await contract.circuits.startRedeem(
      ctx,
      REDEEM,
      BASE_WINDOW,
      REDEEM_COIN,
    );
    const flushed = await flush(contract, started, { requestIds: [requestId], attestationIds: [] });
    const sent = (
      await contract.circuits.sendRedeem(asCaller(flushed, OTHER_SECRET_KEY), requestId)
    ).context;
    expect(ledgerOf(sent).outputRequestBuffer.lookup(requestId).sent).toBe(true);
    await expect(contract.circuits.sendRedeem(sent, requestId)).rejects.toThrow(
      /Request already sent/,
    );
  });

  it("refuses a request the flush has not moved", async () => {
    const { contract, ctx } = await deployPairedVault(SHIFTED_UNDERLYING);
    const started = await contract.circuits.startRedeem(ctx, REDEEM, BASE_WINDOW, REDEEM_COIN);
    await expect(contract.circuits.sendRedeem(started.context, started.result)).rejects.toThrow(
      /Request not flushed/,
    );
  });

  it("refuses before initialise", async () => {
    const { contract, ctx } = await deployVault(SECRET_KEY);
    await expect(contract.circuits.sendRedeem(ctx, UNKNOWN_REQUEST_ID)).rejects.toThrow(
      /Not initialised/,
    );
  });
});

describe("completeRedeem", () => {
  // An executed redeem mints floor(assets / the underlying's factor) underlying coin units.
  it.each([
    {
      name: "an unshifted underlying's assets mint unchanged",
      underlying: PLAIN_UNDERLYING,
      colour: PLAIN_UNDERLYING_COLOUR,
      assets: 100_712_345n,
      minted: 100_712_345n,
    },
    {
      name: "a shifted underlying's assets floor to whole coin units",
      underlying: SHIFTED_UNDERLYING,
      colour: SHIFTED_UNDERLYING_COLOUR,
      assets: 100_712_345_999n,
      minted: 100_712_345n,
    },
    {
      name: "a shifted underlying's exact multiple mints it whole",
      underlying: SHIFTED_UNDERLYING,
      colour: SHIFTED_UNDERLYING_COLOUR,
      assets: 100_712_345_000n,
      minted: 100_712_345n,
    },
  ])("executed: $name, to the caller", async ({ underlying, colour, assets, minted }) => {
    const { contract, ctx } = await deployPairedVault(underlying);
    const { context: sent, requestId } = await sentRedeem(contract, ctx, REDEEM, REDEEM_COIN);
    const attested = await attest(
      contract,
      sent,
      respond(requestId, OutputKind.executed, assetsOutput(assets), TRON_ATTESTED_HEIGHT),
    );
    const settled = (
      await contract.circuits.completeRedeem(attested, requestId, assetsOutput(assets), MINT_NONCE)
    ).context;
    expect(coinsMinted(attested, settled)).toEqual([
      { coinInfo: { nonce: MINT_NONCE, color: colour, value: minted }, recipient: CALLER_MINTED },
    ]);
    expect(ledgerOf(settled).bidirectionalRedeemMap.isEmpty()).toBe(true);
    expect(ledgerOf(settled).redeemSettleViews.isEmpty()).toBe(true);
    expect(ledgerOf(settled).outputRequestBuffer.isEmpty()).toBe(true);
    expect(ledgerOf(settled).outputAttestationBuffer.isEmpty()).toBe(true);
  });

  it.each([OutputKind.failed, OutputKind.unviable])(
    "re-mints the shares, never the fee, on verdict %s",
    async (outputKind) => {
      const { contract, ctx } = await deployPairedVault(SHIFTED_UNDERLYING);
      const { context: sent, requestId } = await sentRedeem(contract, ctx, REDEEM, REDEEM_COIN);
      const attested = await attest(
        contract,
        sent,
        respond(requestId, outputKind, OUTPUT_EMPTY, TRON_ATTESTED_HEIGHT),
      );
      const settled = (
        await contract.circuits.completeRedeem(
          attested,
          requestId,
          OUTPUT_IGNORED_AMOUNT,
          MINT_NONCE,
        )
      ).context;
      expect(coinsMinted(attested, settled)).toEqual([
        {
          coinInfo: { nonce: MINT_NONCE, color: SHARE_COLOUR, value: REDEEM_SHARES },
          recipient: CALLER_MINTED,
        },
      ]);
      expect(ledgerOf(settled).bidirectionalRedeemMap.isEmpty()).toBe(true);
      expect(ledgerOf(settled).redeemSettleViews.isEmpty()).toBe(true);
    },
  );

  it("settles an executed attestation at lastSeen as unviable and re-mints the shares", async () => {
    const { contract, ctx } = await deployPairedVault(SHIFTED_UNDERLYING);
    const { context: sent, requestId } = await sentRedeem(contract, ctx, REDEEM, REDEEM_COIN);
    const queued = (
      await contract.circuits.queueAttestation(
        sent,
        respond(requestId, OutputKind.executed, assetsOutput(REDEEM_ASSETS), TRON_START_HEIGHT),
      )
    ).context;
    expect(ledgerOf(queued).inputAttestationBuffer.lookup(requestId).outputKind).toBe(
      OutputKind.unviable,
    );
    const attested = await flush(contract, queued, { requestIds: [], attestationIds: [requestId] });
    const settled = (
      await contract.circuits.completeRedeem(attested, requestId, OUTPUT_IGNORED_AMOUNT, MINT_NONCE)
    ).context;
    expect(coinsMinted(attested, settled).map(({ coinInfo }) => coinInfo)).toEqual([
      { nonce: MINT_NONCE, color: SHARE_COLOUR, value: REDEEM_SHARES },
    ]);
  });

  it.each([
    { name: "one too many coin units", offset: 1n, throws: /Quotient too large/ },
    { name: "one too few coin units", offset: -1n, throws: /Quotient too small/ },
  ])("rejects a witness quotient of $name", async ({ offset, throws }) => {
    const { contract, ctx } = await deployPairedVault(SHIFTED_UNDERLYING);
    const { context: sent, requestId } = await sentRedeem(contract, ctx, REDEEM, REDEEM_COIN);
    const attested = await attest(
      contract,
      sent,
      respond(requestId, OutputKind.executed, assetsOutput(REDEEM_ASSETS), TRON_ATTESTED_HEIGHT),
    );
    await expect(
      offsetQuotient(offset).circuits.completeRedeem(
        attested,
        requestId,
        assetsOutput(REDEEM_ASSETS),
        MINT_NONCE,
      ),
    ).rejects.toThrow(throws);
  });

  it.each([
    { name: "2^128", value: 2n ** 128n, throws: /exceeds maximum value \d+ of Uint<0\.\./ },
    { name: "the uint256 maximum", value: 2n ** 256n - 1n, throws: /Value exceeds Uint<128>/ },
    {
      name: "2^64 underlying coin units",
      value: (UINT64_MAX + 1n) * SHIFTED_UNDERLYING_FACTOR,
      throws: /unitsOfBase return value .* expected value of type Uint<0\.\.18446744073709551616>/,
    },
  ])("rejects an attested asset amount of $name", async ({ value, throws }) => {
    const { contract, ctx } = await deployPairedVault(SHIFTED_UNDERLYING);
    const { context: sent, requestId } = await sentRedeem(contract, ctx, REDEEM, REDEEM_COIN);
    const attested = await attest(
      contract,
      sent,
      respond(requestId, OutputKind.executed, assetsOutput(value), TRON_ATTESTED_HEIGHT),
    );
    await expect(
      contract.circuits.completeRedeem(attested, requestId, assetsOutput(value), MINT_NONCE),
    ).rejects.toThrow(throws);
  });

  it("rejects an output other than the attested one", async () => {
    const { contract, ctx } = await deployPairedVault(SHIFTED_UNDERLYING);
    const { context: sent, requestId } = await sentRedeem(contract, ctx, REDEEM, REDEEM_COIN);
    const attested = await attest(
      contract,
      sent,
      respond(requestId, OutputKind.executed, assetsOutput(REDEEM_ASSETS), TRON_ATTESTED_HEIGHT),
    );
    await expect(
      contract.circuits.completeRedeem(
        attested,
        requestId,
        assetsOutput(REDEEM_ASSETS + 1n),
        MINT_NONCE,
      ),
    ).rejects.toThrow(/Output does not match the attestation/);
  });

  it("rejects a caller other than the redeemer", async () => {
    const { contract, ctx } = await deployPairedVault(SHIFTED_UNDERLYING);
    const { context: sent, requestId } = await sentRedeem(contract, ctx, REDEEM, REDEEM_COIN);
    const attested = await attest(
      contract,
      sent,
      respond(requestId, OutputKind.failed, OUTPUT_EMPTY, TRON_ATTESTED_HEIGHT),
    );
    await expect(
      contract.circuits.completeRedeem(
        asCaller(attested, OTHER_SECRET_KEY),
        requestId,
        OUTPUT_IGNORED_AMOUNT,
        MINT_NONCE,
      ),
    ).rejects.toThrow(/Not the requester/);
  });

  it("settles once: a second complete for the same request is refused as the wrong action", async () => {
    const { contract, ctx } = await deployPairedVault(SHIFTED_UNDERLYING);
    const { context: sent, requestId } = await sentRedeem(contract, ctx, REDEEM, REDEEM_COIN);
    const attested = await attest(
      contract,
      sent,
      respond(requestId, OutputKind.failed, OUTPUT_EMPTY, TRON_ATTESTED_HEIGHT),
    );
    const settled = (
      await contract.circuits.completeRedeem(attested, requestId, OUTPUT_IGNORED_AMOUNT, MINT_NONCE)
    ).context;
    await expect(
      contract.circuits.completeRedeem(settled, requestId, OUTPUT_IGNORED_AMOUNT, MINT_NONCE),
    ).rejects.toThrow(/Wrong action/);
  });

  it("rejects before initialise", async () => {
    const { contract, ctx } = await deployVault(SECRET_KEY);
    await expect(
      contract.circuits.completeRedeem(ctx, UNKNOWN_REQUEST_ID, OUTPUT_IGNORED_AMOUNT, MINT_NONCE),
    ).rejects.toThrow(/Not initialised/);
  });
});

describe("share coins a supply minted", () => {
  it("are taken by a withdraw of the share token, at units·10^12", async () => {
    const { contract, ctx } = await deployPairedVault(SHIFTED_UNDERLYING);
    const { context: sent, requestId } = await sentSupply(
      contract,
      ctx,
      SUPPLY,
      SHIFTED_SUPPLY_COIN,
    );
    const attested = await attest(
      contract,
      sent,
      respond(requestId, OutputKind.executed, sharesOutput(SUPPLY_SHARES), TRON_ATTESTED_HEIGHT),
    );
    const supplied = (
      await contract.circuits.completeSupply(
        attested,
        requestId,
        sharesOutput(SUPPLY_SHARES),
        MINT_NONCE,
      )
    ).context;
    const { coinInfo: shareCoin } = only(coinsMinted(attested, supplied), "share coin");
    const amount = SUPPLY_SHARE_UNITS - SHARE_FEES.withdraw;
    const { context: withdrawn, result: withdrawId } = await contract.circuits.startWithdraw(
      supplied,
      { tokenAddress: SHARE_TOKEN, amount, destAddress: DEST_TRON },
      BASE_WINDOW,
      shareCoin,
    );
    const { txParams } = ledgerOf(withdrawn).bidirectionalWithdrawMap.lookup(withdrawId);
    expect(txParams.contractAddress).toEqual(Uint8Array.of(0x41, ...SHARE_TOKEN));
    expect(txParams.calldata).toEqual({
      is_some: true,
      value: {
        selector: pureCircuits.transferSelector(),
        noWords: 2n,
        words: [evmAddressAbiWord(DEST_TRON), numericAbiWord(amount * SHARE_FACTOR)],
      },
    });
  });

  it("are spent by a redeem", async () => {
    const { contract, ctx } = await deployPairedVault(SHIFTED_UNDERLYING);
    const { context: sent, requestId } = await sentSupply(
      contract,
      ctx,
      SUPPLY,
      SHIFTED_SUPPLY_COIN,
    );
    const attested = await attest(
      contract,
      sent,
      respond(requestId, OutputKind.executed, sharesOutput(SUPPLY_SHARES), TRON_ATTESTED_HEIGHT),
    );
    const supplied = (
      await contract.circuits.completeSupply(
        attested,
        requestId,
        sharesOutput(SUPPLY_SHARES),
        MINT_NONCE,
      )
    ).context;
    const { coinInfo: shareCoin } = only(coinsMinted(attested, supplied), "share coin");
    const shares = SUPPLY_SHARE_UNITS - SHARE_FEES.redeem;
    const { context: redeemed, result: redeemId } = await contract.circuits.startRedeem(
      supplied,
      { shares },
      BASE_WINDOW,
      shareCoin,
    );
    const { txParams } = ledgerOf(redeemed).bidirectionalRedeemMap.lookup(redeemId);
    expect(txParams.calldata.value.words).toEqual([
      numericAbiWord(shares * SHARE_FACTOR),
      evmAddressAbiWord(VAULT_TRON),
      evmAddressAbiWord(VAULT_TRON),
    ]);
  });
});

// A copy names the same Tron transaction as the original from another coin: by another caller
// for supply and redeem, and by the deployer for the deployer-gated approve.
describe("lend copies", () => {
  it.each(
    LEND_COPY_CASES.flatMap((copyCase) => copyCase.stages.map((stage) => ({ ...copyCase, stage }))),
  )("refuses a $name copy while the original is $stage", async (copyCase) => {
    const { contract, ctx } = await deployPairedVault(SHIFTED_UNDERLYING);
    const { context: started, requestId } = await copyCase.start(contract, ctx);
    const flushed = await flush(contract, started, { requestIds: [requestId], attestationIds: [] });
    let original = flushed;
    if (copyCase.stage !== OriginalStage.Flushed) {
      original = await copyCase.send(contract, flushed, requestId);
    }
    if (copyCase.stage === OriginalStage.Attested) {
      original = await attest(
        contract,
        original,
        respond(requestId, OutputKind.executed, copyCase.executedOutput, TRON_ATTESTED_HEIGHT),
      );
    }
    await expect(copyCase.copy(contract, original)).rejects.toThrow(/Identical request in flight/);
  });
});

// A share coin counts 10^12 base units and a SHIFTED_UNDERLYING coin 10^3, so attested shares
// and assets both floor. PLAIN_UNDERLYING is unshifted.
const SHARE_TOKEN = bytes(20, 0x5a);
const SHIFTED_UNDERLYING = bytes(20, 0x93);
const PLAIN_UNDERLYING = bytes(20, 0x64);
const UNLISTED_TOKEN = bytes(20, 0x99);
const ZERO_ADDRESS = new Uint8Array(20);
const SHARE_FACTOR = 10n ** 12n;
const SHIFTED_UNDERLYING_FACTOR = 10n ** 3n;
const SHARE_COLOUR = colourOf(pureCircuits.coinColour(SHARE_TOKEN, SHARE_FACTOR));
const SHIFTED_UNDERLYING_COLOUR = colourOf(
  pureCircuits.coinColour(SHIFTED_UNDERLYING, SHIFTED_UNDERLYING_FACTOR),
);
const PLAIN_UNDERLYING_COLOUR = colourOf(pureCircuits.coinColour(PLAIN_UNDERLYING, UNSHIFTED));
// Each token's fees distinct, so a start reading another token's or action's fee shows.
const UNDERLYING_FEES: TokenFees = { withdraw: 13n, swap: 17n, supply: 19n, redeem: 23n };
const SHARE_FEES: TokenFees = { withdraw: 3n, swap: 5n, supply: 7n, redeem: 11n };

const MIN_SUPPLY = 1_000_000n;
// The fee limits initialise sets, in sun.
const DEFAULT_FEE_LIMITS: VaultFeeLimits = {
  withdraw: 100_000_000n,
  approve: 50_000_000n,
  swap: 300_000_000n,
  supply: 150_000_000n,
  redeem: 150_000_000n,
};

const SUPPLY_AMOUNT = 100_000_000n;
const SUPPLY: SupplyRequest = { amount: SUPPLY_AMOUNT };
const SHIFTED_SUPPLY_COIN: EncodedShieldedCoinInfo = {
  nonce: bytes(32, 0x0c),
  color: SHIFTED_UNDERLYING_COLOUR,
  value: SUPPLY_AMOUNT + UNDERLYING_FEES.supply,
};
// Another caller's coin for the same supply.
const SHIFTED_SUPPLY_COPY_COIN: EncodedShieldedCoinInfo = {
  ...SHIFTED_SUPPLY_COIN,
  nonce: bytes(32, 0x0d),
};
const PLAIN_SUPPLY_COIN: EncodedShieldedCoinInfo = {
  ...SHIFTED_SUPPLY_COIN,
  color: PLAIN_UNDERLYING_COLOUR,
};
// The shares a supply returns: whole share coin units and a remainder of 840_766_226_500
// share base units that stays in the vault's Tron account.
const SUPPLY_SHARES = 99_285_280_840_766_226_500n;
const SUPPLY_SHARE_UNITS = 99_285_280n;

const REDEEM_SHARES = SUPPLY_SHARE_UNITS;
const REDEEM: RedeemRequest = { shares: REDEEM_SHARES };
const REDEEM_COIN: EncodedShieldedCoinInfo = {
  nonce: bytes(32, 0x1c),
  color: SHARE_COLOUR,
  value: REDEEM_SHARES + SHARE_FEES.redeem,
};
// Another caller's coin for the same redeem.
const REDEEM_COPY_COIN: EncodedShieldedCoinInfo = { ...REDEEM_COIN, nonce: bytes(32, 0x1d) };
// The assets a redeem returns, in underlying base units, and their floor in coin units.
const REDEEM_ASSETS = 100_712_345_678n;
const REDEEM_ASSET_UNITS = 100_712_345n;

/** The respond bytes the MPC attests for a supply that minted `shares` share base units. */
function sharesOutput(shares: bigint): Uint8Array {
  return serializeRespondOutput(pureCircuits.supplyOutputSchema(), { shares });
}

/** The respond bytes the MPC attests for a redeem that paid `assets` underlying base units. */
function assetsOutput(assets: bigint): Uint8Array {
  return serializeRespondOutput(pureCircuits.redeemOutputSchema(), { assets });
}

/** The vault initialised, with every token the lend tests use listed and no pair set. */
async function deployListedVault(): Promise<{
  contract: Contract<VaultPrivateState>;
  ctx: VaultContext;
}> {
  const { contract, ctx } = await deployInitialisedVault();
  let next = (
    await contract.circuits.addAllowedToken(
      ctx,
      SHIFTED_UNDERLYING,
      UNDERLYING_FEES,
      SHIFTED_UNDERLYING_FACTOR,
    )
  ).context;
  next = (
    await contract.circuits.addAllowedToken(next, PLAIN_UNDERLYING, UNDERLYING_FEES, UNSHIFTED)
  ).context;
  next = (await contract.circuits.addAllowedToken(next, SHARE_TOKEN, SHARE_FEES, SHARE_FACTOR))
    .context;
  return { contract, ctx: next };
}

/** {@link deployListedVault} with `underlying` paired with the share token. */
async function deployPairedVault(underlying: Uint8Array): Promise<{
  contract: Contract<VaultPrivateState>;
  ctx: VaultContext;
}> {
  const { contract, ctx } = await deployListedVault();
  const paired = (await contract.circuits.setLendPair(ctx, underlying, SHARE_TOKEN, MIN_SUPPLY))
    .context;
  return { contract, ctx: paired };
}

/** {@link deployListedVault} with the swap router set and no pair. */
async function deployRoutedVault(): Promise<{
  contract: Contract<VaultPrivateState>;
  ctx: VaultContext;
}> {
  const { contract, ctx } = await deployListedVault();
  const routed = (await contract.circuits.setSwapRouter(ctx, SWAP_ROUTER)).context;
  return { contract, ctx: routed };
}

/** {@link deployPairedVault} on {@link SHIFTED_UNDERLYING} with the swap router set too. */
async function deployPairedRoutedVault(): Promise<{
  contract: Contract<VaultPrivateState>;
  ctx: VaultContext;
}> {
  const { contract, ctx } = await deployPairedVault(SHIFTED_UNDERLYING);
  const routed = (await contract.circuits.setSwapRouter(ctx, SWAP_ROUTER)).context;
  return { contract, ctx: routed };
}

/** Start, flush and send one approval, returning the context and its request id. */
async function sentApprove(
  contract: Contract<VaultPrivateState>,
  ctx: VaultContext,
): Promise<{ context: VaultContext; requestId: Uint8Array }> {
  const { context: started, result: requestId } = await contract.circuits.startApprove(
    ctx,
    BASE_WINDOW,
    SHIFTED_UNDERLYING,
    ApproveSpender.lendShareToken,
  );
  const flushed = await flush(contract, started, { requestIds: [requestId], attestationIds: [] });
  const sent = (await contract.circuits.sendApprove(flushed, requestId)).context;
  return { context: sent, requestId };
}

/** Start, flush and send one supply in {@link BASE_WINDOW}, returning the context and its id. */
async function sentSupply(
  contract: Contract<VaultPrivateState>,
  ctx: VaultContext,
  supply: SupplyRequest,
  coin: EncodedShieldedCoinInfo,
): Promise<{ context: VaultContext; requestId: Uint8Array }> {
  const { context: started, result: requestId } = await contract.circuits.startSupply(
    ctx,
    supply,
    BASE_WINDOW,
    coin,
  );
  const flushed = await flush(contract, started, { requestIds: [requestId], attestationIds: [] });
  const sent = (await contract.circuits.sendSupply(flushed, requestId)).context;
  return { context: sent, requestId };
}

/** Start, flush and send one redeem in {@link BASE_WINDOW}, returning the context and its id. */
async function sentRedeem(
  contract: Contract<VaultPrivateState>,
  ctx: VaultContext,
  redeem: RedeemRequest,
  coin: EncodedShieldedCoinInfo,
): Promise<{ context: VaultContext; requestId: Uint8Array }> {
  const { context: started, result: requestId } = await contract.circuits.startRedeem(
    ctx,
    redeem,
    BASE_WINDOW,
    coin,
  );
  const flushed = await flush(contract, started, { requestIds: [requestId], attestationIds: [] });
  const sent = (await contract.circuits.sendRedeem(flushed, requestId)).context;
  return { context: sent, requestId };
}

/** How far the original of a copied request has gone. */
enum OriginalStage {
  Flushed = "flushed",
  Sent = "sent",
  Attested = "attested but not completed",
}

/** One lend action's original, its copy, and the stages its copy is refused at. */
interface LendCopyCase {
  /** The action. */
  name: string;
  /** Start the original as the deployer, returning the context and its request id. */
  start: (
    contract: Contract<VaultPrivateState>,
    ctx: VaultContext,
  ) => Promise<{ context: VaultContext; requestId: Uint8Array }>;
  /** Send the flushed original. */
  send: (
    contract: Contract<VaultPrivateState>,
    ctx: VaultContext,
    requestId: Uint8Array,
  ) => Promise<VaultContext>;
  /** The executed output the MPC attests for the original. */
  executedOutput: Uint8Array;
  /** Start the copy. */
  copy: (
    contract: Contract<VaultPrivateState>,
    ctx: VaultContext,
  ) => Promise<{ context: VaultContext }>;
  /** The stages of the original this case covers. */
  stages: OriginalStage[];
}

const LEND_COPY_CASES: LendCopyCase[] = [
  {
    name: "supply",
    start: async (contract, ctx) => {
      const { context, result } = await contract.circuits.startSupply(
        ctx,
        SUPPLY,
        BASE_WINDOW,
        SHIFTED_SUPPLY_COIN,
      );
      return { context, requestId: result };
    },
    send: async (contract, ctx, requestId) =>
      (await contract.circuits.sendSupply(ctx, requestId)).context,
    executedOutput: sharesOutput(SUPPLY_SHARES),
    copy: (contract, ctx) =>
      contract.circuits.startSupply(
        asCaller(ctx, OTHER_SECRET_KEY),
        SUPPLY,
        BASE_WINDOW,
        SHIFTED_SUPPLY_COPY_COIN,
      ),
    stages: [OriginalStage.Flushed, OriginalStage.Sent, OriginalStage.Attested],
  },
  {
    name: "redeem",
    start: async (contract, ctx) => {
      const { context, result } = await contract.circuits.startRedeem(
        ctx,
        REDEEM,
        BASE_WINDOW,
        REDEEM_COIN,
      );
      return { context, requestId: result };
    },
    send: async (contract, ctx, requestId) =>
      (await contract.circuits.sendRedeem(ctx, requestId)).context,
    executedOutput: assetsOutput(REDEEM_ASSETS),
    copy: (contract, ctx) =>
      contract.circuits.startRedeem(
        asCaller(ctx, OTHER_SECRET_KEY),
        REDEEM,
        BASE_WINDOW,
        REDEEM_COPY_COIN,
      ),
    stages: [OriginalStage.Flushed, OriginalStage.Sent, OriginalStage.Attested],
  },
  {
    name: "approve",
    start: async (contract, ctx) => {
      const { context, result } = await contract.circuits.startApprove(
        ctx,
        BASE_WINDOW,
        SHIFTED_UNDERLYING,
        ApproveSpender.lendShareToken,
      );
      return { context, requestId: result };
    },
    send: async (contract, ctx, requestId) =>
      (await contract.circuits.sendApprove(ctx, requestId)).context,
    executedOutput: OUTPUT_TRUE,
    copy: (contract, ctx) =>
      contract.circuits.startApprove(
        ctx,
        BASE_WINDOW,
        SHIFTED_UNDERLYING,
        ApproveSpender.lendShareToken,
      ),
    stages: [OriginalStage.Flushed, OriginalStage.Sent],
  },
];
