// The share coins of the lend share token on the vault the happy-day spec leaves: a deposit and a
// completed supply mint them, a withdraw delivers share base units on Tron, and after underlying
// is donated to the share token a redeem of fewer shares than the supply minted returns more
// underlying than the supply paid in. Tests run in source order and feed each other through
// module-scoped state.
import {
  OutputKind,
  requestIdBytes,
  tronAddressFromEvm,
  TronExecutionResult,
} from "@sig-net/midnight";
import { waitForFacadeState } from "@sig-net/midnight-examples-lib";
import { injectE2eEnv, installFlowHooks } from "@sig-net/midnight-examples-test-harness/flow-hooks";
import {
  readVaultLedger,
  VAULT_REDEEM_REQUESTS_PATH,
  VAULT_SUPPLY_REQUESTS_PATH,
  VAULT_WITHDRAW_REQUESTS_PATH,
  vaultTokenConfig,
} from "@sig-net/midnight-examples-tron-vault-contract";
import { afterAll, describe, expect, it } from "vitest";

import { completeRedeem } from "../src/flows/complete-redeem.ts";
import { completeSupply } from "../src/flows/complete-supply.ts";
import { completeWithdraw } from "../src/flows/complete-withdraw.ts";
import { depositRoundTrip } from "../src/flows/deposit-round-trip.ts";
import { donateToShareToken } from "../src/flows/donate-to-share-token.ts";
import { ExpectedOutput } from "../src/flows/poll-attestation.ts";
import { startRedeem } from "../src/flows/start-redeem.ts";
import { startSupply } from "../src/flows/start-supply.ts";
import { startWithdraw } from "../src/flows/start-withdraw.ts";
import { attestedUint256, attestedUnits } from "../src/flows/vault-request.ts";
import { vaultSignedRoundTrip } from "../src/flows/vault-signed-round-trip.ts";
import { POLL_TIMEOUT_MS } from "../src/poll-timeout.ts";
import { createTronContext, type TronContext } from "../src/tron-context.ts";
import { getTrc20Balance } from "../src/tron-http.ts";
import { createVaultSession } from "../src/vault-session.ts";
import { vaultTokenType } from "../src/vault-token.ts";

const MINUTE = 60_000;

const env = injectE2eEnv();
const session = createVaultSession(env, "user");

// The share token's factor: 18-decimal shares over the 6-decimal USDT-like token.
const SHARE_FACTOR = 10n ** 12n;

// USDT-like coin units the supply moves beyond the share token's withdraw and redeem fees: two
// coins, above the setup's minimum supply of one.
const SUPPLY_AMOUNT = 2_000_000n;

// Share coin units the withdraw moves, a twentieth of what the supply mints at a price near one.
const WITHDRAW_SHARES = 100_000n;

// The donation is this many times the underlying the share token holds, so each share is worth at
// least three times what it was: the redeem then returns more than the whole supply paid in,
// although it spends fewer shares than the supply minted.
const DONATION_MULTIPLE = 2n;

let tronContext: TronContext | undefined;
const tron = async (): Promise<TronContext> => (tronContext ??= await createTronContext(env));

