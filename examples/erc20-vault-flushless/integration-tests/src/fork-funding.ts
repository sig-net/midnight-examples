// Fork-only EVM funding: deal ETH + real USDC to the derived accounts on the local anvil,
// which forks Sepolia so the ERC20 is the real, unmintable USDC. Token balances are dealt by
// writing the holder's slot in the token's balance mapping directly (anvil_setStorageAt, the
// same mechanism as foundry's `deal`), so dealing needs no funded source account. On any other
// node the accounts are funded by hand.
import { requireEnv } from "@sig-net/midnight-examples-test-harness";
import { ethers } from "ethers";

import { isAnvil } from "./evm-anvil.ts";

/** Real Sepolia USDC, also present on a Sepolia fork. */
export const SEPOLIA_USDC = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238";
const ONE_ETH = "0xDE0B6B3A7640000";
// 100 USDC (6 decimals) for each depositor: far above the suite's deposits combined.
const DEPOSITOR_USDC = 100_000_000n;

const ERC20_ABI = ["function balanceOf(address) view returns (uint256)"];

const readBalance = (
  provider: ethers.JsonRpcProvider,
  token: string,
  holder: string,
): Promise<bigint> =>
  new ethers.Contract(token, ERC20_ABI, provider).getFunction("balanceOf")(
    holder,
  ) as Promise<bigint>;

/**
 * Find the storage location of `holder`'s entry in `token`'s balance mapping by probing: for
 * each candidate mapping slot, write a sentinel to the location that slot implies, check whether
 * `balanceOf(holder)` reads it back, and restore the original word either way. Tries the
 * Solidity mapping layout (`keccak256(holder ++ slot)`) and the Vyper layout
 * (`keccak256(slot ++ holder)`) for each slot. Works through proxies, since the probe targets
 * the address `balanceOf` is called on, which is where a proxy keeps its storage.
 *
 * @param provider - The fork's JSON-RPC provider (anvil with cheatcodes).
 * @param token - The ERC20 token contract.
 * @param holder - The account whose balance location is sought.
 * @returns The 32-byte storage location of the holder's balance.
 * @throws {Error} If no slot in 0..63 maps to `balanceOf` (a non-standard balance layout).
 */
async function findBalanceLocation(
  provider: ethers.JsonRpcProvider,
  token: string,
  holder: string,
): Promise<string> {
  const abi = ethers.AbiCoder.defaultAbiCoder();
  const current = await readBalance(provider, token, holder);
  const sentinel = current === 1_337_733_113_377_331n ? current + 1n : 1_337_733_113_377_331n;
  const sentinelWord = ethers.toBeHex(sentinel, 32);

  for (let slot = 0; slot < 64; slot++) {
    const candidates = [
      ethers.keccak256(abi.encode(["address", "uint256"], [holder, slot])),
      ethers.keccak256(abi.encode(["uint256", "address"], [slot, holder])),
    ];
    for (const location of candidates) {
      const original = await provider.getStorage(token, location);
      await provider.send("anvil_setStorageAt", [token, location, sentinelWord]);
      const observed = await readBalance(provider, token, holder);
      await provider.send("anvil_setStorageAt", [token, location, original]);
      if (observed === sentinel) return location;
    }
  }
  throw new Error(
    `no balance mapping slot found for ${token} in slots 0..63: the token has a non-standard ` +
      `balance layout, so it cannot be dealt by storage write`,
  );
}

/**
 * Set `to`'s balance of `token` to `amount` on the fork by writing the balance mapping slot
 * directly. Total supply is left untouched, exactly like foundry's `deal`, which is irrelevant
 * on a throwaway fork. Setting the balance outright makes dealing idempotent across setup
 * reruns and independent of any source account's balance.
 *
 * @param provider - The fork's JSON-RPC provider (anvil with cheatcodes).
 * @param token - The ERC20 token contract.
 * @param to - The account whose balance is set.
 * @param amount - The base-unit balance to set.
 * @throws {Error} If the balance read back after the write does not equal `amount`.
 */
async function dealErc20(
  provider: ethers.JsonRpcProvider,
  token: string,
  to: string,
  amount: bigint,
): Promise<void> {
  const location = await findBalanceLocation(provider, token, to);
  await provider.send("anvil_setStorageAt", [token, location, ethers.toBeHex(amount, 32)]);
  const observed = await readBalance(provider, token, to);
  if (observed !== amount) {
    throw new Error(
      `dealt ${String(amount)} of ${token} to ${to} but balanceOf reads ${String(observed)}`,
    );
  }
}

/**
 * Deal ETH and USDC to the derived accounts on an anvil fork: both depositors (`EVM_USER_ADDRESS`
 * and `EVM_BEARER_ADDRESS`) get gas and {@link DEPOSITOR_USDC}, the vault account gas for its
 * withdrawals. On any other node it prints what to fund by hand.
 *
 * @param env - The suite's env accumulator.
 * @throws {Error} If the EVM is anvil but not a Sepolia fork, or a deal does not read back.
 */
export async function dealForkEvmAccounts(env: NodeJS.ProcessEnv): Promise<void> {
  const rpcUrl = requireEnv(env, "EVM_RPC_URL");
  const provider = new ethers.JsonRpcProvider(rpcUrl);
  const depositors = [requireEnv(env, "EVM_USER_ADDRESS"), requireEnv(env, "EVM_BEARER_ADDRESS")];
  const vault = requireEnv(env, "EVM_VAULT_ADDRESS");

  if (!(await isAnvil(rpcUrl))) {
    console.log(`${rpcUrl} is not anvil: no cheatcodes, so nothing is dealt`);
    console.log(" ➜ FUND THE DERIVED ACCOUNTS ON THE REAL CHAIN before the flows run:");
    for (const depositor of depositors) {
      console.log(`   depositor ${depositor}: >= 0.01 ETH and >= 0.2 of ERC20 ${SEPOLIA_USDC}`);
    }
    console.log(`   vault ${vault}: ETH for withdrawal gas`);
    return;
  }

  // If USDC has no code, the EVM is not forking Sepolia (almost always a missing or empty
  // SEPOLIA_FORK_RPC_URL), and the balance-slot probe would fail with an opaque decode error.
  if ((await provider.getCode(SEPOLIA_USDC)) === "0x") {
    throw new Error(
      `${SEPOLIA_USDC} has no code on ${rpcUrl}: the EVM is not forking Sepolia. Set SEPOLIA_FORK_RPC_URL.`,
    );
  }
  for (const depositor of depositors) {
    await provider.send("anvil_setBalance", [depositor, ONE_ETH]);
    await dealErc20(provider, SEPOLIA_USDC, depositor, DEPOSITOR_USDC);
  }
  await provider.send("anvil_setBalance", [vault, ONE_ETH]);
  console.log(
    `dealt on fork: depositors ${depositors.join(", ")} <- ${ethers.formatUnits(DEPOSITOR_USDC, 6)} USDC + gas; ` +
      `vault ${vault} <- gas`,
  );
}
