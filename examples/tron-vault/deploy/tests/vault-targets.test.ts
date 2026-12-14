import { afterEach, describe, expect, it, vi } from "vitest";

import {
  assertTronNodeChain,
  assertUsdtSealedIfAllowed,
  resolveAllowedTokens,
  resolveTokenFactors,
  resolveTokenListings,
  resolveTronStartHeight,
  resolveUsdtAddress,
} from "../src/vault-targets.ts";

const USDT_BASE58 = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t";
const USDT_HEX = "0xa614f803b6fd780986a42c78ec9c7f77e6ded13c";
const OTHER_TOKEN = "0x1c7d4b196cb0c7b01d743fbc6116a902379c7238";
const NILE_USDT_BASE58 = "TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf";
const ZERO_ADDRESS = `0x${"00".repeat(20)}`;
const NILE_GENESIS_BLOCK_ID = "0000000000000000d698d4192c56cb6be724a558448e2684802de4d6cd8690dc";
const MAINNET_GENESIS_BLOCK_ID = "00000000000000001ebf88508a03865c71d452e25f4d51194196a1d22b6653dc";
const LOCAL_GENESIS_BLOCK_ID = `0000000000000000${"ab".repeat(24)}`;
const RPC_URL = "https://tron.example:8443/v1/PLANTED-KEY/";

describe("resolveAllowedTokens", () => {
  interface ResolvedCase {
    readonly name: string;
    readonly listed: string | undefined;
    readonly tokens: readonly string[];
  }

  const RESOLVED: readonly ResolvedCase[] = [
    { name: "an unset list to nothing", listed: undefined, tokens: [] },
    { name: "a blank list to nothing", listed: "  ", tokens: [] },
    { name: "a base58 address to its 20-byte form", listed: USDT_BASE58, tokens: [USDT_HEX] },
    { name: "a 20-byte hex address", listed: OTHER_TOKEN, tokens: [OTHER_TOKEN] },
    {
      name: "a hex address without its 0x prefix, in upper case",
      listed: OTHER_TOKEN.slice(2).toUpperCase(),
      tokens: [OTHER_TOKEN],
    },
    {
      name: "both forms in listed order",
      listed: ` ${OTHER_TOKEN} , ${USDT_BASE58} ,`,
      tokens: [OTHER_TOKEN, USDT_HEX],
    },
    {
      name: "the same token in both forms to one entry",
      listed: `${USDT_BASE58},${USDT_HEX}`,
      tokens: [USDT_HEX],
    },
  ];

  it.each(RESOLVED)("resolves $name", ({ listed, tokens }) => {
    expect(resolveAllowedTokens({ TRON_ALLOWED_TOKENS: listed })).toEqual(tokens);
  });

  interface RefusedCase {
    readonly name: string;
    readonly listed: string;
    readonly error: RegExp;
  }

  const REFUSED: readonly RefusedCase[] = [
    {
      name: "a base58 address with a bad checksum",
      listed: `${USDT_BASE58.slice(0, -1)}u`,
      error: /checksum|base58/,
    },
    { name: "a short hex address", listed: "0x1234", error: /20-byte 0x hex address/ },
    { name: "the zero address", listed: `0x${"00".repeat(20)}`, error: /zero address/ },
  ];

  it.each(REFUSED)("refuses $name", ({ listed, error }) => {
    expect(() => resolveAllowedTokens({ TRON_ALLOWED_TOKENS: listed })).toThrow(error);
  });
});

