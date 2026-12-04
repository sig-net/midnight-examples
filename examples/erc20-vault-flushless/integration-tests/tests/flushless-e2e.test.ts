// The flushless e2e flow: two wallets (the `user` and `bearer` role wallets, each its own
// depositor) deposit USDC into the vault and withdraw it again. Every step that touches the
// vault's shared counters (the sends record the highest attested height, the attestations
// raise it, the withdrawal starts take the vault account's next nonce) is built for both
// wallets against ONE ledger state and then landed in turn, so the second transaction of each
// pair lands on a ledger the first has already changed. Both landing is the point: the
// erc20-vault example needs a flush step for exactly these values. The completes land each
// built after the previous one: removing map entries changes the gas a call built earlier
// declared, which the contract package's "gas declared against the shared state" tests pin.
//
// Tests drive the vault THROUGH the example's typed flow functions (src/flows/),
// in-process, never a subprocess.
import { type RequestIdHex, requestIdHex } from "@sig-net/midnight";
import {
  readVaultLedger,
  sentRequestId,
  VAULT_DEPOSIT_REQUESTS_PATH,
  VAULT_WITHDRAW_REQUESTS_PATH,
  type VaultLedgerState,
} from "@sig-net/midnight-examples-erc20-vault-flushless-contract";
import {
  InitialiseVaultOutcome,
  resolveInitialiseConfig,
} from "@sig-net/midnight-examples-erc20-vault-flushless-deploy";
import { waitForFacadeState } from "@sig-net/midnight-examples-lib";
import {
  getErc20Balance,
  getTransactionNonce,
  logSkip,
} from "@sig-net/midnight-examples-test-harness";
import { injectE2eEnv, installFlowHooks } from "@sig-net/midnight-examples-test-harness/flow-hooks";
import { parseUnits, Wallet } from "ethers";
import { afterAll, describe, expect, it } from "vitest";

import { broadcastEvm } from "../src/flows/broadcast-evm.ts";
import { completeDepositCall } from "../src/flows/complete-deposit.ts";
import { completeWithdrawCall } from "../src/flows/complete-withdraw.ts";
import { initialise } from "../src/flows/initialise.ts";
import {
  pollRespondBidirectional,
  type RespondOutcome,
} from "../src/flows/poll-respond-bidirectional.ts";
import { pollSignatureResponse } from "../src/flows/poll-signature-response.ts";
import { queueAttestationCall } from "../src/flows/queue-attestation.ts";
import { sendDepositCall, startDepositCall } from "../src/flows/start-deposit.ts";
import { sendWithdrawCall, startWithdrawCall } from "../src/flows/start-withdraw.ts";
import { landEach, landInTurn } from "../src/flows/vault-call.ts";
import { POLL_TIMEOUT_MS } from "../src/poll-timeout.ts";
import type { VaultContext } from "../src/vault-context.ts";
import { bearerEnv } from "../src/vault-identity.ts";
import { createVaultSession } from "../src/vault-session.ts";
import { vaultTokenType } from "../src/vault-token.ts";

const MINUTE = 60_000;

/**
 * The setup-populated env accumulator. Empty when RUN_INTEGRATION_TESTS is unset: the suite
 * below skips before reading it.
 */
const env = injectE2eEnv();

const userSession = createVaultSession(env, "user");
const bearerSession = createVaultSession(bearerEnv(env), "bearer");

// Each wallet deposits this much and withdraws it all again.
const AMOUNT = parseUnits("0.1", 6);

/** What the suite tracks per wallet from one step to the next. */
interface Depositor {
  readonly label: string;
  readonly context: VaultContext;
  depositIndex: bigint;
  depositOutcome?: RespondOutcome;
  withdrawIndex: bigint;
  withdrawOutcome?: RespondOutcome;
  // A fresh EVM account per run, so its balance after the withdrawal is exactly the amount.
  readonly destination: string;
}

const depositors: Depositor[] = [];

/** The suite's two depositors, the user's first: the order every pair is built and landed in. */
function both(): readonly [Depositor, Depositor] {
  const [user, bearer] = depositors;
  if (user === undefined || bearer === undefined) {
    throw new Error("the depositors are opened by the initialise test");
  }
  return [user, bearer];
}

const readLedger = (context: VaultContext): Promise<VaultLedgerState> =>
  readVaultLedger(context.providers.publicDataProvider, context.vaultContractAddress);

/** The hex id of the request the depositor sent from `inIndex`. */
const requestIdOf = (state: VaultLedgerState, inIndex: bigint): RequestIdHex =>
  requestIdHex(sentRequestId(state, inIndex));

