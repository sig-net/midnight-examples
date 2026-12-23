// The setup steps on the Tron chain: the USDT-like and the plain test TRC-20, the test ERC-4626
// over the USDT-like one, the lend pair and factor defaults, the tokens the vault lists, the
// vault's and the user's derived Tron accounts, and their funding.

import {
  bytesToHex,
  deriveTronAddress,
  tronAddressFromBase58,
  tronAddressFromEvm,
} from "@sig-net/midnight";
import {
  appendRepoDotEnv,
  logSkip,
  optionalEnv,
  requireEnv,
} from "@sig-net/midnight-examples-test-harness";
import { deriveVaultTronAddress } from "@sig-net/midnight-examples-tron-vault-contract";
import { address20Hex } from "@sig-net/midnight-examples-tron-vault-deploy";

import { TEST_ERC4626_ABI, TEST_ERC4626_BYTECODE } from "./test-erc4626.ts";
import { TEST_TRC20_ABI, TEST_TRC20_BYTECODE } from "./test-trc20.ts";
import { resolveTronFunder } from "./tron-context.ts";
import {
  deployTronContract,
  getTrc20Balance,
  getTrxBalance,
  sendTrc20,
  sendTrx,
  TRON_TX_TIMEOUT_MS,
  waitForTronTransaction,
} from "./tron-http.ts";
import { resolveUserIdentity } from "./vault-identity.ts";

/**
 * Default `TRON_RPC_URL` to the local docker compose `tron` service when unset, so a fresh
 * clone runs with an empty environment. Any other Tron node must be set explicitly.
 *
 * @param env - The suite's env accumulator.
 */
export function defaultTronRpcUrl(env: NodeJS.ProcessEnv): void {
  if (env.TRON_RPC_URL) return;
  env.TRON_RPC_URL = "http://127.0.0.1:9090";
  console.log(`defaulted TRON_RPC_URL=${env.TRON_RPC_URL} (the local docker compose tron service)`);
}

/**
 * Deploy the USDT-like test TRC-20 (`contracts/TestTrc20.sol`, its `transfer` returning false as
 * Tron USDT's does) as `TRON_USDT_ADDRESS`, unless one is set, and append a deployed one to
 * `.env`.
 *
 * @param env - The suite's env accumulator.
 * @throws {Error} If the deploy is refused or does not land.
 */
export async function ensureUsdtLikeTestTrc20(env: NodeJS.ProcessEnv): Promise<void> {
  if (env.TRON_USDT_ADDRESS) {
    logSkip("deploy USDT-like test TRC-20", `TRON_USDT_ADDRESS is set (${env.TRON_USDT_ADDRESS})`);
    return;
  }
  env.TRON_USDT_ADDRESS = await deployTestTrc20(env, true);
  console.log(`deployed the USDT-like test TRC-20 at TRON_USDT_ADDRESS=${env.TRON_USDT_ADDRESS}`);
  appendDeployedTronContract(env, "TRON_USDT_ADDRESS");
}

/**
 * Deploy the plain test TRC-20 (`contracts/TestTrc20.sol`, its `transfer` returning true) as
 * `TRC20_ADDRESS`, unless one is set, and append a deployed one to `.env`.
 *
 * @param env - The suite's env accumulator.
 * @throws {Error} If the deploy is refused or does not land.
 */
export async function ensurePlainTestTrc20(env: NodeJS.ProcessEnv): Promise<void> {
  if (env.TRC20_ADDRESS) {
    logSkip("deploy plain test TRC-20", `TRC20_ADDRESS is set (${env.TRC20_ADDRESS})`);
    return;
  }
  env.TRC20_ADDRESS = await deployTestTrc20(env, false);
  console.log(`deployed the plain test TRC-20 at TRC20_ADDRESS=${env.TRC20_ADDRESS}`);
  appendDeployedTronContract(env, "TRC20_ADDRESS");
}

/**
 * Append the Tron contract this run deployed under `key` to the repo-root `.env`, so that the
 * next run on the kept Tron node skips its deploy and the kept vault still lists it.
 *
 * @param env - The suite's env accumulator, holding the deployed address under `key`.
 * @param key - The env-var naming the deployed contract.
 * @throws {Error} If `key` is unset in `env`.
 */
