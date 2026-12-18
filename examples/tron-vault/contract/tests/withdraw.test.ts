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
  TxParamType,
} from "@sig-net/midnight";
import { describe, expect, it } from "vitest";

import {
  type Contract,
  pureCircuits,
  type TxWindow,
  VAULT_PATH_BYTES,
  VAULT_WITHDRAW_REQUESTS_PATH,
  type VaultPrivateState,
  type WithdrawRequest,
} from "../src/index.ts";
import {
  AMOUNT,
  asCaller,
  attest,
  BASE_WINDOW,
  burnAndFee,
  bytes,
  CALLER_MINTED,
  CALLER_RECIPIENT,
  coinsMinted,
  colourOf,
  deployInitialisedVault,
  deployVault,
  DEST_TRON,
  DISTINCT_FEE_LIMITS,
  FEE_RECIPIENT_COIN_KEY,
  INT64_MAX,
  ledgerOf,
  MINT_NONCE,
  MPC_KEY_VERSION,
  only,
  OTHER_SECRET_KEY,
  OUTPUT_EMPTY,
  OUTPUT_FALSE,
  OUTPUT_IGNORED_BOOL,
  OUTPUT_TRUE,
  respond,
  SECRET_KEY,
  SIGNET_ADDRESS,
  TOKEN_FEES,
  TRC20,
  TRC20_COLOUR,
  TRON_ATTESTED_HEIGHT,
  TRON_START_HEIGHT,
  TRON_TX,
  UINT64_MAX,
  UNKNOWN_REQUEST_ID,
  UNSHIFTED,
  USDT,
  VAULT_ADDRESS,
  VAULT_TRON,
  type VaultContext,
  WITHDRAW,
  WITHDRAW_COIN,
} from "./vault-simulator.ts";

describe("withdraw round trip", () => {
  it("starts, attests and completes a withdraw, keeping the burn", async () => {
    const { contract, ctx } = await deployListedVault();

    const { context: started, result: requestId } = await contract.circuits.startWithdraw(
      ctx,
      WITHDRAW,
      BASE_WINDOW,
      WITHDRAW_COIN,
    );
    const signEvent = ledgerOf(started).bidirectionalWithdrawMap.lookup(requestId);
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
      feeLimit: DEFAULT_WITHDRAW_FEE_LIMIT,
      contractAddress: Uint8Array.of(0x41, ...TRC20),
      callValue: 0n,
      calldata: {
        is_some: true,
        value: {
          selector: pureCircuits.transferSelector(),
          noWords: 2n,
          words: [evmAddressAbiWord(DEST_TRON), numericAbiWord(AMOUNT)],
        },
      },
    });
    expect(ledgerOf(started).withdrawSettleViews.lookup(requestId)).toEqual({
      tokenAddress: TRC20,
      amount: AMOUNT,
    });
    expect(ledgerOf(started).requests.lookup(requestId)).toEqual(
      pureCircuits.ownershipCommitment(requestId, SECRET_KEY),
    );
    expect(ledgerOf(started).lastSeen.lookup(requestId)).toBe(TRON_START_HEIGHT);
    const rawLedger = readSignetRequestsLedgerFromState(
      started.callContext.currentQueryContext.state,
      VAULT_WITHDRAW_REQUESTS_PATH,
    );
    expect(rawLedger.requestsIndex.get(requestIdHex(requestId))).toEqual(signEvent);
    const notification = only(
      decodeSignetLogEvents(started.events, SIGNET_ADDRESS),
      "notification",
    );
    const post = decodeSignBidirectionalEventNotificationPayload(notification.payload);
    expect(requestIdHex(post.requestId)).toBe(requestIdHex(requestId));
    expect(decodeSignBidirectionalNotification(post.event)).toEqual({
      version: 1,
      callerAddress: bytesToHex(hexToBytes(VAULT_ADDRESS)),
      requestsPath: [...VAULT_WITHDRAW_REQUESTS_PATH],
    });

    const attested = await attest(
      contract,
      started,
      respond(requestId, OutputKind.executed, OUTPUT_TRUE, TRON_ATTESTED_HEIGHT),
    );
    const completed = (
      await contract.circuits.completeWithdraw(attested, requestId, OUTPUT_TRUE, MINT_NONCE)
    ).context;
    expect(coinsMinted(attested, completed)).toEqual([]);
    const settled = ledgerOf(completed);
    expect(settled.bidirectionalWithdrawMap.isEmpty()).toBe(true);
    expect(settled.withdrawSettleViews.isEmpty()).toBe(true);
    expect(settled.requests.isEmpty()).toBe(true);
    expect(settled.attestations.isEmpty()).toBe(true);
    expect(settled.lastSeen.isEmpty()).toBe(true);
  });

  it("settles three distinct withdrawals open together, each completing", async () => {
    const { contract, ctx } = await deployListedVault();
    const withdrawals: { withdraw: WithdrawRequest; coin: EncodedShieldedCoinInfo }[] = [
      { withdraw: WITHDRAW, coin: WITHDRAW_COIN },
      { withdraw: { ...WITHDRAW, destAddress: bytes(20, 0x78) }, coin: COPY_COIN },
      {
        withdraw: { ...WITHDRAW, amount: AMOUNT + 1n },
        coin: {
          ...WITHDRAW_COIN,
          nonce: bytes(32, 0x0e),
          value: AMOUNT + 1n + TOKEN_FEES.withdraw,
        },
      },
    ];
    let next = ctx;
    const requestIds: Uint8Array[] = [];
    for (const { withdraw, coin } of withdrawals) {
      const started = await contract.circuits.startWithdraw(next, withdraw, BASE_WINDOW, coin);
      next = started.context;
      requestIds.push(started.result);
    }
    expect(new Set(requestIds.map(requestIdHex)).size).toBe(3);

    expect(ledgerOf(next).requests.size()).toBe(3n);
    expect(ledgerOf(next).lastSeen.size()).toBe(3n);
    for (const requestId of requestIds) {
      const attested = await attest(
        contract,
        next,
        respond(requestId, OutputKind.executed, OUTPUT_TRUE, TRON_ATTESTED_HEIGHT),
      );
      next = (
        await contract.circuits.completeWithdraw(attested, requestId, OUTPUT_TRUE, MINT_NONCE)
      ).context;
      expect(coinsMinted(attested, next)).toEqual([]);
    }
    const settled = ledgerOf(next);
    expect(settled.bidirectionalWithdrawMap.isEmpty()).toBe(true);
    expect(settled.withdrawSettleViews.isEmpty()).toBe(true);
    expect(settled.requests.isEmpty()).toBe(true);
    expect(settled.attestations.isEmpty()).toBe(true);
  });
});

