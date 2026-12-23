// The claimant-is-not-the-recipient e2e flow: claim takes an OPTIONAL
// mint recipient, so the depositor (the only identity allowed to claim) can
// direct the freshly minted shielded vault tokens to a DIFFERENT wallet's
// Zswap coin public key. This flow proves that end to end: a deposit round
// trip claims with `recipient` set to a second wallet, and that wallet —
// built from its own seed and synced from chain — must see the minted coin in
// its shielded balance for the vault token's color. The mint itself is
// shielded, so the recipient wallet's balance delta (plus the request's
// public removal from the vault ledger) IS the observable outcome.
//
// The recipient wallet never spends anything (the session wallet pays all
// fees), so it needs no funding — only a seed. Its balance assertions are
// DELTA-based: the fixed seed may accumulate tokens across runs.
//
// The claimed tokens strand on the recipient wallet (this flow does not
// withdraw them), so the deposited ERC20 would strand on the vault's EVM
// account run after run — the final step drains it back to EVM_USER_ADDRESS
// with the fakenet-only vault key (see src/fakenet-vault-account.ts), the
// same fund-cycling move the failure-refund flow uses. Run AFTER
// tests/happy-day-e2e.test.ts (FILE_ORDER): initialise lives there. Recovery
// from a run that died mid-flow (proof-server OOM): rerun this file with
// ERC20_DEPOSIT_CLAIMANT_NOT_CALLER_DEPOSIT_REQUEST_ID set to the id the failed
// run printed.
//
// Tests drive the vault THROUGH the example's typed flow functions
// (src/flows/) — in-process, never a subprocess.
import { requestIdBytes } from "@sig-net/midnight";
import {
  deriveAccountKeys,
  getMidnightNodeConfig,
  withSyncedWalletFacade,
} from "@sig-net/midnight-contract-deploy";
import { readVaultLedger } from "@sig-net/midnight-examples-erc20-vault-contract";
import {
  banner,
  getErc20Balance,
  getEthBalance,
  logSkip,
  requireEnv as requireEnvOf,
  resumedRequestId,
} from "@sig-net/midnight-examples-test-harness";
import { injectE2eEnv, installFlowHooks } from "@sig-net/midnight-examples-test-harness/flow-hooks";
import { formatEther, parseEther, parseUnits } from "ethers";
import { afterAll, describe, expect, it } from "vitest";

import { formatTokenAmount, fundingSummary } from "../src/evm-logging.ts";
import { ERC20_TRANSFER_GAS_LIMIT, ERC20_TRANSFER_MAX_FEE_PER_GAS } from "../src/evm-transfer.ts";
import { drainVaultErc20 } from "../src/fakenet-vault-account.ts";
import type { ShieldedTokenRecipient } from "../src/flows/complete-deposit.ts";
import { runDepositRoundTrip } from "../src/flows/deposit-round-trip.ts";
import { POLL_TIMEOUT_MS } from "../src/poll-timeout.ts";
import { ResumeVariable } from "../src/resume-variable.ts";
import { createVaultSession } from "../src/vault-session.ts";
import { vaultTokenType } from "../src/vault-token.ts";

const MINUTE = 60_000;

/**
 * The setup-populated env accumulator: repo-root `.env` overlaid with the
 * real environment (which wins), plus every value the globalSetup pipeline
 * derived or deployed. Empty when RUN_INTEGRATION_TESTS is unset — the suite
 * below skips before reading it.
 */
const env = injectE2eEnv();

/** Assert a setup step populated `name`, failing with a pointed message. */
const requireEnv = (name: string): string => requireEnvOf(env, name);

// Wallet facade + vault context + MPC-style reader shared by every test in
// this file (lazily built, so the offline path never touches the network);
// stopped once in afterAll.
const session = createVaultSession(env, "user");

// One deposit's worth of shielded vault tokens is minted straight to the
// alternate recipient — 0.1 USDC, the funding preflight's minimum.
const DEPOSIT_AMOUNT = parseUnits("0.1", 6);

// The alternate recipient's wallet seed: a fixed constant, deliberately
// different from USER_SEED (which defaults to the genesis seed `00…01`), so
// the mint provably lands on a wallet that is NOT the claimant's. The wallet
// only receives — it never signs or pays fees — so the seed needs no funding
// and no identity secret.
const RECIPIENT_SEED = "0000000000000000000000000000000000000000000000000000000000000042";