describe("resolveTronStartHeight", () => {
  it.each([
    { name: "a preset height", env: { TRON_START_HEIGHT: "64100" }, height: 64_100n },
    { name: "a preset zero", env: { TRON_START_HEIGHT: "0" }, height: 0n },
  ])("resolves $name", async ({ env, height }) => {
    await expect(resolveTronStartHeight(env)).resolves.toBe(height);
  });

  it("refuses neither TRON_START_HEIGHT nor TRON_RPC_URL", async () => {
    await expect(resolveTronStartHeight({})).rejects.toThrow(
      /TRON_START_HEIGHT or TRON_RPC_URL is required/,
    );
  });

  it.each(["-1", "01", "1.5", "abc"])("refuses TRON_START_HEIGHT=%s", async (preset) => {
    await expect(resolveTronStartHeight({ TRON_START_HEIGHT: preset })).rejects.toThrow(
      /TRON_START_HEIGHT/,
    );
  });

  describe("names only the origin of a TRON_RPC_URL that does not answer", () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it.each([
      { name: "in the path", url: "https://tron.example:8443/v1/PLANTED-KEY/" },
      { name: "in the query", url: "https://tron.example:8443/?apikey=PLANTED-KEY" },
      { name: "as userinfo", url: "https://user:PLANTED-KEY@tron.example:8443" },
    ])("with a key $name", async ({ url }) => {
      vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("fetch failed"));
      const error = await resolveTronStartHeight({ TRON_RPC_URL: url }).catch(
        (thrown: unknown) => thrown,
      );
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain("https://tron.example:8443");
      expect((error as Error).message).not.toContain("PLANTED-KEY");
    });

    it("refuses a value that is not a URL without echoing it", async () => {
      await expect(resolveTronStartHeight({ TRON_RPC_URL: "PLANTED-KEY" })).rejects.toThrow(
        /^TRON_RPC_URL is not a URL/,
      );
    });
  });

  describe("proves the Tron node's chain before reading the height", () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("reads the height from a node of preprod's Tron chain", async () => {
      const fetch = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(Response.json({ blockID: NILE_GENESIS_BLOCK_ID }))
        .mockResolvedValueOnce(Response.json({ block_header: { raw_data: { number: 64_100 } } }));
      await expect(
        resolveTronStartHeight({ NETWORK_ID: "preprod", TRON_RPC_URL: RPC_URL }),
      ).resolves.toBe(64_100n);
      expect(fetch.mock.calls.map(([url]) => url)).toEqual([
        "https://tron.example:8443/v1/PLANTED-KEY/wallet/getblockbynum",
        "https://tron.example:8443/v1/PLANTED-KEY/wallet/getnowblock",
      ]);
    });

    it("refuses a node of another Tron chain on preprod, reading no height", async () => {
      const fetch = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(Response.json({ blockID: LOCAL_GENESIS_BLOCK_ID }));
      await expect(
        resolveTronStartHeight({ NETWORK_ID: "preprod", TRON_RPC_URL: RPC_URL }),
      ).rejects.toThrow(`but preprod's Tron chain starts at ${NILE_GENESIS_BLOCK_ID}`);
      expect(fetch).toHaveBeenCalledOnce();
    });
  });
});

describe("assertTronNodeChain", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    { network: "preprod", blockId: NILE_GENESIS_BLOCK_ID },
    { network: "mainnet", blockId: MAINNET_GENESIS_BLOCK_ID.toUpperCase() },
  ])(
    "accepts a Tron node's chain whose block 0 is $network's genesis",
    async ({ network, blockId }) => {
      const fetch = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(Response.json({ blockID: blockId }));
      await expect(assertTronNodeChain({ NETWORK_ID: network }, RPC_URL)).resolves.toBeUndefined();
      expect(fetch).toHaveBeenCalledExactlyOnceWith(
        "https://tron.example:8443/v1/PLANTED-KEY/wallet/getblockbynum",
        expect.objectContaining({ method: "POST", body: JSON.stringify({ num: 0 }) }),
      );
    },
  );

  it.each([
    { name: "unset", env: {} },
    { name: "undeployed", env: { NETWORK_ID: "undeployed" } },
    { name: "preview", env: { NETWORK_ID: "preview" } },
  ])("asks no Tron node's chain with NETWORK_ID $name", async ({ env }) => {
    const fetch = vi.spyOn(globalThis, "fetch");
    await expect(assertTronNodeChain(env, RPC_URL)).resolves.toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
  });

  /** A node answer the proof refuses, and the refusal. */
  interface RefusedCase {
    readonly name: string;
    readonly network: string;
    readonly answer: Response;
    readonly error: string;
  }

  const REFUSED: readonly RefusedCase[] = [
    {
      name: "a local chain's block 0 on preprod",
      network: "preprod",
      answer: Response.json({ blockID: LOCAL_GENESIS_BLOCK_ID }),
      error:
        `TRON_RPC_URL (https://tron.example:8443) answers block 0 as ${LOCAL_GENESIS_BLOCK_ID}, ` +
        `but preprod's Tron chain starts at ${NILE_GENESIS_BLOCK_ID}`,
    },
    {
      name: "Nile's block 0 on mainnet",
      network: "mainnet",
      answer: Response.json({ blockID: NILE_GENESIS_BLOCK_ID }),
      error: `but mainnet's Tron chain starts at ${MAINNET_GENESIS_BLOCK_ID}`,
    },
    {
      name: "no block id",
      network: "preprod",
      answer: Response.json({}),
      error: "TRON_RPC_URL (https://tron.example:8443) answers block 0 as nothing",
    },
    {
      name: "a null body",
      network: "preprod",
      answer: Response.json(null),
      error: "TRON_RPC_URL (https://tron.example:8443) answers block 0 as nothing",
    },
    {
      name: "an HTTP error carrying the genesis block",
      network: "preprod",
      answer: Response.json({ blockID: NILE_GENESIS_BLOCK_ID }, { status: 503 }),
      error: "TRON_RPC_URL (https://tron.example:8443) is not answering",
    },
  ];

  it.each(REFUSED)(
    "refuses a Tron node's chain answered with $name",
    async ({ network, answer, error }) => {
      vi.spyOn(globalThis, "fetch").mockResolvedValue(answer);
      const thrown = await assertTronNodeChain({ NETWORK_ID: network }, RPC_URL).catch(
        (caught: unknown) => caught,
      );
      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).message).toContain(error);
      expect((thrown as Error).message).not.toContain("PLANTED-KEY");
    },
  );

  it("refuses a silent Tron node's chain, naming only its origin", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("fetch failed"));
    await expect(assertTronNodeChain({ NETWORK_ID: "mainnet" }, RPC_URL)).rejects.toThrow(
      /^TRON_RPC_URL \(https:\/\/tron\.example:8443\) is not answering, so its Tron chain/,
    );
  });
});