export function appendDeployedTronContract(env: NodeJS.ProcessEnv, key: string): void {
  appendRepoDotEnv(
    { [key]: requireEnv(env, key) },
    `appended by the tron-vault setup (${new Date().toISOString()}): ${key} deployed`,
  );
}

const TEST_TRC20_SUPPLY = 10n ** 15n;

/**
 * Deploy a test TRC-20 (`contracts/TestTrc20.sol`) from the funder, which holds its whole supply.
 *
 * @param env - The suite's env accumulator (reads `TRON_RPC_URL` and the funder).
 * @param usdtLike - Whether its `transfer` returns false, as Tron USDT's does.
 * @returns The token's 20-byte form as lowercased 0x hex.
 * @throws {Error} If the deploy is refused or does not land.
 */
export async function deployTestTrc20(env: NodeJS.ProcessEnv, usdtLike: boolean): Promise<string> {
  const rpcUrl = requireEnv(env, "TRON_RPC_URL");
  const funder = await resolveTronFunder(env);
  const supplyWord = TEST_TRC20_SUPPLY.toString(16).padStart(64, "0");
  const usdtLikeWord = (usdtLike ? 1n : 0n).toString(16).padStart(64, "0");
  const { address, txid } = await deployTronContract(
    rpcUrl,
    funder,
    "TestTrc20",
    TEST_TRC20_ABI,
    TEST_TRC20_BYTECODE + supplyWord + usdtLikeWord,
  );
  const info = await waitForTronTransaction(rpcUrl, txid, TRON_TX_TIMEOUT_MS);
  if (info.receiptResult !== "SUCCESS") {
    throw new Error(`the test TRC-20 deploy ran ${info.receiptResult}`);
  }
  return `0x${bytesToHex(address.slice(1))}`;
}

/**
 * Deploy the test ERC-4626 (`contracts/TestErc4626.sol`: 18-decimal shares over the 6-decimal
 * `TRON_USDT_ADDRESS`) as `TRON_LEND_SHARE_TOKEN`, unless one is set, and append a deployed one
 * to `.env`.
 *
 * @param env - The suite's env accumulator.
 * @throws {Error} If `TRON_USDT_ADDRESS` is unset, or the deploy is refused or does not land.
 */
export async function ensureTestErc4626(env: NodeJS.ProcessEnv): Promise<void> {
  if (env.TRON_LEND_SHARE_TOKEN) {
    logSkip("deploy test ERC-4626", `TRON_LEND_SHARE_TOKEN is set (${env.TRON_LEND_SHARE_TOKEN})`);
    return;
  }
  const rpcUrl = requireEnv(env, "TRON_RPC_URL");
  const funder = await resolveTronFunder(env);
  const assetWord = address20Hex(requireEnv(env, "TRON_USDT_ADDRESS")).slice(2).padStart(64, "0");
  const { address, txid } = await deployTronContract(
    rpcUrl,
    funder,
    "TestErc4626",
    TEST_ERC4626_ABI,
    TEST_ERC4626_BYTECODE + assetWord,
  );
  const info = await waitForTronTransaction(rpcUrl, txid, TRON_TX_TIMEOUT_MS);
  if (info.receiptResult !== "SUCCESS") {
    throw new Error(`the test ERC-4626 deploy ran ${info.receiptResult}`);
  }
  env.TRON_LEND_SHARE_TOKEN = `0x${bytesToHex(address.slice(1))}`;
  console.log(`deployed the test ERC-4626 at TRON_LEND_SHARE_TOKEN=${env.TRON_LEND_SHARE_TOKEN}`);
  appendDeployedTronContract(env, "TRON_LEND_SHARE_TOKEN");
}

// The test ERC-4626's shares carry 12 decimals more than its asset.
const TEST_SHARE_FACTOR = 10n ** 12n;

// One plain test token coin is 1000 base units.
const TEST_PLAIN_TOKEN_FACTOR = 1000n;

// One USDT-like coin: a smaller supply would mint almost no share coin units.
const TEST_LEND_MIN_SUPPLY = 1_000_000n;

