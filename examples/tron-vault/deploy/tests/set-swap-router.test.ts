// How TRON_SUNSWAP_ROUTER and NETWORK_ID resolve into the router setSwapRouter pins, and what a run
// does against the router a vault already holds. Offline: no case opens a wallet.

import { describe, expect, it, vi } from "vitest";

import {
  resolveSwapRouter,
  setSwapRouterOnVault,
  SetSwapRouterOutcome,
  swapRouterOutcomeFor,
} from "../src/set-swap-router.ts";

const NILE_ROUTER_BASE58 = "TFkswj6rUfK3cQtFGzungCkNXxD2UCpEVD";
const NILE_ROUTER_HEX = "0x3f7bdad42e54928e736be47d2b47d4ab9c6e788e";
const MAINNET_ROUTER_BASE58 = "TQAvWQpT9H916GckwWDJNhYZvQMkuRL7PN";
const MAINNET_ROUTER_HEX = "0x9bc8fbecba5d240b977b6fd4e9ac25b0012ef843";
const LOCAL_ROUTER_HEX = `0x${"cc".repeat(20)}`;
const ZERO_ADDRESS = `0x${"00".repeat(20)}`;

describe("resolveSwapRouter", () => {
  /** A router environment and the 20-byte router it resolves to. */
  interface ResolvedCase {
    readonly name: string;
    readonly env: Record<string, string | undefined>;
    readonly router: string;
  }

  const RESOLVED: readonly ResolvedCase[] = [
    { name: "nothing set on the local stack to the zero address", env: {}, router: ZERO_ADDRESS },
    {
      name: "a blank TRON_SUNSWAP_ROUTER on preview to the zero address",
      env: { NETWORK_ID: "preview", TRON_SUNSWAP_ROUTER: " " },
      router: ZERO_ADDRESS,
    },
    {
      name: "nothing set on preprod to Nile's router",
      env: { NETWORK_ID: "preprod" },
      router: NILE_ROUTER_HEX,
    },
    {
      name: "nothing set on mainnet to mainnet's router",
      env: { NETWORK_ID: "mainnet" },
      router: MAINNET_ROUTER_HEX,
    },
    {
      name: "a base58 TRON_SUNSWAP_ROUTER to its 20-byte form",
      env: { TRON_SUNSWAP_ROUTER: NILE_ROUTER_BASE58 },
      router: NILE_ROUTER_HEX,
    },
    {
      name: "mainnet's router in base58 to its 20-byte form",
      env: { TRON_SUNSWAP_ROUTER: MAINNET_ROUTER_BASE58 },
      router: MAINNET_ROUTER_HEX,
    },
    {
      name: "a TRON_SUNSWAP_ROUTER without 0x, in upper case, on preview",
      env: { NETWORK_ID: "preview", TRON_SUNSWAP_ROUTER: LOCAL_ROUTER_HEX.slice(2).toUpperCase() },
      router: LOCAL_ROUTER_HEX,
    },
  ];

  it.each(RESOLVED)("resolves $name", ({ env, router }) => {
    expect(resolveSwapRouter(env)).toBe(router);
  });

  const KNOWN_ACCEPTED: readonly ResolvedCase[] = [
    {
      name: "a blank TRON_SUNSWAP_ROUTER on preprod to Nile's router",
      env: { NETWORK_ID: "preprod", TRON_SUNSWAP_ROUTER: " " },
      router: NILE_ROUTER_HEX,
    },
    {
      name: "Nile's router in base58 on preprod",
      env: { NETWORK_ID: "preprod", TRON_SUNSWAP_ROUTER: NILE_ROUTER_BASE58 },
      router: NILE_ROUTER_HEX,
    },
    {
      name: "Nile's router in upper-case hex without 0x on preprod",
      env: { NETWORK_ID: "preprod", TRON_SUNSWAP_ROUTER: NILE_ROUTER_HEX.slice(2).toUpperCase() },
      router: NILE_ROUTER_HEX,
    },
    {
      name: "mainnet's router in 0x hex on mainnet",
      env: { NETWORK_ID: "mainnet", TRON_SUNSWAP_ROUTER: MAINNET_ROUTER_HEX },
      router: MAINNET_ROUTER_HEX,
    },
  ];

  it.each(KNOWN_ACCEPTED)("accepts the known address as $name", ({ env, router }) => {
    expect(resolveSwapRouter(env)).toBe(router);
  });

  /** A router a network with a known router refuses, and the refusal. */
  interface KnownRefusedCase {
    readonly name: string;
    readonly network: string;
    readonly value: string;
    readonly known: string;
  }

  const KNOWN_REFUSED: readonly KnownRefusedCase[] = [
    {
      name: "a local router on preprod",
      network: "preprod",
      value: LOCAL_ROUTER_HEX,
      known: NILE_ROUTER_BASE58,
    },
    {
      name: "the zero address on preprod",
      network: "preprod",
      value: ZERO_ADDRESS,
      known: NILE_ROUTER_BASE58,
    },
    {
      name: "Nile's router on mainnet",
      network: "mainnet",
      value: NILE_ROUTER_BASE58,
      known: MAINNET_ROUTER_BASE58,
    },
  ];

  it.each(KNOWN_REFUSED)("refuses $name over the known address", ({ network, value, known }) => {
    expect(() => resolveSwapRouter({ NETWORK_ID: network, TRON_SUNSWAP_ROUTER: value })).toThrow(
      `TRON_SUNSWAP_ROUTER holds "${value}", but ${network} pins it to ${known} `,
    );
  });

  it.each([
    { name: "a base58 router with a bad checksum", value: `${NILE_ROUTER_BASE58.slice(0, -1)}u` },
    { name: "a short hex router", value: "0x1234" },
  ])("refuses $name", ({ value }) => {
    expect(() => resolveSwapRouter({ TRON_SUNSWAP_ROUTER: value })).toThrow();
  });
});