interface StartRejectionCase {
  name: string;
  withdraw: WithdrawRequest;
  window: TxWindow;
  coin: EncodedShieldedCoinInfo;
  throws: RegExp;
}

interface DistinctRequestCase {
  name: string;
  withdraw: WithdrawRequest;
  window: TxWindow;
  coin: EncodedShieldedCoinInfo;
}

describe("startWithdraw", () => {
  const START_REJECTION_CASES: StartRejectionCase[] = [
    {
      name: "a zero destination",
      withdraw: { ...WITHDRAW, destAddress: new Uint8Array(20) },
      window: BASE_WINDOW,
      coin: WITHDRAW_COIN,
      throws: /Destination address cannot be zero/,
    },
    {
      name: "a zero amount",
      withdraw: { ...WITHDRAW, amount: 0n },
      window: BASE_WINDOW,
      coin: { ...WITHDRAW_COIN, value: TOKEN_FEES.withdraw },
      throws: /Amount must be positive/,
    },
    {
      name: "an amount above the Uint<64> maximum",
      withdraw: { ...WITHDRAW, amount: UINT64_MAX + 1n },
      window: BASE_WINDOW,
      coin: { ...WITHDRAW_COIN, value: UINT64_MAX + 1n + TOKEN_FEES.withdraw },
      throws: /Amount exceeds Uint<64> max/,
    },
    {
      name: "a token the vault does not allow",
      withdraw: { ...WITHDRAW, tokenAddress: UNLISTED_TRC20 },
      window: BASE_WINDOW,
      coin: WITHDRAW_COIN,
      throws: /Token not allowed/,
    },
    {
      name: "a timestamp past int64",
      withdraw: WITHDRAW,
      window: { ...BASE_WINDOW, timestamp: INT64_MAX + 1n, expiration: INT64_MAX + 2n },
      coin: WITHDRAW_COIN,
      throws: /Tron timestamp exceeds int64/,
    },
    {
      name: "an expiration past int64",
      withdraw: WITHDRAW,
      window: { ...BASE_WINDOW, expiration: INT64_MAX + 1n },
      coin: WITHDRAW_COIN,
      throws: /Tron expiration exceeds int64/,
    },
    {
      name: "an expiration equal to the timestamp",
      withdraw: WITHDRAW,
      window: { ...BASE_WINDOW, expiration: BASE_WINDOW.timestamp },
      coin: WITHDRAW_COIN,
      throws: /Tron expiration must follow its timestamp/,
    },
    {
      name: "a coin of another token's colour",
      withdraw: WITHDRAW,
      window: BASE_WINDOW,
      coin: { ...WITHDRAW_COIN, color: colourOf(pureCircuits.coinColour(USDT, UNSHIFTED)) },
      throws: /Coin is not the vault token for this token/,
    },
    {
      name: "a coin of the token's colour at another factor",
      withdraw: WITHDRAW,
      window: BASE_WINDOW,
      coin: { ...WITHDRAW_COIN, color: colourOf(pureCircuits.coinColour(TRC20, SHIFT_6)) },
      throws: /Coin is not the vault token for this token/,
    },
    {
      name: "a coin without the fee",
      withdraw: WITHDRAW,
      window: BASE_WINDOW,
      coin: { ...WITHDRAW_COIN, value: AMOUNT },
      throws: /Coin value must equal the withdraw amount plus fee/,
    },
    {
      name: "a coin above the amount plus fee",
      withdraw: WITHDRAW,
      window: BASE_WINDOW,
      coin: { ...WITHDRAW_COIN, value: AMOUNT + TOKEN_FEES.withdraw + 1n },
      throws: /Coin value must equal the withdraw amount plus fee/,
    },
  ];

  // Each differs from WITHDRAW, BASE_WINDOW and WITHDRAW_COIN in one field, and so in its event.
  const DISTINCT_REQUEST_CASES: DistinctRequestCase[] = [
    {
      name: "amount",
      withdraw: { ...WITHDRAW, amount: AMOUNT + 1n },
      window: BASE_WINDOW,
      coin: { ...COPY_COIN, value: AMOUNT + 1n + TOKEN_FEES.withdraw },
    },
    {
      name: "destination",
      withdraw: { ...WITHDRAW, destAddress: bytes(20, 0x78) },
      window: BASE_WINDOW,
      coin: COPY_COIN,
    },
    {
      name: "token",
      withdraw: { ...WITHDRAW, tokenAddress: USDT },
      window: BASE_WINDOW,
      coin: { ...COPY_COIN, color: USDT_COLOUR },
    },
    {
      name: "timestamp",
      withdraw: WITHDRAW,
      window: { ...BASE_WINDOW, timestamp: BASE_WINDOW.timestamp - 1n },
      coin: COPY_COIN,
    },
    {
      name: "expiration",
      withdraw: WITHDRAW,
      window: { ...BASE_WINDOW, expiration: BASE_WINDOW.expiration + 1n },
      coin: COPY_COIN,
    },
    {
      name: "reference block bytes",
      withdraw: WITHDRAW,
      window: { ...BASE_WINDOW, refBlockBytes: Uint8Array.of(0x12, 0x35) },
      coin: COPY_COIN,
    },
    {
      name: "reference block hash",
      withdraw: WITHDRAW,
      window: { ...BASE_WINDOW, refBlockHash: bytes(8, 0x57) },
      coin: COPY_COIN,
    },
  ];

  it("burns the coin whole and mints the fee to the fee recipient in the token's colour", async () => {
    const { contract, ctx } = await deployListedVault();
    const started = (
      await contract.circuits.startWithdraw(ctx, WITHDRAW, BASE_WINDOW, WITHDRAW_COIN)
    ).context;
    const { burn, fee } = burnAndFee(started);
    expect(burn.color).toEqual(TRC20_COLOUR);
    expect(burn.value).toBe(AMOUNT + TOKEN_FEES.withdraw);
    expect(fee).toEqual({
      nonce: pureCircuits.feeMintNonce(WITHDRAW_COIN.nonce),
      color: TRC20_COLOUR,
      value: TOKEN_FEES.withdraw,
    });
  });

  it("mints no fee coin when the token's withdraw fee is zero", async () => {
    const { contract, ctx } = await deployListedVault();
    const free = (await contract.circuits.setTokenFees(ctx, TRC20, { ...TOKEN_FEES, withdraw: 0n }))
      .context;
    const coin = { ...WITHDRAW_COIN, value: AMOUNT };
    const started = (await contract.circuits.startWithdraw(free, WITHDRAW, BASE_WINDOW, coin))
      .context;
    const toFeeRecipient = coinsMinted(free, started).filter(
      ({ recipient }) =>
        bytesToHex(recipient.left.bytes) === bytesToHex(FEE_RECIPIENT_COIN_KEY.bytes),
    );
    expect(toFeeRecipient).toEqual([]);
  });

  it("accepts the Uint<64> maximum when the token's withdraw fee is zero", async () => {
    const { contract, ctx } = await deployListedVault();
    const free = (await contract.circuits.setTokenFees(ctx, TRC20, { ...TOKEN_FEES, withdraw: 0n }))
      .context;
    const { context: started, result: requestId } = await contract.circuits.startWithdraw(
      free,
      { ...WITHDRAW, amount: UINT64_MAX },
      BASE_WINDOW,
      { ...WITHDRAW_COIN, value: UINT64_MAX },
    );
    expect(
      ledgerOf(started).bidirectionalWithdrawMap.lookup(requestId).txParams.calldata.value.words,
    ).toEqual([evmAddressAbiWord(DEST_TRON), numericAbiWord(UINT64_MAX)]);
    expect(ledgerOf(started).withdrawSettleViews.lookup(requestId).amount).toBe(UINT64_MAX);
  });

  it("takes the withdraw fee setTokenFees last set", async () => {
    const { contract, ctx } = await deployListedVault();
    const repriced = (
      await contract.circuits.setTokenFees(ctx, TRC20, { ...TOKEN_FEES, withdraw: 5n })
    ).context;
    await expect(
      contract.circuits.startWithdraw(repriced, WITHDRAW, BASE_WINDOW, WITHDRAW_COIN),
    ).rejects.toThrow(/Coin value must equal the withdraw amount plus fee/);
    const started = (
      await contract.circuits.startWithdraw(repriced, WITHDRAW, BASE_WINDOW, {
        ...WITHDRAW_COIN,
        value: AMOUNT + 5n,
      })
    ).context;
    expect(burnAndFee(started).fee.value).toBe(5n);
  });

  it("signs under the withdraw fee limit setFeeLimits last set", async () => {
    const { contract, ctx } = await deployListedVault();
    const limited = (await contract.circuits.setFeeLimits(ctx, DISTINCT_FEE_LIMITS)).context;
    const { context: started, result: requestId } = await contract.circuits.startWithdraw(
      limited,
      WITHDRAW,
      BASE_WINDOW,
      WITHDRAW_COIN,
    );
    expect(ledgerOf(started).bidirectionalWithdrawMap.lookup(requestId).txParams.feeLimit).toBe(
      DISTINCT_FEE_LIMITS.withdraw,
    );
  });

  it.each(START_REJECTION_CASES)("rejects $name", async ({ withdraw, window, coin, throws }) => {
    const { contract, ctx } = await deployListedVault();
    await expect(contract.circuits.startWithdraw(ctx, withdraw, window, coin)).rejects.toThrow(
      throws,
    );
  });

  it("rejects before initialise", async () => {
    const { contract, ctx } = await deployVault(SECRET_KEY);
    await expect(
      contract.circuits.startWithdraw(ctx, WITHDRAW, BASE_WINDOW, WITHDRAW_COIN),
    ).rejects.toThrow(/Not initialised/);
  });

  // The copy names the same Tron transaction from another caller with a coin the start would
  // refuse on both colour and value, so the message shows the twin check runs first.
  it("refuses an identical request from start until complete, before it looks at the coin", async () => {
    const { contract, ctx } = await deployListedVault();
    const badCoin = { ...COPY_COIN, color: USDT_COLOUR, value: 1n };
    const { context: started, result: requestId } = await contract.circuits.startWithdraw(
      ctx,
      WITHDRAW,
      BASE_WINDOW,
      WITHDRAW_COIN,
    );
    await expect(
      contract.circuits.startWithdraw(
        asCaller(started, OTHER_SECRET_KEY),
        WITHDRAW,
        BASE_WINDOW,
        badCoin,
      ),
    ).rejects.toThrow(/Identical request in flight/);
    const attested = await attest(
      contract,
      started,
      respond(requestId, OutputKind.executed, OUTPUT_TRUE, TRON_ATTESTED_HEIGHT),
    );
    await expect(
      contract.circuits.startWithdraw(
        asCaller(attested, OTHER_SECRET_KEY),
        WITHDRAW,
        BASE_WINDOW,
        badCoin,
      ),
    ).rejects.toThrow(/Identical request in flight/);
  });

  it("refuses an identical request after the deployer changed the withdraw fee", async () => {
    const { contract, ctx } = await deployListedVault();
    const started = (
      await contract.circuits.startWithdraw(ctx, WITHDRAW, BASE_WINDOW, WITHDRAW_COIN)
    ).context;
    const repriced = (
      await contract.circuits.setTokenFees(started, TRC20, {
        ...TOKEN_FEES,
        withdraw: TOKEN_FEES.withdraw + 1n,
      })
    ).context;
    await expect(
      contract.circuits.startWithdraw(asCaller(repriced, OTHER_SECRET_KEY), WITHDRAW, BASE_WINDOW, {
        ...COPY_COIN,
        value: AMOUNT + TOKEN_FEES.withdraw + 1n,
      }),
    ).rejects.toThrow(/Identical request in flight/);
  });

  it.each(DISTINCT_REQUEST_CASES)(
    "accepts a start that differs from one in flight only in its $name",
    async ({ withdraw, window, coin }) => {
      const { contract, ctx } = await deployListedVault();
      const first = (
        await contract.circuits.startWithdraw(ctx, WITHDRAW, BASE_WINDOW, WITHDRAW_COIN)
      ).context;
      const second = (
        await contract.circuits.startWithdraw(
          asCaller(first, OTHER_SECRET_KEY),
          withdraw,
          window,
          coin,
        )
      ).context;
      expect(ledgerOf(second).bidirectionalWithdrawMap.size()).toBe(2n);
      expect(ledgerOf(second).requests.size()).toBe(2n);
    },
  );

  it("accepts a start that differs from one in flight only in the fee limit the deployer set between", async () => {
    const { contract, ctx } = await deployListedVault();
    const first = (await contract.circuits.startWithdraw(ctx, WITHDRAW, BASE_WINDOW, WITHDRAW_COIN))
      .context;
    const limited = (await contract.circuits.setFeeLimits(first, DISTINCT_FEE_LIMITS)).context;
    const second = (
      await contract.circuits.startWithdraw(
        asCaller(limited, OTHER_SECRET_KEY),
        WITHDRAW,
        BASE_WINDOW,
        COPY_COIN,
      )
    ).context;
    expect(ledgerOf(second).bidirectionalWithdrawMap.size()).toBe(2n);
  });

  // Tron took the transaction once, so the copy's only answer is the original's, at the
  // height the copy was numbered with: stale, recorded unviable, refunded.
  it("accepts an identical request once the first completed, and refunds it on the stale answer", async () => {
    const { contract, ctx } = await deployListedVault();
    const original = await contract.circuits.startWithdraw(
      ctx,
      WITHDRAW,
      BASE_WINDOW,
      WITHDRAW_COIN,
    );
    const attestation = respond(
      original.result,
      OutputKind.executed,
      OUTPUT_TRUE,
      TRON_ATTESTED_HEIGHT,
    );
    const originalAttested = await attest(contract, original.context, attestation);
    const originalSettled = (
      await contract.circuits.completeWithdraw(
        originalAttested,
        original.result,
        OUTPUT_TRUE,
        MINT_NONCE,
      )
    ).context;
    expect(coinsMinted(originalAttested, originalSettled)).toEqual([]);

    const copy = await contract.circuits.startWithdraw(
      asCaller(originalSettled, OTHER_SECRET_KEY),
      WITHDRAW,
      BASE_WINDOW,
      COPY_COIN,
    );
    expect(copy.result).toEqual(original.result);
    expect(ledgerOf(copy.context).lastSeen.lookup(copy.result)).toBe(TRON_ATTESTED_HEIGHT);
    const copyAttested = await attest(contract, copy.context, attestation);
    expect(ledgerOf(copyAttested).attestations.lookup(copy.result).outputKind).toBe(
      OutputKind.unviable,
    );
    const copySettled = (
      await contract.circuits.completeWithdraw(
        copyAttested,
        copy.result,
        OUTPUT_IGNORED_BOOL,
        MINT_NONCE,
      )
    ).context;
    expect(coinsMinted(copyAttested, copySettled)).toEqual([
      {
        coinInfo: { nonce: MINT_NONCE, color: TRC20_COLOUR, value: AMOUNT },
        recipient: CALLER_MINTED,
      },
    ]);
    expect(ledgerOf(copySettled).bidirectionalWithdrawMap.isEmpty()).toBe(true);
    expect(ledgerOf(copySettled).withdrawSettleViews.isEmpty()).toBe(true);
  });
});