/**
 * Default the lend pair to `TRON_USDT_ADDRESS` under `TRON_LEND_SHARE_TOKEN` with a minimum
 * supply of one token (`TRON_LEND_UNDERLYING`, `TRON_LEND_MIN_SUPPLY`), and `TRON_TOKEN_FACTORS`
 * to the share token at 10^12 and the plain test token `TRC20_ADDRESS` at 1000, keeping each
 * variable already set.
 *
 * @param env - The suite's env accumulator.
 * @throws {Error} If `TRON_LEND_SHARE_TOKEN` is unset, `TRON_USDT_ADDRESS` is unset while
 *   `TRON_LEND_UNDERLYING` is, or `TRC20_ADDRESS` is unset while `TRON_TOKEN_FACTORS` is.
 */
export function ensureTronLendDefaults(env: NodeJS.ProcessEnv): void {
  const shareToken = requireEnv(env, "TRON_LEND_SHARE_TOKEN");
  env.TRON_LEND_UNDERLYING =
    optionalEnv(env, "TRON_LEND_UNDERLYING") ?? requireEnv(env, "TRON_USDT_ADDRESS");
  env.TRON_LEND_MIN_SUPPLY =
    optionalEnv(env, "TRON_LEND_MIN_SUPPLY") ?? String(TEST_LEND_MIN_SUPPLY);
  env.TRON_TOKEN_FACTORS =
    optionalEnv(env, "TRON_TOKEN_FACTORS") ??
    JSON.stringify({
      [shareToken]: String(TEST_SHARE_FACTOR),
      [requireEnv(env, "TRC20_ADDRESS")]: String(TEST_PLAIN_TOKEN_FACTOR),
    });
  console.log(
    `lend pair ${env.TRON_LEND_UNDERLYING} -> ${shareToken}, TRON_LEND_MIN_SUPPLY=` +
      `${env.TRON_LEND_MIN_SUPPLY}, TRON_TOKEN_FACTORS=${env.TRON_TOKEN_FACTORS}`,
  );
}

/**
 * Default `TRON_ALLOWED_TOKENS`, the TRC-20s `addAllowedToken` lists, to the plain test token, the
 * USDT token and the lend share token, each once.
 *
 * @param env - The suite's env accumulator (reads `TRC20_ADDRESS`, `TRON_USDT_ADDRESS` and
 *   `TRON_LEND_SHARE_TOKEN`).
 * @throws {Error} If one of the three is unset or is not a TRC-20 address.
 */
export function ensureTronAllowedTokens(env: NodeJS.ProcessEnv): void {
  if (env.TRON_ALLOWED_TOKENS) {
    logSkip(
      "default TRON_ALLOWED_TOKENS",
      `TRON_ALLOWED_TOKENS is set (${env.TRON_ALLOWED_TOKENS})`,
    );
    return;
  }
  const tokens = new Set(
    (["TRC20_ADDRESS", "TRON_USDT_ADDRESS", "TRON_LEND_SHARE_TOKEN"] as const).map((name) =>
      address20Hex(requireEnv(env, name)),
    ),
  );
  env.TRON_ALLOWED_TOKENS = [...tokens].join(",");
  console.log(`defaulted TRON_ALLOWED_TOKENS=${env.TRON_ALLOWED_TOKENS}`);
}

function ensureDerivedTronAddress(env: NodeJS.ProcessEnv, name: string, derived: string): void {
  const preset = env[name];
  if (preset) {
    if (preset !== derived) {
      throw new Error(
        `${name} should be derived from MPC_SECP256K1_PUBKEY + vault contract: expected ${derived}, found ${preset}`,
      );
    }
    logSkip(`check/derive ${name}`, `${name} is set correctly`);
    return;
  }
  env[name] = derived;
  console.log(`derived ${name}=${derived}`);
}

/**
 * Ensure `TRON_VAULT_ADDRESS` (path "vault") and `TRON_USER_ADDRESS` (path = the user's identity
 * commitment hex) match their derivations from the MPC key and the vault's contract address,
 * deriving each when absent.
 *
 * @param env - The suite's env accumulator.
 * @throws {Error} If a preset address mismatches its derivation.
 */