describe("swapRouterOutcomeFor", () => {
  it.each([
    {
      name: "sets a router on a vault holding none",
      held: ZERO_ADDRESS,
      outcome: SetSwapRouterOutcome.Set,
    },
    {
      name: "skips a vault already holding the router",
      held: NILE_ROUTER_HEX,
      outcome: SetSwapRouterOutcome.AlreadySet,
    },
  ])("$name", ({ held, outcome }) => {
    expect(swapRouterOutcomeFor(held, NILE_ROUTER_HEX)).toBe(outcome);
  });

  it("refuses a vault holding another router", () => {
    expect(() => swapRouterOutcomeFor(MAINNET_ROUTER_HEX, NILE_ROUTER_HEX)).toThrow(
      `the vault already routes swaps through ${MAINNET_ROUTER_HEX}, not ${NILE_ROUTER_HEX}, ` +
        "and setSwapRouter is one-shot",
    );
  });
});

describe("setSwapRouterOnVault", () => {
  it.each([
    {
      name: "no router is set or known",
      env: {},
      line: "TRON_SUNSWAP_ROUTER is unset and undeployed has no known router, nothing to set",
    },
    {
      name: "TRON_SUNSWAP_ROUTER is the zero address",
      env: { TRON_SUNSWAP_ROUTER: ZERO_ADDRESS },
      line: "TRON_SUNSWAP_ROUTER is the zero address, nothing to set",
    },
  ])("sets nothing when $name, before any wallet", async ({ env, line }) => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await expect(
        setSwapRouterOnVault({ MIDNIGHT_VAULT_CONTRACT_ADDRESS: "00".repeat(32), ...env }),
      ).resolves.toBe(SetSwapRouterOutcome.NotConfigured);
      expect(log).toHaveBeenCalledWith(line);
    } finally {
      log.mockRestore();
    }
  });

  it("refuses a malformed TRON_SUNSWAP_ROUTER before any wallet", async () => {
    await expect(
      setSwapRouterOnVault({
        MIDNIGHT_VAULT_CONTRACT_ADDRESS: "00".repeat(32),
        TRON_SUNSWAP_ROUTER: "0x1234",
      }),
    ).rejects.toThrow(/expected a 20-byte 0x hex address/);
  });
});