interface VerdictCase {
  name: string;
  withdraw: WithdrawRequest;
  coin: EncodedShieldedCoinInfo;
  outputKind: OutputKind;
  signedOutput: Uint8Array;
  presentedOutput: Uint8Array;
  refunds: boolean;
}

interface StaleCase {
  name: string;
  height: bigint;
  outputKind: OutputKind;
  signedOutput: Uint8Array;
  presentedOutput: Uint8Array;
  recordedKind: OutputKind;
  refunds: boolean;
}

describe("completeWithdraw", () => {
  // An executed USDT transfer succeeds whatever it returned, any other token's only when it
  // returned true. A refund re-mints the amount, never the fee, to the caller.
  const VERDICT_CASES: VerdictCase[] = [
    {
      name: "an executed transfer returning true keeps the burn",
      withdraw: WITHDRAW,
      coin: WITHDRAW_COIN,
      outputKind: OutputKind.executed,
      signedOutput: OUTPUT_TRUE,
      presentedOutput: OUTPUT_TRUE,
      refunds: false,
    },
    {
      name: "an executed transfer returning false refunds",
      withdraw: WITHDRAW,
      coin: WITHDRAW_COIN,
      outputKind: OutputKind.executed,
      signedOutput: OUTPUT_FALSE,
      presentedOutput: OUTPUT_FALSE,
      refunds: true,
    },
    {
      name: "a failed transfer refunds",
      withdraw: WITHDRAW,
      coin: WITHDRAW_COIN,
      outputKind: OutputKind.failed,
      signedOutput: OUTPUT_EMPTY,
      presentedOutput: OUTPUT_IGNORED_BOOL,
      refunds: true,
    },
    {
      name: "an unviable transfer refunds",
      withdraw: WITHDRAW,
      coin: WITHDRAW_COIN,
      outputKind: OutputKind.unviable,
      signedOutput: OUTPUT_EMPTY,
      presentedOutput: OUTPUT_IGNORED_BOOL,
      refunds: true,
    },
    {
      name: "a USDT transfer returning false, its success, keeps the burn",
      withdraw: USDT_WITHDRAW,
      coin: USDT_COIN,
      outputKind: OutputKind.executed,
      signedOutput: OUTPUT_FALSE,
      presentedOutput: OUTPUT_FALSE,
      refunds: false,
    },
    {
      name: "a USDT transfer returning true keeps the burn",
      withdraw: USDT_WITHDRAW,
      coin: USDT_COIN,
      outputKind: OutputKind.executed,
      signedOutput: OUTPUT_TRUE,
      presentedOutput: OUTPUT_TRUE,
      refunds: false,
    },
    {
      name: "a failed USDT transfer refunds",
      withdraw: USDT_WITHDRAW,
      coin: USDT_COIN,
      outputKind: OutputKind.failed,
      signedOutput: OUTPUT_EMPTY,
      presentedOutput: OUTPUT_IGNORED_BOOL,
      refunds: true,
    },
    {
      name: "an unviable USDT transfer refunds",
      withdraw: USDT_WITHDRAW,
      coin: USDT_COIN,
      outputKind: OutputKind.unviable,
      signedOutput: OUTPUT_EMPTY,
      presentedOutput: OUTPUT_IGNORED_BOOL,
      refunds: true,
    },
  ];

  // A start numbers the request with TRON_START_HEIGHT: an attestation at or below it is recorded
  // unviable whatever kind the MPC signed, and refunds.
  const STALE_CASES: StaleCase[] = [
    {
      name: "an executed true at its number",
      height: TRON_START_HEIGHT,
      outputKind: OutputKind.executed,
      signedOutput: OUTPUT_TRUE,
      presentedOutput: OUTPUT_IGNORED_BOOL,
      recordedKind: OutputKind.unviable,
      refunds: true,
    },
    {
      name: "an executed true below its number",
      height: TRON_START_HEIGHT - 1n,
      outputKind: OutputKind.executed,
      signedOutput: OUTPUT_TRUE,
      presentedOutput: OUTPUT_IGNORED_BOOL,
      recordedKind: OutputKind.unviable,
      refunds: true,
    },
    {
      name: "a failed at its number",
      height: TRON_START_HEIGHT,
      outputKind: OutputKind.failed,
      signedOutput: OUTPUT_EMPTY,
      presentedOutput: OUTPUT_IGNORED_BOOL,
      recordedKind: OutputKind.unviable,
      refunds: true,
    },
    {
      name: "an executed true one block above its number",
      height: TRON_START_HEIGHT + 1n,
      outputKind: OutputKind.executed,
      signedOutput: OUTPUT_TRUE,
      presentedOutput: OUTPUT_TRUE,
      recordedKind: OutputKind.executed,
      refunds: false,
    },
  ];

  it.each(VERDICT_CASES)(
    "$name and clears the request",
    async ({ withdraw, coin, outputKind, signedOutput, presentedOutput, refunds }) => {
      const { contract, ctx } = await deployListedVault();
      const { context: started, result: requestId } = await contract.circuits.startWithdraw(
        ctx,
        withdraw,
        BASE_WINDOW,
        coin,
      );
      const attested = await attest(
        contract,
        started,
        respond(requestId, outputKind, signedOutput, TRON_ATTESTED_HEIGHT),
      );
      const settled = (
        await contract.circuits.completeWithdraw(attested, requestId, presentedOutput, MINT_NONCE)
      ).context;
      expect(coinsMinted(attested, settled)).toEqual(
        refunds
          ? [
              {
                coinInfo: { nonce: MINT_NONCE, color: coin.color, value: AMOUNT },
                recipient: CALLER_MINTED,
              },
            ]
          : [],
      );
      const state = ledgerOf(settled);
      expect(state.bidirectionalWithdrawMap.isEmpty()).toBe(true);
      expect(state.withdrawSettleViews.isEmpty()).toBe(true);
      expect(state.requests.isEmpty()).toBe(true);
      expect(state.attestations.isEmpty()).toBe(true);
    },
  );

  it.each(STALE_CASES)(
    "records $name with its settling kind and settles it",
    async ({ height, outputKind, signedOutput, presentedOutput, recordedKind, refunds }) => {
      const { contract, ctx } = await deployListedVault();
      const { context: started, result: requestId } = await contract.circuits.startWithdraw(
        ctx,
        WITHDRAW,
        BASE_WINDOW,
        WITHDRAW_COIN,
      );
      const attested = await attest(
        contract,
        started,
        respond(requestId, outputKind, signedOutput, height),
      );
      expect(ledgerOf(attested).attestations.lookup(requestId).outputKind).toBe(recordedKind);
      const settled = (
        await contract.circuits.completeWithdraw(attested, requestId, presentedOutput, MINT_NONCE)
      ).context;
      expect(coinsMinted(attested, settled).map(({ coinInfo }) => coinInfo)).toEqual(
        refunds ? [{ nonce: MINT_NONCE, color: TRC20_COLOUR, value: AMOUNT }] : [],
      );
      expect(ledgerOf(settled).bidirectionalWithdrawMap.isEmpty()).toBe(true);
    },
  );

  it.each([
    {
      name: "false for a transfer attested true",
      withdraw: WITHDRAW,
      coin: WITHDRAW_COIN,
      signed: OUTPUT_TRUE,
      presented: OUTPUT_FALSE,
    },
    {
      name: "true for a USDT transfer attested false",
      withdraw: USDT_WITHDRAW,
      coin: USDT_COIN,
      signed: OUTPUT_FALSE,
      presented: OUTPUT_TRUE,
    },
  ])("rejects an output of $name", async ({ withdraw, coin, signed, presented }) => {
    const { contract, ctx } = await deployListedVault();
    const { context: started, result: requestId } = await contract.circuits.startWithdraw(
      ctx,
      withdraw,
      BASE_WINDOW,
      coin,
    );
    const attested = await attest(
      contract,
      started,
      respond(requestId, OutputKind.executed, signed, TRON_ATTESTED_HEIGHT),
    );
    await expect(
      contract.circuits.completeWithdraw(attested, requestId, presented, MINT_NONCE),
    ).rejects.toThrow(/Output does not match the attestation/);
  });

  it("rejects a caller other than the withdrawer", async () => {
    const { contract, ctx } = await deployListedVault();
    const { context: started, result: requestId } = await contract.circuits.startWithdraw(
      ctx,
      WITHDRAW,
      BASE_WINDOW,
      WITHDRAW_COIN,
    );
    const attested = await attest(
      contract,
      started,
      respond(requestId, OutputKind.failed, OUTPUT_EMPTY, TRON_ATTESTED_HEIGHT),
    );
    await expect(
      contract.circuits.completeWithdraw(
        asCaller(attested, OTHER_SECRET_KEY),
        requestId,
        OUTPUT_IGNORED_BOOL,
        MINT_NONCE,
      ),
    ).rejects.toThrow(/Not the requester/);
  });

  it("settles once: a second complete for the same request is refused as the wrong action", async () => {
    const { contract, ctx } = await deployListedVault();
    const { context: started, result: requestId } = await contract.circuits.startWithdraw(
      ctx,
      WITHDRAW,
      BASE_WINDOW,
      WITHDRAW_COIN,
    );
    const attested = await attest(
      contract,
      started,
      respond(requestId, OutputKind.failed, OUTPUT_EMPTY, TRON_ATTESTED_HEIGHT),
    );
    const settled = (
      await contract.circuits.completeWithdraw(attested, requestId, OUTPUT_IGNORED_BOOL, MINT_NONCE)
    ).context;
    await expect(
      contract.circuits.completeWithdraw(settled, requestId, OUTPUT_IGNORED_BOOL, MINT_NONCE),
    ).rejects.toThrow(/Wrong action/);
  });

  it("refuses a request whose attestation is not recorded", async () => {
    const { contract, ctx } = await deployListedVault();
    const { context: started, result: requestId } = await contract.circuits.startWithdraw(
      ctx,
      WITHDRAW,
      BASE_WINDOW,
      WITHDRAW_COIN,
    );
    await expect(
      contract.circuits.completeWithdraw(started, requestId, OUTPUT_IGNORED_BOOL, MINT_NONCE),
    ).rejects.toThrow(/Attestation not recorded/);
  });

  it("rejects before initialise", async () => {
    const { contract, ctx } = await deployVault(SECRET_KEY);
    await expect(
      contract.circuits.completeWithdraw(ctx, UNKNOWN_REQUEST_ID, OUTPUT_IGNORED_BOOL, MINT_NONCE),
    ).rejects.toThrow(/Not initialised/);
  });
});