describe("resolveUsdtAddress", () => {
  it.each([
    { name: "unset to the zero address", value: undefined, address: ZERO_ADDRESS },
    { name: "blank to the zero address", value: "  ", address: ZERO_ADDRESS },
    { name: "mainnet USDT in base58", value: USDT_BASE58, address: USDT_HEX },
    { name: "a 20-byte hex address", value: USDT_HEX, address: USDT_HEX },
    {
      name: "a hex address without its 0x prefix, in upper case",
      value: USDT_HEX.slice(2).toUpperCase(),
      address: USDT_HEX,
    },
  ])("resolves $name", ({ value, address }) => {
    expect(resolveUsdtAddress({ TRON_USDT_ADDRESS: value })).toBe(address);
  });

  it.each([
    { network: "preprod", base58: NILE_USDT_BASE58 },
    { network: "mainnet", base58: USDT_BASE58 },
  ])("resolves blank on $network to its known USDT", ({ network, base58 }) => {
    const known = resolveUsdtAddress({ TRON_USDT_ADDRESS: base58 });
    expect(resolveUsdtAddress({ NETWORK_ID: network, TRON_USDT_ADDRESS: " " })).toBe(known);
  });

  it.each([
    { name: "base58 on preprod", network: "preprod", value: NILE_USDT_BASE58 },
    {
      name: "upper-case hex without 0x on mainnet",
      network: "mainnet",
      value: USDT_HEX.slice(2).toUpperCase(),
    },
    { name: "0x hex on mainnet", network: "mainnet", value: USDT_HEX },
    { name: "base58 on mainnet", network: "mainnet", value: USDT_BASE58 },
  ])("accepts the known address in $name", ({ network, value }) => {
    const known = resolveUsdtAddress({ NETWORK_ID: network });
    expect(resolveUsdtAddress({ NETWORK_ID: network, TRON_USDT_ADDRESS: value })).toBe(known);
  });

  it.each([
    {
      name: "another token on preprod",
      network: "preprod",
      value: OTHER_TOKEN,
      known: NILE_USDT_BASE58,
    },
    {
      name: "the zero address on mainnet",
      network: "mainnet",
      value: ZERO_ADDRESS,
      known: USDT_BASE58,
    },
    {
      name: "Nile USDT on mainnet",
      network: "mainnet",
      value: NILE_USDT_BASE58,
      known: USDT_BASE58,
    },
  ])("refuses $name over the known address", ({ network, value, known }) => {
    expect(() => resolveUsdtAddress({ NETWORK_ID: network, TRON_USDT_ADDRESS: value })).toThrow(
      `TRON_USDT_ADDRESS holds "${value}", but ${network} pins it to ${known} `,
    );
  });

  it("resolves blank on preview to the zero address", () => {
    expect(resolveUsdtAddress({ NETWORK_ID: "preview" })).toBe(ZERO_ADDRESS);
  });

  it("resolves Nile USDT to a 20-byte address", () => {
    expect(resolveUsdtAddress({ TRON_USDT_ADDRESS: NILE_USDT_BASE58 })).toMatch(/^0x[0-9a-f]{40}$/);
  });

  it.each([
    { name: "a base58 address with a bad checksum", value: `${USDT_BASE58.slice(0, -1)}u` },
    { name: "a short hex address", value: "0x1234" },
  ])("refuses $name", ({ value }) => {
    expect(() => resolveUsdtAddress({ TRON_USDT_ADDRESS: value })).toThrow();
  });
});