describe.skipIf(!process.env.RUN_INTEGRATION_TESTS)("tron-vault share coin e2e", () => {
  installFlowHooks();

  afterAll(async () => {
    await session.stop();
  });

  // The share coins this spec's supply minted, which the withdraw and the redeem spend.
  let mintedShareUnits = 0n;

  // The USDT-like coin units this spec's supply moved, which the redeem returns more than.
  let suppliedUnits = 0n;

  it(
    "a deposit and a completed supply give the wallet share coins",
    async () => {
      const context = await session.vaultContext();
      const t = await tron();
      const state = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      const usdt = vaultTokenConfig(state, t.usdtAddress);
      const share = vaultTokenConfig(state, t.shareTokenAddress);
      expect(share.factor).toBe(SHARE_FACTOR);
      // At a share price near one, one share coin unit costs one USDT-like coin unit.
      suppliedUnits = SUPPLY_AMOUNT + share.fees.withdraw + share.fees.redeem;
      expect(suppliedUnits, "the supply meets the vault's minimum").toBeGreaterThanOrEqual(
        state.lendMinSupply,
      );
      await depositRoundTrip(session, t, {
        tokenAddress: t.usdtAddress,
        amount: suppliedUnits + usdt.fees.supply,
      });

      const shareColour = vaultTokenType(share, context.vaultContractAddress);
      const sharesBefore = await coinBalance(shareColour);
      const supplyId = await startSupply(context, t, { amount: suppliedUnits });
      const supplied = await vaultSignedRoundTrip(context, t, {
        requestId: supplyId,
        requestsPath: VAULT_SUPPLY_REQUESTS_PATH,
        expectedOutput: ExpectedOutput.Uint256,
        expectedExecution: TronExecutionResult.Succeeded,
      });
      expect(supplied.event.outputKind).toBe(OutputKind.executed);
      mintedShareUnits = attestedUnits(supplied.serializedOutput, share.factor);
      expect(
        mintedShareUnits,
        "the share coins cover the withdraw, the redeem and their fees",
      ).toBeGreaterThan(WITHDRAW_SHARES + share.fees.withdraw + share.fees.redeem);

      await completeSupply(context, supplied);

      await waitForCoinBalance(shareColour, sharesBefore + mintedShareUnits);
    },
    3 * POLL_TIMEOUT_MS + 30 * MINUTE,
  );

  it(
    "a withdraw of share coins moves its units times 10^12 share base units to the recipient on Tron",
    async () => {
      const context = await session.vaultContext();
      const t = await tron();
      const state = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      const share = vaultTokenConfig(state, t.shareTokenAddress);
      const shareColour = vaultTokenType(share, context.vaultContractAddress);
      expect(mintedShareUnits, "run the supply test first").toBeGreaterThan(0n);
      const sharesBefore = await coinBalance(shareColour);
      const shareToken = tronAddressFromEvm(t.shareTokenAddress);
      const recipient = tronAddressFromEvm(crypto.getRandomValues(new Uint8Array(20)));
      const vaultBefore = await getTrc20Balance(t.tronRpcUrl, shareToken, t.tronVaultAddress.bytes);

      const withdrawId = await startWithdraw(context, t, {
        tokenAddress: t.shareTokenAddress,
        amount: WITHDRAW_SHARES,
        destTronAddress: recipient,
      });
      const withdrawn = await vaultSignedRoundTrip(context, t, {
        requestId: withdrawId,
        requestsPath: VAULT_WITHDRAW_REQUESTS_PATH,
        expectedOutput: ExpectedOutput.TransferResult,
        expectedExecution: TronExecutionResult.Succeeded,
      });
      expect(withdrawn.succeeded).toBe(true);
      expect(withdrawn.serializedOutput, "the share token's transfer returns true").toEqual(
        Uint8Array.of(0, 0, 1),
      );
      expect(await getTrc20Balance(t.tronRpcUrl, shareToken, recipient)).toBe(
        WITHDRAW_SHARES * SHARE_FACTOR,
      );
      expect(await getTrc20Balance(t.tronRpcUrl, shareToken, t.tronVaultAddress.bytes)).toBe(
        vaultBefore - WITHDRAW_SHARES * SHARE_FACTOR,
      );

      await completeWithdraw(context, withdrawn);

      const after = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      expect(after.bidirectionalWithdrawMap.member(requestIdBytes(withdrawId))).toBe(false);
      await waitForCoinBalance(shareColour, sharesBefore - WITHDRAW_SHARES - share.fees.withdraw);
    },
    2 * POLL_TIMEOUT_MS + 15 * MINUTE,
  );

  it(
    "a redeem after donated yield mints more underlying than the supply paid in",
    async () => {
      const context = await session.vaultContext();
      const t = await tron();
      const state = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      const underlying = vaultTokenConfig(state, state.lendUnderlying);
      const share = vaultTokenConfig(state, state.lendShareToken);
      const underlyingColour = vaultTokenType(underlying, context.vaultContractAddress);
      const shareColour = vaultTokenType(share, context.vaultContractAddress);
      const redeemShares =
        mintedShareUnits - WITHDRAW_SHARES - share.fees.withdraw - share.fees.redeem;
      expect(redeemShares, "run the supply and the withdraw tests first").toBeGreaterThan(0n);
      expect(redeemShares, "the redeem spends fewer shares than the supply minted").toBeLessThan(
        mintedShareUnits,
      );
      const underlyingBefore = await coinBalance(underlyingColour);
      const sharesBefore = await coinBalance(shareColour);
      const underlyingToken = tronAddressFromEvm(state.lendUnderlying);
      const shareTokenAssets = await getTrc20Balance(
        t.tronRpcUrl,
        underlyingToken,
        tronAddressFromEvm(state.lendShareToken),
      );
      expect(shareTokenAssets, "the share token holds underlying").toBeGreaterThan(0n);

      await donateToShareToken(t, {
        underlying: state.lendUnderlying,
        shareToken: state.lendShareToken,
        baseUnits: DONATION_MULTIPLE * shareTokenAssets,
      });

      const vaultUnderlyingBefore = await getTrc20Balance(
        t.tronRpcUrl,
        underlyingToken,
        t.tronVaultAddress.bytes,
      );
      const redeemId = await startRedeem(context, t, { shares: redeemShares });
      const redeemed = await vaultSignedRoundTrip(context, t, {
        requestId: redeemId,
        requestsPath: VAULT_REDEEM_REQUESTS_PATH,
        expectedOutput: ExpectedOutput.Uint256,
        expectedExecution: TronExecutionResult.Succeeded,
      });
      expect(redeemed.event.outputKind).toBe(OutputKind.executed);
      const assets = attestedUint256(redeemed.serializedOutput);
      expect(await getTrc20Balance(t.tronRpcUrl, underlyingToken, t.tronVaultAddress.bytes)).toBe(
        vaultUnderlyingBefore + assets,
      );
      const redeemedUnits = attestedUnits(redeemed.serializedOutput, underlying.factor);
      expect(redeemedUnits, "the donation raised the price of each share").toBeGreaterThan(
        suppliedUnits,
      );

      await completeRedeem(context, redeemed);

      const after = await readVaultLedger(
        context.providers.publicDataProvider,
        context.vaultContractAddress,
      );
      expect(after.bidirectionalRedeemMap.member(requestIdBytes(redeemId))).toBe(false);
      const wallet = await session.wallet();
      await waitForFacadeState(
        wallet.facade,
        (synced) =>
          (synced.shielded.balances[shareColour] ?? 0n) ===
            sharesBefore - redeemShares - share.fees.redeem &&
          (synced.shielded.balances[underlyingColour] ?? 0n) === underlyingBefore + redeemedUnits,
      );
    },
    2 * POLL_TIMEOUT_MS + 15 * MINUTE,
  );
});

async function coinBalance(colour: string): Promise<bigint> {
  const wallet = await session.wallet();
  return (await wallet.facade.waitForSyncedState()).shielded.balances[colour] ?? 0n;
}

async function waitForCoinBalance(colour: string, expected: bigint): Promise<void> {
  const wallet = await session.wallet();
  await waitForFacadeState(
    wallet.facade,
    (synced) => (synced.shielded.balances[colour] ?? 0n) === expected,
  );
}