describe.skipIf(!process.env.RUN_INTEGRATION_TESTS)("erc20-vault-flushless e2e", () => {
  installFlowHooks();

  afterAll(async () => {
    await userSession.stop();
    await bearerSession.stop();
  });

  it(
    "initialise: seal the vault EVM address, chain, start height and MPC response key",
    async () => {
      const context = await userSession.vaultContext();
      const config = await resolveInitialiseConfig(env, context.vaultContractAddress);
      const outcome = await initialise(context, config);
      if (outcome === InitialiseVaultOutcome.AlreadyInitialised) {
        logSkip("initialise", "vault is already initialised (rerun against a kept contract)");
      }

      const state = await readLedger(context);
      expect(state.initialised).toBe(true);
      expect(state.lastSeen.read()).toBeGreaterThanOrEqual(config.evmStartHeight);

      depositors.push(
        {
          label: "user",
          context,
          depositIndex: 0n,
          withdrawIndex: 0n,
          destination: Wallet.createRandom().address,
        },
        {
          label: "bearer",
          context: await bearerSession.vaultContext(),
          depositIndex: 0n,
          withdrawIndex: 0n,
          destination: Wallet.createRandom().address,
        },
      );
    },
    15 * MINUTE,
  );

  it(
    "both deposits start against one ledger state and both land",
    async () => {
      const [user, bearer] = both();
      const starts = [];
      for (const depositor of [user, bearer]) {
        const evmNonce = await getTransactionNonce(
          depositor.context.evmRpcUrl,
          depositor.context.evmUserAddress,
        );
        const start = await startDepositCall(depositor.context, { amount: AMOUNT, evmNonce });
        depositor.depositIndex = start.inIndex;
        starts.push(start.call);
      }

      await landInTurn(starts);

      const state = await readLedger(user.context);
      expect(state.requests.member(user.depositIndex)).toBe(true);
      expect(state.requests.member(bearer.depositIndex)).toBe(true);
    },
    15 * MINUTE,
  );

  it(
    "both deposits are sent against one ledger state, and each records the highest attested height",
    async () => {
      const [user, bearer] = both();
      const heightBefore = (await readLedger(user.context)).lastSeen.read();

      await landInTurn([
        sendDepositCall(user.context, user.depositIndex),
        sendDepositCall(bearer.context, bearer.depositIndex),
      ]);

      const state = await readLedger(user.context);
      for (const depositor of [user, bearer]) {
        const requestId = sentRequestId(state, depositor.depositIndex);
        expect(state.lastSeen.lookup(requestId), `${depositor.label}'s recorded height`).toBe(
          heightBefore,
        );
      }
      // The send's insert advances the counter and its decrement takes that back.
      expect(state.lastSeen.read()).toBe(heightBefore);
    },
    15 * MINUTE,
  );

  it(
    "the MPC signs both deposit sweeps, they mine, and it attests both",
    async () => {
      const [user, bearer] = both();
      const state = await readLedger(user.context);
      for (const depositor of [user, bearer]) {
        const requestId = requestIdOf(state, depositor.depositIndex);
        const transaction = await pollSignatureResponse(depositor.context, {
          requestId,
          intervalMs: 1000,
          timeoutMs: POLL_TIMEOUT_MS,
          expectedSigner: depositor.context.evmUserAddress,
          requestsPath: VAULT_DEPOSIT_REQUESTS_PATH,
        });
        await broadcastEvm(depositor.context, { transaction });
      }
      for (const depositor of [user, bearer]) {
        depositor.depositOutcome = await pollRespondBidirectional(depositor.context, {
          requestId: requestIdOf(state, depositor.depositIndex),
          intervalMs: 1000,
          timeoutMs: POLL_TIMEOUT_MS,
          requestsPath: VAULT_DEPOSIT_REQUESTS_PATH,
        });
        expect(depositor.depositOutcome.succeeded, `${depositor.label}'s sweep`).toBe(true);
      }
    },
    2 * POLL_TIMEOUT_MS + 5 * MINUTE,
  );

  it(
    "both attestations are queued against one ledger state, and the highest attested height is their maximum",
    async () => {
      const [user, bearer] = both();
      const outcomes = [user.depositOutcome, bearer.depositOutcome];
      const [userOutcome, bearerOutcome] = outcomes;
      if (userOutcome === undefined || bearerOutcome === undefined) {
        throw new Error("the attestation poll test did not complete");
      }

      await landInTurn([
        queueAttestationCall(user.context, userOutcome),
        queueAttestationCall(bearer.context, bearerOutcome),
      ]);

      const state = await readLedger(user.context);
      const highest =
        userOutcome.event.blockHeight > bearerOutcome.event.blockHeight
          ? userOutcome.event.blockHeight
          : bearerOutcome.event.blockHeight;
      expect(state.lastSeen.read()).toBe(highest);
    },
    15 * MINUTE,
  );

  it(
    "both deposits complete, each built after the previous one landed, and mint each depositor its vault tokens",
    async () => {
      const [user, bearer] = both();
      const [userOutcome, bearerOutcome] = [user.depositOutcome, bearer.depositOutcome];
      if (userOutcome === undefined || bearerOutcome === undefined) {
        throw new Error("the attestation poll test did not complete");
      }

      await landEach([
        completeDepositCall(user.context, userOutcome),
        completeDepositCall(bearer.context, bearerOutcome),
      ]);

      const state = await readLedger(user.context);
      expect(state.requests.member(user.depositIndex)).toBe(false);
      expect(state.requests.member(bearer.depositIndex)).toBe(false);
      for (const session of [userSession, bearerSession]) {
        const { facade } = await session.wallet();
        const color = vaultTokenType(user.context.erc20Address, user.context.vaultContractAddress);
        await waitForFacadeState(
          facade,
          (synced) => (synced.shielded.balances[color] ?? 0n) >= AMOUNT,
        );
      }
    },
    15 * MINUTE,
  );

  it(
    "both withdrawals start against one ledger state and take consecutive vault nonces",
    async () => {
      const [user, bearer] = both();
      const nextNonceBefore = (await readLedger(user.context)).vaultNonces.read();
      const starts = [user, bearer].map((depositor) => {
        const start = startWithdrawCall(depositor.context, {
          amount: AMOUNT,
          destEvmAddress: depositor.destination,
        });
        depositor.withdrawIndex = start.inIndex;
        return start.call;
      });

      await landInTurn(starts);

      const state = await readLedger(user.context);
      expect(state.vaultNonces.lookup(user.withdrawIndex)).toBe(nextNonceBefore);
      expect(state.vaultNonces.lookup(bearer.withdrawIndex)).toBe(nextNonceBefore + 1n);
      expect(state.vaultNonces.read()).toBe(nextNonceBefore + 2n);
    },
    15 * MINUTE,
  );

  it(
    "both withdrawals are sent against one ledger state and sign at their numbered nonces",
    async () => {
      const [user, bearer] = both();

      await landInTurn([
        sendWithdrawCall(user.context, user.withdrawIndex),
        sendWithdrawCall(bearer.context, bearer.withdrawIndex),
      ]);

      const state = await readLedger(user.context);
      for (const depositor of [user, bearer]) {
        const requestId = sentRequestId(state, depositor.withdrawIndex);
        expect(
          state.bidirectionalWithdrawMap.lookup(requestId).txParams.nonce,
          `${depositor.label}'s EVM nonce`,
        ).toBe(state.vaultNonces.lookup(depositor.withdrawIndex));
      }
    },
    15 * MINUTE,
  );

  it(
    "the MPC signs both withdrawals, they mine in nonce order, and it attests both",
    async () => {
      const [user, bearer] = both();
      const state = await readLedger(user.context);
      // The user's withdrawal holds the lower nonce, so it is broadcast first.
      for (const depositor of [user, bearer]) {
        const transaction = await pollSignatureResponse(depositor.context, {
          requestId: requestIdOf(state, depositor.withdrawIndex),
          intervalMs: 1000,
          timeoutMs: POLL_TIMEOUT_MS,
          expectedSigner: depositor.context.evmVaultAddress,
          requestsPath: VAULT_WITHDRAW_REQUESTS_PATH,
        });
        await broadcastEvm(depositor.context, { transaction });
      }
      for (const depositor of [user, bearer]) {
        depositor.withdrawOutcome = await pollRespondBidirectional(depositor.context, {
          requestId: requestIdOf(state, depositor.withdrawIndex),
          intervalMs: 1000,
          timeoutMs: POLL_TIMEOUT_MS,
          requestsPath: VAULT_WITHDRAW_REQUESTS_PATH,
        });
        expect(depositor.withdrawOutcome.succeeded, `${depositor.label}'s transfer`).toBe(true);
      }
    },
    2 * POLL_TIMEOUT_MS + 5 * MINUTE,
  );

  it(
    "both withdrawal attestations are queued against one ledger state, then both withdrawals complete in turn",
    async () => {
      const [user, bearer] = both();
      const [userOutcome, bearerOutcome] = [user.withdrawOutcome, bearer.withdrawOutcome];
      if (userOutcome === undefined || bearerOutcome === undefined) {
        throw new Error("the withdrawal attestation poll test did not complete");
      }

      await landInTurn([
        queueAttestationCall(user.context, userOutcome),
        queueAttestationCall(bearer.context, bearerOutcome),
      ]);
      await landEach([
        completeWithdrawCall(user.context, userOutcome),
        completeWithdrawCall(bearer.context, bearerOutcome),
      ]);

      const state = await readLedger(user.context);
      expect(state.requests.isEmpty()).toBe(true);
      expect(state.vaultNonces.isEmpty()).toBe(true);
      expect(state.lastSeen.isEmpty()).toBe(true);
      for (const depositor of [user, bearer]) {
        const { balance } = await getErc20Balance(
          depositor.context.evmRpcUrl,
          depositor.context.erc20Address,
          depositor.destination,
        );
        expect(balance, `${depositor.label}'s destination balance`).toBe(AMOUNT);
      }
    },
    15 * MINUTE,
  );
});