describe("assertUsdtSealedIfAllowed", () => {
  it.each([USDT_BASE58, NILE_USDT_BASE58])("refuses %s allowed with a zero USDT", (base58) => {
    const usdt = resolveUsdtAddress({ TRON_USDT_ADDRESS: base58 });
    expect(() => {
      assertUsdtSealedIfAllowed([OTHER_TOKEN, usdt], ZERO_ADDRESS);
    }).toThrow(/TRON_USDT_ADDRESS/);
  });

  it.each([
    { name: "a known USDT allowed with USDT sealed", tokens: [USDT_HEX], usdt: USDT_HEX },
    { name: "other tokens allowed with a zero USDT", tokens: [OTHER_TOKEN], usdt: ZERO_ADDRESS },
  ])("accepts $name", ({ tokens, usdt }) => {
    expect(() => {
      assertUsdtSealedIfAllowed(tokens, usdt);
    }).not.toThrow();
  });
});

describe("resolveTokenFactors", () => {
  interface ResolvedCase {
    readonly name: string;
    readonly factors: string | undefined;
    readonly expected: ReadonlyMap<string, bigint>;
  }

  const RESOLVED: readonly ResolvedCase[] = [
    { name: "unset to no factor", factors: undefined, expected: new Map() },
    { name: "blank to no factor", factors: " ", expected: new Map() },
    {
      name: "a base58 key to its 20-byte form, with a string factor",
      factors: JSON.stringify({ [USDT_BASE58]: "1000000000000" }),
      expected: new Map([[USDT_HEX, 1_000_000_000_000n]]),
    },
    {
      name: "a hex key without 0x in upper case, with a number factor",
      factors: JSON.stringify({ [OTHER_TOKEN.slice(2).toUpperCase()]: 1 }),
      expected: new Map([[OTHER_TOKEN, 1n]]),
    },
    {
      name: "the Uint<64> maximum",
      factors: JSON.stringify({ [OTHER_TOKEN]: "18446744073709551615" }),
      expected: new Map([[OTHER_TOKEN, 2n ** 64n - 1n]]),
    },
  ];

  it.each(RESOLVED)("resolves $name", ({ factors, expected }) => {
    expect(resolveTokenFactors({ TRON_TOKEN_FACTORS: factors })).toEqual(expected);
  });

  interface RefusedCase {
    readonly name: string;
    readonly factors: string;
    readonly error: RegExp;
  }

  const REFUSED: readonly RefusedCase[] = [
    { name: "a value that is not JSON", factors: "{", error: /must be a JSON object/ },
    { name: "a JSON array", factors: "[]", error: /must be a JSON object/ },
    {
      name: "a zero factor",
      factors: JSON.stringify({ [OTHER_TOKEN]: "0" }),
      error: /must be a positive integer, got "0"/,
    },
    {
      name: "a negative factor",
      factors: JSON.stringify({ [OTHER_TOKEN]: -1 }),
      error: /must be a positive integer, got "-1"/,
    },
    {
      name: "a fractional factor",
      factors: JSON.stringify({ [OTHER_TOKEN]: 1.5 }),
      error: /must be an integer, got 1.5/,
    },
    {
      name: "a factor wider than Uint<64>",
      factors: JSON.stringify({ [OTHER_TOKEN]: "18446744073709551616" }),
      error: /must fit a Uint<64>/,
    },
    {
      name: "a factor that is neither a string nor a number",
      factors: JSON.stringify({ [OTHER_TOKEN]: true }),
      error: /as a string or a number/,
    },
    {
      name: "the zero address",
      factors: JSON.stringify({ [ZERO_ADDRESS]: "1" }),
      error: /zero address/,
    },
    {
      name: "one token named in both forms",
      factors: JSON.stringify({ [USDT_BASE58]: "1", [USDT_HEX]: "1" }),
      error: /names 0xa614f803b6fd780986a42c78ec9c7f77e6ded13c twice/,
    },
  ];

  it.each(REFUSED)("refuses $name", ({ factors, error }) => {
    expect(() => resolveTokenFactors({ TRON_TOKEN_FACTORS: factors })).toThrow(error);
  });
});

