import {
  type AccountFunding,
  assertRootFunded,
  deriveWalletAddresses,
  formatDust,
  generateHexSeed,
  GENESIS_MINT_WALLET_SEED,
  getFaucetUrl,
  getMidnightNodeConfig,
  isLocalStandaloneNetwork,
  type MidnightNodeConfig,
  readAccountFunding,
  type WalletAddresses,
  WalletRegistry,
  WalletUnfundedError,
} from "@sig-net/midnight-contract-deploy";

import { optionalEnv, requireEnv } from "./e2e-env.ts";
import { appendRepoDotEnv } from "./env-file.ts";
import { banner, logSkip } from "./output.ts";
import {
  awaitWalletFeeReady,
  fundWalletsFromRoot,
  transferNightFromRoot,
  type WalletFundingRecipient,
} from "./wallet-funding.ts";

/**
 * One wallet role: its display label, the env var holding its seed, and the
 * shares of root's NIGHT the automatic split gives it (see {@link fundingShare}).
 */
export interface RoleWallet {
  readonly label: string;
  readonly envVar: string;
  readonly shares: bigint;
}

/** The funding root. Does no test work: it holds NIGHT, pays the roles out and keeps one share for its own fees. */
const ROOT: RoleWallet = { label: "root", envVar: "ROOT_SEED", shares: 1n };

/**
 * The role wallets funded from root, in setup order: `deployer` deploys the
 * signet + example contracts, `user` drives the example's circuits (and seeds
 * the derived EVM account identity), `mpc responder` is the fakenet
 * responder's fee-paying wallet (docker-compose interpolates its seed), and
 * `bearer` is the second SPENDING wallet of the bearer-transfer flow (it
 * pays its own withdraw fees). Receive-only test wallets (the fixed
 * `…42`/`…43` seeds) never pay anything and need no role here. The deployer
 * weighs three shares: it pays the vault's split deploy (a base transaction
 * plus batched maintenance updates) where every other role pays one or two.
 */
const CHILDREN: readonly RoleWallet[] = [
  { label: "deployer", envVar: "DEPLOYER_SEED", shares: 3n },
  { label: "user", envVar: "USER_SEED", shares: 1n },
  { label: "mpc responder", envVar: "MPC_RESPONDER_SEED", shares: 1n },
  { label: "bearer", envVar: "BEARER_SEED", shares: 1n },
];

/**
 * Format a wallet's three addresses as banner lines.
 *
 * @param label - The wallet's role name, e.g. `root`.
 * @param addresses - The wallet's unshielded, shielded and dust addresses.
 * @returns One banner line per address, under a heading line.
 */
function walletAddressLines(label: string, addresses: WalletAddresses): string[] {
  return [
    `${label} wallet addresses:`,
    `  NIGHT (unshielded): ${addresses.unshielded}`,
    `  shielded:           ${addresses.shielded}`,
    `  dust:               ${addresses.dust}`,
  ];
}

/**
 * Resolve every wallet seed: reuse the one in `.env` when present, otherwise
 * generate it (root on the local chain defaults to the genesis mint wallet),
 * populate the env accumulator, persist the newly-created seeds to `.env`
 * (append-only), and print each wallet's addresses. After this, ROOT_SEED,
 * DEPLOYER_SEED, USER_SEED, MPC_RESPONDER_SEED and BEARER_SEED are all set
 * in `env`.
 *
 * @param env - The suite's env accumulator (mutated with the resolved seeds).
 */
