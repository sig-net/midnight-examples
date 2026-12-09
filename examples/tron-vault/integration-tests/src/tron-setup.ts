// The setup steps on the Tron chain: the test TRC-20 the vault lists, the vault's and the
// user's derived Tron accounts, and the user's funding for a deposit.

import {
  bytesToHex,
  deriveTronAddress,
  tronAddressFromBase58,
  tronAddressFromEvm,
} from "@sig-net/midnight";
import { logSkip, requireEnv } from "@sig-net/midnight-examples-test-harness";
import { deriveVaultTronAddress } from "@sig-net/midnight-examples-tron-vault-contract";
import { tokenAddressHex } from "@sig-net/midnight-examples-tron-vault-deploy";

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

// The contract's `usdtLike` constructor flag, off: its `transfer` returns true.
const STANDARD_TRANSFER_RESULT_WORD = "0".repeat(64);

/**
 * Deploy the test TRC-20 (`contracts/TestTrc20.sol`, its whole supply to the funder) as
 * `TRC20_ADDRESS`, unless one is set.
 *
 * @param env - The suite's env accumulator.
 * @throws {Error} If the deploy is refused or does not land.
 */
export async function ensureTestTrc20(env: NodeJS.ProcessEnv): Promise<void> {
  if (env.TRC20_ADDRESS) {
    logSkip("deploy test TRC-20", `TRC20_ADDRESS is set (${env.TRC20_ADDRESS})`);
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
    TEST_TRC20_BYTECODE + supplyWord + STANDARD_TRANSFER_RESULT_WORD,
  );
  const info = await waitForTronTransaction(rpcUrl, txid, TRON_TX_TIMEOUT_MS);
  if (info.receiptResult !== "SUCCESS") {
    throw new Error(`the test TRC-20 deploy ran ${info.receiptResult}`);
  }
  env.TRC20_ADDRESS = `0x${bytesToHex(address.slice(1))}`;
  console.log(`deployed the test TRC-20 at TRC20_ADDRESS=${env.TRC20_ADDRESS}`);
}

/**
 * Default `TRON_ALLOWED_TOKENS`, the TRC-20s `addAllowedToken` lists, to the test TRC-20.
 *
 * @param env - The suite's env accumulator (reads `TRC20_ADDRESS`).
 */
export function ensureTronAllowedTokens(env: NodeJS.ProcessEnv): void {
  if (env.TRON_ALLOWED_TOKENS) {
    logSkip(
      "default TRON_ALLOWED_TOKENS",
      `TRON_ALLOWED_TOKENS is set (${env.TRON_ALLOWED_TOKENS})`,
    );
    return;
  }
  env.TRON_ALLOWED_TOKENS = requireEnv(env, "TRC20_ADDRESS");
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

// The user's Tron account pays the energy of its deposit transfers, up to the fee limit each.
const USER_TRX_FLOOR = 2_000_000_000n;

const USER_TRC20_FLOOR = 100_000_000n;

/**
 * Top the user's derived Tron account up from the funder to its floors: TRX for the deposit
 * transfers' energy, and the test TRC-20 to deposit.
 *
 * @param env - The suite's env accumulator.
 * @throws {Error} If a funding transfer is refused or does not land.
 */
export async function fundTronUser(env: NodeJS.ProcessEnv): Promise<void> {
  const rpcUrl = requireEnv(env, "TRON_RPC_URL");
  const funder = await resolveTronFunder(env);
  const user = tronAddressFromBase58(requireEnv(env, "TRON_USER_ADDRESS"));

  const trx = await getTrxBalance(rpcUrl, user);
  if (trx < USER_TRX_FLOOR) {
    const txid = await sendTrx(rpcUrl, funder, user, USER_TRX_FLOOR - trx);
    await waitForTronTransaction(rpcUrl, txid, TRON_TX_TIMEOUT_MS);
    console.log(`sent ${String(USER_TRX_FLOOR - trx)} sun to TRON_USER_ADDRESS`);
  }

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
