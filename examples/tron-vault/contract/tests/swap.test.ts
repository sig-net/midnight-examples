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
  type Contract,
  pureCircuits,
  type SwapRequest,
  type TokenFees,
  type TxWindow,
  VAULT_PATH_BYTES,
  VAULT_SWAP_REQUESTS_PATH,
  type VaultPrivateState,
} from "../src/index.ts";
import {
  asCaller,
  attest,
  BASE_WINDOW,
  burnAndFee,
  bytes,
  CALLER_MINTED,
  CHANGE_NONCE,
  coinsMinted,
  colourOf,
  deployInitialisedVault,
  deployVault,
  DISTINCT_FEE_LIMITS,
  FEE_RECIPIENT_COIN_KEY,
  flush,
  INT64_MAX,
  ledgerOf,
  MINT_NONCE,
  MPC_KEY_VERSION,
  offsetQuotient,
  only,
  OTHER_SECRET_KEY,
  OUTPUT_EMPTY,
  OUTPUT_IGNORED_AMOUNT,
  respond,
  SECRET_KEY,
  SIGNET_ADDRESS,
  SWAP_ROUTER,
  TOKEN_FEES,
  TRC20,
  TRC20_COLOUR,
  TRON_ATTESTED_HEIGHT,
  TRON_START_HEIGHT,
  UINT64_MAX,
  UNKNOWN_REQUEST_ID,
  UNSHIFTED,
  VAULT_ADDRESS,
  VAULT_TRON,
  type VaultContext,
} from "./vault-simulator.ts";

describe("swap round trip", () => {
  it("starts, flushes, sends, attests and completes a swap, minting the bought coin and the floored change", async () => {
    const { contract, ctx } = await deploySwapVault();

    const { context: started, result: requestId } = await contract.circuits.startSwap(
      ctx,
      SWAP,
      BASE_WINDOW,
      SWAP_COIN,
    );
    const signEvent = ledgerOf(started).bidirectionalSwapMap.lookup(requestId);
    if (!isTronRequest(signEvent)) throw new Error("expected a Tron request");
    expect(requestIdHex(calculateRequestId(signEvent))).toBe(requestIdHex(requestId));
    expect(signEvent.txParamType).toBe(TxParamType.tronTriggerSmartContract);
    expect(signEvent.path).toEqual(VAULT_PATH_BYTES);
    expect(signEvent.keyVersion).toBe(MPC_KEY_VERSION);
    expect(signEvent.algo).toBe(MPCSignatureAlgorithm.ecdsa);
    expect(signEvent.signatureDest).toBe(MPCDestination.unused);
    expect(signEvent.executionDest).toEqual(signetCircuits.tronCaip2Id());
    expect(signEvent.outputDeserializationSchema).toEqual(pureCircuits.swapOutputSchema());
    expect(signEvent.respondSerializationSchema).toEqual(new Uint8Array(0));
    expect(signEvent.txParams).toEqual({
      ...BASE_WINDOW,
      feeLimit: DEFAULT_SWAP_FEE_LIMIT,
      contractAddress: Uint8Array.of(0x41, ...SWAP_ROUTER),
      callValue: 0n,
      calldata: {
        is_some: true,
        value: {
          selector: pureCircuits.exactOutputSingleSelector(),
          noWords: 8n,
          words: [
            evmAddressAbiWord(TOKEN_IN),
            evmAddressAbiWord(TOKEN_OUT),
            numericAbiWord(POOL_FEE),
            evmAddressAbiWord(VAULT_TRON),
            numericAbiWord(INT64_MAX),
            numericAbiWord(AMOUNT_OUT * OUT_FACTOR),
            numericAbiWord(AMOUNT_IN_MAX * IN_FACTOR),
            numericAbiWord(0n),
          ],
        },
      },
    });
    expect(ledgerOf(started).swapSettleViews.lookup(requestId)).toEqual({
      tokenIn: TOKEN_IN,
      tokenOut: TOKEN_OUT,
      amountOut: AMOUNT_OUT,
      amountInMaximum: AMOUNT_IN_MAX,
    });
    expect(ledgerOf(started).inputRequestBuffer.lookup(requestId)).toEqual(
      pureCircuits.ownershipCommitment(requestId, SECRET_KEY),
    );

    const flushed = await flush(contract, started, { requestIds: [requestId], attestationIds: [] });
    const sent = (await contract.circuits.sendSwap(flushed, requestId)).context;
    expect(ledgerOf(sent).outputRequestBuffer.lookup(requestId).sent).toBe(true);
    const rawLedger = readSignetRequestsLedgerFromState(
      sent.callContext.currentQueryContext.state,
      VAULT_SWAP_REQUESTS_PATH,
    );
    expect(rawLedger.requestsIndex.get(requestIdHex(requestId))).toEqual(signEvent);
    const notification = only(decodeSignetLogEvents(sent.events, SIGNET_ADDRESS), "notification");
    const post = decodeSignBidirectionalEventNotificationPayload(notification.payload);
    expect(requestIdHex(post.requestId)).toBe(requestIdHex(requestId));
    expect(decodeSignBidirectionalNotification(post.event)).toEqual({
      version: 1,
      callerAddress: bytesToHex(hexToBytes(VAULT_ADDRESS)),
      requestsPath: [...VAULT_SWAP_REQUESTS_PATH],
    });

    const attested = await attest(
      contract,
      sent,
      respond(requestId, OutputKind.executed, swapOutput(SPENT), TRON_ATTESTED_HEIGHT),
    );
    const completed = (
      await contract.circuits.completeSwap(
        attested,
        requestId,
        swapOutput(SPENT),
        MINT_NONCE,
        CHANGE_NONCE,
      )
    ).context;
    expect(coinsMinted(attested, completed)).toEqual([
      {
        coinInfo: { nonce: MINT_NONCE, color: OUT_COLOUR, value: AMOUNT_OUT },
        recipient: CALLER_MINTED,
      },
      {
        coinInfo: { nonce: CHANGE_NONCE, color: IN_COLOUR, value: SPENT_CHANGE },
        recipient: CALLER_MINTED,
      },
    ]);
    const settled = ledgerOf(completed);
    expect(settled.bidirectionalSwapMap.isEmpty()).toBe(true);
    expect(settled.swapSettleViews.isEmpty()).toBe(true);
    expect(settled.inputRequestBuffer.isEmpty()).toBe(true);
    expect(settled.outputRequestBuffer.isEmpty()).toBe(true);
    expect(settled.inputAttestationBuffer.isEmpty()).toBe(true);
    expect(settled.outputAttestationBuffer.isEmpty()).toBe(true);
  });
});