export function ensureWalletSeeds(env: NodeJS.ProcessEnv): void {
  const config = getMidnightNodeConfig(env);
  const generated: Record<string, string> = {};

  for (const role of [ROOT, ...CHILDREN]) {
    const existing = optionalEnv(env, role.envVar);
    let seed: string;
    if (existing !== undefined) {
      seed = existing;
      logSkip(`resolve ${role.label} seed`, `${role.envVar} is set: reusing it`);
    } else {
      seed =
        role === ROOT && isLocalStandaloneNetwork(config.networkId)
          ? GENESIS_MINT_WALLET_SEED
          : generateHexSeed();
      env[role.envVar] = seed;
      generated[role.envVar] = seed;
      console.log(`generated ${role.label} seed -> ${role.envVar} (persisted to .env)`);
    }
    banner(walletAddressLines(role.label, deriveWalletAddresses(seed, config)));
  }

  if (Object.keys(generated).length > 0) {
    appendRepoDotEnv(
      generated,
      "test-harness setup: generated wallet seeds (root/deployer/user/mpc responder/bearer)",
    );
  }
}

/**
 * Log a wallet's measured balances and NIGHT address.
 *
 * @param label - The wallet's role name, e.g. `root`.
 * @param funding - The wallet's read NIGHT/DUST balances and addresses.
 */
function logFundingBalance(label: string, funding: AccountFunding): void {
  console.log(
    `${label}: NIGHT ${String(funding.night)} base units, ${formatDust(funding.dust)} DUST (${funding.addresses.unshielded})`,
  );
}

/**
 * One share of root's NIGHT: the balance divided across the shares of the
 * children that need funding plus root's own, so the split adapts to however
 * much the faucet delivered.
 *
 * @param rootNight - Root's current NIGHT balance, in base units.
 * @param unfunded - The children that still need funding.
 * @returns The NIGHT one share is worth, in base units.
 */
export function fundingShare(rootNight: bigint, unfunded: readonly RoleWallet[]): bigint {
  return rootNight / unfunded.reduce((sum, role) => sum + role.shares, ROOT.shares);
}

/**
 * The NIGHT to transfer to one child. `FUND_CHILD_NIGHT` (base units) pins it
 * for every child. Otherwise the child receives its shares of root's balance.
 *
 * @param env - The suite's env accumulator, read for `FUND_CHILD_NIGHT`.
 * @param share - The NIGHT one share is worth (see {@link fundingShare}).
 * @param child - The child to fund.
 * @returns The NIGHT amount to send the child, in base units.
 * @throws {Error} If `FUND_CHILD_NIGHT` is set to anything but a non-negative integer.
 */
export function perChildAmount(env: NodeJS.ProcessEnv, share: bigint, child: RoleWallet): bigint {
  const override = optionalEnv(env, "FUND_CHILD_NIGHT");
  if (override === undefined) return share * child.shares;
  if (!/^\d+$/.test(override)) {
    throw new Error(
      `FUND_CHILD_NIGHT must be a non-negative integer in NIGHT base units, got "${override}".`,
    );
  }
  return BigInt(override);
}

/**
 * Root preflight, surfacing {@link WalletUnfundedError}'s stop message before rethrowing.
 *
 * @param wallets - The registry holding the root wallet.
 * @param rootSeed - Root's seed, hex or mnemonic.
 * @param faucetUrl - Faucet URL for the stop message, when one is known.
 * @returns Root's read NIGHT/DUST balances and addresses.
 * @throws {WalletUnfundedError} When root holds too little to fund the children.
 */
async function preflightRoot(
  wallets: WalletRegistry,
  rootSeed: string,
  faucetUrl: string | undefined,
): Promise<AccountFunding> {
  try {
    return await assertRootFunded(wallets, rootSeed, faucetUrl);
  } catch (error) {
    if (error instanceof WalletUnfundedError) {
      banner(["ROOT WALLET NEEDS FUNDING: stopping here", "", ...error.message.split("\n")]);
    }
    throw error;
  }
}

/** The environment variable that bounds how many wallets the funding step holds open at once. */
export const WALLET_SYNC_CONCURRENCY_ENV_VAR = "WALLET_SYNC_CONCURRENCY";

