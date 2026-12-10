// The happy-day e2e flow on a vault the globalSetup pipeline (src/setup.ts) deployed: initialise,
// list the tokens, set the lend pair and the swap router, then deposit the USDT-like test TRC-20
// (whose `transfer` returns false), approve the share token, supply, redeem every share coin,
// approve the router, swap part of the redeemed coins for the plain test TRC-20 and withdraw the
// USDT-like token to a fresh Tron address. Tests run in source order and feed each other through
// module-scoped state. Run with `yarn test:tron-vault:e2e` from the repo root, and without
// RUN_INTEGRATION_TESTS the suite skips so plain `yarn test` stays offline.
import {
  bytesToBigint,
  bytesToHex,
  OutputKind,
  requestIdBytes,
  type RequestIdHex,
  signBidirectionalEventToUnsignedTronTransaction,
  tronAddressFromEvm,
} from "@sig-net/midnight";
import { waitForFacadeState } from "@sig-net/midnight-examples-lib";
import { banner, logSkip } from "@sig-net/midnight-examples-test-harness";
import { injectE2eEnv, installFlowHooks } from "@sig-net/midnight-examples-test-harness/flow-hooks";
import {
  ApproveSpender,
  readVaultLedger,
  VAULT_APPROVE_REQUESTS_PATH,
  VAULT_DEPOSIT_REQUESTS_PATH,
  VAULT_PATH_BYTES,
  VAULT_REDEEM_REQUESTS_PATH,
  VAULT_SUPPLY_REQUESTS_PATH,
  VAULT_SWAP_REQUESTS_PATH,
  VAULT_WITHDRAW_REQUESTS_PATH,
  vaultTokenConfig,
} from "@sig-net/midnight-examples-tron-vault-contract";
import {
  addAllowedTokensToVaultContract,
  initialiseVaultContract,
  InitialiseVaultOutcome,
  resolveInitialiseConfig,
  resolveLendPair,
  resolveSwapRouter,
  resolveTokenListings,
  setLendPairOnVaultContract,
  SetLendPairOutcome,
  setSwapRouterOnVaultContract,
  SetSwapRouterOutcome,
} from "@sig-net/midnight-examples-tron-vault-deploy";
import { afterAll, describe, expect, it } from "vitest";

import { broadcastTron } from "../src/flows/broadcast-tron.ts";
import { completeApprove } from "../src/flows/complete-approve.ts";
import { completeDeposit } from "../src/flows/complete-deposit.ts";
import { completeRedeem } from "../src/flows/complete-redeem.ts";
import { completeSupply } from "../src/flows/complete-supply.ts";
import { completeSwap } from "../src/flows/complete-swap.ts";
import { completeWithdraw } from "../src/flows/complete-withdraw.ts";
import {
  ExpectedOutput,
  pollAttestation,
  type RespondOutcome,
} from "../src/flows/poll-attestation.ts";
import {
  pollSignedTransaction,
  type SignedTransaction,
} from "../src/flows/poll-signed-transaction.ts";
import { startApprove } from "../src/flows/start-approve.ts";
import { DEPOSIT_FEE_LIMIT, DEPOSIT_WINDOW_MS, startDeposit } from "../src/flows/start-deposit.ts";
import { startRedeem } from "../src/flows/start-redeem.ts";
import { startSupply } from "../src/flows/start-supply.ts";
import { startSwap } from "../src/flows/start-swap.ts";
import { startWithdraw } from "../src/flows/start-withdraw.ts";
import { attestedUnits, swapChangeUnits } from "../src/flows/vault-request.ts";
import { POLL_TIMEOUT_MS } from "../src/poll-timeout.ts";
import { withTronBlockPusher } from "../src/tron-block-pusher.ts";
import { createTronContext, type TronContext } from "../src/tron-context.ts";
import { getTrc20Balance, getTrxBalance } from "../src/tron-http.ts";
import { SWAP_POOL_FEE } from "../src/tron-sunswap.ts";
import { createVaultSession, type VaultSession } from "../src/vault-session.ts";
import { vaultTokenType } from "../src/vault-token.ts";

const MINUTE = 60_000;

const env = injectE2eEnv();
const session = createVaultSession(env, "user");

// The share token's factor: 18-decimal shares over the 6-decimal USDT-like token.
const SHARE_FACTOR = 10n ** 12n;

