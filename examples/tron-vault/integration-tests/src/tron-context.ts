import { type TronAddress, tronAddressFromBase58 } from "@sig-net/midnight";
import { requireEnv } from "@sig-net/midnight-examples-test-harness";
import { addressBytes } from "@sig-net/midnight-examples-tron-vault-contract";

import { stripTrailingSlashes, type TronFunder, tronFunder } from "./tron-http.ts";

/** The Tron node, accounts and tokens the end-to-end suite reads from its env. */
export interface TronContext {
  readonly tronRpcUrl: string;
  /** The USDT-like test token, `TRON_USDT_ADDRESS`. */
  readonly usdtAddress: Uint8Array;
  /** The plain test token, `TRC20_ADDRESS`. */
  readonly trc20Address: Uint8Array;
  readonly shareTokenAddress: Uint8Array;
  readonly tronUserAddress: TronAddress;
  readonly tronVaultAddress: TronAddress;
  readonly mpcRootPublicKey: string;
  readonly funder: TronFunder;
}

interface TreAccounts {
  readonly privateKeys?: readonly string[];
}

/**
 * @param env - The suite's env accumulator
 * @returns The funder
 * @throws {Error} If neither source yields a key
 */
export async function resolveTronFunder(env: NodeJS.ProcessEnv): Promise<TronFunder> {
  const preset = env.TRON_FUNDER_PRIVATE_KEY;
  if (preset) return tronFunder(preset.startsWith("0x") ? preset : `0x${preset}`);
  const rpcUrl = requireEnv(env, "TRON_RPC_URL");
  const response = await fetch(`${stripTrailingSlashes(rpcUrl)}/admin/accounts-json`, {
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    throw new Error(
      `TRON_FUNDER_PRIVATE_KEY is unset and ${rpcUrl}/admin/accounts-json answered HTTP ` +
        `${String(response.status)}: set TRON_FUNDER_PRIVATE_KEY or point TRON_RPC_URL at a node ` +
        "that lists prefunded keys",
    );
  }
  const accounts = (await response.json()) as TreAccounts;
  const key = accounts.privateKeys?.[0];
  if (key === undefined) {
    throw new Error(
      `TRON_FUNDER_PRIVATE_KEY is unset and ${rpcUrl}/admin/accounts-json lists no prefunded key`,
    );
  }
  return tronFunder(`0x${key}`);
}

/**
 * @param env - The suite's env accumulator
 * @returns The context
 * @throws {Error} If a value is missing or malformed
 */
export async function createTronContext(env: NodeJS.ProcessEnv): Promise<TronContext> {
  const userBytes = tronAddressFromBase58(requireEnv(env, "TRON_USER_ADDRESS"));
  const vaultBytes = tronAddressFromBase58(requireEnv(env, "TRON_VAULT_ADDRESS"));
  return {
    tronRpcUrl: requireEnv(env, "TRON_RPC_URL"),
    usdtAddress: addressBytes(requireEnv(env, "TRON_USDT_ADDRESS")),
    trc20Address: addressBytes(requireEnv(env, "TRC20_ADDRESS")),
    shareTokenAddress: addressBytes(requireEnv(env, "TRON_LEND_SHARE_TOKEN")),
    tronUserAddress: { bytes: userBytes, base58: requireEnv(env, "TRON_USER_ADDRESS") },
    tronVaultAddress: { bytes: vaultBytes, base58: requireEnv(env, "TRON_VAULT_ADDRESS") },
    mpcRootPublicKey: requireEnv(env, "MPC_SECP256K1_PUBKEY"),
    funder: await resolveTronFunder(env),
  };
}
