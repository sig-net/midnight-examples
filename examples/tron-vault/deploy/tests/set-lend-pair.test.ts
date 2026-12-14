// How the TRON_LEND_* variables resolve into the pair setLendPair records, and the check of the
// share token's asset. Offline: every Tron node answer is a stubbed fetch.

import { afterEach, describe, expect, it, vi } from "vitest";

import { addAllowedTokensToVault } from "../src/add-allowed-tokens.ts";
import {
  assertLendPairListed,
  assertLendShareTokenAsset,
  type LendPair,
  resolveLendPair,
  setLendPairOnVault,
  SetLendPairOutcome,
} from "../src/set-lend-pair.ts";
import type { TokenListing } from "../src/vault-targets.ts";

const USDT_BASE58 = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t";
const USDT_HEX = "0xa614f803b6fd780986a42c78ec9c7f77e6ded13c";
const JUSDT_V2_BASE58 = "TXejU9jmd1ooQyY3Zmpo15yN7MjSFYUESg";
const JUSDT_V2_HEX = "0xedd44bf022ef0fd07c5237d7f6728818f019f305";
const SHARE_TOKEN = `0x${"bb".repeat(20)}`;
const ZERO_ADDRESS = `0x${"00".repeat(20)}`;
const SHARE_FACTOR = 1_000_000_000_000n;

const VALID_ENV = {
  TRON_LEND_UNDERLYING: USDT_BASE58,
  TRON_LEND_SHARE_TOKEN: SHARE_TOKEN,
  TRON_LEND_MIN_SUPPLY: "1000000",
  TRON_TOKEN_FACTORS: JSON.stringify({ [SHARE_TOKEN]: "1000000000000" }),
} as const;

describe("resolveLendPair", () => {
  /** A lend pair environment and the pair it resolves to. */
  interface ResolvedCase {
    readonly name: string;
    readonly env: Record<string, string | undefined>;
    readonly pair: LendPair | undefined;
  }

  const RESOLVED: readonly ResolvedCase[] = [
    { name: "nothing set to no pair", env: {}, pair: undefined },
    {
      name: "all three blank to no pair",
      env: { TRON_LEND_UNDERLYING: " ", TRON_LEND_SHARE_TOKEN: "", TRON_LEND_MIN_SUPPLY: "" },
      pair: undefined,
    },
    {
      name: "a base58 underlying and a hex share token to their 20-byte forms",
      env: VALID_ENV,
      pair: {
        underlying: USDT_HEX,
        shareToken: SHARE_TOKEN,
        minSupply: 1_000_000n,
        shareFactor: SHARE_FACTOR,
      },
    },
    {
      name: "the mainnet JustLend V2 USDT vault as the share token",
      env: {
        ...VALID_ENV,
        TRON_LEND_SHARE_TOKEN: JUSDT_V2_BASE58,
        TRON_TOKEN_FACTORS: JSON.stringify({ [JUSDT_V2_BASE58]: "1000000000000" }),
      },
      pair: {
        underlying: USDT_HEX,
        shareToken: JUSDT_V2_HEX,
        minSupply: 1_000_000n,
        shareFactor: SHARE_FACTOR,
      },
    },
    {
      name: "the Uint<64> maximum minimum",
      env: { ...VALID_ENV, TRON_LEND_MIN_SUPPLY: "18446744073709551615" },
      pair: {
        underlying: USDT_HEX,
        shareToken: SHARE_TOKEN,
        minSupply: 2n ** 64n - 1n,
        shareFactor: SHARE_FACTOR,
      },
    },
  ];

  it.each(RESOLVED)("resolves $name", ({ env, pair }) => {
    expect(resolveLendPair(env)).toEqual(pair);
  });

  /** A lend pair environment the resolution refuses, and the refusal. */
  interface RefusedCase {
    readonly name: string;
    readonly env: Record<string, string | undefined>;
    readonly error: RegExp;
  }

  const REFUSED: readonly RefusedCase[] = [
    {
      name: "a pair without its minimum",
      env: { ...VALID_ENV, TRON_LEND_MIN_SUPPLY: undefined },
      error: /set all three or none/,
    },
    {
      name: "a minimum alone",
      env: { TRON_LEND_MIN_SUPPLY: "1" },
      error: /set all three or none/,
    },
    {
      name: "a zero minimum",
      env: { ...VALID_ENV, TRON_LEND_MIN_SUPPLY: "0" },
      error: /TRON_LEND_MIN_SUPPLY must be a positive integer that fits a Uint<64>, got "0"/,
    },
    {
      name: "a minimum wider than Uint<64>",
      env: { ...VALID_ENV, TRON_LEND_MIN_SUPPLY: "18446744073709551616" },
      error: /TRON_LEND_MIN_SUPPLY must be a positive integer that fits a Uint<64>/,
    },
    {
      name: "a fractional minimum",
      env: { ...VALID_ENV, TRON_LEND_MIN_SUPPLY: "1.5" },
      error: /TRON_LEND_MIN_SUPPLY must be a positive integer/,
    },
    {
      name: "a zero share token",
      env: { ...VALID_ENV, TRON_LEND_SHARE_TOKEN: ZERO_ADDRESS },
      error: /TRON_LEND_SHARE_TOKEN is the zero address/,
    },
    {
      name: "a short underlying",
      env: { ...VALID_ENV, TRON_LEND_UNDERLYING: "0x1234" },
      error: /expected a 20-byte 0x hex address/,
    },
    {
      name: "one token in both roles, in two forms",
      env: { ...VALID_ENV, TRON_LEND_SHARE_TOKEN: USDT_HEX },
      error: /name the same token/,
    },
    {
      name: "a share token TRON_TOKEN_FACTORS leaves out",
      env: { ...VALID_ENV, TRON_TOKEN_FACTORS: undefined },
      error: new RegExp(`TRON_TOKEN_FACTORS must name TRON_LEND_SHARE_TOKEN ${SHARE_TOKEN}`),
    },
    {
      name: "a factor naming only the underlying",
      env: { ...VALID_ENV, TRON_TOKEN_FACTORS: JSON.stringify({ [USDT_BASE58]: "1" }) },
      error: /TRON_TOKEN_FACTORS must name TRON_LEND_SHARE_TOKEN/,
    },
  ];

  it.each(REFUSED)("refuses $name", ({ env, error }) => {
    expect(() => resolveLendPair(env)).toThrow(error);
  });
});