// 30 tokens, whose shares (about 3 * 10^19) need the attested uint256 to exceed 2^64.
const SUPPLY_AMOUNT = 30_000_000n;

const WITHDRAW_AMOUNT = 400_000n;

// The plain test token's factor: one coin unit is 1000 base units.
const PLAIN_FACTOR = 1000n;

// Plain token coin units the swap buys, and the USDT-like coin units it may spend: the 1:1 pool
// at fee tier 500 takes about 1,000,503 base units for 1,000,000 out.
const SWAP_AMOUNT_OUT = 1000n;
const SWAP_AMOUNT_IN_MAXIMUM = 1_010_000n;

// Covers the supply and the withdrawal with their fees at the local default of 1000 units each:
// the swap spends redeemed coins.
const DEPOSIT_AMOUNT = 31_000_000n;

let tronContext: TronContext | undefined;
const tron = async (): Promise<TronContext> => (tronContext ??= await createTronContext(env));

describe.skipIf(!process.env.RUN_INTEGRATION_TESTS)("tron-vault happy-day e2e", () => {
  installFlowHooks();

  afterAll(async () => {
    await session.stop();
  });

  it(
    "initialise seals the vault's Tron address, the MPC response key and the Tron start height",
    async () => {
      const context = await session.vaultContext();
      const config = await resolveInitialiseConfig(env, context.vaultContractAddress);
      const outcome = await initialiseVaultContract(
        context.vault,
        context.providers.publicDataProvider,
        context.vaultContractAddress,
        config,
      );
      if (outcome === InitialiseVaultOutcome.AlreadyInitialised) {
        logSkip("initialise", "vault is already initialised (rerun against a kept contract)");
      }
      const state = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      expect(state.initialised).toBe(true);
      expect(state.vaultTronAddress).toEqual(config.vaultTronAddress.bytes.slice(1));
      expect(state.usdtAddress, "initialise seals TRON_USDT_ADDRESS").toEqual(
        (await tron()).usdtAddress,
      );
      expect(state.lastSeen, "initialise read TRON_RPC_URL's height").toBeGreaterThan(0n);
    },
    15 * MINUTE,
  );

  it(
    "the deployer lists the two test TRC-20s, the plain one at factor 1000, and the share token at factor 10^12",
    async () => {
      const context = await session.vaultContext();
      await addAllowedTokensToVaultContract(
        context.vault,
        context.providers.publicDataProvider,
        context.vaultContractAddress,
        resolveTokenListings(env),
      );
      const state = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      const t = await tron();
      expect(state.allowedTokens.member(t.usdtAddress)).toBe(true);
      expect(vaultTokenConfig(state, t.trc20Address).factor).toBe(PLAIN_FACTOR);
      expect(vaultTokenConfig(state, t.shareTokenAddress).factor).toBe(SHARE_FACTOR);
    },
    15 * MINUTE,
  );

  it(
    "the deployer pairs the USDT-like test TRC-20 with the share token",
    async () => {
      const context = await session.vaultContext();
      const pair = resolveLendPair(env);
      expect(pair, "the setup defaults TRON_LEND_*").toBeDefined();
      if (pair === undefined) return;
      expect([SetLendPairOutcome.Set, SetLendPairOutcome.AlreadySet]).toContain(
        await setLendPairOnVaultContract(
          context.vault,
          context.providers.publicDataProvider,
          context.vaultContractAddress,
          pair,
        ),
      );
      const state = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      const t = await tron();
      expect(state.lendUnderlying).toEqual(t.usdtAddress);
      expect(state.lendShareToken).toEqual(t.shareTokenAddress);
      expect(state.lendMinSupply).toBe(pair.minSupply);
    },
    15 * MINUTE,
  );

  it(
    "the deployer pins the SunSwap V3 router the setup deployed",
    async () => {
      const context = await session.vaultContext();
      expect(env.TRON_SUNSWAP_ROUTER, "the setup defaults TRON_SUNSWAP_ROUTER").toBeDefined();
      const router = resolveSwapRouter(env);
      expect([SetSwapRouterOutcome.Set, SetSwapRouterOutcome.AlreadySet]).toContain(
        await setSwapRouterOnVaultContract(
          context.vault,
          context.providers.publicDataProvider,
          context.vaultContractAddress,
          router,
        ),
      );
      const state = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      expect(`0x${bytesToHex(state.swapRouter)}`).toBe(router);
    },
    15 * MINUTE,
  );

  it(
    "funding preflight: the user's Tron account holds the deposit and the vault's its fee limits",
    async () => {
      const context = await session.vaultContext();
      const { tronRpcUrl, usdtAddress, tronUserAddress, tronVaultAddress } = await tron();
      const trx = await getTrxBalance(tronRpcUrl, tronUserAddress.bytes);
      expect(trx, `fund ${tronUserAddress.base58} with TRX`).toBeGreaterThanOrEqual(
        DEPOSIT_FEE_LIMIT,
      );
      const tokens = await getTrc20Balance(
        tronRpcUrl,
        tronAddressFromEvm(usdtAddress),
        tronUserAddress.bytes,
      );
      expect(tokens, `fund ${tronUserAddress.base58} with the TRC-20`).toBeGreaterThanOrEqual(
        DEPOSIT_AMOUNT,
      );
      const { vaultFeeLimits } = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      const vaultTrx = await getTrxBalance(tronRpcUrl, tronVaultAddress.bytes);
      expect(vaultTrx, `fund ${tronVaultAddress.base58} with TRX`).toBeGreaterThanOrEqual(
        2n * vaultFeeLimits.approve +
          vaultFeeLimits.supply +
          vaultFeeLimits.redeem +
          vaultFeeLimits.swap +
          vaultFeeLimits.withdraw,
      );
    },
    MINUTE,
  );

  let requestId: RequestIdHex;
  let signed: SignedTransaction;
  let outcome: RespondOutcome;

  it(
    "startDeposit + sendDeposit record the request under the user's derivation path",
    async () => {
      const context = await session.vaultContext();
      const t = await tron();
      requestId = await startDeposit(context, t, {
        tokenAddress: t.usdtAddress,
        amount: DEPOSIT_AMOUNT,
      });
      const record = await session
        .responseReader(VAULT_DEPOSIT_REQUESTS_PATH)
        .getTronTriggerSmartContractSignatureRequest(requestId);
      expect(record.path).toEqual(context.identity.commitment);
      expect(record.txParams.callValue).toBe(0n);
      expect(record.txParams.expiration - record.txParams.timestamp).toBe(DEPOSIT_WINDOW_MS);
      banner([`deposit ${requestId} sent.`]);
    },
    15 * MINUTE,
  );

  it(
    "the MPC signs the Tron transaction with the user's derived Tron key",
    async () => {
      const context = await session.vaultContext();
      const { tronRpcUrl, funder, mpcRootPublicKey } = await tron();
      signed = await withTronBlockPusher(tronRpcUrl, funder, () =>
        pollSignedTransaction(context, {
          requestId,
          requestsPath: VAULT_DEPOSIT_REQUESTS_PATH,
          intervalMs: 1000,
          timeoutMs: POLL_TIMEOUT_MS,
          mpcRootPublicKey,
        }),
      );
      expect(signed.signedTransaction.length).toBeGreaterThan(0);
    },
    POLL_TIMEOUT_MS + MINUTE,
  );

  it(
    "broadcast: the signed transfer executes on Tron and pays the vault's Tron account",
    async () => {
      const t = await tron();
      const token = tronAddressFromEvm(t.usdtAddress);
      const vaultBefore = await getTrc20Balance(t.tronRpcUrl, token, t.tronVaultAddress.bytes);
      const info = await withTronBlockPusher(t.tronRpcUrl, t.funder, () =>
        broadcastTron(t, { ...signed, timeoutMs: POLL_TIMEOUT_MS }),
      );
      expect(info.receiptResult).toBe("SUCCESS");
      const vaultAfter = await getTrc20Balance(t.tronRpcUrl, token, t.tronVaultAddress.bytes);
      expect(info.alreadyLanded).toBe(false);
      expect(vaultAfter - vaultBefore).toBe(DEPOSIT_AMOUNT);
    },
    POLL_TIMEOUT_MS + MINUTE,
  );

  it(
    "the MPC attests the transfer executed and returned false, as the USDT-like token's does",
    async () => {
      const context = await session.vaultContext();
      const t = await tron();
      outcome = await withTronBlockPusher(t.tronRpcUrl, t.funder, () =>
        pollAttestation(context, t, {
          requestId,
          requestsPath: VAULT_DEPOSIT_REQUESTS_PATH,
          expectedOutput: ExpectedOutput.TransferResult,
          intervalMs: 1000,
          timeoutMs: POLL_TIMEOUT_MS,
        }),
      );
      expect(outcome.succeeded).toBe(true);
      expect(outcome.serializedOutput).toEqual(Uint8Array.of(0));
    },
    POLL_TIMEOUT_MS + MINUTE,
  );

  it(
    "completeDeposit mints the vault coin to the user's wallet and consumes the request",
    async () => {
      const context = await session.vaultContext();
      const wallet = await session.wallet();
      const ledger = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      const colour = vaultTokenType(
        vaultTokenConfig(ledger, (await tron()).usdtAddress),
        context.vaultContractAddress,
      );
      const vaultTokensBefore =
        (await wallet.facade.waitForSyncedState()).shielded.balances[colour] ?? 0n;

      await completeDeposit(context, outcome);

      await waitForFacadeState(
        wallet.facade,
        (synced) => (synced.shielded.balances[colour] ?? 0n) >= vaultTokensBefore + DEPOSIT_AMOUNT,
      );
      const after = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      expect(after.bidirectionalDepositMap.member(requestIdBytes(requestId))).toBe(false);
      expect(after.lastSeen).toBeGreaterThanOrEqual(outcome.event.blockHeight);
    },
    15 * MINUTE,
  );

  it(
    "startApprove ... completeApprove: the vault's Tron account approves the share token",
    async () => {
      const context = await session.vaultContext();
      const t = await tron();
      const { lendUnderlying } = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      const approveId = await startApprove(context, t, {
        tokenAddress: lendUnderlying,
        spender: ApproveSpender.lendShareToken,
      });
      const approved = await vaultSignedRoundTrip(session, t, {
        requestId: approveId,
        requestsPath: VAULT_APPROVE_REQUESTS_PATH,
        expectedOutput: ExpectedOutput.ApproveResult,
      });
      expect(approved.succeeded).toBe(true);
      expect(approved.serializedOutput).toEqual(Uint8Array.of(1));

      await completeApprove(context, approved);

      const after = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      expect(after.bidirectionalApproveMap.member(requestIdBytes(approveId))).toBe(false);
    },
    2 * POLL_TIMEOUT_MS + 15 * MINUTE,
  );

  // The share coins the supply minted, which the redeem spends whole.
  let mintedShareUnits = 0n;

  it(
    "startSupply ... completeSupply mints the attested shares floored to share coin units",
    async () => {
      const context = await session.vaultContext();
      const t = await tron();
      const state = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      const underlying = vaultTokenConfig(state, t.usdtAddress);
      const share = vaultTokenConfig(state, t.shareTokenAddress);
      const underlyingColour = vaultTokenType(underlying, context.vaultContractAddress);
      const shareColour = vaultTokenType(share, context.vaultContractAddress);
      const wallet = await session.wallet();
      const before = (await wallet.facade.waitForSyncedState()).shielded.balances;
      const underlyingBefore = before[underlyingColour] ?? 0n;
      const sharesBefore = before[shareColour] ?? 0n;
      expect(underlyingBefore, "the deposit covers the supply and its fee").toBeGreaterThanOrEqual(
        SUPPLY_AMOUNT + underlying.fees.supply,
      );
      const shareToken = tronAddressFromEvm(t.shareTokenAddress);
      const vaultSharesBefore = await getTrc20Balance(
        t.tronRpcUrl,
        shareToken,
        t.tronVaultAddress.bytes,
      );

      const supplyId = await startSupply(context, t, { amount: SUPPLY_AMOUNT });
      const supplied = await vaultSignedRoundTrip(session, t, {
        requestId: supplyId,
        requestsPath: VAULT_SUPPLY_REQUESTS_PATH,
        expectedOutput: ExpectedOutput.Uint256,
      });
      expect(supplied.event.outputKind).toBe(OutputKind.executed);
      const shares = bytesToBigint(supplied.serializedOutput);
      expect(shares, "the shares need more than 64 bits").toBeGreaterThan(2n ** 64n);
      mintedShareUnits = attestedUnits(supplied.serializedOutput, SHARE_FACTOR);
      expect(shares - mintedShareUnits * SHARE_FACTOR).toBeLessThan(SHARE_FACTOR);
      expect(await getTrc20Balance(t.tronRpcUrl, shareToken, t.tronVaultAddress.bytes)).toBe(
        vaultSharesBefore + shares,
      );

      await completeSupply(context, supplied);

      const after = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      expect(after.bidirectionalSupplyMap.member(requestIdBytes(supplyId))).toBe(false);
      await waitForFacadeState(
        wallet.facade,
        (synced) =>
          (synced.shielded.balances[shareColour] ?? 0n) === sharesBefore + mintedShareUnits &&
          (synced.shielded.balances[underlyingColour] ?? 0n) ===
            underlyingBefore - SUPPLY_AMOUNT - underlying.fees.supply,
      );
    },
    2 * POLL_TIMEOUT_MS + 15 * MINUTE,
  );

  it(
    "startRedeem ... completeRedeem spends every share coin and mints the attested assets",
    async () => {
      const context = await session.vaultContext();
      const t = await tron();
      const state = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      const underlying = vaultTokenConfig(state, t.usdtAddress);
      const share = vaultTokenConfig(state, t.shareTokenAddress);
      const underlyingColour = vaultTokenType(underlying, context.vaultContractAddress);
      const shareColour = vaultTokenType(share, context.vaultContractAddress);
      const wallet = await session.wallet();
      const before = (await wallet.facade.waitForSyncedState()).shielded.balances;
      const underlyingBefore = before[underlyingColour] ?? 0n;
      const sharesHeld = before[shareColour] ?? 0n;
      expect(sharesHeld, "run the supply test first").toBe(mintedShareUnits);
      const redeemShares = sharesHeld - share.fees.redeem;
      expect(redeemShares, "the share coins cover the redeem fee").toBeGreaterThan(0n);
      const token = tronAddressFromEvm(t.usdtAddress);
      const vaultTokensBefore = await getTrc20Balance(
        t.tronRpcUrl,
        token,
        t.tronVaultAddress.bytes,
      );

      const redeemId = await startRedeem(context, t, { shares: redeemShares });
      const redeemed = await vaultSignedRoundTrip(session, t, {
        requestId: redeemId,
        requestsPath: VAULT_REDEEM_REQUESTS_PATH,
        expectedOutput: ExpectedOutput.Uint256,
      });
      expect(redeemed.event.outputKind).toBe(OutputKind.executed);
      const assets = bytesToBigint(redeemed.serializedOutput);
      expect(assets).toBeGreaterThan(0n);
      expect(await getTrc20Balance(t.tronRpcUrl, token, t.tronVaultAddress.bytes)).toBe(
        vaultTokensBefore + assets,
      );

      await completeRedeem(context, redeemed);

      const after = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      expect(after.bidirectionalRedeemMap.member(requestIdBytes(redeemId))).toBe(false);
      await waitForFacadeState(
        wallet.facade,
        (synced) =>
          (synced.shielded.balances[shareColour] ?? 0n) === 0n &&
          (synced.shielded.balances[underlyingColour] ?? 0n) ===
            underlyingBefore + attestedUnits(redeemed.serializedOutput, underlying.factor),
      );
    },
    2 * POLL_TIMEOUT_MS + 15 * MINUTE,
  );

  it(
    "startApprove ... completeApprove: the vault's Tron account approves the swap router",
    async () => {
      const context = await session.vaultContext();
      const t = await tron();
      const approveId = await startApprove(context, t, {
        tokenAddress: t.usdtAddress,
        spender: ApproveSpender.swapRouter,
      });
      const approved = await vaultSignedRoundTrip(session, t, {
        requestId: approveId,
        requestsPath: VAULT_APPROVE_REQUESTS_PATH,
        expectedOutput: ExpectedOutput.ApproveResult,
      });
      expect(approved.succeeded).toBe(true);
      expect(approved.serializedOutput).toEqual(Uint8Array.of(1));

      await completeApprove(context, approved);

      const after = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      expect(after.bidirectionalApproveMap.member(requestIdBytes(approveId))).toBe(false);
    },
    2 * POLL_TIMEOUT_MS + 15 * MINUTE,
  );

  it(
    "startSwap ... completeSwap buys the plain token with redeemed coins and mints the change",
    async () => {
      const context = await session.vaultContext();
      const t = await tron();
      const state = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      const tokenIn = vaultTokenConfig(state, t.usdtAddress);
      const tokenOut = vaultTokenConfig(state, t.trc20Address);
      expect(tokenOut.factor).toBe(PLAIN_FACTOR);
      const inColour = vaultTokenType(tokenIn, context.vaultContractAddress);
      const outColour = vaultTokenType(tokenOut, context.vaultContractAddress);
      const wallet = await session.wallet();
      const before = (await wallet.facade.waitForSyncedState()).shielded.balances;
      const inBefore = before[inColour] ?? 0n;
      const outBefore = before[outColour] ?? 0n;
      expect(inBefore, "the redeemed coins cover the swap and its fee").toBeGreaterThanOrEqual(
        SWAP_AMOUNT_IN_MAXIMUM + tokenIn.fees.swap,
      );
      const usdt = tronAddressFromEvm(t.usdtAddress);
      const plain = tronAddressFromEvm(t.trc20Address);
      const vaultUsdtBefore = await getTrc20Balance(t.tronRpcUrl, usdt, t.tronVaultAddress.bytes);
      const vaultPlainBefore = await getTrc20Balance(t.tronRpcUrl, plain, t.tronVaultAddress.bytes);

      const swapId = await startSwap(context, t, {
        request: {
          tokenIn: t.usdtAddress,
          tokenOut: t.trc20Address,
          poolFee: SWAP_POOL_FEE,
          amountOut: SWAP_AMOUNT_OUT,
          amountInMaximum: SWAP_AMOUNT_IN_MAXIMUM,
        },
      });
      const swapped = await vaultSignedRoundTrip(session, t, {
        requestId: swapId,
        requestsPath: VAULT_SWAP_REQUESTS_PATH,
        expectedOutput: ExpectedOutput.Uint256,
      });
      expect(swapped.event.outputKind).toBe(OutputKind.executed);
      const spent = bytesToBigint(swapped.serializedOutput);
      expect(spent).toBeGreaterThan(0n);
      expect(spent).toBeLessThanOrEqual(SWAP_AMOUNT_IN_MAXIMUM * tokenIn.factor);
      expect(await getTrc20Balance(t.tronRpcUrl, plain, t.tronVaultAddress.bytes)).toBe(
        vaultPlainBefore + SWAP_AMOUNT_OUT * PLAIN_FACTOR,
      );
      expect(await getTrc20Balance(t.tronRpcUrl, usdt, t.tronVaultAddress.bytes)).toBe(
        vaultUsdtBefore - spent,
      );
      const change = swapChangeUnits(
        swapped.serializedOutput,
        SWAP_AMOUNT_IN_MAXIMUM,
        tokenIn.factor,
      );
      expect(change, "the swap spends less than its maximum").toBeGreaterThan(0n);

      await completeSwap(context, swapped);

      const after = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      expect(after.bidirectionalSwapMap.member(requestIdBytes(swapId))).toBe(false);
      expect(after.swapSettleViews.member(requestIdBytes(swapId))).toBe(false);
      await waitForFacadeState(
        wallet.facade,
        (synced) =>
          (synced.shielded.balances[outColour] ?? 0n) === outBefore + SWAP_AMOUNT_OUT &&
          (synced.shielded.balances[inColour] ?? 0n) ===
            inBefore - SWAP_AMOUNT_IN_MAXIMUM - tokenIn.fees.swap + change,
      );
    },
    2 * POLL_TIMEOUT_MS + 15 * MINUTE,
  );

  // A fresh Tron address the withdrawal pays, which holds nothing of the token before.
  const recipient = tronAddressFromEvm(crypto.getRandomValues(new Uint8Array(20)));

  it(
    "startWithdraw ... completeWithdraw moves the tokens from the vault's Tron account and keeps the burn",
    async () => {
      const context = await session.vaultContext();
      const t = await tron();
      const state = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      const config = vaultTokenConfig(state, t.usdtAddress);
      const colour = vaultTokenType(config, context.vaultContractAddress);
      const wallet = await session.wallet();
      const coinsBefore =
        (await wallet.facade.waitForSyncedState()).shielded.balances[colour] ?? 0n;
      const token = tronAddressFromEvm(t.usdtAddress);
      const vaultBefore = await getTrc20Balance(t.tronRpcUrl, token, t.tronVaultAddress.bytes);

      const withdrawId = await startWithdraw(context, t, {
        tokenAddress: t.usdtAddress,
        amount: WITHDRAW_AMOUNT,
        destTronAddress: recipient,
      });
      const withdrawn = await vaultSignedRoundTrip(session, t, {
        requestId: withdrawId,
        requestsPath: VAULT_WITHDRAW_REQUESTS_PATH,
        expectedOutput: ExpectedOutput.TransferResult,
      });
      expect(withdrawn.succeeded).toBe(true);
      expect(withdrawn.serializedOutput).toEqual(Uint8Array.of(0));
      expect(await getTrc20Balance(t.tronRpcUrl, token, t.tronVaultAddress.bytes)).toBe(
        vaultBefore - WITHDRAW_AMOUNT * config.factor,
      );

      await completeWithdraw(context, withdrawn);

      const after = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      expect(after.bidirectionalWithdrawMap.member(requestIdBytes(withdrawId))).toBe(false);
      expect(after.lastSeen).toBeGreaterThanOrEqual(withdrawn.event.blockHeight);
      await waitForFacadeState(
        wallet.facade,
        (synced) =>
          (synced.shielded.balances[colour] ?? 0n) ===
          coinsBefore - WITHDRAW_AMOUNT - config.fees.withdraw,
      );
    },
    2 * POLL_TIMEOUT_MS + 15 * MINUTE,
  );

  it(
    "the fresh Tron address holds the withdrawn TRC-20",
    async () => {
      const t = await tron();
      const context = await session.vaultContext();
      const state = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      expect(
        await getTrc20Balance(t.tronRpcUrl, tronAddressFromEvm(t.usdtAddress), recipient),
      ).toBe(WITHDRAW_AMOUNT * vaultTokenConfig(state, t.usdtAddress).factor);
    },
    MINUTE,
  );
});

