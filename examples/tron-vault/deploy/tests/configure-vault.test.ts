// The checks a deploy runs before its first transaction and what configureVault hands its flows,
// offline: every case pins TRON_START_HEIGHT and every flow is spied on, so no chain is consulted.

import type { WalletRegistry } from "@sig-net/midnight-contract-deploy";
import { afterEach, describe, expect, it, vi } from "vitest";

import * as addAllowedTokens from "../src/add-allowed-tokens.ts";
import {
  assertNoVaultBoundPresets,
  assertVaultConfigurationInputs,
  configureVault,
} from "../src/configure-vault.ts";
import * as initialise from "../src/initialise-vault.ts";
import * as setFeeLimits from "../src/set-fee-limits.ts";
import * as setFeeRecipient from "../src/set-fee-recipient.ts";
import * as setLendPair from "../src/set-lend-pair.ts";
import * as setSwapRouter from "../src/set-swap-router.ts";
import * as setTokenFees from "../src/set-token-fees.ts";

const MPC_KEY_CANONICAL =
  "0x04cb41bab8bc97121f4902514ca57a284f167b9239ecb8176831d1ef0fede87c61ca3e59da1c194aa90108098a9e5cdc55d3b3297cdefbc085ffafd0f2c34ae61a";

const USDT_BASE58 = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t";
const UNDERLYING = `0x${"11".repeat(20)}`;
const SHARE_TOKEN = `0x${"22".repeat(20)}`;
const UNLISTED_TOKEN = `0x${"33".repeat(20)}`;
const ROUTER = `0x${"44".repeat(20)}`;
const FEES = { withdraw: "1", swap: "2", supply: "3", redeem: "4" } as const;
const UNDERLYING_ASSET_ANSWER = { constant_result: [`${"00".repeat(12)}${"11".repeat(20)}`] };

// The smallest environment a local deploy accepts: the local stack publishes no MPC key.
const VALID_INPUTS = {
  MPC_SECP256K1_PUBKEY: MPC_KEY_CANONICAL,
  TRON_START_HEIGHT: "64100",
} as const;

// Every configuration input set, and consistent with each other.
const FULL_INPUTS = {
  ...VALID_INPUTS,
  TRON_USDT_ADDRESS: USDT_BASE58,
  TRON_ALLOWED_TOKENS: `${USDT_BASE58},${UNDERLYING},${SHARE_TOKEN}`,
  TRON_TOKEN_FACTORS: JSON.stringify({ [SHARE_TOKEN]: "1000000000000" }),
  VAULT_TOKEN_FEES: JSON.stringify({ [UNDERLYING]: FEES }),
  VAULT_FEE_RECIPIENT_COIN_PUBLIC_KEY: "ab".repeat(32),
  VAULT_FEE_RECIPIENT_ENCRYPTION_PUBLIC_KEY: "cd".repeat(32),
  VAULT_TRON_FEE_LIMIT_WITHDRAW: "30000000",
  TRON_LEND_UNDERLYING: UNDERLYING,
  TRON_LEND_SHARE_TOKEN: SHARE_TOKEN,
  TRON_LEND_MIN_SUPPLY: "100",
  TRON_SUNSWAP_ROUTER: ROUTER,
  TRON_RPC_URL: "https://tron.example",
} as const;

