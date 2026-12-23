// The Tron setup's defaults that need no chain, read back by the deploy package's resolvers, and
// the funding of the derived accounts against a stubbed `fetch` standing in for the Tron node.

import { bytesToHex, tronAddressFromEvm, tronAddressToBase58 } from "@sig-net/midnight";
import {
  assertLendPairListed,
  resolveLendPair,
  resolveTokenListings,
} from "@sig-net/midnight-examples-tron-vault-deploy";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ensurePlainTestTrc20,
  ensureTestErc4626,
  ensureTronAllowedTokens,
  ensureTronLendDefaults,
  ensureUsdtLikeTestTrc20,
  fundTronAccounts,
  tronTrxFloor,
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

describe("fundTronAccounts", () => {
  const USER = `0x${"11".repeat(20)}`;
  const VAULT = `0x${"22".repeat(20)}`;
  const FUNDED_ENV: NodeJS.ProcessEnv = {
    ...UNREACHABLE_TRON,
    TRON_FUNDER_PRIVATE_KEY: `0x${"33".repeat(32)}`,
    TRON_USER_ADDRESS: tronAddressToBase58(tronAddressFromEvm(USER)),
    TRON_VAULT_ADDRESS: tronAddressToBase58(tronAddressFromEvm(VAULT)),
    TRON_USDT_ADDRESS: USDT_TOKEN,
    TRC20_ADDRESS: PLAIN_TOKEN,
  };
  const USDT_HEX = bytesToHex(tronAddressFromEvm(USDT_TOKEN));
  const PLAIN_HEX = bytesToHex(tronAddressFromEvm(PLAIN_TOKEN));

  let tokenBalances: Record<string, bigint>;
  let transfers: { token: string; to: string; amount: bigint }[];

  beforeEach(() => {
    transfers = [];
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<
          string,
          string
        >;
        const answer = (path: string): object => {
          switch (path) {
            // Every account holds its TRX floor, so the only transactions are TRC-20 transfers.
            case "/wallet/getaccount":
              return { balance: 2_000_000_000 };
            case "/wallet/triggerconstantcontract": {
              const balance = tokenBalances[body.contract_address ?? ""] ?? 0n;
              return { constant_result: [balance.toString(16).padStart(64, "0")] };
            }
            case "/wallet/triggersmartcontract": {
              const parameter = body.parameter ?? "";
              transfers.push({
                token: body.contract_address ?? "",
                to: parameter.slice(24, 64),
                amount: BigInt(`0x${parameter.slice(64)}`),
              });
              return { transaction: { txID: "ab".repeat(32), raw_data: {}, raw_data_hex: "00" } };
            }
            case "/wallet/broadcasttransaction":
              return { result: true };
            case "/wallet/gettransactioninfobyid":
              return { blockNumber: 1, receipt: { result: "SUCCESS" } };
            default:
              throw new Error(`the stubbed Tron node does not answer ${path}`);
          }
        };
        return Promise.resolve(new Response(JSON.stringify(answer(new URL(url).pathname))));
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each([
    {
      name: "sends nothing to a user at both floors",
      usdt: 100_000_000n,
      plain: 100_000_000n,
      expected: [],
    },
    {
      name: "tops the user up to its floor of the plain test token",
      usdt: 100_000_000n,
      plain: 40_000_000n,
      expected: [{ token: PLAIN_HEX, to: "11".repeat(20), amount: 60_000_000n }],
    },
    {
      name: "tops the user up to its floors of both test tokens",
      usdt: 0n,
      plain: 0n,
      expected: [
        { token: USDT_HEX, to: "11".repeat(20), amount: 100_000_000n },
        { token: PLAIN_HEX, to: "11".repeat(20), amount: 100_000_000n },
      ],
    },
  ])("$name", async ({ usdt, plain, expected }) => {
    tokenBalances = { [USDT_HEX]: usdt, [PLAIN_HEX]: plain };
    await fundTronAccounts({ ...FUNDED_ENV });
    expect(transfers).toEqual(expected);
  });
});

describe("tronTrxFloor", () => {
  it.each([
    { raw: undefined, expected: 2_000_000_000n },
    { raw: "", expected: 2_000_000_000n },
    { raw: "150000000", expected: 150_000_000n },
    { raw: " 1 ", expected: 1n },
  ])("reads $raw as $expected sun", ({ raw, expected }) => {
    expect(tronTrxFloor({ TRON_TRX_FLOOR: raw })).toBe(expected);
  });

  it.each([{ raw: "0" }, { raw: "-5" }, { raw: "1.5" }, { raw: "150 TRX" }, { raw: "0100" }])(
    "refuses $raw",
    ({ raw }) => {
      expect(() => tronTrxFloor({ TRON_TRX_FLOOR: raw })).toThrow(
        "TRON_TRX_FLOOR must be a positive integer of sun",
      );
    },
  );
});