interface StartRejectionCase {
  name: string;
  swap: SwapRequest;
  window: TxWindow;
  coin: EncodedShieldedCoinInfo;
  throws: RegExp;
}

interface DistinctRequestCase {
  name: string;
  swap: SwapRequest;
  window: TxWindow;
  coin: EncodedShieldedCoinInfo;
}

interface FactorCase {
  name: string;
  swap: SwapRequest;
  coin: EncodedShieldedCoinInfo;
  baseOut: bigint;
  baseInMaximum: bigint;
}

describe("startSwap", () => {
  const START_REJECTION_CASES: StartRejectionCase[] = [
    {
      name: "the same token on both sides",
      swap: { ...SWAP, tokenOut: TOKEN_IN },
      window: BASE_WINDOW,
      coin: SWAP_COIN,
      throws: /Input and output tokens must differ/,
    },
    {
      name: "a zero amountOut",
      swap: { ...SWAP, amountOut: 0n },
      window: BASE_WINDOW,
      coin: SWAP_COIN,
      throws: /amountOut must be positive/,
    },
    {
      name: "a zero amountInMaximum",
      swap: { ...SWAP, amountInMaximum: 0n },
      window: BASE_WINDOW,
      coin: { ...SWAP_COIN, value: IN_FEES.swap },
      throws: /amountInMaximum must be positive/,
    },
    {
      name: "an amountOut above the Uint<64> maximum",
      swap: { ...SWAP, amountOut: UINT64_MAX + 1n },
      window: BASE_WINDOW,
      coin: SWAP_COIN,
      throws: /amountOut exceeds Uint<64> max/,
    },
    {
      name: "an amountInMaximum above the Uint<64> maximum",
      swap: { ...SWAP, amountInMaximum: UINT64_MAX + 1n },
      window: BASE_WINDOW,
      coin: { ...SWAP_COIN, value: UINT64_MAX + 1n + IN_FEES.swap },
      throws: /amountInMaximum exceeds Uint<64> max/,
    },
    {
      name: "a tokenIn the vault does not allow",
      swap: { ...SWAP, tokenIn: UNLISTED_TOKEN },
      window: BASE_WINDOW,
      coin: SWAP_COIN,
      throws: /Token not allowed/,
    },
    {
      name: "a tokenOut the vault does not allow",
      swap: { ...SWAP, tokenOut: UNLISTED_TOKEN },
      window: BASE_WINDOW,
      coin: SWAP_COIN,
      throws: /Token not allowed/,
    },
    {
      name: "a zero tokenOut",
      swap: { ...SWAP, tokenOut: new Uint8Array(20) },
      window: BASE_WINDOW,
      coin: SWAP_COIN,
      throws: /Token not allowed/,
    },
    {
      name: "a timestamp past int64",
      swap: SWAP,
      window: { ...BASE_WINDOW, timestamp: INT64_MAX + 1n, expiration: INT64_MAX + 2n },
      coin: SWAP_COIN,
      throws: /Tron timestamp exceeds int64/,
    },
    {
      name: "an expiration past int64",
      swap: SWAP,
      window: { ...BASE_WINDOW, expiration: INT64_MAX + 1n },
      coin: SWAP_COIN,
      throws: /Tron expiration exceeds int64/,
    },
    {
      name: "an expiration equal to the timestamp",
      swap: SWAP,
      window: { ...BASE_WINDOW, expiration: BASE_WINDOW.timestamp },
      coin: SWAP_COIN,
      throws: /Tron expiration must follow its timestamp/,
    },
    {
      name: "a coin of tokenOut's colour",
      swap: SWAP,
      window: BASE_WINDOW,
      coin: { ...SWAP_COIN, color: OUT_COLOUR },
      throws: /Coin is not the vault token for tokenIn/,
    },
    {
      name: "a coin of tokenIn's unshifted colour",
      swap: SWAP,
      window: BASE_WINDOW,
      coin: { ...SWAP_COIN, color: colourOf(pureCircuits.coinColour(TOKEN_IN, UNSHIFTED)) },
      throws: /Coin is not the vault token for tokenIn/,
    },
    {
      name: "a coin of tokenIn at another factor",
      swap: SWAP,
      window: BASE_WINDOW,
      coin: { ...SWAP_COIN, color: colourOf(pureCircuits.coinColour(TOKEN_IN, 10n)) },
      throws: /Coin is not the vault token for tokenIn/,
    },
    {
      name: "a coin without the fee",
      swap: SWAP,
      window: BASE_WINDOW,
      coin: { ...SWAP_COIN, value: AMOUNT_IN_MAX },
      throws: /Coin value must equal amountInMaximum plus fee/,
    },
    {
      name: "a coin carrying tokenOut's swap fee",
      swap: SWAP,
      window: BASE_WINDOW,
      coin: { ...SWAP_COIN, value: AMOUNT_IN_MAX + OUT_FEES.swap },
      throws: /Coin value must equal amountInMaximum plus fee/,
    },
    {
      name: "a coin above amountInMaximum plus fee",
      swap: SWAP,
      window: BASE_WINDOW,
      coin: { ...SWAP_COIN, value: AMOUNT_IN_MAX + IN_FEES.swap + 1n },
      throws: /Coin value must equal amountInMaximum plus fee/,
    },
  ];

  // Each differs from SWAP, BASE_WINDOW and SWAP_COIN in one field, and so in its event.
  const DISTINCT_REQUEST_CASES: DistinctRequestCase[] = [
    {
      name: "tokenIn",
      swap: { ...SWAP, tokenIn: TRC20 },
      window: BASE_WINDOW,
      coin: { ...COPY_COIN, color: TRC20_COLOUR, value: AMOUNT_IN_MAX + TOKEN_FEES.swap },
    },
    {
      name: "tokenOut",
      swap: { ...SWAP, tokenOut: PLAIN_OUT },
      window: BASE_WINDOW,
      coin: COPY_COIN,
    },
    {
      name: "poolFee",
      swap: { ...SWAP, poolFee: 500n },
      window: BASE_WINDOW,
      coin: COPY_COIN,
    },
    {
      name: "amountOut",
      swap: { ...SWAP, amountOut: AMOUNT_OUT + 1n },
      window: BASE_WINDOW,
      coin: COPY_COIN,
    },
    {
      name: "amountInMaximum",
      swap: { ...SWAP, amountInMaximum: AMOUNT_IN_MAX + 1n },
      window: BASE_WINDOW,
      coin: { ...COPY_COIN, value: AMOUNT_IN_MAX + 1n + IN_FEES.swap },
    },
    {
      name: "timestamp",
      swap: SWAP,
      window: { ...BASE_WINDOW, timestamp: BASE_WINDOW.timestamp - 1n },
      coin: COPY_COIN,
    },
    {
      name: "expiration",
      swap: SWAP,
      window: { ...BASE_WINDOW, expiration: BASE_WINDOW.expiration + 1n },
      coin: COPY_COIN,
    },
    {
      name: "reference block bytes",
      swap: SWAP,
      window: { ...BASE_WINDOW, refBlockBytes: Uint8Array.of(0x12, 0x35) },
      coin: COPY_COIN,
    },
    {
      name: "reference block hash",
      swap: SWAP,
      window: { ...BASE_WINDOW, refBlockHash: bytes(8, 0x57) },
      coin: COPY_COIN,
    },
  ];

  // Calldata carries each amount times its own token's factor, and the settle view keeps
  // coin units.
  const FACTOR_CASES: FactorCase[] = [
    {
      name: "two unshifted tokens carry their amounts",
      swap: { ...SWAP, tokenIn: TRC20, tokenOut: PLAIN_OUT },
      coin: { ...SWAP_COIN, color: TRC20_COLOUR, value: AMOUNT_IN_MAX + TOKEN_FEES.swap },
      baseOut: AMOUNT_OUT,
      baseInMaximum: AMOUNT_IN_MAX,
    },
    {
      name: "a 10^3 tokenIn and a 10^12 tokenOut carry each its own factor",
      swap: SWAP,
      coin: SWAP_COIN,
      baseOut: AMOUNT_OUT * OUT_FACTOR,
      baseInMaximum: AMOUNT_IN_MAX * IN_FACTOR,
    },
    {
      name: "a 10^12 tokenIn and an unshifted tokenOut carry each its own factor",
      swap: { ...SWAP, tokenIn: TOKEN_OUT, tokenOut: TRC20 },
      coin: { ...SWAP_COIN, color: OUT_COLOUR, value: AMOUNT_IN_MAX + OUT_FEES.swap },
      baseOut: AMOUNT_OUT,
      baseInMaximum: AMOUNT_IN_MAX * OUT_FACTOR,
    },
    {
      name: "the largest coins carry their amounts at both factors",
      swap: {
        ...SWAP,
        tokenIn: TOKEN_OUT,
        tokenOut: TOKEN_IN,
        amountOut: UINT64_MAX,
        amountInMaximum: UINT64_MAX - OUT_FEES.swap,
      },
      coin: { ...SWAP_COIN, color: OUT_COLOUR, value: UINT64_MAX },
      baseOut: UINT64_MAX * IN_FACTOR,
      baseInMaximum: (UINT64_MAX - OUT_FEES.swap) * OUT_FACTOR,
    },
  ];

  it("burns the coin whole and mints tokenIn's swap fee in its colour", async () => {
    const { contract, ctx } = await deploySwapVault();
    const started = (await contract.circuits.startSwap(ctx, SWAP, BASE_WINDOW, SWAP_COIN)).context;
    const { burn, fee } = burnAndFee(started);
    expect(burn.color).toEqual(IN_COLOUR);
    expect(burn.value).toBe(AMOUNT_IN_MAX + IN_FEES.swap);
    expect(fee).toEqual({
      nonce: pureCircuits.feeMintNonce(SWAP_COIN.nonce),
      color: IN_COLOUR,
      value: IN_FEES.swap,
    });
  });

  it("mints no fee coin when tokenIn's swap fee is zero", async () => {
    const { contract, ctx } = await deploySwapVault();
    const free = (await contract.circuits.setTokenFees(ctx, TOKEN_IN, { ...IN_FEES, swap: 0n }))
      .context;
    const coin = { ...SWAP_COIN, value: AMOUNT_IN_MAX };
    const started = (await contract.circuits.startSwap(free, SWAP, BASE_WINDOW, coin)).context;
    const toFeeRecipient = coinsMinted(free, started).filter(
      ({ recipient }) =>
        bytesToHex(recipient.left.bytes) === bytesToHex(FEE_RECIPIENT_COIN_KEY.bytes),
    );
    expect(toFeeRecipient).toEqual([]);
  });

  it("takes the swap fee setTokenFees last set on tokenIn", async () => {
    const { contract, ctx } = await deploySwapVault();
    const repriced = (await contract.circuits.setTokenFees(ctx, TOKEN_IN, { ...IN_FEES, swap: 5n }))
      .context;
    await expect(
      contract.circuits.startSwap(repriced, SWAP, BASE_WINDOW, SWAP_COIN),
    ).rejects.toThrow(/Coin value must equal amountInMaximum plus fee/);
    const started = (
      await contract.circuits.startSwap(repriced, SWAP, BASE_WINDOW, {
        ...SWAP_COIN,
        value: AMOUNT_IN_MAX + 5n,
      })
    ).context;
    expect(burnAndFee(started).fee.value).toBe(5n);
  });

  it("signs under the swap fee limit setFeeLimits last set", async () => {
    const { contract, ctx } = await deploySwapVault();
    const limited = (await contract.circuits.setFeeLimits(ctx, DISTINCT_FEE_LIMITS)).context;
    const { context: started, result: requestId } = await contract.circuits.startSwap(
      limited,
      SWAP,
      BASE_WINDOW,
      SWAP_COIN,
    );
    expect(ledgerOf(started).bidirectionalSwapMap.lookup(requestId).txParams.feeLimit).toBe(
      DISTINCT_FEE_LIMITS.swap,
    );
  });

  it.each(FACTOR_CASES)("$name", async ({ swap, coin, baseOut, baseInMaximum }) => {
    const { contract, ctx } = await deploySwapVault();
    const { context: started, result: requestId } = await contract.circuits.startSwap(
      ctx,
      swap,
      BASE_WINDOW,
      coin,
    );
    const words =
      ledgerOf(started).bidirectionalSwapMap.lookup(requestId).txParams.calldata.value.words;
    expect(words.slice(5, 7)).toEqual([numericAbiWord(baseOut), numericAbiWord(baseInMaximum)]);
    expect(ledgerOf(started).swapSettleViews.lookup(requestId)).toEqual({
      tokenIn: swap.tokenIn,
      tokenOut: swap.tokenOut,
      amountOut: swap.amountOut,
      amountInMaximum: swap.amountInMaximum,
    });
  });

  it.each(START_REJECTION_CASES)("rejects $name", async ({ swap, window, coin, throws }) => {
    const { contract, ctx } = await deploySwapVault();
    await expect(contract.circuits.startSwap(ctx, swap, window, coin)).rejects.toThrow(throws);
  });

  it("rejects before the swap router is set", async () => {
    const { contract, ctx } = await deployListedVault();
    await expect(contract.circuits.startSwap(ctx, SWAP, BASE_WINDOW, SWAP_COIN)).rejects.toThrow(
      /Swap router not set/,
    );
  });

  it("rejects before initialise", async () => {
    const { contract, ctx } = await deployVault(SECRET_KEY);
    await expect(contract.circuits.startSwap(ctx, SWAP, BASE_WINDOW, SWAP_COIN)).rejects.toThrow(
      /Not initialised/,
    );
  });

  // The copy names the same Tron transaction from another caller with a coin the start would
  // refuse on both colour and value, so the message shows the twin check runs first.
  it("refuses an identical swap from start until complete, before it looks at the coin", async () => {
    const { contract, ctx } = await deploySwapVault();
    const badCoin = { ...COPY_COIN, color: OUT_COLOUR, value: 1n };
    const { context: started, result: requestId } = await contract.circuits.startSwap(
      ctx,
      SWAP,
      BASE_WINDOW,
      SWAP_COIN,
    );
    await expect(
      contract.circuits.startSwap(asCaller(started, OTHER_SECRET_KEY), SWAP, BASE_WINDOW, badCoin),
    ).rejects.toThrow(/Identical request in flight/);
    const flushed = await flush(contract, started, { requestIds: [requestId], attestationIds: [] });
    await expect(
      contract.circuits.startSwap(asCaller(flushed, OTHER_SECRET_KEY), SWAP, BASE_WINDOW, badCoin),
    ).rejects.toThrow(/Identical request in flight/);
    const sent = (await contract.circuits.sendSwap(flushed, requestId)).context;
    await expect(
      contract.circuits.startSwap(asCaller(sent, OTHER_SECRET_KEY), SWAP, BASE_WINDOW, badCoin),
    ).rejects.toThrow(/Identical request in flight/);
    const attested = await attest(
      contract,
      sent,
      respond(requestId, OutputKind.executed, swapOutput(SPENT), TRON_ATTESTED_HEIGHT),
    );
    await expect(
      contract.circuits.startSwap(asCaller(attested, OTHER_SECRET_KEY), SWAP, BASE_WINDOW, badCoin),
    ).rejects.toThrow(/Identical request in flight/);
  });

  it("refuses an identical swap after the deployer changed the swap fee", async () => {
    const { contract, ctx } = await deploySwapVault();
    const started = (await contract.circuits.startSwap(ctx, SWAP, BASE_WINDOW, SWAP_COIN)).context;
    const repriced = (
      await contract.circuits.setTokenFees(started, TOKEN_IN, {
        ...IN_FEES,
        swap: IN_FEES.swap + 1n,
      })
    ).context;
    await expect(
      contract.circuits.startSwap(asCaller(repriced, OTHER_SECRET_KEY), SWAP, BASE_WINDOW, {
        ...COPY_COIN,
        value: AMOUNT_IN_MAX + IN_FEES.swap + 1n,
      }),
    ).rejects.toThrow(/Identical request in flight/);
  });

  it.each(DISTINCT_REQUEST_CASES)(
    "accepts a swap that differs from one in flight only in its $name",
    async ({ swap, window, coin }) => {
      const { contract, ctx } = await deploySwapVault();
      const first = (await contract.circuits.startSwap(ctx, SWAP, BASE_WINDOW, SWAP_COIN)).context;
      const second = (
        await contract.circuits.startSwap(asCaller(first, OTHER_SECRET_KEY), swap, window, coin)
      ).context;
      expect(ledgerOf(second).bidirectionalSwapMap.size()).toBe(2n);
      expect(ledgerOf(second).swapSettleViews.size()).toBe(2n);
      expect(ledgerOf(second).inputRequestBuffer.size()).toBe(2n);
    },
  );

  it("accepts a swap that differs from one in flight only in the fee limit set between, each under its own limit", async () => {
    const { contract, ctx } = await deploySwapVault();
    const { context: first, result: firstId } = await contract.circuits.startSwap(
      ctx,
      SWAP,
      BASE_WINDOW,
      SWAP_COIN,
    );
    const limited = (await contract.circuits.setFeeLimits(first, DISTINCT_FEE_LIMITS)).context;
    const { context: second, result: secondId } = await contract.circuits.startSwap(
      asCaller(limited, OTHER_SECRET_KEY),
      SWAP,
      BASE_WINDOW,
      COPY_COIN,
    );
    const swaps = ledgerOf(second).bidirectionalSwapMap;
    expect(swaps.size()).toBe(2n);
    expect(swaps.lookup(firstId).txParams.feeLimit).toBe(DEFAULT_SWAP_FEE_LIMIT);
    expect(swaps.lookup(secondId).txParams.feeLimit).toBe(DISTINCT_FEE_LIMITS.swap);
  });

  // Tron took the transaction once, so the copy's only answer is the original's, at the
  // height the copy's flush recorded as its lastSeen: stale, queued unviable, refunded.
  it("accepts an identical swap once the first completed, and refunds it on the stale answer", async () => {
    const { contract, ctx } = await deploySwapVault();
    const original = await sentSwap(contract, ctx, SWAP, SWAP_COIN);
    const attestation = respond(
      original.requestId,
      OutputKind.executed,
      swapOutput(SPENT),
      TRON_ATTESTED_HEIGHT,
    );
    const originalAttested = await attest(contract, original.context, attestation);
    const originalSettled = (
      await contract.circuits.completeSwap(
        originalAttested,
        original.requestId,
        swapOutput(SPENT),
        MINT_NONCE,
        CHANGE_NONCE,
      )
    ).context;

    const copy = await sentSwap(
      contract,
      asCaller(originalSettled, OTHER_SECRET_KEY),
      SWAP,
      COPY_COIN,
    );
    expect(copy.requestId).toEqual(original.requestId);
    expect(ledgerOf(copy.context).outputRequestBuffer.lookup(copy.requestId).lastSeen).toBe(
      TRON_ATTESTED_HEIGHT,
    );
    const queued = (await contract.circuits.queueAttestation(copy.context, attestation)).context;
    expect(ledgerOf(queued).inputAttestationBuffer.lookup(copy.requestId).outputKind).toBe(
      OutputKind.unviable,
    );
    const copyAttested = asCaller(
      await flush(contract, queued, { requestIds: [], attestationIds: [copy.requestId] }),
      OTHER_SECRET_KEY,
    );
    const copySettled = (
      await contract.circuits.completeSwap(
        copyAttested,
        copy.requestId,
        OUTPUT_IGNORED_AMOUNT,
        MINT_NONCE,
        CHANGE_NONCE,
      )
    ).context;
    expect(coinsMinted(copyAttested, copySettled)).toEqual([
      {
        coinInfo: { nonce: MINT_NONCE, color: IN_COLOUR, value: AMOUNT_IN_MAX },
        recipient: CALLER_MINTED,
      },
    ]);
    expect(ledgerOf(copySettled).bidirectionalSwapMap.isEmpty()).toBe(true);
    expect(ledgerOf(copySettled).swapSettleViews.isEmpty()).toBe(true);
  });
});