/** The alternate recipient's shielded key pair, derived from its fixed seed. */
const recipientKeys = (): ShieldedTokenRecipient => {
  const { shieldedSecretKeys } = deriveAccountKeys(
    RECIPIENT_SEED,
    getMidnightNodeConfig(env).networkId,
  );
  return {
    coinPublicKey: shieldedSecretKeys.coinPublicKey,
    encryptionPublicKey: shieldedSecretKeys.encryptionPublicKey,
  };
};

/**
 * Build a FRESH wallet for the alternate recipient, sync it from chain, and
 * read its shielded balance of the vault token for `ERC20_ADDRESS`. A fresh
 * facade per read (rather than a shared session) is the point: discovering
 * the coin from public chain data alone is what proves the mint reached the
 * recipient.
 */
const readRecipientVaultTokenBalance = async (): Promise<bigint> => {
  const nodeConfig = getMidnightNodeConfig(env);
  const keys = deriveAccountKeys(RECIPIENT_SEED, nodeConfig.networkId);
  const color = vaultTokenType(
    requireEnv("ERC20_ADDRESS"),
    requireEnv("MIDNIGHT_VAULT_CONTRACT_ADDRESS"),
  );
  return withSyncedWalletFacade(keys, nodeConfig, "recipient", env, (_facade, state) =>
    Promise.resolve(state.shielded.balances[color] ?? 0n),
  );
};

