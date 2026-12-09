// The happy-day e2e flow on a vault the globalSetup pipeline (src/setup.ts) deployed:
// initialise, list the test TRC-20, then one deposit from start to the minted vault coin. Tests
// run in source order and feed each other through module-scoped state. Run with
// `yarn test:tron-vault:e2e` from the repo root, and without RUN_INTEGRATION_TESTS the suite
// skips so plain `yarn test` stays offline.
import { requestIdBytes, type RequestIdHex, tronAddressFromEvm } from "@sig-net/midnight";
import { waitForFacadeState } from "@sig-net/midnight-examples-lib";
import { banner, logSkip } from "@sig-net/midnight-examples-test-harness";
import { injectE2eEnv, installFlowHooks } from "@sig-net/midnight-examples-test-harness/flow-hooks";
import {
  readVaultLedger,
  VAULT_DEPOSIT_REQUESTS_PATH,
  vaultTokenConfig,
} from "@sig-net/midnight-examples-tron-vault-contract";
import {
  addAllowedTokensToVaultContract,
  initialiseVaultContract,
  InitialiseVaultOutcome,
  resolveInitialiseConfig,
  resolveTokenListings,
} from "@sig-net/midnight-examples-tron-vault-deploy";
import { afterAll, describe, expect, it } from "vitest";

import { broadcastTron } from "../src/flows/broadcast-tron.ts";
import { completeDeposit } from "../src/flows/complete-deposit.ts";
import {
  ExpectedOutput,
  pollAttestation,
  type RespondOutcome,
} from "../src/flows/poll-attestation.ts";
import {
  pollSignedTransaction,
  type SignedTransaction,
} from "../src/flows/poll-signed-transaction.ts";
import { DEPOSIT_FEE_LIMIT, DEPOSIT_WINDOW_MS, startDeposit } from "../src/flows/start-deposit.ts";
import { POLL_TIMEOUT_MS } from "../src/poll-timeout.ts";
import { withTronBlockPusher } from "../src/tron-block-pusher.ts";
import { createTronContext, type TronContext } from "../src/tron-context.ts";
import { getTrc20Balance, getTrxBalance } from "../src/tron-http.ts";
import { createVaultSession } from "../src/vault-session.ts";
import { vaultTokenType } from "../src/vault-token.ts";

const MINUTE = 60_000;

const env = injectE2eEnv();
const session = createVaultSession(env, "user");

const DEPOSIT_AMOUNT = 1_000_000n;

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
      expect(state.lastSeen, "initialise read TRON_RPC_URL's height").toBeGreaterThan(0n);
    },
    15 * MINUTE,
  );

  it(
    "the deployer lists the test TRC-20",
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
      expect(state.allowedTokens.member((await tron()).trc20Address)).toBe(true);
    },
    15 * MINUTE,
  );

  it(
    "funding preflight: the user's Tron account holds the deposit and its fee limit",
    async () => {
      const { tronRpcUrl, trc20Address, tronUserAddress } = await tron();
      const trx = await getTrxBalance(tronRpcUrl, tronUserAddress.bytes);
      expect(trx, `fund ${tronUserAddress.base58} with TRX`).toBeGreaterThanOrEqual(
        DEPOSIT_FEE_LIMIT,
      );
      const tokens = await getTrc20Balance(
        tronRpcUrl,
        tronAddressFromEvm(trc20Address),
        tronUserAddress.bytes,
      );
      expect(tokens, `fund ${tronUserAddress.base58} with the TRC-20`).toBeGreaterThanOrEqual(
        DEPOSIT_AMOUNT,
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
        tokenAddress: t.trc20Address,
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
      const token = tronAddressFromEvm(t.trc20Address);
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
    "the MPC attests the transfer executed and returned true",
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
      expect(outcome.serializedOutput).toEqual(Uint8Array.of(1));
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
        vaultTokenConfig(ledger, (await tron()).trc20Address),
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
});