describe("sendSwap", () => {
  it("is permissionless and refuses a second send", async () => {
    const { contract, ctx } = await deploySwapVault();
    const { context: started, result: requestId } = await contract.circuits.startSwap(
      ctx,
      SWAP,
      BASE_WINDOW,
      SWAP_COIN,
    );
    const flushed = await flush(contract, started, { requestIds: [requestId], attestationIds: [] });
    const sent = (await contract.circuits.sendSwap(asCaller(flushed, OTHER_SECRET_KEY), requestId))
      .context;
    expect(ledgerOf(sent).outputRequestBuffer.lookup(requestId).sent).toBe(true);
    await expect(contract.circuits.sendSwap(sent, requestId)).rejects.toThrow(
      /Request already sent/,
    );
  });

  it("refuses a request the flush has not moved", async () => {
    const { contract, ctx } = await deploySwapVault();
    const started = await contract.circuits.startSwap(ctx, SWAP, BASE_WINDOW, SWAP_COIN);
    await expect(contract.circuits.sendSwap(started.context, started.result)).rejects.toThrow(
      /Request not flushed/,
    );
  });

  it("refuses a request id the vault never started", async () => {
    const { contract, ctx } = await deploySwapVault();
    await expect(contract.circuits.sendSwap(ctx, UNKNOWN_REQUEST_ID)).rejects.toThrow(
      /Wrong action/,
    );
  });

  it("refuses before initialise", async () => {
    const { contract, ctx } = await deployVault(SECRET_KEY);
    await expect(contract.circuits.sendSwap(ctx, UNKNOWN_REQUEST_ID)).rejects.toThrow(
      /Not initialised/,
    );
  });
});

