// The race e2e flow: the user wallet and the bearer wallet each withdraw from the vault, and
// at the start, at the send and at the attestation the two wallets build their transactions
// side by side against one ledger state, and both of each pair land. No transaction of either
// pair reads a counter the other changes: the start takes its nonce with `vaultNonces.insert`,
// the send stamps with `lastSeen.insertWithoutAdvancing` and the attestation raises the height
// with `lastSeen.raiseTo`. Each race fails unless every block a build of the pair read the
// vault at lies below the block either transaction landed in.
//
// Each raced pair is one the contract package's gas table (`tests/replay.test.ts`, "gas
// declared against the state a transaction was built on") pins as landing within the gas its
// builder declared: the withdrawal start, the withdrawal send and the attestation (at a height
// below or above the first's), each on a vault with 40 other withdrawals open. On a vault with
// no other request open the table pins every second transaction as running out of gas, so the
// user wallet first opens OTHER_WITHDRAWALS withdrawals of its own and leaves them open, and
// their transfers are broadcast before the raced pair's, whose nonces follow theirs.
//
// Load limits: two submitting wallets, each with at most one transaction unconfirmed at a time.
// Node error 170 (InvalidDustSpendProof) has left a loaded local stack rejecting every later
// submission, so a 170 fails the spec at once with the harness's reset hint. FILE_ORDER pins
// this file last, so a poisoned stack fails no other spec.
//
// Run AFTER tests/happy-day-e2e.test.ts (FILE_ORDER): initialise lives there.
//
// Tests drive the vault THROUGH the example's typed flow functions (src/flows/), in-process,
// never a subprocess.
import type { PublicDataProvider } from "@midnightntwrk/midnight-js/types";
import { requestIdBytes, type RequestIdHex } from "@sig-net/midnight";
import { getMidnightNodeConfig } from "@sig-net/midnight-contract-deploy";
import {
  readVaultLedger,
  VAULT_WITHDRAW_REQUESTS_PATH,
  vaultGasEnvelope,
  type VaultLedgerState,
} from "@sig-net/midnight-examples-erc20-vault-contract";
import { joinVault } from "@sig-net/midnight-examples-erc20-vault-deploy";
import { submitTransferTransaction, waitForFacadeState } from "@sig-net/midnight-examples-lib";
import {
  banner,
  explainDustSpendRejection,
  getErc20Balance,
  getEthBalance,
  requireEnv as requireEnvOf,
} from "@sig-net/midnight-examples-test-harness";
import { injectE2eEnv, installFlowHooks } from "@sig-net/midnight-examples-test-harness/flow-hooks";
import { formatEther, formatUnits, parseEther, parseUnits } from "ethers";
import { afterAll, describe, expect, it } from "vitest";

import { fundingSummary } from "../src/evm-logging.ts";
import { broadcastEvm } from "../src/flows/broadcast-evm.ts";
import { settleWithdraw } from "../src/flows/complete-withdraw.ts";
import { runDepositRoundTrip } from "../src/flows/deposit-round-trip.ts";
import {
  pollRespondBidirectional,
  type RespondOutcome,
} from "../src/flows/poll-respond-bidirectional.ts";
import { pollSignatureResponse } from "../src/flows/poll-signature-response.ts";
import { recordAttestation } from "../src/flows/record-attestation.ts";
import { sendWithdraw } from "../src/flows/send-withdraw.ts";
import { startWithdraw } from "../src/flows/start-withdraw.ts";
import { POLL_TIMEOUT_MS } from "../src/poll-timeout.ts";
import type { VaultContext } from "../src/vault-context.ts";
import { vaultFeesOf } from "../src/vault-fees.ts";
import { createVaultSession, type VaultSession } from "../src/vault-session.ts";
import { vaultTokenType } from "../src/vault-token.ts";

const MINUTE = 60_000;

/**
 * The setup-populated env accumulator: repo-root `.env` overlaid with the real environment
 * (which wins), plus every value the globalSetup pipeline derived or deployed. Empty when
 * RUN_INTEGRATION_TESTS is unset: the suite below skips before reading it.
 */
const env = injectE2eEnv();

/** Assert a setup step populated `name`, failing with a pointed message. */
const requireEnv = (name: string): string => requireEnvOf(env, name);

// The user wallet's session: it deposits, opens the other withdrawals and races one of the pair.
const session = createVaultSession(env, "user");

// The second wallet's seed AND identity secret: the `bearer` role wallet, which the setup funds
// with dust-registered NIGHT so it can pay for its transactions. Both variables are overridden
// together, as in the bearer-transfer flow. Read leniently at module scope: offline the injected
// env is empty and the suite skips before any test touches it.
const BEARER_SEED = env.BEARER_SEED ?? "";

