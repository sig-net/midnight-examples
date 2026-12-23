import {
  deriveAddresses,
  deriveWalletAddresses,
  ensureFeeReady,
  type FacadeState,
  formatDust,
  type RegisteredWallet,
  transferNight,
  type WalletRegistry,
  walletRegistryKey,
} from "@sig-net/midnight-contract-deploy";
import { isAwaiting, waitForFacadeState } from "@sig-net/midnight-examples-lib";

import { explainDustSpendRejection } from "./steps.ts";

// Every funding wait's deadline. A transfer is proven, balanced, finalised and
// then seen by the receiving wallet's sync, which takes over two minutes on a
// shared CI runner while the next transfers are proving.
const FUNDING_WAIT_MS = 300_000;

function assertPositiveNightAmount(label: string, amount: bigint): void {
  if (amount <= 0n) throw new Error(`NIGHT amount must be positive: ${label}`);
}

/** A wallet to make fee-ready, transferring NIGHT only when it has neither NIGHT nor DUST. */
export interface WalletFundingRecipient {
  /** Seed accepted by the SDK's wallet registry. */
  readonly seed: string;
  /** Public label used in progress and error messages. */
  readonly label: string;
  /** NIGHT base units to send if the wallet is empty. */
  readonly amount: bigint;
}

async function confirmFeeReady(wallets: WalletRegistry, child: RegisteredWallet): Promise<void> {
  const state: FacadeState = await waitForFacadeState(
    child.facade,
    (snapshot) =>
      Object.values(snapshot.unshielded.balances).some((amount) => amount > 0n) ||
      snapshot.dust.balance(new Date()) > 0n,
    FUNDING_WAIT_MS,
  );
  const dust: bigint = await ensureFeeReady(
    child.facade,
    child.keys,
    state,
    wallets.config.networkId,
  );
  console.log(`${child.label}: funding ready, ${formatDust(dust)} DUST`);
}

/**
 * Serialise root transfers while overlapping bounded child registrations and DUST waits.
 * All started confirmations settle before return, including on failure. The caller owns
 * the registry lifecycle and must give this call exclusive use of its funding wallets.
 *
 * @param wallets - Registry shared by the root and recipients.
 * @param rootSeed - Fee-ready funding wallet's seed.
 * @param recipients - Funding plan, optionally produced lazily after inspecting balances.
 * @param concurrency - Maximum simultaneous child confirmations.
 * @returns Number of NIGHT transfers submitted.
 * @throws {Error} If the plan is invalid or any transfer or confirmation fails.
 */