describe("assertLendPairListed", () => {
  const PAIR: LendPair = {
    underlying: USDT_HEX,
    shareToken: SHARE_TOKEN,
    minSupply: 1_000_000n,
    shareFactor: SHARE_FACTOR,
  };
  const LISTING: TokenListing = {
    fees: { withdraw: 0n, swap: 0n, supply: 0n, redeem: 0n },
    factor: 1n,
  };

  it("admits a pair whose tokens this run lists", () => {
    expect(() => {
      assertLendPairListed(
        PAIR,
        new Map([
          [USDT_HEX, LISTING],
          [SHARE_TOKEN, LISTING],
        ]),
      );
    }).not.toThrow();
  });

  it.each([
    {
      name: "the share token",
      listed: [USDT_HEX],
      error: `TRON_LEND_SHARE_TOKEN ${SHARE_TOKEN} is not in TRON_ALLOWED_TOKENS, so the pair cannot be set.`,
    },
    {
      name: "the underlying",
      listed: [SHARE_TOKEN],
      error: `TRON_LEND_UNDERLYING ${USDT_HEX} is not in TRON_ALLOWED_TOKENS, so the pair cannot be set.`,
    },
  ])("refuses a listing that leaves out $name", ({ listed, error }) => {
    expect(() => {
      assertLendPairListed(PAIR, new Map(listed.map((token) => [token, LISTING])));
    }).toThrow(error);
  });
});

describe("addAllowedTokensToVault", () => {
  it("refuses to list a paired share token TRON_TOKEN_FACTORS leaves out, before any wallet", async () => {
    await expect(
      addAllowedTokensToVault({
        ...VALID_ENV,
        TRON_TOKEN_FACTORS: undefined,
        TRON_ALLOWED_TOKENS: `${USDT_BASE58},${SHARE_TOKEN}`,
        MIDNIGHT_VAULT_CONTRACT_ADDRESS: "00".repeat(32),
      }),
    ).rejects.toThrow(`TRON_TOKEN_FACTORS must name TRON_LEND_SHARE_TOKEN ${SHARE_TOKEN}`);
  });
});