const bearerSession = createVaultSession(
  {
    ...env,
    USER_SEED: BEARER_SEED,
    VAULT_USER_SECRET_KEY: BEARER_SEED,
  },
  "bearer",
);

// The other withdrawals open on the vault while the pair races: the gas table's count.
const OTHER_WITHDRAWALS = 40;

// Every withdrawal of this file, the raced two and the others, moves 0.01 USDC to the user's
// derived EVM account, so the suite's funds cycle.
const WITHDRAW_AMOUNT = parseUnits("0.01", 6);

// The user's deposit funds every withdrawal of this file with its fee.
const WITHDRAWALS = OTHER_WITHDRAWALS + 2;

/** A withdrawal of the raced pair, as each stage leaves it. */
interface RacedWithdrawal {
  /** The role of the wallet that started it, for messages. */
  readonly wallet: string;
  /** That wallet's session, which builds every transaction of the withdrawal. */
  readonly session: VaultSession;
  /** The input index its start took. */
  inIndex?: bigint;
  /** The request id its send recorded. */
  requestId?: RequestIdHex;
  /** The MPC's attestation of its transfer. */
  outcome?: RespondOutcome;
}

describe.skipIf(!process.env.RUN_INTEGRATION_TESTS)(
  "erc20-vault race e2e: two wallets' withdrawals built against one state both land",
  () => {
    installFlowHooks();

    afterAll(async () => {
      await session.stop();
      await bearerSession.stop();
    });

    const ledgerOf = async (context: VaultContext): Promise<VaultLedgerState> =>
      readVaultLedger(context.providers.publicDataProvider, context.vaultContractAddress);

    const pair: readonly RacedWithdrawal[] = [
      { wallet: "user", session },
      { wallet: "bearer", session: bearerSession },
    ];

    // Each raced withdrawal with its recording context, made before a race so that both builds
    // start at once.
    const racers = (): Promise<Racer[]> => Promise.all(pair.map(racerOf));
    const otherRequestIds: RequestIdHex[] = [];

    it(
      "funding preflight: the user EVM account holds the deposit, the vault EVM account the gas of every withdrawal",
      async () => {
        const rpcUrl = requireEnv("EVM_RPC_URL");
        const userAddress = requireEnv("EVM_USER_ADDRESS");
        const vaultAddress = requireEnv("EVM_VAULT_ADDRESS");
        const erc20Address = requireEnv("ERC20_ADDRESS");
        const context = await session.vaultContext();

        const userEth = await getEthBalance(rpcUrl, userAddress);
        console.log(
          `${userAddress}: ${fundingSummary(userEth, parseEther("0.01"), 18, "ETH")} (funding reserve)`,
        );
        expect(userEth, `fund ${userAddress} with >= 0.01 ETH on EVM`).toBeGreaterThanOrEqual(
          parseEther("0.01"),
        );

        const fee = (await vaultFeesOf(context, erc20Address)).withdraw;
        const deposit = BigInt(WITHDRAWALS) * (WITHDRAW_AMOUNT + fee);
        const { balance, decimals } = await getErc20Balance(rpcUrl, erc20Address, userAddress);
        console.log(`${userAddress}: ${fundingSummary(balance, deposit, decimals, erc20Address)}`);
        expect(
          balance,
          `fund ${userAddress} with >= ${formatUnits(deposit, decimals)} of ERC20 ${erc20Address} on EVM`,
        ).toBeGreaterThanOrEqual(deposit);

        const { gasLimit, maxFeePerGas } = vaultGasEnvelope(await ledgerOf(context), "withdraw");
        const gasBudget = BigInt(WITHDRAWALS) * gasLimit * maxFeePerGas;
        const vaultEth = await getEthBalance(rpcUrl, vaultAddress);
        console.log(
          `${vaultAddress}: ${fundingSummary(vaultEth, gasBudget, 18, "ETH")} (maximum gas fee of ${String(WITHDRAWALS)} withdrawals)`,
        );
        expect(
          vaultEth,
          `fund the vault's derived account ${vaultAddress} with >= ${formatEther(gasBudget)} ETH on EVM`,
        ).toBeGreaterThanOrEqual(gasBudget);
      },
      5 * MINUTE,
    );

    it(
      "wallets: both wallets sync and join the initialised vault as distinct identities",
      async () => {
        expect(BEARER_SEED, "the setup must resolve BEARER_SEED, the second wallet").not.toBe("");
        const userContext = await session.vaultContext();
        const bearerContext = await bearerSession.vaultContext();
        expect(bearerContext.identity.commitmentHex).not.toBe(userContext.identity.commitmentHex);
        expect(
          (await ledgerOf(userContext)).initialised,
          "run happy-day-e2e first: it initialises the vault",
        ).toBe(true);
      },
      15 * MINUTE,
    );

    it(
      "arrange: the user deposits every withdrawal's coin and hands one withdrawal's worth to the bearer",
      async () => {
        const erc20Address = requireEnv("ERC20_ADDRESS");
        const context = await session.vaultContext();
        const share = WITHDRAW_AMOUNT + (await vaultFeesOf(context, erc20Address)).withdraw;
        const { requestId } = await runDepositRoundTrip(session, {
          amount: BigInt(WITHDRAWALS) * share,
        });
        console.log(`deposit ${requestId} claimed`);

        const color = vaultTokenType(erc20Address, context.vaultContractAddress);
        const userWallet = await session.wallet();
        const bearerWallet = await bearerSession.wallet();
        const bearerState = await bearerWallet.facade.waitForSyncedState();
        const bearerBefore = bearerState.shielded.balances[color] ?? 0n;
        await explainDustSpendRejection("transfer to the bearer", () =>
          submitTransferTransaction(
            userWallet.facade,
            userWallet.keys,
            [
              {
                type: "shielded",
                outputs: [
                  { type: color, receiverAddress: bearerState.shielded.address, amount: share },
                ],
              },
            ],
            getMidnightNodeConfig(env).networkId,
          ),
        );
        const bearerAfter = await waitForFacadeState(
          bearerWallet.facade,
          (state) => (state.shielded.balances[color] ?? 0n) >= bearerBefore + share,
        );
        expect(bearerAfter.shielded.balances[color] ?? 0n).toBeGreaterThanOrEqual(
          bearerBefore + share,
        );
      },
      2 * POLL_TIMEOUT_MS + 15 * MINUTE,
    );

    it(
      `others: the user opens ${String(OTHER_WITHDRAWALS)} withdrawals, each started and sent`,
      async () => {
        const context = await session.vaultContext();
        for (let n = 1; n <= OTHER_WITHDRAWALS; n++) {
          const requestId = await explainDustSpendRejection(
            `other withdrawal ${String(n)}`,
            async () =>
              sendWithdraw(
                context,
                await startWithdraw(context, {
                  amount: WITHDRAW_AMOUNT,
                  destEvmAddress: requireEnv("EVM_USER_ADDRESS"),
                }),
              ),
          );
          otherRequestIds.push(requestId);
          console.log(
            `other withdrawal ${String(n)} of ${String(OTHER_WITHDRAWALS)}: ${requestId}`,
          );
        }

        const state = await ledgerOf(context);
        expect(state.sentRequests.size()).toBeGreaterThanOrEqual(BigInt(OTHER_WITHDRAWALS));
      },
      OTHER_WITHDRAWALS * 5 * MINUTE,
    );

    it(
      "start race: both wallets start a withdrawal against one state, and the starts take the next two nonces",
      async () => {
        const context = await session.vaultContext();
        const nextNonce = (await ledgerOf(context)).vaultNonces.read();

        const built = await racers();
        await explainDustSpendRejection("start race", () =>
          Promise.all(
            built.map(async ({ raced, context: wallet }) => {
              raced.inIndex = await startWithdraw(wallet, {
                amount: WITHDRAW_AMOUNT,
                destEvmAddress: requireEnv("EVM_USER_ADDRESS"),
              });
            }),
          ),
        );
        const { lastBuild, firstLanding } = raceBlocks(built);
        expect(lastBuild, "the starts' last build read a block below both landings").toBeLessThan(
          firstLanding,
        );

        const after = await ledgerOf(context);
        const nonces = pair.map((raced) => after.vaultNonces.lookup(startedIndex(raced)));
        expect([...nonces].sort((a, b) => (a < b ? -1 : 1))).toEqual([nextNonce, nextNonce + 1n]);
        expect(after.vaultNonces.read()).toBe(nextNonce + 2n);
        banner([`Both starts landed and took vault nonces ${nonces.map(String).join(" and ")}.`]);
      },
      15 * MINUTE,
    );

    it(
      "send race: both wallets send their withdrawal against one state, and both are stamped with the attested height",
      async () => {
        const context = await session.vaultContext();
        const height = (await ledgerOf(context)).lastSeen.read();

        const built = await racers();
        await explainDustSpendRejection("send race", () =>
          Promise.all(
            built.map(async ({ raced, context: wallet }) => {
              raced.requestId = await sendWithdraw(wallet, startedIndex(raced));
            }),
          ),
        );
        const { lastBuild, firstLanding } = raceBlocks(built);
        expect(lastBuild, "the sends' last build read a block below both landings").toBeLessThan(
          firstLanding,
        );

        const after = await ledgerOf(context);
        for (const raced of pair) {
          expect(after.lastSeen.lookup(requestIdBytes(sentId(raced)))).toBe(height);
        }
        expect(after.lastSeen.read()).toBe(height);
        banner([`Both sends landed: ${pair.map(sentId).join(" and ")}.`]);
      },
      15 * MINUTE,
    );

    it(
      "broadcast: every withdrawal of this file is signed by the MPC and mined in nonce order",
      async () => {
        const context = await session.vaultContext();
        const state = await ledgerOf(context);
        const requestIds = [...otherRequestIds, ...pair.map(sentId)];
        const byNonce = requestIds
          .map((requestId) => ({
            requestId,
            nonce: state.bidirectionalWithdrawMap.lookup(requestIdBytes(requestId)).txParams.nonce,
          }))
          .sort((a, b) => (a.nonce < b.nonce ? -1 : 1));

        for (const { requestId, nonce } of byNonce) {
          const transaction = await pollSignatureResponse(context, {
            requestId,
            intervalMs: 1000,
            timeoutMs: POLL_TIMEOUT_MS,
            expectedSigner: requireEnv("EVM_VAULT_ADDRESS"),
            requestsPath: VAULT_WITHDRAW_REQUESTS_PATH,
          });
          const receipt = await broadcastEvm(context, { transaction });
          expect(receipt.status, `the transfer of ${requestId} must succeed`).toBe(1);
          console.log(`nonce ${String(nonce)}: ${requestId} mined in ${receipt.hash}`);
        }
      },
      WITHDRAWALS * 3 * MINUTE + POLL_TIMEOUT_MS,
    );

    it(
      "attestations: the MPC attests both raced transfers as succeeded",
      async () => {
        const context = await session.vaultContext();
        for (const raced of pair) {
          raced.outcome = await pollRespondBidirectional(context, {
            requestId: sentId(raced),
            intervalMs: 1000,
            timeoutMs: POLL_TIMEOUT_MS,
            requestsPath: VAULT_WITHDRAW_REQUESTS_PATH,
          });
          expect(
            raced.outcome.succeeded,
            `the MPC must attest the ${raced.wallet}'s transfer as succeeded`,
          ).toBe(true);
        }
      },
      2 * POLL_TIMEOUT_MS + 5 * MINUTE,
    );

    it(
      "attestation race: both wallets record an attestation against one state, and the height rises to the higher",
      async () => {
        const context = await session.vaultContext();
        const before = (await ledgerOf(context)).lastSeen.read();
        const outcomes = pair.map(attestedOutcome);

        const built = await racers();
        await explainDustSpendRejection("attestation race", () =>
          Promise.all(
            built.map(({ raced, context: wallet }) =>
              recordAttestation(wallet, attestedOutcome(raced)),
            ),
          ),
        );
        const { lastBuild, firstLanding } = raceBlocks(built);
        expect(
          lastBuild,
          "the attestations' last build read a block below both landings",
        ).toBeLessThan(firstLanding);

        const after = await ledgerOf(context);
        for (const outcome of outcomes) {
          expect(after.attestations.member(outcome.event.requestId)).toBe(true);
        }
        const heights = outcomes.map((outcome) => outcome.event.blockHeight);
        expect(after.lastSeen.read()).toBe(
          [before, ...heights].reduce((high, height) => (height > high ? height : high)),
        );
      },
      15 * MINUTE,
    );

    it(
      "complete: each wallet settles its withdrawal, and neither request keeps a key",
      async () => {
        for (const raced of pair) {
          const wallet = await raced.session.vaultContext();
          await explainDustSpendRejection(`complete the ${raced.wallet}'s withdrawal`, () =>
            settleWithdraw(wallet, attestedOutcome(raced)),
          );
        }

        const state = await ledgerOf(await session.vaultContext());
        for (const raced of pair) {
          const requestId = requestIdBytes(sentId(raced));
          expect(state.lastSeen.member(requestId)).toBe(false);
          expect(state.sentRequests.member(requestId)).toBe(false);
          expect(state.attestations.member(requestId)).toBe(false);
          expect(state.vaultNonces.member(startedIndex(raced))).toBe(false);
        }
      },
      15 * MINUTE,
    );
  },
);