describe("resolveTokenListings", () => {
  const FEES = { withdraw: 1n, swap: 4n, supply: 2n, redeem: 3n };
  const FLAT_FEES_SET = {
    VAULT_FEE_WITHDRAW: "1",
    VAULT_FEE_SWAP: "4",
    VAULT_FEE_SUPPLY: "2",
    VAULT_FEE_REDEEM: "3",
  };

  it("lists each token with its fees and named factor, and factor 1 when unnamed", () => {
    const env = {
      ...FLAT_FEES_SET,
      TRON_ALLOWED_TOKENS: `${USDT_BASE58},${OTHER_TOKEN}`,
      TRON_TOKEN_FACTORS: JSON.stringify({ [OTHER_TOKEN]: "1000000000000" }),
    };
    expect(resolveTokenListings(env)).toEqual(
      new Map([
        [USDT_HEX, { fees: FEES, factor: 1n }],
        [OTHER_TOKEN, { fees: FEES, factor: 1_000_000_000_000n }],
      ]),
    );
  });

  it("lists a token VAULT_TOKEN_FEES prices with its own fees", () => {
    const env = {
      ...FLAT_FEES_SET,
      TRON_ALLOWED_TOKENS: `${USDT_BASE58},${OTHER_TOKEN}`,
      VAULT_TOKEN_FEES: JSON.stringify({
        [USDT_BASE58]: { withdraw: "10", swap: "40", supply: "20", redeem: "30" },
      }),
    };
    expect(resolveTokenListings(env)).toEqual(
      new Map([
        [USDT_HEX, { fees: { withdraw: 10n, swap: 40n, supply: 20n, redeem: 30n }, factor: 1n }],
        [OTHER_TOKEN, { fees: FEES, factor: 1n }],
      ]),
    );
  });

  it("refuses a factor naming a token the list leaves out", () => {
    const env = {
      ...FLAT_FEES_SET,
      TRON_ALLOWED_TOKENS: USDT_BASE58,
      TRON_TOKEN_FACTORS: JSON.stringify({ [OTHER_TOKEN]: "1000000000000" }),
    };
    expect(() => resolveTokenListings(env)).toThrow(
      `TRON_TOKEN_FACTORS names ${OTHER_TOKEN}, which TRON_ALLOWED_TOKENS does not list.`,
    );
  });

  it("refuses to list the lend share token with no factor for it", () => {
    const env = {
      ...FLAT_FEES_SET,
      TRON_ALLOWED_TOKENS: `${USDT_BASE58},${OTHER_TOKEN}`,
      TRON_LEND_SHARE_TOKEN: OTHER_TOKEN,
    };
    expect(() => resolveTokenListings(env)).toThrow(
      `TRON_TOKEN_FACTORS must name TRON_LEND_SHARE_TOKEN ${OTHER_TOKEN}`,
    );
  });

  it("lists the other tokens without a factor for a lend share token it leaves out", () => {
    const env = {
      ...FLAT_FEES_SET,
      TRON_ALLOWED_TOKENS: USDT_BASE58,
      TRON_LEND_SHARE_TOKEN: OTHER_TOKEN,
    };
    expect(resolveTokenListings(env)).toEqual(new Map([[USDT_HEX, { fees: FEES, factor: 1n }]]));
  });

  it("refuses an unpriced token on a deployed network with no flat fees", () => {
    const env = { NETWORK_ID: "preview", TRON_ALLOWED_TOKENS: OTHER_TOKEN };
    expect(() => resolveTokenListings(env)).toThrow(/VAULT_FEE_WITHDRAW is required on "preview"/);
  });

  it("lists nothing for an unset list, whatever factors are named", () => {
    const env = { TRON_TOKEN_FACTORS: JSON.stringify({ [OTHER_TOKEN]: "10" }) };
    expect(resolveTokenListings(env)).toEqual(new Map());
  });
});
