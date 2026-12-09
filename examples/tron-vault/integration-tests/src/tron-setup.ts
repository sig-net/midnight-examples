// The setup steps on the Tron chain: the USDT-like test TRC-20 and the test ERC-4626 over it, the
// lend pair defaults, the tokens the vault lists, the vault's and the user's derived Tron
// accounts, and their funding.

import {
  bytesToHex,
  deriveTronAddress,
  tronAddressFromBase58,
  tronAddressFromEvm,
} from "@sig-net/midnight";
import { logSkip, optionalEnv, requireEnv } from "@sig-net/midnight-examples-test-harness";
import { deriveVaultTronAddress } from "@sig-net/midnight-examples-tron-vault-contract";
import { tokenAddressHex } from "@sig-net/midnight-examples-tron-vault-deploy";

import { TEST_ERC4626_ABI, TEST_ERC4626_BYTECODE } from "./test-erc4626.ts";
import { TEST_TRC20_ABI, TEST_TRC20_BYTECODE } from "./test-trc20.ts";
import { resolveTronFunder } from "./tron-context.ts";
import {
  deployTronContract,
  getTrc20Balance,
  getTrxBalance,
  sendTrc20,
  sendTrx,
  waitForTronTransaction,
} from "./tron-http.ts";
import { resolveUserIdentity } from "./vault-identity.ts";

const TRON_TX_TIMEOUT_MS = 60_000;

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

const TEST_TRC20_SUPPLY = 10n ** 15n;

// The contract's `usdtLike` constructor flag, on: its `transfer` returns false, as Tron USDT's does.
const USDT_LIKE_TRANSFER_RESULT_WORD = "1".padStart(64, "0");

/**
 * Deploy the test TRC-20 (`contracts/TestTrc20.sol`, USDT-like, its whole supply to the funder)
 * as both `TRC20_ADDRESS` and `TRON_USDT_ADDRESS`, the one token the vault lists and seals as
 * USDT. When only one of the two is set, the other defaults to it.
 *
 * @param env - The suite's env accumulator.
 * @throws {Error} If the deploy is refused or does not land.
 */
export async function ensureTestTrc20(env: NodeJS.ProcessEnv): Promise<void> {
  const trc20 = optionalEnv(env, "TRC20_ADDRESS");
  const usdt = optionalEnv(env, "TRON_USDT_ADDRESS");
  if (trc20 !== undefined && usdt !== undefined) {
    logSkip(
      "deploy test TRC-20",
      `TRC20_ADDRESS (${trc20}) and TRON_USDT_ADDRESS (${usdt}) are set`,
    );
    return;
  }
  const preset = trc20 ?? usdt;
  if (preset !== undefined) {
    env.TRC20_ADDRESS = preset;
    env.TRON_USDT_ADDRESS = preset;
    console.log(`defaulted TRC20_ADDRESS and TRON_USDT_ADDRESS to ${preset}`);
    return;
  }
  const rpcUrl = requireEnv(env, "TRON_RPC_URL");
  const funder = await resolveTronFunder(env);
  const supplyWord = TEST_TRC20_SUPPLY.toString(16).padStart(64, "0");
  const { address, txid } = await deployTronContract(
    rpcUrl,
    funder,
    "TestTrc20",
    TEST_TRC20_ABI,
    TEST_TRC20_BYTECODE + supplyWord + USDT_LIKE_TRANSFER_RESULT_WORD,
  );
  const info = await waitForTronTransaction(rpcUrl, txid, TRON_TX_TIMEOUT_MS);
  if (info.receiptResult !== "SUCCESS") {
    throw new Error(`the test TRC-20 deploy ran ${info.receiptResult}`);
  }
  env.TRC20_ADDRESS = `0x${bytesToHex(address.slice(1))}`;
  env.TRON_USDT_ADDRESS = env.TRC20_ADDRESS;
  console.log(
    `deployed the USDT-like test TRC-20 at TRC20_ADDRESS=TRON_USDT_ADDRESS=${env.TRC20_ADDRESS}`,
  );
}