describe("assertLendShareTokenAsset", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const PAIR: LendPair = {
    underlying: USDT_HEX,
    shareToken: SHARE_TOKEN,
    minSupply: 1_000_000n,
    shareFactor: SHARE_FACTOR,
  };
  const RPC_ENV = { TRON_RPC_URL: "https://tron.example:8443/v1/PLANTED-KEY/" } as const;
  const UNDERLYING_WORD = `${"00".repeat(12)}${USDT_HEX.slice(2)}`;
  const NILE_GENESIS_BLOCK_ID = "0000000000000000d698d4192c56cb6be724a558448e2684802de4d6cd8690dc";

  it("accepts a share token's asset that is the underlying, asking the node for asset()", async () => {
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(Response.json({ constant_result: [UNDERLYING_WORD.toUpperCase()] }));
    await expect(assertLendShareTokenAsset(RPC_ENV, PAIR)).resolves.toBeUndefined();
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      "https://tron.example:8443/v1/PLANTED-KEY/wallet/triggerconstantcontract",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          owner_address: `41${SHARE_TOKEN.slice(2)}`,
          contract_address: `41${SHARE_TOKEN.slice(2)}`,
          function_selector: "asset()",
          parameter: "",
        }),
      }),
    );
  });

  /** A Tron node answer the check refuses, and the refusal. */
  interface AnsweredCase {
    readonly name: string;
    readonly answer: Response;
    readonly error: string;
  }

  const ANSWERED: readonly AnsweredCase[] = [
    {
      name: "another address",
      answer: Response.json({ constant_result: [`${"00".repeat(12)}${"cc".repeat(20)}`] }),
      error: `TRON_LEND_SHARE_TOKEN ${SHARE_TOKEN}'s asset() is 0x${"cc".repeat(20)}, not TRON_LEND_UNDERLYING ${USDT_HEX}`,
    },
    {
      name: "the empty result of a token with no asset()",
      answer: Response.json({ result: { result: true }, constant_result: [""] }),
      error: `TRON_LEND_SHARE_TOKEN ${SHARE_TOKEN}'s asset() returned no 32-byte address word`,
    },
    {
      name: "a result longer than one word",
      answer: Response.json({ constant_result: [`${UNDERLYING_WORD}${"00".repeat(32)}`] }),
      error: `TRON_LEND_SHARE_TOKEN ${SHARE_TOKEN}'s asset() returned no 32-byte address word`,
    },
    {
      name: "a word with dirty upper bytes",
      answer: Response.json({ constant_result: [`${"ff".repeat(12)}${USDT_HEX.slice(2)}`] }),
      error: `TRON_LEND_SHARE_TOKEN ${SHARE_TOKEN}'s asset() returned no 32-byte address word`,
    },
    {
      name: "a word whose twelfth upper byte is 41",
      answer: Response.json({ constant_result: [`${"00".repeat(11)}41${USDT_HEX.slice(2)}`] }),
      error: `TRON_LEND_SHARE_TOKEN ${SHARE_TOKEN}'s asset() returned no 32-byte address word`,
    },
    {
      name: "two words",
      answer: Response.json({ constant_result: [UNDERLYING_WORD, UNDERLYING_WORD] }),
      error: `TRON_LEND_SHARE_TOKEN ${SHARE_TOKEN}'s asset() returned no 32-byte address word`,
    },
    {
      name: "a null body",
      answer: Response.json(null),
      error: `TRON_LEND_SHARE_TOKEN ${SHARE_TOKEN}'s asset() returned no 32-byte address word`,
    },
    {
      name: "an error code and no result",
      answer: Response.json({ result: { code: "OTHER_ERROR" } }),
      error: `TRON_LEND_SHARE_TOKEN ${SHARE_TOKEN}'s asset() was answered with an error (OTHER_ERROR)`,
    },
    {
      name: "an error code beside a good word",
      answer: Response.json({
        result: { code: "CONTRACT_VALIDATE_ERROR" },
        constant_result: [UNDERLYING_WORD],
      }),
      error: `TRON_LEND_SHARE_TOKEN ${SHARE_TOKEN}'s asset() was answered with an error (CONTRACT_VALIDATE_ERROR)`,
    },
    {
      name: "a revert message beside a good word",
      answer: Response.json({
        result: { message: "REVERT opcode executed" },
        constant_result: [UNDERLYING_WORD],
      }),
      error: `TRON_LEND_SHARE_TOKEN ${SHARE_TOKEN}'s asset() was answered with an error (no code)`,
    },
    {
      name: "an HTTP error carrying a good word",
      answer: Response.json({ constant_result: [UNDERLYING_WORD] }, { status: 503 }),
      error: `TRON_RPC_URL (https://tron.example:8443) is not answering, so TRON_LEND_SHARE_TOKEN ${SHARE_TOKEN}'s asset() cannot be read`,
    },
  ];

  it.each(ANSWERED)(
    "refuses a share token's asset answered with $name",
    async ({ answer, error }) => {
      vi.spyOn(globalThis, "fetch").mockResolvedValue(answer);
      await expect(assertLendShareTokenAsset(RPC_ENV, PAIR)).rejects.toThrow(error);
    },
  );

  it("proves the Tron node's chain on preprod before asking the share token's asset", async () => {
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ blockID: NILE_GENESIS_BLOCK_ID }))
      .mockResolvedValueOnce(Response.json({ constant_result: [UNDERLYING_WORD] }));
    await expect(
      assertLendShareTokenAsset({ ...RPC_ENV, NETWORK_ID: "preprod" }, PAIR),
    ).resolves.toBeUndefined();
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      "https://tron.example:8443/v1/PLANTED-KEY/wallet/getblockbynum",
      "https://tron.example:8443/v1/PLANTED-KEY/wallet/triggerconstantcontract",
    ]);
  });

  it("refuses a share token's asset from another Tron node's chain on preprod, asking no asset()", async () => {
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(Response.json({ blockID: `0000000000000000${"ab".repeat(24)}` }));
    await expect(
      assertLendShareTokenAsset({ ...RPC_ENV, NETWORK_ID: "preprod" }, PAIR),
    ).rejects.toThrow(`but preprod's Tron chain starts at ${NILE_GENESIS_BLOCK_ID}`);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("refuses a share token's asset a silent node cannot give, naming only its origin", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("fetch failed"));
    const error = await assertLendShareTokenAsset(RPC_ENV, PAIR).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("TRON_RPC_URL (https://tron.example:8443)");
    expect((error as Error).message).not.toContain("PLANTED-KEY");
  });

  it.each([
    { name: "unset", env: {}, error: /^TRON_RPC_URL is required to read TRON_LEND_SHARE_TOKEN/ },
    { name: "blank", env: { TRON_RPC_URL: " " }, error: /^TRON_RPC_URL is required/ },
    {
      name: "not a URL",
      env: { TRON_RPC_URL: "PLANTED-KEY" },
      error: /^TRON_RPC_URL is not a URL/,
    },
  ])("refuses a share token's asset with TRON_RPC_URL $name", async ({ env, error }) => {
    const fetch = vi.spyOn(globalThis, "fetch");
    await expect(assertLendShareTokenAsset(env, PAIR)).rejects.toThrow(error);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("setLendPairOnVault", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("asks no node for a share token's asset when no pair is named", async () => {
    const fetch = vi.spyOn(globalThis, "fetch");
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    await expect(
      setLendPairOnVault({ MIDNIGHT_VAULT_CONTRACT_ADDRESS: "00".repeat(32) }),
    ).resolves.toBe(SetLendPairOutcome.NotConfigured);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses a local Tron node's chain on preprod, before any wallet", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({ blockID: `0000000000000000${"ab".repeat(24)}` }),
    );
    await expect(
      setLendPairOnVault({
        ...VALID_ENV,
        NETWORK_ID: "preprod",
        TRON_RPC_URL: "http://127.0.0.1:9090",
        MIDNIGHT_VAULT_CONTRACT_ADDRESS: "00".repeat(32),
      }),
    ).rejects.toThrow("TRON_RPC_URL (http://127.0.0.1:9090) answers block 0 as");
  });

  it("refuses a share token's asset that is not the underlying, before any wallet", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({ constant_result: [`${"00".repeat(12)}${"cc".repeat(20)}`] }),
    );
    await expect(
      setLendPairOnVault({
        ...VALID_ENV,
        TRON_RPC_URL: "https://tron.example",
        MIDNIGHT_VAULT_CONTRACT_ADDRESS: "00".repeat(32),
      }),
    ).rejects.toThrow(`TRON_LEND_SHARE_TOKEN ${SHARE_TOKEN}'s asset() is 0x${"cc".repeat(20)}`);
  });
});