export function ensureTronAddresses(env: NodeJS.ProcessEnv): void {
  const mpcKey = requireEnv(env, "MPC_SECP256K1_PUBKEY");
  const vaultAddress = requireEnv(env, "MIDNIGHT_VAULT_CONTRACT_ADDRESS");
  ensureDerivedTronAddress(
    env,
    "TRON_VAULT_ADDRESS",
    deriveVaultTronAddress(mpcKey, vaultAddress).base58,
  );
  ensureDerivedTronAddress(
    env,
    "TRON_USER_ADDRESS",
    deriveTronAddress(mpcKey, vaultAddress, resolveUserIdentity(env, vaultAddress).commitmentHex)
      .base58,
  );
}

const TRX_FUNDED_ACCOUNTS = ["TRON_USER_ADDRESS", "TRON_VAULT_ADDRESS"] as const;

// Covers the fee limits of every transfer the suite's specs have a derived account sign.
const DEFAULT_TRX_FLOOR = 2_000_000_000n;

/**
 * The TRX floor {@link fundTronAccounts} tops each derived account up to: `TRON_TRX_FLOOR` in
 * sun, else 2,000 TRX.
 *
 * @param env - The suite's env accumulator.
 * @returns The floor in sun.
 * @throws {Error} If `TRON_TRX_FLOOR` is set to anything but a positive integer.
 */
export function tronTrxFloor(env: NodeJS.ProcessEnv): bigint {
  const raw = optionalEnv(env, "TRON_TRX_FLOOR")?.trim();
  if (raw === undefined || raw === "") return DEFAULT_TRX_FLOOR;
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new Error(`TRON_TRX_FLOOR must be a positive integer of sun, got "${raw}"`);
  }
  return BigInt(raw);
}

// 100 tokens of each 6-decimal test TRC-20.
const USER_USDT_FLOOR = 100_000_000n;
const USER_PLAIN_TOKEN_FLOOR = 100_000_000n;

/**
 * Top the user's and the vault's derived Tron accounts up from the funder to {@link tronTrxFloor},
 * and the user's to its floors of the USDT-like and the plain test TRC-20 to deposit.
 *
 * @param env - The suite's env accumulator.
 * @throws {Error} If `TRON_TRX_FLOOR` is malformed, or a funding transfer is refused or does not
 *   land.
 */
export async function fundTronAccounts(env: NodeJS.ProcessEnv): Promise<void> {
  const rpcUrl = requireEnv(env, "TRON_RPC_URL");
  const funder = await resolveTronFunder(env);

  const floor = tronTrxFloor(env);
  for (const name of TRX_FUNDED_ACCOUNTS) {
    const account = tronAddressFromBase58(requireEnv(env, name));
    const trx = await getTrxBalance(rpcUrl, account);
    if (trx < floor) {
      const txid = await sendTrx(rpcUrl, funder, account, floor - trx);
      await waitForTronTransaction(rpcUrl, txid, TRON_TX_TIMEOUT_MS);
      console.log(`sent ${String(floor - trx)} sun to ${name}`);
    }
  }

  const user = tronAddressFromBase58(requireEnv(env, "TRON_USER_ADDRESS"));
  for (const [name, floor] of [
    ["TRON_USDT_ADDRESS", USER_USDT_FLOOR],
    ["TRC20_ADDRESS", USER_PLAIN_TOKEN_FLOOR],
  ] as const) {
    const token = tronAddressFromEvm(address20Hex(requireEnv(env, name)));
    const tokens = await getTrc20Balance(rpcUrl, token, user);
    if (tokens < floor) {
      const txid = await sendTrc20(rpcUrl, funder, token, user, floor - tokens);
      const info = await waitForTronTransaction(rpcUrl, txid, TRON_TX_TIMEOUT_MS);
      if (info.receiptResult !== "SUCCESS") {
        throw new Error(`the ${name} funding transfer ran ${info.receiptResult}`);
      }
      console.log(`sent ${String(floor - tokens)} ${name} base units to the user`);
    }
  }
}
