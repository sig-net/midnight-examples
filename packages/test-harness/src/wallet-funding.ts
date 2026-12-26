import {
  deriveAddresses,
  deriveWalletAddresses,
  ensureFeeReady,
  type FacadeState,
  formatDust,
  type RegisteredWallet,
  transferNightOutputs,
  type WalletRegistry,
  walletRegistryKey,
} from "@sig-net/midnight-contract-deploy";
import { isAwaiting, waitForFacadeState } from "@sig-net/midnight-examples-lib";

import { explainDustSpendRejection } from "./steps.ts";

// Every funding wait's deadline. A transfer is proven, balanced, finalised and
// then seen by the receiving wallets' sync, which takes over two minutes on a
// shared CI runner while their registrations are proving.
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
 * Fund the plan's empty wallets with ONE root transfer, then bring every planned
 * wallet to fee-ready with bounded concurrent registrations and DUST waits. A
 * wallet already holding DUST is left alone and one holding NIGHT is only
 * registered; root is opened only when some wallet needs NIGHT. All started
 * confirmations settle before return, including on failure. The caller owns the
 * registry lifecycle and must give this call exclusive use of its funding wallets.
 *
 * @param wallets - Registry shared by the root and recipients.
 * @param rootSeed - Fee-ready funding wallet's seed.
 * @param recipients - Funding plan.
 * @param concurrency - Maximum simultaneous child confirmations.
 * @returns Number of wallets the root transfer paid NIGHT.
 * @throws {Error} If the plan is invalid or the transfer or any confirmation fails.
 */
export async function fundWalletsFromRoot(
  wallets: WalletRegistry,
  rootSeed: string,
  recipients: readonly WalletFundingRecipient[],
  concurrency = 4,
): Promise<number> {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new Error("funding concurrency must be a positive integer");
  }
  const seen = new Set<string>([walletRegistryKey(rootSeed)]);
  const toConfirm: RegisteredWallet[] = [];
  const toPay: { recipient: WalletFundingRecipient; child: RegisteredWallet }[] = [];
  for (const recipient of recipients) {
    const key: string = walletRegistryKey(recipient.seed);
    if (seen.has(key)) throw new Error(`duplicate funding wallet: ${recipient.label}`);
    seen.add(key);
    assertPositiveNightAmount(recipient.label, recipient.amount);
    const child: RegisteredWallet = await wallets.wallet(recipient.seed, recipient.label);
    const state: FacadeState = await waitForFacadeState(child.facade, () => true, FUNDING_WAIT_MS);
    if (state.dust.balance(new Date()) > 0n) continue;
    if (!Object.values(state.unshielded.balances).some((amount) => amount > 0n)) {
      toPay.push({ recipient, child });
    }
    toConfirm.push(child);
  }

  if (toPay.length > 0) {
    const root: RegisteredWallet = await wallets.wallet(rootSeed, "root");
    const rootState: FacadeState = await waitForFacadeState(
      root.facade,
      (snapshot) => !snapshot.lifecycle.some(isAwaiting),
      FUNDING_WAIT_MS,
    );
    for (const { recipient } of toPay) {
      console.log(`${recipient.label}: transferring ${String(recipient.amount)} NIGHT base units`);
    }
    await explainDustSpendRejection(
      `fund ${toPay.map(({ recipient }) => recipient.label).join(", ")}`,
      () =>
        transferNightOutputs(
          root.facade,
          root.keys,
          rootState,
          toPay.map(({ recipient, child }) => ({
            toUnshieldedAddress: deriveAddresses(child.keys, wallets.config.networkId).unshielded,
            amount: recipient.amount,
          })),
          wallets.config.networkId,
        ),
    );
  }

  // Different wallets hold no shared coins, so their registrations and DUST waits overlap.
  const failures: Error[] = [];
  const queue: RegisteredWallet[] = [...toConfirm];
  const worker = async (): Promise<void> => {
    for (let child = queue.shift(); child !== undefined; child = queue.shift()) {
      if (failures.length > 0) return;
      const label: string = child.label;
      await explainDustSpendRejection(`fund ${label}`, () => confirmFeeReady(wallets, child)).catch(
        (error: unknown) => {
          failures.push(error instanceof Error ? error : new Error(String(error)));
        },
      );
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, toConfirm.length) }, worker));
  const failure: Error | undefined = failures[0];
  if (failures.length === 1 && failure !== undefined) throw failure;
  if (failures.length > 1) throw new AggregateError(failures, "wallet funding failed");
  return toPay.length;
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
 * Send every transfer from root in ONE transaction, opening the root wallet alone: every
 * receiving address is derived from its seed, so the receiving wallets stay closed.
 *
 * @param wallets - Registry to open the root wallet in.
 * @param rootSeed - Fee-ready funding wallet's seed.
 * @param transfers - The transfers to make, one output each.
 * @throws {Error} If an amount is not positive (checked before root opens), the transfer fails,
 *   or root's pending coins do not settle in time.
 */
export async function transferNightFromRoot(
  wallets: WalletRegistry,
  rootSeed: string,
  transfers: readonly RootTransfer[],
): Promise<void> {
  for (const transfer of transfers) assertPositiveNightAmount(transfer.label, transfer.amount);
  if (transfers.length === 0) return;
  const root: RegisteredWallet = await wallets.wallet(rootSeed, "root");
  const rootState: FacadeState = await waitForFacadeState(
    root.facade,
    (snapshot) => !snapshot.lifecycle.some(isAwaiting),
    FUNDING_WAIT_MS,
  );
  for (const transfer of transfers) {
    console.log(`${transfer.label}: transferring ${String(transfer.amount)} NIGHT base units`);
  }
  await explainDustSpendRejection(
    `fund ${transfers.map((transfer) => transfer.label).join(", ")}`,
    () =>
      transferNightOutputs(
        root.facade,
        root.keys,
        rootState,
        transfers.map((transfer) => ({
          toUnshieldedAddress: deriveWalletAddresses(transfer.seed, wallets.config).unshielded,
          amount: transfer.amount,
        })),
        wallets.config.networkId,
      ),
  );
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