describe("assertVaultConfigurationInputs", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** An environment the check accepts. */
  interface AcceptedCase {
    readonly name: string;
    readonly env: Record<string, string | undefined>;
  }

  const ACCEPTED: readonly AcceptedCase[] = [
    { name: "the smallest environment", env: VALID_INPUTS },
    { name: "every input set", env: FULL_INPUTS },
    {
      name: "blank optional inputs from an emptied .env",
      env: { ...VALID_INPUTS, TRON_ALLOWED_TOKENS: "", TRON_SUNSWAP_ROUTER: " " },
    },
  ];

  it.each(ACCEPTED)("accepts $name", async ({ env }) => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json(UNDERLYING_ASSET_ANSWER));
    await expect(assertVaultConfigurationInputs(env)).resolves.toMatchObject({
      tronStartHeight: 64_100n,
    });
  });

  /** An environment the check refuses, and the refusal, which names the variable. */
  interface RefusedCase {
    readonly name: string;
    readonly env: Record<string, string | undefined>;
    readonly error: RegExp;
  }

  const REFUSED: readonly RefusedCase[] = [
    {
      name: "no MPC key on the local stack, which publishes none",
      env: { ...VALID_INPUTS, MPC_SECP256K1_PUBKEY: undefined },
      error: /MPC_SECP256K1_PUBKEY is required on "undeployed"/,
    },
    {
      name: "a malformed start height",
      env: { ...VALID_INPUTS, TRON_START_HEIGHT: "-1" },
      error: /TRON_START_HEIGHT must be a non-negative integer/,
    },
    {
      name: "a malformed USDT address",
      env: { ...VALID_INPUTS, TRON_USDT_ADDRESS: "0x1234" },
      error: /TRON_USDT_ADDRESS holds "0x1234", which is not a Tron address/,
    },
    {
      name: "a malformed allowed token",
      env: { ...VALID_INPUTS, TRON_ALLOWED_TOKENS: `${UNDERLYING},not-an-address` },
      error: /TRON_ALLOWED_TOKENS holds "not-an-address", which is not a Tron address/,
    },
    {
      name: "a factor of zero",
      env: {
        ...VALID_INPUTS,
        TRON_ALLOWED_TOKENS: UNDERLYING,
        TRON_TOKEN_FACTORS: JSON.stringify({ [UNDERLYING]: "0" }),
      },
      error: /TRON_TOKEN_FACTORS\[.*\] must be a positive integer/,
    },
    {
      name: "token fees that are not JSON",
      env: { ...VALID_INPUTS, VAULT_TOKEN_FEES: "{withdraw: 1}" },
      error: /VAULT_TOKEN_FEES must be a JSON object/,
    },
    {
      name: "token fees missing an action",
      env: {
        ...VALID_INPUTS,
        TRON_ALLOWED_TOKENS: UNDERLYING,
        VAULT_TOKEN_FEES: JSON.stringify({ [UNDERLYING]: { withdraw: 1, swap: 1, supply: 1 } }),
      },
      error: /VAULT_TOKEN_FEES\[.*\] is missing redeem/,
    },
    {
      name: "token fees for a TRC-20 the run does not list",
      env: {
        ...VALID_INPUTS,
        TRON_ALLOWED_TOKENS: UNDERLYING,
        VAULT_TOKEN_FEES: JSON.stringify({ [UNLISTED_TOKEN]: FEES }),
      },
      error: /VAULT_TOKEN_FEES prices .*, which TRON_ALLOWED_TOKENS does not list/,
    },
    {
      name: "a malformed swap router",
      env: { ...VALID_INPUTS, TRON_SUNSWAP_ROUTER: "0xnothex" },
      error: /TRON_SUNSWAP_ROUTER holds "0xnothex", which is not a Tron address/,
    },
    {
      name: "a known USDT allowed while none is sealed",
      env: { ...VALID_INPUTS, TRON_ALLOWED_TOKENS: USDT_BASE58 },
      error: /TRON_ALLOWED_TOKENS lists the Tron USDT .* Set TRON_USDT_ADDRESS/,
    },
    {
      name: "a fee recipient named by one key of two",
      env: { ...VALID_INPUTS, VAULT_FEE_RECIPIENT_ENCRYPTION_PUBLIC_KEY: "cd".repeat(32) },
      error:
        /VAULT_FEE_RECIPIENT_COIN_PUBLIC_KEY and VAULT_FEE_RECIPIENT_ENCRYPTION_PUBLIC_KEY .* set both or neither/,
    },
    {
      name: "a fee limit of zero",
      env: { ...VALID_INPUTS, VAULT_TRON_FEE_LIMIT_SWAP: "0" },
      error: /VAULT_TRON_FEE_LIMIT_SWAP must be a positive integer/,
    },
    {
      name: "a malformed lend underlying",
      env: { ...FULL_INPUTS, TRON_LEND_UNDERLYING: "T-not-base58" },
      error: /TRON_LEND_UNDERLYING holds "T-not-base58", which is not a Tron address/,
    },
    {
      name: "a lend pair set in part",
      env: { ...FULL_INPUTS, TRON_LEND_MIN_SUPPLY: undefined },
      error: /TRON_LEND_UNDERLYING, TRON_LEND_SHARE_TOKEN, TRON_LEND_MIN_SUPPLY name one pair/,
    },
    {
      name: "a lend pair whose underlying the run does not list",
      env: {
        ...FULL_INPUTS,
        TRON_ALLOWED_TOKENS: `${USDT_BASE58},${SHARE_TOKEN}`,
        VAULT_TOKEN_FEES: undefined,
      },
      error: /TRON_LEND_UNDERLYING .* is not in TRON_ALLOWED_TOKENS/,
    },
    {
      name: "a flat fee unset on a deployed network",
      env: {
        NETWORK_ID: "preview",
        DEPLOYER_SEED: "ab".repeat(32),
        TRON_START_HEIGHT: "64100",
        TRON_ALLOWED_TOKENS: UNDERLYING,
      },
      error: /VAULT_FEE_WITHDRAW is required on "preview"/,
    },
  ];

  it.each(REFUSED)("refuses $name", async ({ env, error }) => {
    await expect(assertVaultConfigurationInputs(env)).rejects.toThrow(error);
  });

  it("refuses a lend pair whose share token's asset is not the underlying", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({ constant_result: [`${"00".repeat(12)}${"33".repeat(20)}`] }),
    );
    await expect(assertVaultConfigurationInputs(FULL_INPUTS)).rejects.toThrow(
      `TRON_LEND_SHARE_TOKEN ${SHARE_TOKEN}'s asset() is ${UNLISTED_TOKEN}, not TRON_LEND_UNDERLYING ${UNDERLYING}`,
    );
  });

  it("refuses a lend pair whose share token's asset no TRON_RPC_URL can give", async () => {
    await expect(
      assertVaultConfigurationInputs({ ...FULL_INPUTS, TRON_RPC_URL: undefined }),
    ).rejects.toThrow(/^TRON_RPC_URL is required to read TRON_LEND_SHARE_TOKEN/);
  });

  it("asks no node for a share token's asset when no pair is named", async () => {
    const fetch = vi.spyOn(globalThis, "fetch");
    await expect(
      assertVaultConfigurationInputs({ ...VALID_INPUTS, TRON_RPC_URL: "https://tron.example" }),
    ).resolves.toMatchObject({ tronStartHeight: 64_100n });
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("assertNoVaultBoundPresets", () => {
  it("accepts an environment that names no vault, blank values included", () => {
    expect(() => {
      assertNoVaultBoundPresets({ ...FULL_INPUTS, MIDNIGHT_VAULT_CONTRACT_ADDRESS: "" });
    }).not.toThrow();
  });

  /** A value that belongs to a previous vault. */
  interface PresetCase {
    readonly name: string;
    readonly value: string;
  }

  const PRESETS: readonly PresetCase[] = [
    { name: "MIDNIGHT_VAULT_CONTRACT_ADDRESS", value: "ab".repeat(32) },
    { name: "TRON_VAULT_ADDRESS", value: USDT_BASE58 },
    { name: "MPC_RESPONSE_KEY", value: MPC_KEY_CANONICAL },
  ];

  it.each(PRESETS)("refuses a set $name", ({ name, value }) => {
    expect(() => {
      assertNoVaultBoundPresets({ ...VALID_INPUTS, [name]: value });
    }).toThrow(new RegExp(`^${name} is set, but a fresh deploy mints a new vault address`));
  });
});

describe("configureVault", () => {
  afterEach(() => vi.restoreAllMocks());

  const VAULT_CONTRACT_ADDRESS = "00".repeat(32);

  it("hands initialise the preflight the deploy resolved", async () => {
    const preflight = await assertVaultConfigurationInputs(VALID_INPUTS);
    const wallets = {} as WalletRegistry;
    const initialiseVault = vi
      .spyOn(initialise, "initialiseVault")
      .mockResolvedValue(initialise.InitialiseVaultOutcome.Initialised);
    vi.spyOn(addAllowedTokens, "addAllowedTokensToVault").mockResolvedValue([]);
    vi.spyOn(setTokenFees, "setTokenFeesOnVault").mockResolvedValue([]);
    vi.spyOn(setFeeRecipient, "setFeeRecipientOnVault").mockResolvedValue(
      setFeeRecipient.SetFeeRecipientOutcome.AlreadySet,
    );
    vi.spyOn(setFeeLimits, "setFeeLimitsOnVault").mockResolvedValue({
      withdraw: 1n,
      approve: 1n,
      swap: 1n,
      supply: 1n,
      redeem: 1n,
    });
    vi.spyOn(setLendPair, "setLendPairOnVault").mockResolvedValue(
      setLendPair.SetLendPairOutcome.NotConfigured,
    );
    vi.spyOn(setSwapRouter, "setSwapRouterOnVault").mockResolvedValue(
      setSwapRouter.SetSwapRouterOutcome.NotConfigured,
    );
    await configureVault(VALID_INPUTS, VAULT_CONTRACT_ADDRESS, wallets, preflight);
    expect(initialiseVault.mock.calls).toEqual([
      [VALID_INPUTS, VAULT_CONTRACT_ADDRESS, wallets, preflight],
    ]);
  });
});
