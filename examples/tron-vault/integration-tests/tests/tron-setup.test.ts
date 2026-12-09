// The Tron setup's defaults that need no chain, read back by the deploy package's resolvers.

import {
  assertLendPairListed,
  resolveLendPair,
  resolveTokenListings,
} from "@sig-net/midnight-examples-tron-vault-deploy";
import { describe, expect, it } from "vitest";

import {
  ensureTestErc4626,
  ensureTestTrc20,
  ensureTronAllowedTokens,
  ensureTronLendDefaults,
} from "../src/tron-setup.ts";

const TOKEN = `0x${"75".repeat(20)}`;
const SHARE_TOKEN = `0x${"5e".repeat(20)}`;
const OTHER_TOKEN = `0x${"7a".repeat(20)}`;

// Every step here returns before its Tron call, so the node is one that never answers.
const UNREACHABLE_TRON: NodeJS.ProcessEnv = { TRON_RPC_URL: "http://127.0.0.1:9" };

describe("ensureTestTrc20", () => {
  it("names a set TRC20_ADDRESS as TRON_USDT_ADDRESS too", async () => {
    const env: NodeJS.ProcessEnv = { ...UNREACHABLE_TRON, TRC20_ADDRESS: TOKEN };
    await ensureTestTrc20(env);
    expect(env.TRON_USDT_ADDRESS).toBe(TOKEN);
  });

  it("names a set TRON_USDT_ADDRESS as TRC20_ADDRESS too", async () => {
    const env: NodeJS.ProcessEnv = { ...UNREACHABLE_TRON, TRON_USDT_ADDRESS: TOKEN };
    await ensureTestTrc20(env);
    expect(env.TRC20_ADDRESS).toBe(TOKEN);
  });

  it("keeps both when both are set", async () => {
    const env: NodeJS.ProcessEnv = {
      ...UNREACHABLE_TRON,
      TRC20_ADDRESS: OTHER_TOKEN,
      TRON_USDT_ADDRESS: TOKEN,
    };
    await ensureTestTrc20(env);
    expect([env.TRC20_ADDRESS, env.TRON_USDT_ADDRESS]).toEqual([OTHER_TOKEN, TOKEN]);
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
  it("pairs the USDT token with the share token at 10^12 and one token's minimum", () => {
    const env: NodeJS.ProcessEnv = { TRON_USDT_ADDRESS: TOKEN, TRON_LEND_SHARE_TOKEN: SHARE_TOKEN };
    ensureTronLendDefaults(env);
    expect(resolveLendPair(env)).toEqual({
      underlying: TOKEN,
      shareToken: SHARE_TOKEN,
      minSupply: 1_000_000n,
      shareFactor: 10n ** 12n,
    });
  });

  it("keeps each variable already set", () => {
    const factors = JSON.stringify({ [SHARE_TOKEN]: "1000" });
    const env: NodeJS.ProcessEnv = {
      TRON_USDT_ADDRESS: TOKEN,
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
});

describe("ensureTronAllowedTokens", () => {
  it("lists the one test token and the share token, and the lend pair is listed", () => {
    const env: NodeJS.ProcessEnv = {
      NETWORK_ID: "undeployed",
      TRC20_ADDRESS: TOKEN,
      TRON_USDT_ADDRESS: TOKEN,
      TRON_LEND_SHARE_TOKEN: SHARE_TOKEN,
    };
    ensureTronLendDefaults(env);
    ensureTronAllowedTokens(env);
    expect(env.TRON_ALLOWED_TOKENS).toBe(`${TOKEN},${SHARE_TOKEN}`);
    const listings = resolveTokenListings(env);
    expect(listings.get(SHARE_TOKEN)?.factor).toBe(10n ** 12n);
    const pair = resolveLendPair(env);
    expect(pair).toBeDefined();
    if (pair !== undefined) assertLendPairListed(pair, listings);
  });

  it("keeps a set TRON_ALLOWED_TOKENS", () => {
    const env: NodeJS.ProcessEnv = { TRON_ALLOWED_TOKENS: OTHER_TOKEN };
    ensureTronAllowedTokens(env);
    expect(env.TRON_ALLOWED_TOKENS).toBe(OTHER_TOKEN);
  });
});