// A shifted token's amount is in coin units: the transfer moves amount·factor base units,
// and the burn, the fee and a refund stay in coin units of the token's listed colour.
describe("withdraw of a shifted token", () => {
  it.each([
    {
      name: "an unshifted token moves the amount",
      withdraw: WITHDRAW,
      coin: WITHDRAW_COIN,
      base: AMOUNT,
    },
    {
      name: "a 10^6-shifted token moves amount·10^6",
      withdraw: { ...WITHDRAW, tokenAddress: MICRO_SHIFTED_TRC20 },
      coin: {
        ...WITHDRAW_COIN,
        color: colourOf(pureCircuits.coinColour(MICRO_SHIFTED_TRC20, SHIFT_6)),
      },
      base: AMOUNT * SHIFT_6,
    },
    {
      name: "a 10^12-shifted token moves amount·10^12",
      withdraw: SHIFTED_WITHDRAW,
      coin: SHIFTED_COIN,
      base: AMOUNT * SHIFT_12,
    },
  ])("$name and keeps the amount in coin units", async ({ withdraw, coin, base }) => {
    const { contract, ctx } = await deployListedVault();
    const { context: started, result: requestId } = await contract.circuits.startWithdraw(
      ctx,
      withdraw,
      BASE_WINDOW,
      coin,
    );
    expect(ledgerOf(started).bidirectionalWithdrawMap.lookup(requestId).txParams.calldata).toEqual({
      is_some: true,
      value: {
        selector: pureCircuits.transferSelector(),
        noWords: 2n,
        words: [evmAddressAbiWord(DEST_TRON), numericAbiWord(base)],
      },
    });
    expect(ledgerOf(started).withdrawSettleViews.lookup(requestId).amount).toBe(AMOUNT);
  });

  it("moves the largest coin's amount at the 10^12 shift", async () => {
    const { contract, ctx } = await deployListedVault();
    const { context: started, result: requestId } = await contract.circuits.startWithdraw(
      ctx,
      { ...SHIFTED_WITHDRAW, amount: UINT64_MAX - TOKEN_FEES.withdraw },
      BASE_WINDOW,
      { ...SHIFTED_COIN, value: UINT64_MAX },
    );
    expect(
      ledgerOf(started).bidirectionalWithdrawMap.lookup(requestId).txParams.calldata.value.words,
    ).toEqual([
      evmAddressAbiWord(DEST_TRON),
      numericAbiWord((UINT64_MAX - TOKEN_FEES.withdraw) * SHIFT_12),
    ]);
  });

  it("withdraws the coin a shifted deposit minted, moving out its base units less the fee", async () => {
    const { contract, ctx } = await deployListedVault();
    const { context: depositStarted, result: depositId } = await contract.circuits.startDeposit(
      ctx,
      TRON_TX,
      { tokenAddress: SHIFTED_TRC20, amount: AMOUNT },
    );
    expect(
      ledgerOf(depositStarted).bidirectionalDepositMap.lookup(depositId).txParams.calldata.value
        .words,
    ).toEqual([evmAddressAbiWord(VAULT_TRON), numericAbiWord(AMOUNT * SHIFT_12)]);
    const depositAttested = await attest(
      contract,
      depositStarted,
      respond(depositId, OutputKind.executed, OUTPUT_TRUE, TRON_ATTESTED_HEIGHT),
    );
    const deposited = (
      await contract.circuits.completeDeposit(
        depositAttested,
        depositId,
        OUTPUT_TRUE,
        MINT_NONCE,
        CALLER_RECIPIENT,
      )
    ).context;
    const coin = only(coinsMinted(depositAttested, deposited), "deposited coin").coinInfo;
    expect(coin).toEqual({ nonce: MINT_NONCE, color: SHIFTED_COLOUR, value: AMOUNT });

    const withdrawAmount = AMOUNT - TOKEN_FEES.withdraw;
    const { context: withdrawStarted, result: withdrawId } = await contract.circuits.startWithdraw(
      deposited,
      { ...SHIFTED_WITHDRAW, amount: withdrawAmount },
      BASE_WINDOW,
      coin,
    );
    expect(
      ledgerOf(withdrawStarted).bidirectionalWithdrawMap.lookup(withdrawId).txParams.calldata.value
        .words,
    ).toEqual([evmAddressAbiWord(DEST_TRON), numericAbiWord(withdrawAmount * SHIFT_12)]);
    const { fee } = burnAndFee(withdrawStarted);
    expect(fee).toEqual({
      nonce: pureCircuits.feeMintNonce(MINT_NONCE),
      color: SHIFTED_COLOUR,
      value: TOKEN_FEES.withdraw,
    });

    const withdrawAttested = await attest(
      contract,
      withdrawStarted,
      respond(withdrawId, OutputKind.executed, OUTPUT_TRUE, TRON_ATTESTED_HEIGHT + 1n),
    );
    const withdrawn = (
      await contract.circuits.completeWithdraw(
        withdrawAttested,
        withdrawId,
        OUTPUT_TRUE,
        MINT_NONCE,
      )
    ).context;
    expect(coinsMinted(withdrawAttested, withdrawn)).toEqual([]);
    expect(ledgerOf(withdrawn).bidirectionalWithdrawMap.isEmpty()).toBe(true);
    expect(ledgerOf(withdrawn).withdrawSettleViews.isEmpty()).toBe(true);
  });

  it("burns the coin and mints the fee in the shifted colour, in coin units", async () => {
    const { contract, ctx } = await deployListedVault();
    const started = (
      await contract.circuits.startWithdraw(ctx, SHIFTED_WITHDRAW, BASE_WINDOW, SHIFTED_COIN)
    ).context;
    const { burn, fee } = burnAndFee(started);
    expect(burn.color).toEqual(SHIFTED_COLOUR);
    expect(burn.value).toBe(AMOUNT + TOKEN_FEES.withdraw);
    expect(fee).toEqual({
      nonce: pureCircuits.feeMintNonce(SHIFTED_COIN.nonce),
      color: SHIFTED_COLOUR,
      value: TOKEN_FEES.withdraw,
    });
  });

  it.each([
    {
      name: "its unshifted colour",
      colour: colourOf(pureCircuits.coinColour(SHIFTED_TRC20, UNSHIFTED)),
    },
    {
      name: "its colour at another factor",
      colour: colourOf(pureCircuits.coinColour(SHIFTED_TRC20, SHIFT_6)),
    },
    {
      name: "another token's colour at the same factor",
      colour: colourOf(pureCircuits.coinColour(MICRO_SHIFTED_TRC20, SHIFT_12)),
    },
  ])("rejects a coin in $name", async ({ colour }) => {
    const { contract, ctx } = await deployListedVault();
    await expect(
      contract.circuits.startWithdraw(ctx, SHIFTED_WITHDRAW, BASE_WINDOW, {
        ...SHIFTED_COIN,
        color: colour,
      }),
    ).rejects.toThrow(/Coin is not the vault token for this token/);
  });

  it.each([OutputKind.failed, OutputKind.unviable])(
    "re-mints the amount in the shifted colour on verdict %s",
    async (outputKind) => {
      const { contract, ctx } = await deployListedVault();
      const { context: started, result: requestId } = await contract.circuits.startWithdraw(
        ctx,
        SHIFTED_WITHDRAW,
        BASE_WINDOW,
        SHIFTED_COIN,
      );
      const attested = await attest(
        contract,
        started,
        respond(requestId, outputKind, OUTPUT_EMPTY, TRON_ATTESTED_HEIGHT),
      );
      const settled = (
        await contract.circuits.completeWithdraw(
          attested,
          requestId,
          OUTPUT_IGNORED_BOOL,
          MINT_NONCE,
        )
      ).context;
      expect(coinsMinted(attested, settled).map(({ coinInfo }) => coinInfo)).toEqual([
        { nonce: MINT_NONCE, color: SHIFTED_COLOUR, value: AMOUNT },
      ]);
    },
  );
});