interface VerdictCase {
  name: string;
  outputKind: OutputKind;
  signedOutput: Uint8Array;
  presentedOutput: Uint8Array;
  minted: EncodedShieldedCoinInfo[];
}

interface StaleCase {
  name: string;
  height: bigint;
  outputKind: OutputKind;
  queuedKind: OutputKind;
  presentedOutput: Uint8Array;
  minted: EncodedShieldedCoinInfo[];
}

describe("completeSwap", () => {
  it("settles a uint256 return attested as the two version bytes and its 32 little-endian bytes", async () => {
    const attestedBytes = Uint8Array.of(0, 0, 0xb1, 0x68, 0xde, 0x3a, ...new Uint8Array(28));
    expect(swapOutput(SPENT)).toEqual(attestedBytes);

    const { contract, ctx } = await deploySwapVault();
    const { context: sent, requestId } = await sentSwap(contract, ctx, SWAP, SWAP_COIN);
    const attested = await attest(
      contract,
      sent,
      respond(requestId, OutputKind.executed, attestedBytes, TRON_ATTESTED_HEIGHT),
    );
    const completed = (
      await contract.circuits.completeSwap(
        attested,
        requestId,
        attestedBytes,
        MINT_NONCE,
        CHANGE_NONCE,
      )
    ).context;
    expect(coinsMinted(attested, completed).map(({ coinInfo }) => coinInfo)).toEqual([
      BOUGHT_COIN,
      { nonce: CHANGE_NONCE, color: IN_COLOUR, value: SPENT_CHANGE },
    ]);
  });

  // An executed swap mints amountOut of tokenOut and floor(unspent / factor) tokenIn coin units
  // of change: the remainder stays in the vault's Tron account. A failed or unviable swap
  // re-mints amountInMaximum. The fee is never re-minted.
  const VERDICT_CASES: VerdictCase[] = [
    {
      name: "an executed swap whose change has a remainder floors it to whole coin units",
      outputKind: OutputKind.executed,
      signedOutput: swapOutput(SPENT),
      presentedOutput: swapOutput(SPENT),
      minted: [BOUGHT_COIN, { nonce: CHANGE_NONCE, color: IN_COLOUR, value: SPENT_CHANGE }],
    },
    {
      name: "an executed swap whose change is a multiple of the factor mints it whole",
      outputKind: OutputKind.executed,
      signedOutput: swapOutput(MAX_BASE - 5n * IN_FACTOR),
      presentedOutput: swapOutput(MAX_BASE - 5n * IN_FACTOR),
      minted: [BOUGHT_COIN, { nonce: CHANGE_NONCE, color: IN_COLOUR, value: 5n }],
    },
    {
      name: "an executed swap floors away the largest remainder",
      outputKind: OutputKind.executed,
      signedOutput: swapOutput(MAX_BASE - 6n * IN_FACTOR + 1n),
      presentedOutput: swapOutput(MAX_BASE - 6n * IN_FACTOR + 1n),
      minted: [BOUGHT_COIN, { nonce: CHANGE_NONCE, color: IN_COLOUR, value: 5n }],
    },
    {
      name: "an executed swap whose change is under one coin unit mints a zero change coin",
      outputKind: OutputKind.executed,
      signedOutput: swapOutput(MAX_BASE - IN_FACTOR + 1n),
      presentedOutput: swapOutput(MAX_BASE - IN_FACTOR + 1n),
      minted: [BOUGHT_COIN, { nonce: CHANGE_NONCE, color: IN_COLOUR, value: 0n }],
    },
    {
      name: "an executed swap that spent the maximum mints a zero change coin",
      outputKind: OutputKind.executed,
      signedOutput: swapOutput(MAX_BASE),
      presentedOutput: swapOutput(MAX_BASE),
      minted: [BOUGHT_COIN, { nonce: CHANGE_NONCE, color: IN_COLOUR, value: 0n }],
    },
    {
      name: "an executed swap that spent nothing mints the maximum as change",
      outputKind: OutputKind.executed,
      signedOutput: swapOutput(0n),
      presentedOutput: swapOutput(0n),
      minted: [BOUGHT_COIN, { nonce: CHANGE_NONCE, color: IN_COLOUR, value: AMOUNT_IN_MAX }],
    },
    {
      name: "a failed swap re-mints amountInMaximum",
      outputKind: OutputKind.failed,
      signedOutput: OUTPUT_EMPTY,
      presentedOutput: OUTPUT_IGNORED_AMOUNT,
      minted: [REFUND_COIN],
    },
    {
      name: "an unviable swap re-mints amountInMaximum",
      outputKind: OutputKind.unviable,
      signedOutput: OUTPUT_EMPTY,
      presentedOutput: OUTPUT_IGNORED_AMOUNT,
      minted: [REFUND_COIN],
    },
  ];

  // The flush records TRON_START_HEIGHT as the request's lastSeen: an attestation at or below
  // it is queued unviable whatever kind the MPC signed, and re-mints amountInMaximum.
  const STALE_CASES: StaleCase[] = [
    {
      name: "an executed swap at lastSeen",
      height: TRON_START_HEIGHT,
      outputKind: OutputKind.executed,
      queuedKind: OutputKind.unviable,
      presentedOutput: OUTPUT_IGNORED_AMOUNT,
      minted: [REFUND_COIN],
    },
    {
      name: "an executed swap below lastSeen",
      height: TRON_START_HEIGHT - 1n,
      outputKind: OutputKind.executed,
      queuedKind: OutputKind.unviable,
      presentedOutput: OUTPUT_IGNORED_AMOUNT,
      minted: [REFUND_COIN],
    },
    {
      name: "a failed swap at lastSeen",
      height: TRON_START_HEIGHT,
      outputKind: OutputKind.failed,
      queuedKind: OutputKind.unviable,
      presentedOutput: OUTPUT_IGNORED_AMOUNT,
      minted: [REFUND_COIN],
    },
    {
      name: "an executed swap one block above lastSeen",
      height: TRON_START_HEIGHT + 1n,
      outputKind: OutputKind.executed,
      queuedKind: OutputKind.executed,
      presentedOutput: swapOutput(SPENT),
      minted: [BOUGHT_COIN, { nonce: CHANGE_NONCE, color: IN_COLOUR, value: SPENT_CHANGE }],
    },
  ];

  it.each(VERDICT_CASES)(
    "$name to the caller and clears the request",
    async ({ outputKind, signedOutput, presentedOutput, minted }) => {
      const { contract, ctx } = await deploySwapVault();
      const { context: sent, requestId } = await sentSwap(contract, ctx, SWAP, SWAP_COIN);
      const attested = await attest(
        contract,
        sent,
        respond(requestId, outputKind, signedOutput, TRON_ATTESTED_HEIGHT),
      );
      const settled = (
        await contract.circuits.completeSwap(
          attested,
          requestId,
          presentedOutput,
          MINT_NONCE,
          CHANGE_NONCE,
        )
      ).context;
      expect(coinsMinted(attested, settled)).toEqual(
        minted.map((coinInfo) => ({ coinInfo, recipient: CALLER_MINTED })),
      );
      const state = ledgerOf(settled);
      expect(state.bidirectionalSwapMap.isEmpty()).toBe(true);
      expect(state.swapSettleViews.isEmpty()).toBe(true);
      expect(state.outputRequestBuffer.isEmpty()).toBe(true);
      expect(state.outputAttestationBuffer.isEmpty()).toBe(true);
    },
  );

  it.each(STALE_CASES)(
    "queues $name with its settling kind and settles it",
    async ({ height, outputKind, queuedKind, presentedOutput, minted }) => {
      const { contract, ctx } = await deploySwapVault();
      const { context: sent, requestId } = await sentSwap(contract, ctx, SWAP, SWAP_COIN);
      const queued = (
        await contract.circuits.queueAttestation(
          sent,
          respond(requestId, outputKind, swapOutput(SPENT), height),
        )
      ).context;
      expect(ledgerOf(queued).inputAttestationBuffer.lookup(requestId).outputKind).toBe(queuedKind);
      const attested = await flush(contract, queued, {
        requestIds: [],
        attestationIds: [requestId],
      });
      const settled = (
        await contract.circuits.completeSwap(
          attested,
          requestId,
          presentedOutput,
          MINT_NONCE,
          CHANGE_NONCE,
        )
      ).context;
      expect(coinsMinted(attested, settled).map(({ coinInfo }) => coinInfo)).toEqual(minted);
    },
  );

  it("re-mints in tokenIn's colour of a 10^12 tokenIn on a failed swap", async () => {
    const { contract, ctx } = await deploySwapVault();
    const { context: sent, requestId } = await sentSwap(
      contract,
      ctx,
      { ...SWAP, tokenIn: TOKEN_OUT, tokenOut: TOKEN_IN },
      { ...SWAP_COIN, color: OUT_COLOUR, value: AMOUNT_IN_MAX + OUT_FEES.swap },
    );
    const attested = await attest(
      contract,
      sent,
      respond(requestId, OutputKind.failed, OUTPUT_EMPTY, TRON_ATTESTED_HEIGHT),
    );
    const settled = (
      await contract.circuits.completeSwap(
        attested,
        requestId,
        OUTPUT_IGNORED_AMOUNT,
        MINT_NONCE,
        CHANGE_NONCE,
      )
    ).context;
    expect(coinsMinted(attested, settled).map(({ coinInfo }) => coinInfo)).toEqual([
      { nonce: MINT_NONCE, color: OUT_COLOUR, value: AMOUNT_IN_MAX },
    ]);
  });

  it("floors the change of a 10^12 tokenIn and mints the bought 10^3 coin in coin units", async () => {
    const { contract, ctx } = await deploySwapVault();
    const maximum = AMOUNT_IN_MAX * OUT_FACTOR;
    const spent = maximum - 7n * OUT_FACTOR - 123_456_789n;
    const { context: sent, requestId } = await sentSwap(
      contract,
      ctx,
      { ...SWAP, tokenIn: TOKEN_OUT, tokenOut: TOKEN_IN },
      { ...SWAP_COIN, color: OUT_COLOUR, value: AMOUNT_IN_MAX + OUT_FEES.swap },
    );
    const attested = await attest(
      contract,
      sent,
      respond(requestId, OutputKind.executed, swapOutput(spent), TRON_ATTESTED_HEIGHT),
    );
    const settled = (
      await contract.circuits.completeSwap(
        attested,
        requestId,
        swapOutput(spent),
        MINT_NONCE,
        CHANGE_NONCE,
      )
    ).context;
    expect(coinsMinted(attested, settled).map(({ coinInfo }) => coinInfo)).toEqual([
      { nonce: MINT_NONCE, color: IN_COLOUR, value: AMOUNT_OUT },
      { nonce: CHANGE_NONCE, color: OUT_COLOUR, value: 7n },
    ]);
  });

  it.each([
    { name: "one base unit above the maximum", spent: MAX_BASE + 1n },
    { name: "the Uint<128> maximum", spent: 2n ** 128n - 1n },
  ])("rejects an attested amount spent of $name", async ({ spent }) => {
    const { contract, ctx } = await deploySwapVault();
    const { context: sent, requestId } = await sentSwap(contract, ctx, SWAP, SWAP_COIN);
    const attested = await attest(
      contract,
      sent,
      respond(requestId, OutputKind.executed, swapOutput(spent), TRON_ATTESTED_HEIGHT),
    );
    await expect(
      contract.circuits.completeSwap(
        attested,
        requestId,
        swapOutput(spent),
        MINT_NONCE,
        CHANGE_NONCE,
      ),
    ).rejects.toThrow(/Amount spent exceeds amountInMaximum/);
  });

  it.each([
    { name: "2^128", value: 2n ** 128n, throws: /exceeds maximum value \d+ of Uint<0\.\./ },
    { name: "the uint256 maximum", value: 2n ** 256n - 1n, throws: /Value exceeds Uint<128>/ },
  ])("rejects an attested amount spent of $name", async ({ value, throws }) => {
    const { contract, ctx } = await deploySwapVault();
    const { context: sent, requestId } = await sentSwap(contract, ctx, SWAP, SWAP_COIN);
    const attested = await attest(
      contract,
      sent,
      respond(requestId, OutputKind.executed, swapOutput(value), TRON_ATTESTED_HEIGHT),
    );
    await expect(
      contract.circuits.completeSwap(
        attested,
        requestId,
        swapOutput(value),
        MINT_NONCE,
        CHANGE_NONCE,
      ),
    ).rejects.toThrow(throws);
  });

  it.each([
    { name: "one too many change units", offset: 1n, throws: /Quotient too large/ },
    { name: "one too few change units", offset: -1n, throws: /Quotient too small/ },
  ])("rejects a witness quotient of $name", async ({ offset, throws }) => {
    const { contract, ctx } = await deploySwapVault();
    const { context: sent, requestId } = await sentSwap(contract, ctx, SWAP, SWAP_COIN);
    const attested = await attest(
      contract,
      sent,
      respond(requestId, OutputKind.executed, swapOutput(SPENT), TRON_ATTESTED_HEIGHT),
    );
    await expect(
      offsetQuotient(offset).circuits.completeSwap(
        attested,
        requestId,
        swapOutput(SPENT),
        MINT_NONCE,
        CHANGE_NONCE,
      ),
    ).rejects.toThrow(throws);
  });

  it.each([
    { name: "one base unit more", presented: SPENT + 1n },
    {
      name: "the same change without the remainder",
      presented: MAX_BASE - SPENT_CHANGE * IN_FACTOR,
    },
  ])("rejects a presented amount spent of $name than attested", async ({ presented }) => {
    const { contract, ctx } = await deploySwapVault();
    const { context: sent, requestId } = await sentSwap(contract, ctx, SWAP, SWAP_COIN);
    const attested = await attest(
      contract,
      sent,
      respond(requestId, OutputKind.executed, swapOutput(SPENT), TRON_ATTESTED_HEIGHT),
    );
    await expect(
      contract.circuits.completeSwap(
        attested,
        requestId,
        swapOutput(presented),
        MINT_NONCE,
        CHANGE_NONCE,
      ),
    ).rejects.toThrow(/Output does not match the attestation/);
  });

  it("rejects a changeNonce equal to mintNonce on an executed swap", async () => {
    const { contract, ctx } = await deploySwapVault();
    const { context: sent, requestId } = await sentSwap(contract, ctx, SWAP, SWAP_COIN);
    const attested = await attest(
      contract,
      sent,
      respond(requestId, OutputKind.executed, swapOutput(SPENT), TRON_ATTESTED_HEIGHT),
    );
    await expect(
      contract.circuits.completeSwap(
        attested,
        requestId,
        swapOutput(SPENT),
        MINT_NONCE,
        MINT_NONCE,
      ),
    ).rejects.toThrow(/changeNonce must differ from mintNonce/);
  });

  it("re-mints a failed swap whatever changeNonce the caller passes", async () => {
    const { contract, ctx } = await deploySwapVault();
    const { context: sent, requestId } = await sentSwap(contract, ctx, SWAP, SWAP_COIN);
    const attested = await attest(
      contract,
      sent,
      respond(requestId, OutputKind.failed, OUTPUT_EMPTY, TRON_ATTESTED_HEIGHT),
    );
    const settled = (
      await contract.circuits.completeSwap(
        attested,
        requestId,
        OUTPUT_IGNORED_AMOUNT,
        MINT_NONCE,
        MINT_NONCE,
      )
    ).context;
    expect(coinsMinted(attested, settled).map(({ coinInfo }) => coinInfo)).toEqual([REFUND_COIN]);
  });

  it.each([
    {
      name: "executed",
      outputKind: OutputKind.executed,
      signedOutput: swapOutput(SPENT),
      presentedOutput: swapOutput(SPENT),
    },
    {
      name: "failed",
      outputKind: OutputKind.failed,
      signedOutput: OUTPUT_EMPTY,
      presentedOutput: OUTPUT_IGNORED_AMOUNT,
    },
    {
      name: "unviable",
      outputKind: OutputKind.unviable,
      signedOutput: OUTPUT_EMPTY,
      presentedOutput: OUTPUT_IGNORED_AMOUNT,
    },
  ])(
    "rejects a caller other than the swapper on the $name verdict",
    async ({ outputKind, signedOutput, presentedOutput }) => {
      const { contract, ctx } = await deploySwapVault();
      const { context: sent, requestId } = await sentSwap(contract, ctx, SWAP, SWAP_COIN);
      const attested = await attest(
        contract,
        sent,
        respond(requestId, outputKind, signedOutput, TRON_ATTESTED_HEIGHT),
      );
      await expect(
        contract.circuits.completeSwap(
          asCaller(attested, OTHER_SECRET_KEY),
          requestId,
          presentedOutput,
          MINT_NONCE,
          CHANGE_NONCE,
        ),
      ).rejects.toThrow(/Not the requester/);
    },
  );

  it("settles once: a second complete for the same request is refused as the wrong action", async () => {
    const { contract, ctx } = await deploySwapVault();
    const { context: sent, requestId } = await sentSwap(contract, ctx, SWAP, SWAP_COIN);
    const attested = await attest(
      contract,
      sent,
      respond(requestId, OutputKind.failed, OUTPUT_EMPTY, TRON_ATTESTED_HEIGHT),
    );
    const settled = (
      await contract.circuits.completeSwap(
        attested,
        requestId,
        OUTPUT_IGNORED_AMOUNT,
        MINT_NONCE,
        CHANGE_NONCE,
      )
    ).context;
    await expect(
      contract.circuits.completeSwap(
        settled,
        requestId,
        OUTPUT_IGNORED_AMOUNT,
        MINT_NONCE,
        CHANGE_NONCE,
      ),
    ).rejects.toThrow(/Wrong action/);
  });

  it("rejects while the attestation waits in the queue", async () => {
    const { contract, ctx } = await deploySwapVault();
    const { context: sent, requestId } = await sentSwap(contract, ctx, SWAP, SWAP_COIN);
    const queued = (
      await contract.circuits.queueAttestation(
        sent,
        respond(requestId, OutputKind.failed, OUTPUT_EMPTY, TRON_ATTESTED_HEIGHT),
      )
    ).context;
    await expect(
      contract.circuits.completeSwap(
        queued,
        requestId,
        OUTPUT_IGNORED_AMOUNT,
        MINT_NONCE,
        CHANGE_NONCE,
      ),
    ).rejects.toThrow(/Attestation not flushed/);
  });

  it("refuses a request id the vault never started", async () => {
    const { contract, ctx } = await deploySwapVault();
    await expect(
      contract.circuits.completeSwap(
        ctx,
        UNKNOWN_REQUEST_ID,
        OUTPUT_IGNORED_AMOUNT,
        MINT_NONCE,
        CHANGE_NONCE,
      ),
    ).rejects.toThrow(/Wrong action/);
  });

  it("rejects before initialise", async () => {
    const { contract, ctx } = await deployVault(SECRET_KEY);
    await expect(
      contract.circuits.completeSwap(
        ctx,
        UNKNOWN_REQUEST_ID,
        OUTPUT_IGNORED_AMOUNT,
        MINT_NONCE,
        CHANGE_NONCE,
      ),
    ).rejects.toThrow(/Not initialised/);
  });
});