/**
 * How many wallets the funding step may hold open at once, for an indexer that caps the
 * websocket connections of one key.
 *
 * @param env - The suite's env accumulator, read for `WALLET_SYNC_CONCURRENCY`.
 * @returns The bound, or undefined when the variable is unset.
 * @throws {Error} If `WALLET_SYNC_CONCURRENCY` is set to anything but a positive integer.
 */
export function walletSyncConcurrency(env: NodeJS.ProcessEnv): number | undefined {
  const raw = optionalEnv(env, WALLET_SYNC_CONCURRENCY_ENV_VAR);
  if (raw === undefined) return undefined;
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new Error(`${WALLET_SYNC_CONCURRENCY_ENV_VAR} must be a positive integer, got "${raw}".`);
  }
  return Number(raw);
}

/**
 * Split `items` into consecutive groups of at most `size`.
 *
 * @param items - The items to split, in order.
 * @param size - The most items a group holds.
 * @returns The groups, in order.
 */
export function groupsOf<T>(items: readonly T[], size: number): T[][] {
  const groups: T[][] = [];
  for (let start = 0; start < items.length; start += size) {
    groups.push(items.slice(start, start + size));
  }
  return groups;
}

/**
 * Run `run` against `resource`, then close it. When `run` fails, a close failure is logged and
 * `run`'s error is the one thrown.
 *
 * @param resource - What `run` uses, closed once `run` settles.
 * @param run - The work to do with `resource`.
 * @throws {Error} Whatever `run` throws, else whatever `resource.close()` throws.
 */
export async function runThenClose<R extends { close(): Promise<void> }>(
  resource: R,
  run: (resource: R) => Promise<void>,
): Promise<void> {
  try {
    await run(resource);
  } catch (error) {
    try {
      await resource.close();
    } catch (closeError) {
      console.error("close failed after an earlier failure:", closeError);
    }
    throw error;
  }
  await resource.close();
}

/**
 * Fund the role wallets with at most `limit` wallets open at any moment: the children are
 * inspected a group at a time, root then pays every empty child while it alone is open, and the
 * paid children are brought to fee-ready a group at a time. A group's wallets sync side by side,
 * and each group's registry closes before the next opens.
 *
 * @param env - The resolved wallet seeds and optional transfer amount.
 * @param config - The node configuration every registry opens against.
 * @param limit - The most wallets open at once.
 * @throws {WalletUnfundedError} If a required transfer has an unfunded root.
 * @throws {Error} If a balance read, a transfer or a fee-ready wait fails.
 */
async function ensureWalletsFundedInGroups(
  env: NodeJS.ProcessEnv,
  config: MidnightNodeConfig,
  limit: number,
): Promise<void> {
  const inRegistry = (run: (wallets: WalletRegistry) => Promise<void>): Promise<void> =>
    runThenClose(new WalletRegistry(config, env), run);

  const transfers: RoleWallet[] = [];
  for (const group of groupsOf(CHILDREN, limit)) {
    await inRegistry(async (wallets) => {
      const inspected = await Promise.all(
        group.map(async (child) => ({
          child,
          funding: await readAccountFunding(wallets, requireEnv(env, child.envVar), child.label),
        })),
      );
      for (const { child, funding } of inspected) {
        logFundingBalance(child.label, funding);
        if (funding.night === 0n && funding.dust === 0n) transfers.push(child);
      }
    });
  }
  if (transfers.length === 0) {
    console.log("root: no NIGHT transfers required, funding check skipped");
    return;
  }

  await inRegistry(async (wallets) => {
    const rootSeed = requireEnv(env, ROOT.envVar);
    const root = await preflightRoot(wallets, rootSeed, getFaucetUrl(env, config.networkId));
    const share = fundingShare(root.night, transfers);
    const plan = transfers.map((child) => ({
      seed: requireEnv(env, child.envVar),
      label: child.label,
      amount: perChildAmount(env, share, child),
    }));
    const total = plan.reduce((sum, transfer) => sum + transfer.amount, 0n);
    if (total > root.night) {
      throw new Error(
        `NIGHT transfers require ${String(total)} base units, root holds ${String(root.night)}`,
      );
    }
    console.log(
      `root funding plan: transfers ${String(total)} NIGHT base units, reserve ${String(root.night - total)} NIGHT base units`,
    );
    await transferNightFromRoot(wallets, rootSeed, plan);
  });

  for (const group of groupsOf(transfers, limit)) {
    await inRegistry(async (wallets) => {
      await Promise.all(
        group.map((child) =>
          awaitWalletFeeReady(wallets, requireEnv(env, child.envVar), child.label),
        ),
      );
    });
  }
}