export async function fundWalletsFromRoot(
  wallets: WalletRegistry,
  rootSeed: string,
  recipients: Iterable<WalletFundingRecipient> | AsyncIterable<WalletFundingRecipient>,
  concurrency = 4,
): Promise<number> {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new Error("funding concurrency must be a positive integer");
  }
  const seen = new Set<string>([walletRegistryKey(rootSeed)]);
  const pending = new Set<Promise<void>>();
  const failures: Error[] = [];
  let transferred = 0;
  try {
    for await (const recipient of recipients) {
      if (pending.size >= concurrency) await Promise.race(pending);
      if (failures.length > 0) break;
      const key: string = walletRegistryKey(recipient.seed);
      if (seen.has(key)) throw new Error(`duplicate funding wallet: ${recipient.label}`);
      seen.add(key);
      assertPositiveNightAmount(recipient.label, recipient.amount);
      const child: RegisteredWallet = await wallets.wallet(recipient.seed, recipient.label);
      const state: FacadeState = await waitForFacadeState(
        child.facade,
        () => true,
        FUNDING_WAIT_MS,
      );
      if (state.dust.balance(new Date()) > 0n) continue;
      if (!Object.values(state.unshielded.balances).some((amount) => amount > 0n)) {
        const root: RegisteredWallet = await wallets.wallet(rootSeed, "root");
        const rootState: FacadeState = await waitForFacadeState(
          root.facade,
          (snapshot) => !snapshot.lifecycle.some(isAwaiting),
          FUNDING_WAIT_MS,
        );
        if (failures.length > 0) break;
        console.log(
          `${recipient.label}: transferring ${String(recipient.amount)} NIGHT base units`,
        );
        await explainDustSpendRejection(`fund ${recipient.label}`, () =>
          transferNight(
            root.facade,
            root.keys,
            rootState,
            deriveAddresses(child.keys, wallets.config.networkId).unshielded,
            wallets.config.networkId,
            recipient.amount,
          ),
        );
        transferred += 1;
      }
      // Observe failures at creation and drain started work before callers close their registry.
      const confirmation: Promise<void> = explainDustSpendRejection(`fund ${recipient.label}`, () =>
        confirmFeeReady(wallets, child),
      )
        .catch((error: unknown) => {
          failures.push(error instanceof Error ? error : new Error(String(error)));
        })
        .finally(() => {
          pending.delete(confirmation);
        });
      pending.add(confirmation);
    }
  } catch (error) {
    failures.push(error instanceof Error ? error : new Error(String(error)));
  } finally {
    await Promise.all(pending);
  }
  const failure: Error | undefined = failures[0];
  if (failures.length === 1 && failure !== undefined) throw failure;
  if (failures.length > 1) throw new AggregateError(failures, "wallet funding failed");
  return transferred;
}

/** One NIGHT transfer the root wallet makes. */
export interface RootTransfer {
  /** Seed of the receiving wallet, read for its unshielded address only. */
  readonly seed: string;
  /** Public label used in progress and error messages. */
  readonly label: string;
  /** NIGHT base units to send. */
  readonly amount: bigint;
}

/**
 * Send each transfer from root, one after another, opening the root wallet alone: every
 * receiving address is derived from its seed, so the receiving wallets stay closed.
 *
 * @param wallets - Registry to open the root wallet in.
 * @param rootSeed - Fee-ready funding wallet's seed.
 * @param transfers - The transfers to make, in order.
 * @throws {Error} If an amount is not positive (checked before root opens), a transfer fails, or
 *   root's pending coins do not settle in time.
 */
export async function transferNightFromRoot(
  wallets: WalletRegistry,
  rootSeed: string,
  transfers: readonly RootTransfer[],
): Promise<void> {
  for (const transfer of transfers) assertPositiveNightAmount(transfer.label, transfer.amount);
  const root: RegisteredWallet = await wallets.wallet(rootSeed, "root");
  for (const transfer of transfers) {
    // Each transfer spends the change of the one before it.
    const rootState: FacadeState = await waitForFacadeState(
      root.facade,
      (snapshot) => !snapshot.lifecycle.some(isAwaiting),
      FUNDING_WAIT_MS,
    );
    console.log(`${transfer.label}: transferring ${String(transfer.amount)} NIGHT base units`);
    await explainDustSpendRejection(`fund ${transfer.label}`, () =>
      transferNight(
        root.facade,
        root.keys,
        rootState,
        deriveWalletAddresses(transfer.seed, wallets.config).unshielded,
        wallets.config.networkId,
        transfer.amount,
      ),
    );
  }
}

/**
 * Open one wallet, wait for its NIGHT or DUST to arrive and bring it to fee-ready.
 *
 * @param wallets - Registry to open the wallet in.
 * @param seed - The wallet's seed.
 * @param label - Public label used in progress and error messages.
 * @throws {Error} If no balance arrives in time, or DUST never appears after registration.
 */
export async function awaitWalletFeeReady(
  wallets: WalletRegistry,
  seed: string,
  label: string,
): Promise<void> {
  const child: RegisteredWallet = await wallets.wallet(seed, label);
  await explainDustSpendRejection(`fund ${label}`, () => confirmFeeReady(wallets, child));
}