const UNLISTED_TRC20 = bytes(20, 0x99);
// Tokens whose coins count 10^12 and 10^6 base units each.
const SHIFTED_TRC20 = bytes(20, 0x5a);
const MICRO_SHIFTED_TRC20 = bytes(20, 0x6b);
const SHIFT_6 = 10n ** 6n;
const SHIFT_12 = 10n ** 12n;
const USDT_COLOUR = colourOf(pureCircuits.coinColour(USDT, UNSHIFTED));
const SHIFTED_COLOUR = colourOf(pureCircuits.coinColour(SHIFTED_TRC20, SHIFT_12));
// The withdraw fee limit initialise sets: 100 TRX in sun.
const DEFAULT_WITHDRAW_FEE_LIMIT = 100_000_000n;

const USDT_WITHDRAW: WithdrawRequest = { ...WITHDRAW, tokenAddress: USDT };
const SHIFTED_WITHDRAW: WithdrawRequest = { ...WITHDRAW, tokenAddress: SHIFTED_TRC20 };
// Another caller's coin for the same withdraw.
const COPY_COIN: EncodedShieldedCoinInfo = { ...WITHDRAW_COIN, nonce: bytes(32, 0x0d) };
const USDT_COIN: EncodedShieldedCoinInfo = { ...WITHDRAW_COIN, color: USDT_COLOUR };
const SHIFTED_COIN: EncodedShieldedCoinInfo = { ...WITHDRAW_COIN, color: SHIFTED_COLOUR };

/** The vault initialised, with every token the withdraw tests use listed. */
async function deployListedVault(): Promise<{
  contract: Contract<VaultPrivateState>;
  ctx: VaultContext;
}> {
  const { contract, ctx } = await deployInitialisedVault();
  let next = (await contract.circuits.addAllowedToken(ctx, TRC20, TOKEN_FEES, UNSHIFTED)).context;
  next = (await contract.circuits.addAllowedToken(next, USDT, TOKEN_FEES, UNSHIFTED)).context;
  next = (await contract.circuits.addAllowedToken(next, SHIFTED_TRC20, TOKEN_FEES, SHIFT_12))
    .context;
  next = (await contract.circuits.addAllowedToken(next, MICRO_SHIFTED_TRC20, TOKEN_FEES, SHIFT_6))
    .context;
  return { contract, ctx: next };
}