/**
 * Inspect child balances before opening the funding root. Transaction submission checks the actual fee requirement.
 * With `WALLET_SYNC_CONCURRENCY` set, the step opens its own registries, holding at most that
 * many wallets open at once, and leaves `wallets` untouched.
 *
 * @param env - The resolved wallet seeds, optional transfer amount and optional open-wallet bound.
 * @param wallets - The registry that keeps each wallet synchronised.
 * @throws {WalletUnfundedError} If a required transfer has an unfunded root.
 * @throws {Error} If a balance read or transfer fails, or `WALLET_SYNC_CONCURRENCY` is malformed.
 */
export async function ensureWalletsFunded(
  env: NodeJS.ProcessEnv,
  wallets: WalletRegistry,
): Promise<void> {
  const limit = walletSyncConcurrency(env);
  if (limit !== undefined) {
    await ensureWalletsFundedInGroups(env, wallets.config, limit);
    return;
  }
  const transfers: RoleWallet[] = [];
  for (const child of CHILDREN) {
    const funding: AccountFunding = await readAccountFunding(
      wallets,
      requireEnv(env, child.envVar),
      child.label,
    );
    logFundingBalance(child.label, funding);
    if (funding.night > 0n || funding.dust > 0n) {
      console.log(
        `${child.label}: NIGHT transfer skipped. The transaction fee check determines required DUST and registers existing NIGHT if needed.`,
      );
    } else {
      transfers.push(child);
    }
  }
  if (transfers.length === 0) {
    console.log("root: no NIGHT transfers required, funding check skipped");
    return;
  }

  // Read each empty child again just before opening root: one funded since the first read
  // needs no NIGHT, and when none is left root is never opened.
  const unfunded: RoleWallet[] = [];
  for (const child of transfers) {
    const funding: AccountFunding = await readAccountFunding(
      wallets,
      requireEnv(env, child.envVar),
      child.label,
    );
    if (funding.night > 0n || funding.dust > 0n) {
      logFundingBalance(child.label, funding);
      console.log(`${child.label}: balance changed, NIGHT transfer skipped`);
      continue;
    }
    unfunded.push(child);
  }
  if (unfunded.length === 0) return;

  const root: AccountFunding = await preflightRoot(
    wallets,
    requireEnv(env, ROOT.envVar),
    getFaucetUrl(env, wallets.config.networkId),
  );
  const share: bigint = fundingShare(root.night, transfers);
  const total: bigint = transfers.reduce(
    (sum: bigint, role: RoleWallet): bigint => sum + perChildAmount(env, share, role),
    0n,
  );
  if (total > root.night)
    throw new Error(
      `NIGHT transfers require ${String(total)} base units, root holds ${String(root.night)}`,
    );
  console.log(
    `root funding plan: transfers ${String(total)} NIGHT base units, reserve ${String(root.night - total)} NIGHT base units`,
  );
  const recipients: WalletFundingRecipient[] = unfunded.map(
    (child: RoleWallet): WalletFundingRecipient => ({
      seed: requireEnv(env, child.envVar),
      label: child.label,
      amount: perChildAmount(env, share, child),
    }),
  );
  await fundWalletsFromRoot(wallets, requireEnv(env, ROOT.envVar), recipients);
}