describe.skipIf(!process.env.RUN_INTEGRATION_TESTS)(
  "erc20-vault deposit → claim to a recipient that is not the caller e2e",
  () => {
    installFlowHooks();

    afterAll(async () => {
      await session.stop();
    });

    it(
      "funding preflight: user EVM account holds the deposit minimums, vault EVM account holds the drain gas",
      async () => {
        const rpcUrl = requireEnv("EVM_RPC_URL");
        const userAddress = requireEnv("EVM_USER_ADDRESS");
        const vaultAddress = requireEnv("EVM_VAULT_ADDRESS");
        const erc20Address = requireEnv("ERC20_ADDRESS");

        // Same minimums as the happy-day deposit leg: the user's derived
        // account pays the sweep gas and supplies the deposited ERC20.
        const userEth = await getEthBalance(rpcUrl, userAddress);
        console.log(
          `${userAddress}: ${fundingSummary(userEth, parseEther("0.01"), 18, "ETH")} (funding reserve)`,
        );
        expect(userEth, `fund ${userAddress} with >= 0.01 ETH on EVM`).toBeGreaterThanOrEqual(
          parseEther("0.01"),
        );
        const { balance, decimals } = await getErc20Balance(rpcUrl, erc20Address, userAddress);
        console.log(
          `${userAddress}: ${fundingSummary(balance, parseUnits("0.1", decimals), decimals, erc20Address)}`,
        );
        expect(
          balance,
          `fund ${userAddress} with >= 0.1 of ERC20 ${erc20Address} on EVM`,
        ).toBeGreaterThanOrEqual(DEPOSIT_AMOUNT);

        // The vault's derived account sends the fund-cycling drain itself:
        // require the fee-cap budget of one ERC20 transfer.
        const gasBudget = ERC20_TRANSFER_GAS_LIMIT * ERC20_TRANSFER_MAX_FEE_PER_GAS;
        const vaultEth = await getEthBalance(rpcUrl, vaultAddress);
        console.log(
          `${vaultAddress}: ${fundingSummary(vaultEth, gasBudget, 18, "ETH")} (maximum gas fee)`,
        );
        expect(
          vaultEth,
          `fund the vault's derived account ${vaultAddress} with >= ${formatEther(gasBudget)} ETH on EVM`,
        ).toBeGreaterThanOrEqual(gasBudget);
      },
      MINUTE,
    );

    it(
      "vault-initialised preflight: the vault contract is initialised (read-only)",
      async () => {
        const context = await session.vaultContext();
        const state = await readVaultLedger(
          context.providers.publicDataProvider,
          context.vaultContractAddress,
        );
        expect(
          state.initialised,
          "vault is not initialised: run tests/happy-day-e2e.test.ts first (or initialise the vault)",
        ).toBe(true);
      },
      5 * MINUTE,
    );

    // Populated by the balance-before step and compared after the claim; the
    // recipient's fixed seed may hold tokens from prior runs, so assertions
    // are delta-based.
    let recipientBalanceBefore: bigint;

    it(
      "arrange: sync the alternate recipient's wallet and record its shielded vault-token balance",
      async () => {
        const recipient = recipientKeys();
        recipientBalanceBefore = await readRecipientVaultTokenBalance();

        banner([
          "Alternate recipient wallet (fixed test seed, distinct from USER_SEED):",
          "",
          `  coin public key:       ${recipient.coinPublicKey}`,
          `  encryption public key: ${recipient.encryptionPublicKey}`,
          `  vault-token balance before the claim: ${await formatTokenAmount(requireEnv("EVM_RPC_URL"), requireEnv("ERC20_ADDRESS"), requireEnv("EVM_USER_ADDRESS"), recipientBalanceBefore)}`,
        ]);

        // The baseline every later delta assertion reads against.
        expect(recipientBalanceBefore).toBeGreaterThanOrEqual(0n);
      },
      15 * MINUTE,
    );

    // Populated by the round-trip step for the balance assertion: whether THIS
    // run executed the claim (false when resuming an already-claimed request).
    let claimExecuted: boolean;

    it(
      "deposit round trip: claim names the alternate recipient and consumes the request",
      async () => {
        const { requestId, claimed } = await runDepositRoundTrip(session, {
          amount: DEPOSIT_AMOUNT,
          reuseRequestId: resumedRequestId(env, ResumeVariable.DepositClaimantNotCallerDeposit),
          claimRecipient: recipientKeys(),
        });
        claimExecuted = claimed;

        // The public observable of a successful claim: the request is consumed
        // from the vault ledger — and consumption only happens after every
        // in-circuit check (ECDSA response signature, EVM success, caller
        // identity) passed.
        const context = await session.vaultContext();
        const ledger = await readVaultLedger(
          context.providers.publicDataProvider,
          context.vaultContractAddress,
        );
        expect(
          ledger.bidirectionalDepositMap.member(requestIdBytes(requestId)),
          "claim must consume the request from the ledger",
        ).toBe(false);

        banner([
          `Deposit ${requestId} claimed with the mint directed to the alternate recipient.`,
          "",
          `  claim executed this run: ${String(claimed)}`,
          "",
          "If a later step dies (e.g. proof-server OOM), resume with",
          `  ERC20_DEPOSIT_CLAIMANT_NOT_CALLER_DEPOSIT_REQUEST_ID=${requestId}`,
        ]);
      },
      2 * POLL_TIMEOUT_MS + 15 * MINUTE,
    );

    it(
      "assert: the alternate recipient's freshly synced wallet holds the minted shielded vault tokens",
      async () => {
        expect(claimExecuted).toBeDefined();

        // Resume tolerance: a prior run already claimed this request, so the
        // mint (and its balance delta) happened back then — nothing left to
        // observe in this run.
        if (!claimExecuted) {
          logSkip(
            "recipient balance delta assertion",
            "the request was already claimed by a prior run — the mint is not observable in this run",
          );
          return;
        }

        const recipientBalanceAfter = await readRecipientVaultTokenBalance();
        expect(
          recipientBalanceAfter - recipientBalanceBefore,
          "the alternate recipient's wallet must discover the minted coin from chain data alone",
        ).toBe(DEPOSIT_AMOUNT);

        banner([
          "The alternate recipient received the claim's shielded mint:",
          "",
          `  vault-token balance before: ${await formatTokenAmount(requireEnv("EVM_RPC_URL"), requireEnv("ERC20_ADDRESS"), requireEnv("EVM_USER_ADDRESS"), recipientBalanceBefore)}`,
          `  vault-token balance after:  ${await formatTokenAmount(requireEnv("EVM_RPC_URL"), requireEnv("ERC20_ADDRESS"), requireEnv("EVM_USER_ADDRESS"), recipientBalanceAfter)}`,
          `  delta:                      ${String(recipientBalanceAfter - recipientBalanceBefore)} (deposit amount ${String(DEPOSIT_AMOUNT)})`,
        ]);
      },
      15 * MINUTE,
    );

    it(
      "cycle funds: drain the vault's EVM ERC20 balance (fakenet-only) back to the user's derived account",
      async () => {
        const rpcUrl = requireEnv("EVM_RPC_URL");
        const vaultAddress = requireEnv("EVM_VAULT_ADDRESS");
        const erc20Address = requireEnv("ERC20_ADDRESS");

        // The claimed tokens strand on the recipient wallet, so send the
        // deposited ERC20 (plus any prior-run leftovers) back to the user's
        // derived account — the suite's EVM funds keep cycling. A zero balance
        // means a prior aborted run already drained it.
        const drained = await drainVaultErc20(env, requireEnv("EVM_USER_ADDRESS"));
        if (drained === 0n) {
          logSkip("drain", "the vault's derived account already holds no ERC20");
        }

        const { balance } = await getErc20Balance(rpcUrl, erc20Address, vaultAddress);
        expect(balance, `the vault ${vaultAddress} must hold no ERC20 after the drain`).toBe(0n);
      },
      3 * MINUTE,
    );
  },
);