/**
 * The input index the start race gave `raced`.
 *
 * @param raced - A withdrawal of the raced pair.
 * @returns Its input index.
 * @throws {Error} If the start race has not run.
 */
function startedIndex(raced: RacedWithdrawal): bigint {
  if (raced.inIndex === undefined)
    throw new Error(`the ${raced.wallet}'s withdrawal never started`);
  return raced.inIndex;
}

/**
 * The request id the send race gave `raced`.
 *
 * @param raced - A withdrawal of the raced pair.
 * @returns Its request id.
 * @throws {Error} If the send race has not run.
 */
function sentId(raced: RacedWithdrawal): RequestIdHex {
  if (raced.requestId === undefined) throw new Error(`the ${raced.wallet}'s withdrawal never sent`);
  return raced.requestId;
}

/**
 * The MPC's attestation of `raced`'s transfer.
 *
 * @param raced - A withdrawal of the raced pair.
 * @returns The attested outcome.
 * @throws {Error} If the attestations stage has not run.
 */
function attestedOutcome(raced: RacedWithdrawal): RespondOutcome {
  if (raced.outcome === undefined)
    throw new Error(`the ${raced.wallet}'s transfer is not attested`);
  return raced.outcome;
}

/** A withdrawal of the raced pair with the context its race builds through. */
interface Racer {
  /** The raced withdrawal. */
  readonly raced: RacedWithdrawal;
  /** Its wallet's context, over a public data provider that fills {@link Racer.trace}. */
  readonly context: VaultContext;
  /** What the racer's public data provider saw. */
  readonly trace: RaceTrace;
}