/** Which vault-signed request {@link vaultSignedRoundTrip} carries to its attestation. */
interface VaultSignedRoundTripOptions {
  readonly requestId: RequestIdHex;
  readonly requestsPath: readonly number[];
  readonly expectedOutput: ExpectedOutput;
}

/**
 * Carry a vault-signed request from its send to its attestation: check that the vault's own Tron
 * account owns the transaction, poll the MPC's signature, broadcast it and poll the attestation.
 *
 * @param vaultSession - The session whose wallet started the request.
 * @param t - The Tron context.
 * @param options - The request and what its call returns.
 * @returns The attested outcome, for the action's complete flow.
 * @throws {Error} If a poll times out or the broadcast transaction fails on Tron.
 */
async function vaultSignedRoundTrip(
  vaultSession: VaultSession,
  t: TronContext,
  options: VaultSignedRoundTripOptions,
): Promise<RespondOutcome> {
  const context = await vaultSession.vaultContext();
  const record = await vaultSession
    .responseReader(options.requestsPath)
    .getTronTriggerSmartContractSignatureRequest(options.requestId);
  expect(record.path).toEqual(VAULT_PATH_BYTES);
  expect(
    signBidirectionalEventToUnsignedTronTransaction(record, t.mpcRootPublicKey).owner.base58,
  ).toBe(t.tronVaultAddress.base58);
  return withTronBlockPusher(t.tronRpcUrl, t.funder, async () => {
    const signedTx = await pollSignedTransaction(context, {
      requestId: options.requestId,
      requestsPath: options.requestsPath,
      intervalMs: 1000,
      timeoutMs: POLL_TIMEOUT_MS,
      mpcRootPublicKey: t.mpcRootPublicKey,
    });
    const info = await broadcastTron(t, { ...signedTx, timeoutMs: POLL_TIMEOUT_MS });
    expect(info.receiptResult).toBe("SUCCESS");
    return pollAttestation(context, t, {
      requestId: options.requestId,
      requestsPath: options.requestsPath,
      expectedOutput: options.expectedOutput,
      intervalMs: 1000,
      timeoutMs: POLL_TIMEOUT_MS,
    });
  });
}