// A TOKEN_IN coin counts 10^3 base units and a TOKEN_OUT coin 10^12. PLAIN_OUT is unshifted.
const TOKEN_IN = bytes(20, 0x3a);
const TOKEN_OUT = bytes(20, 0x4b);
const PLAIN_OUT = bytes(20, 0x4c);
const UNLISTED_TOKEN = bytes(20, 0x99);
const IN_FACTOR = 10n ** 3n;
const OUT_FACTOR = 10n ** 12n;
const IN_COLOUR = colourOf(pureCircuits.coinColour(TOKEN_IN, IN_FACTOR));
const OUT_COLOUR = colourOf(pureCircuits.coinColour(TOKEN_OUT, OUT_FACTOR));
// Each token's fees distinct, so a start reading another token's or action's fee shows.
const IN_FEES: TokenFees = { withdraw: 13n, swap: 17n, supply: 19n, redeem: 23n };
const OUT_FEES: TokenFees = { withdraw: 3n, swap: 5n, supply: 7n, redeem: 11n };
// The swap fee limit initialise sets: 300 TRX in sun.
const DEFAULT_SWAP_FEE_LIMIT = 300_000_000n;

const POOL_FEE = 3_000n;
const AMOUNT_OUT = 2_500_000n;
const AMOUNT_IN_MAX = 1_000_000n;
const SWAP: SwapRequest = {
  tokenIn: TOKEN_IN,
  tokenOut: TOKEN_OUT,
  poolFee: POOL_FEE,
  amountOut: AMOUNT_OUT,
  amountInMaximum: AMOUNT_IN_MAX,
};
const SWAP_COIN: EncodedShieldedCoinInfo = {
  nonce: bytes(32, 0x0c),
  color: IN_COLOUR,
  value: AMOUNT_IN_MAX + IN_FEES.swap,
};
// Another caller's coin for the same swap.
const COPY_COIN: EncodedShieldedCoinInfo = { ...SWAP_COIN, nonce: bytes(32, 0x0d) };
// amountInMaximum in TOKEN_IN base units, the most the router may spend.
const MAX_BASE = AMOUNT_IN_MAX * IN_FACTOR;
// An amount spent that leaves 12_345_679 base units unspent: 12_345 coin units of change and a
// remainder of 679 base units that stays in the vault's Tron account.
const SPENT = 987_654_321n;
const SPENT_CHANGE = 12_345n;
// The coin an executed SWAP mints under MINT_NONCE, and the one a refunded SWAP re-mints.
const BOUGHT_COIN: EncodedShieldedCoinInfo = {
  nonce: MINT_NONCE,
  color: OUT_COLOUR,
  value: AMOUNT_OUT,
};
const REFUND_COIN: EncodedShieldedCoinInfo = {
  nonce: MINT_NONCE,
  color: IN_COLOUR,
  value: AMOUNT_IN_MAX,
};