/**
 * Deploy the test ERC-4626 (`contracts/TestErc4626.sol`: 18-decimal shares over the 6-decimal
 * `TRON_USDT_ADDRESS`) as `TRON_LEND_SHARE_TOKEN`, unless one is set.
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
  const assetWord = tokenAddressHex(requireEnv(env, "TRON_USDT_ADDRESS"))
    .slice(2)
    .padStart(64, "0");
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
}

// The test ERC-4626's shares carry 12 decimals more than its asset.
const TEST_SHARE_FACTOR = 10n ** 12n;

// One USDT-like coin: a smaller supply would mint almost no share coin units.
const TEST_LEND_MIN_SUPPLY = 1_000_000n;

/**
 * Default the lend pair to `TRON_USDT_ADDRESS` under `TRON_LEND_SHARE_TOKEN` with a minimum
 * supply of one token (`TRON_LEND_UNDERLYING`, `TRON_LEND_MIN_SUPPLY`), and `TRON_TOKEN_FACTORS`
 * to the share token at 10^12, keeping each variable already set.
 *
 * @param env - The suite's env accumulator.
 * @throws {Error} If `TRON_LEND_SHARE_TOKEN` is unset, or `TRON_USDT_ADDRESS` is unset while
 *   `TRON_LEND_UNDERLYING` is.
 */
export function ensureTronLendDefaults(env: NodeJS.ProcessEnv): void {
  const shareToken = requireEnv(env, "TRON_LEND_SHARE_TOKEN");
  env.TRON_LEND_UNDERLYING =
    optionalEnv(env, "TRON_LEND_UNDERLYING") ?? requireEnv(env, "TRON_USDT_ADDRESS");
  env.TRON_LEND_MIN_SUPPLY =
    optionalEnv(env, "TRON_LEND_MIN_SUPPLY") ?? String(TEST_LEND_MIN_SUPPLY);
  env.TRON_TOKEN_FACTORS =
    optionalEnv(env, "TRON_TOKEN_FACTORS") ??
    JSON.stringify({ [shareToken]: String(TEST_SHARE_FACTOR) });
  console.log(
    `lend pair ${env.TRON_LEND_UNDERLYING} -> ${shareToken}, TRON_LEND_MIN_SUPPLY=` +
      `${env.TRON_LEND_MIN_SUPPLY}, TRON_TOKEN_FACTORS=${env.TRON_TOKEN_FACTORS}`,
  );
}

/**
 * Default `TRON_ALLOWED_TOKENS`, the TRC-20s `addAllowedToken` lists, to the test TRC-20, the USDT
 * token and the lend share token, each once.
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
      tokenAddressHex(requireEnv(env, name)),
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
    deriveTronAddress(mpcKey, vaultAddress, resolveUserIdentity(env).commitmentHex).base58,
  );
}

// Each derived account pays the energy of the transfers it signs, up to the fee limit each.
const TRX_FLOORS = [
  ["TRON_USER_ADDRESS", 2_000_000_000n],
  ["TRON_VAULT_ADDRESS", 2_000_000_000n],
] as const;

const USER_TRC20_FLOOR = 100_000_000n;

/**
 * Top the user's and the vault's derived Tron accounts up from the funder to their TRX floors,
 * and the user's to its floor of the test TRC-20 to deposit.
 *
 * @param env - The suite's env accumulator.
 * @throws {Error} If a funding transfer is refused or does not land.
 */
export async function fundTronAccounts(env: NodeJS.ProcessEnv): Promise<void> {
  const rpcUrl = requireEnv(env, "TRON_RPC_URL");
  const funder = await resolveTronFunder(env);

  for (const [name, floor] of TRX_FLOORS) {
    const account = tronAddressFromBase58(requireEnv(env, name));
    const trx = await getTrxBalance(rpcUrl, account);
    if (trx < floor) {
      const txid = await sendTrx(rpcUrl, funder, account, floor - trx);
      await waitForTronTransaction(rpcUrl, txid, TRON_TX_TIMEOUT_MS);
      console.log(`sent ${String(floor - trx)} sun to ${name}`);
    }
  }

  const user = tronAddressFromBase58(requireEnv(env, "TRON_USER_ADDRESS"));
  const token = tronAddressFromEvm(tokenAddressHex(requireEnv(env, "TRC20_ADDRESS")));
  const tokens = await getTrc20Balance(rpcUrl, token, user);
  if (tokens < USER_TRC20_FLOOR) {
    const txid = await sendTrc20(rpcUrl, funder, token, user, USER_TRC20_FLOOR - tokens);
    const info = await waitForTronTransaction(rpcUrl, txid, TRON_TX_TIMEOUT_MS);
    if (info.receiptResult !== "SUCCESS") {
      throw new Error(`the TRC20_ADDRESS funding transfer ran ${info.receiptResult}`);
    }
    console.log(`sent ${String(USER_TRC20_FLOOR - tokens)} TRC20_ADDRESS base units to the user`);
  }
}
