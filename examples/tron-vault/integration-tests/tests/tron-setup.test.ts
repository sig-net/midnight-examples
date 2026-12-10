// The Tron setup's defaults that need no chain, read back by the deploy package's resolvers.

import {
  assertLendPairListed,
  resolveLendPair,
  resolveTokenListings,
} from "@sig-net/midnight-examples-tron-vault-deploy";
import { describe, expect, it } from "vitest";

import {
  ensurePlainTestTrc20,
  ensureTestErc4626,
  ensureTronAllowedTokens,
  ensureTronLendDefaults,
  ensureUsdtLikeTestTrc20,
} from "../src/tron-setup.ts";
import { ensureSunswapRouter } from "../src/tron-sunswap.ts";

const USDT_TOKEN = `0x${"75".repeat(20)}`;
const PLAIN_TOKEN = `0x${"7a".repeat(20)}`;
const SHARE_TOKEN = `0x${"5e".repeat(20)}`;
const OTHER_TOKEN = `0x${"0f".repeat(20)}`;

// Every step here returns before its Tron call, so the node is one that never answers.
const UNREACHABLE_TRON: NodeJS.ProcessEnv = { TRON_RPC_URL: "http://127.0.0.1:9" };

describe("the test TRC-20 steps", () => {
  it.each([
    { step: ensureUsdtLikeTestTrc20, key: "TRON_USDT_ADDRESS", otherKey: "TRC20_ADDRESS" },
    { step: ensurePlainTestTrc20, key: "TRC20_ADDRESS", otherKey: "TRON_USDT_ADDRESS" },
  ])("$step.name keeps a set $key and leaves $otherKey unset", async ({ step, key, otherKey }) => {
    const env: NodeJS.ProcessEnv = { ...UNREACHABLE_TRON, [key]: OTHER_TOKEN };
    await step(env);
    expect([env[key], env[otherKey]]).toEqual([OTHER_TOKEN, undefined]);
  });
});

describe("ensureTestErc4626", () => {
  it("keeps a set TRON_LEND_SHARE_TOKEN", async () => {
    const env: NodeJS.ProcessEnv = { ...UNREACHABLE_TRON, TRON_LEND_SHARE_TOKEN: SHARE_TOKEN };
    await ensureTestErc4626(env);
    expect(env.TRON_LEND_SHARE_TOKEN).toBe(SHARE_TOKEN);
  });
});

describe("ensureTronLendDefaults", () => {
  it("pairs the USDT token with the share token, and factors the share token at 10^12 and the plain token at 1000", () => {
    const env: NodeJS.ProcessEnv = {
      TRON_USDT_ADDRESS: USDT_TOKEN,
      TRC20_ADDRESS: PLAIN_TOKEN,
      TRON_LEND_SHARE_TOKEN: SHARE_TOKEN,
    };
    ensureTronLendDefaults(env);
    expect(resolveLendPair(env)).toEqual({
      underlying: USDT_TOKEN,
      shareToken: SHARE_TOKEN,
      minSupply: 1_000_000n,
      shareFactor: 10n ** 12n,
    });
    expect(JSON.parse(env.TRON_TOKEN_FACTORS ?? "")).toEqual({
      [SHARE_TOKEN]: "1000000000000",
      [PLAIN_TOKEN]: "1000",
    });
  });

  it("keeps each variable already set", () => {
    const factors = JSON.stringify({ [SHARE_TOKEN]: "1000" });
    const env: NodeJS.ProcessEnv = {
      TRON_USDT_ADDRESS: USDT_TOKEN,
      TRON_LEND_SHARE_TOKEN: SHARE_TOKEN,
      TRON_LEND_UNDERLYING: OTHER_TOKEN,
      TRON_LEND_MIN_SUPPLY: "5",
      TRON_TOKEN_FACTORS: factors,
    };
    ensureTronLendDefaults(env);
    expect([env.TRON_LEND_UNDERLYING, env.TRON_LEND_MIN_SUPPLY, env.TRON_TOKEN_FACTORS]).toEqual([
      OTHER_TOKEN,
      "5",
      factors,
    ]);
  });

  it("refuses to default the factors without the plain token", () => {
    const env: NodeJS.ProcessEnv = {
      TRON_USDT_ADDRESS: USDT_TOKEN,
      TRON_LEND_SHARE_TOKEN: SHARE_TOKEN,
    };
    expect(() => {
      ensureTronLendDefaults(env);
    }).toThrow("TRC20_ADDRESS");
  });
});

describe("ensureTronAllowedTokens", () => {
  it("lists both test tokens and the share token at their factors, and the lend pair is listed", () => {
    const env: NodeJS.ProcessEnv = {
      NETWORK_ID: "undeployed",
      TRC20_ADDRESS: PLAIN_TOKEN,
      TRON_USDT_ADDRESS: USDT_TOKEN,
      TRON_LEND_SHARE_TOKEN: SHARE_TOKEN,
    };
    ensureTronLendDefaults(env);
    ensureTronAllowedTokens(env);
    expect(env.TRON_ALLOWED_TOKENS).toBe(`${PLAIN_TOKEN},${USDT_TOKEN},${SHARE_TOKEN}`);
    const listings = resolveTokenListings(env);
    expect(
      [PLAIN_TOKEN, USDT_TOKEN, SHARE_TOKEN].map((token) => listings.get(token)?.factor),
    ).toEqual([1000n, 1n, 10n ** 12n]);
    const pair = resolveLendPair(env);
    expect(pair).toBeDefined();
    if (pair !== undefined) assertLendPairListed(pair, listings);
  });

  it("lists a token named by two keys once", () => {
    const env: NodeJS.ProcessEnv = {
      TRC20_ADDRESS: USDT_TOKEN,
      TRON_USDT_ADDRESS: USDT_TOKEN,
      TRON_LEND_SHARE_TOKEN: SHARE_TOKEN,
    };
    ensureTronAllowedTokens(env);
    expect(env.TRON_ALLOWED_TOKENS).toBe(`${USDT_TOKEN},${SHARE_TOKEN}`);
  });

  it("keeps a set TRON_ALLOWED_TOKENS", () => {
    const env: NodeJS.ProcessEnv = { TRON_ALLOWED_TOKENS: OTHER_TOKEN };
    ensureTronAllowedTokens(env);
    expect(env.TRON_ALLOWED_TOKENS).toBe(OTHER_TOKEN);
  });
});

describe("ensureSunswapRouter", () => {
  it("keeps a set TRON_SUNSWAP_ROUTER", async () => {
    const env: NodeJS.ProcessEnv = { ...UNREACHABLE_TRON, TRON_SUNSWAP_ROUTER: OTHER_TOKEN };
    await ensureSunswapRouter(env);
    expect(env.TRON_SUNSWAP_ROUTER).toBe(OTHER_TOKEN);
  });
});