/** The respond bytes the MPC attests for a swap that spent `amountIn` tokenIn base units. */
function swapOutput(amountIn: bigint): Uint8Array {
  return serializeRespondOutput(pureCircuits.swapOutputSchema(), { amountIn });
}

/** The vault initialised, with every token the swap tests use listed and no router set. */
async function deployListedVault(): Promise<{
  contract: Contract<VaultPrivateState>;
  ctx: VaultContext;
}> {
  const { contract, ctx } = await deployInitialisedVault();
  let next = (await contract.circuits.addAllowedToken(ctx, TOKEN_IN, IN_FEES, IN_FACTOR)).context;
  next = (await contract.circuits.addAllowedToken(next, TOKEN_OUT, OUT_FEES, OUT_FACTOR)).context;
  next = (await contract.circuits.addAllowedToken(next, TRC20, TOKEN_FEES, UNSHIFTED)).context;
  next = (await contract.circuits.addAllowedToken(next, PLAIN_OUT, TOKEN_FEES, UNSHIFTED)).context;
  return { contract, ctx: next };
}

/** {@link deployListedVault} with {@link SWAP_ROUTER} set. */
async function deploySwapVault(): Promise<{
  contract: Contract<VaultPrivateState>;
  ctx: VaultContext;
}> {
  const { contract, ctx } = await deployListedVault();
  const routed = (await contract.circuits.setSwapRouter(ctx, SWAP_ROUTER)).context;
  return { contract, ctx: routed };
}

/** Start, flush and send one swap in {@link BASE_WINDOW}, returning the context and its id. */
async function sentSwap(
  contract: Contract<VaultPrivateState>,
  ctx: VaultContext,
  swap: SwapRequest,
  coin: EncodedShieldedCoinInfo,
): Promise<{ context: VaultContext; requestId: Uint8Array }> {
  const { context: started, result: requestId } = await contract.circuits.startSwap(
    ctx,
    swap,
    BASE_WINDOW,
    coin,
  );
  const flushed = await flush(contract, started, { requestIds: [requestId], attestationIds: [] });
  const sent = (await contract.circuits.sendSwap(flushed, requestId)).context;
  return { context: sent, requestId };
}