/** The blocks one racer's public data provider saw in a race. */
interface RaceTrace {
  /** The height of every block a build read the vault's state at, until the racer's first landing. */
  readonly builtAt: number[];
  /** The height of the block each transaction of the racer landed in. */
  readonly landedAt: number[];
}

/**
 * `raced` with its wallet's context, rejoined over a public data provider that records into a
 * fresh {@link RaceTrace}.
 *
 * @param raced - A withdrawal of the raced pair.
 * @returns The racer.
 * @throws {Error} If the indexer holds no block a build read the vault at.
 */
async function racerOf(raced: RacedWithdrawal): Promise<Racer> {
  const context = await raced.session.vaultContext();
  const read = context.providers.publicDataProvider;
  const trace: RaceTrace = { builtAt: [], landedAt: [] };

  // Only a read of the vault pinned to a block by its hash counts as a build.
  const queryZSwapAndContractState: PublicDataProvider["queryZSwapAndContractState"] = async (
    address,
    config,
  ) => {
    const states = await read.queryZSwapAndContractState(address, config);
    if (
      address === context.vaultContractAddress &&
      config?.type === "blockHash" &&
      trace.landedAt.length === 0
    ) {
      const block = await read.queryBlock(config);
      if (block === null) throw new Error(`the indexer holds no block ${config.blockHash}`);
      trace.builtAt.push(block.height);
    }
    return states;
  };
  const watchForTxData: PublicDataProvider["watchForTxData"] = async (txId, options) => {
    const landed = await read.watchForTxData(txId, options);
    trace.landedAt.push(landed.blockHeight);
    return landed;
  };
  // Every other method resolves on `read` through the prototype chain.
  const publicDataProvider: PublicDataProvider = Object.assign(
    Object.create(read) as PublicDataProvider,
    { queryZSwapAndContractState, watchForTxData },
  );

  const providers = { ...context.providers, publicDataProvider };
  return {
    raced,
    context: {
      ...context,
      providers,
      vault: await joinVault(providers, context.vaultContractAddress, context.identity.secretKey),
    },
    trace,
  };
}

/**
 * The highest block a build of the race read the vault at, and the lowest block a transaction of
 * the race landed in.
 *
 * @param racers - The racers after their race.
 * @returns Both heights.
 * @throws {Error} If a racer built nothing, or landed other than one transaction.
 */
function raceBlocks(racers: readonly Racer[]): { lastBuild: number; firstLanding: number } {
  for (const { raced, trace } of racers) {
    if (trace.builtAt.length === 0) throw new Error(`the ${raced.wallet}'s race built nothing`);
    if (trace.landedAt.length !== 1) {
      throw new Error(
        `the ${raced.wallet}'s race landed ${String(trace.landedAt.length)} transactions, not one`,
      );
    }
  }
  return {
    lastBuild: Math.max(...racers.flatMap(({ trace }) => trace.builtAt)),
    firstLanding: Math.min(...racers.flatMap(({ trace }) => trace.landedAt)),
  };
}
