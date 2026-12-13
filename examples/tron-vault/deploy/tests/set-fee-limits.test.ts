// How the VAULT_TRON_FEE_LIMIT_* variables resolve into the limits setFeeLimits stores, how two
// sets of limits compare and how the log renders them. Offline: nothing here reads a ledger.

import type { VaultFeeLimits } from "@sig-net/midnight-examples-tron-vault-contract";
import { describe, expect, it } from "vitest";

import {
  formatVaultFeeLimits,
  resolveVaultFeeLimits,
  sameVaultFeeLimits,
} from "../src/set-fee-limits.ts";

const CURRENT: VaultFeeLimits = {
  withdraw: 100_000_000n,
  approve: 50_000_000n,
  swap: 300_000_000n,
  supply: 150_000_000n,
  redeem: 150_000_000n,
};

describe("resolveVaultFeeLimits", () => {
  /** A fee limit environment and the limits it resolves to. */
  interface ResolvedCase {
    readonly name: string;
    readonly env: Record<string, string | undefined>;
    readonly expected: VaultFeeLimits;
  }

  it.each<ResolvedCase>([
    { name: "keeps every limit when nothing is set", env: {}, expected: CURRENT },
    {
      name: "keeps a limit whose variable is blank",
      env: { VAULT_TRON_FEE_LIMIT_WITHDRAW: "" },
      expected: CURRENT,
    },
    {
      name: "replaces only the limits that are set",
      env: { VAULT_TRON_FEE_LIMIT_SUPPLY: "200000000" },
      expected: { ...CURRENT, supply: 200_000_000n },
    },
    {
      name: "replaces the swap limit alone",
      env: { VAULT_TRON_FEE_LIMIT_SWAP: "400000000" },
      expected: { ...CURRENT, swap: 400_000_000n },
    },
    {
      name: "replaces every limit",
      env: {
        VAULT_TRON_FEE_LIMIT_WITHDRAW: "1",
        VAULT_TRON_FEE_LIMIT_APPROVE: "2",
        VAULT_TRON_FEE_LIMIT_SWAP: "3",
        VAULT_TRON_FEE_LIMIT_SUPPLY: "4",
        VAULT_TRON_FEE_LIMIT_REDEEM: "5",
      },
      expected: { withdraw: 1n, approve: 2n, swap: 3n, supply: 4n, redeem: 5n },
    },
    {
      name: "accepts Tron's int64 maximum",
      env: { VAULT_TRON_FEE_LIMIT_REDEEM: "9223372036854775807" },
      expected: { ...CURRENT, redeem: 2n ** 63n - 1n },
    },
  ])("$name", ({ env, expected }) => {
    expect(resolveVaultFeeLimits(env, CURRENT)).toEqual(expected);
  });

  /** A fee limit environment and the error it is refused with. */
  interface RefusedCase {
    readonly name: string;
    readonly env: Record<string, string | undefined>;
    readonly error: string;
  }

  it.each<RefusedCase>([
    {
      name: "refuses a zero limit",
      env: { VAULT_TRON_FEE_LIMIT_APPROVE: "0" },
      error: 'VAULT_TRON_FEE_LIMIT_APPROVE must be a positive integer, got "0".',
    },
    {
      name: "refuses a negative limit",
      env: { VAULT_TRON_FEE_LIMIT_SUPPLY: "-1" },
      error: 'VAULT_TRON_FEE_LIMIT_SUPPLY must be a positive integer, got "-1".',
    },
    {
      name: "refuses a malformed swap limit",
      env: { VAULT_TRON_FEE_LIMIT_SWAP: "300 TRX" },
      error: 'VAULT_TRON_FEE_LIMIT_SWAP must be a positive integer, got "300 TRX".',
    },
    {
      name: "refuses a fractional limit",
      env: { VAULT_TRON_FEE_LIMIT_REDEEM: "1.5" },
      error: 'VAULT_TRON_FEE_LIMIT_REDEEM must be a positive integer, got "1.5".',
    },
    {
      name: "refuses a swap limit wider than int64",
      env: { VAULT_TRON_FEE_LIMIT_SWAP: "9223372036854775808" },
      error:
        "VAULT_TRON_FEE_LIMIT_SWAP must be at most 9223372036854775807, got 9223372036854775808.",
    },
  ])("$name", ({ env, error }) => {
    expect(() => resolveVaultFeeLimits(env, CURRENT)).toThrow(error);
  });
});

describe("sameVaultFeeLimits", () => {
  /** Limits compared with `CURRENT` and whether they hold the same figures. */
  interface SameCase {
    readonly name: string;
    readonly other: VaultFeeLimits;
    readonly expected: boolean;
  }

  it.each<SameCase>([
    { name: "matches limits holding the same figures", other: { ...CURRENT }, expected: true },
    {
      name: "tells a different withdraw limit apart",
      other: { ...CURRENT, withdraw: 100_000_001n },
      expected: false,
    },
    {
      name: "tells a different approve limit apart",
      other: { ...CURRENT, approve: 50_000_001n },
      expected: false,
    },
    {
      name: "tells a different swap limit apart",
      other: { ...CURRENT, swap: 300_000_001n },
      expected: false,
    },
    {
      name: "tells a different supply limit apart",
      other: { ...CURRENT, supply: 150_000_001n },
      expected: false,
    },
    {
      name: "tells a different redeem limit apart",
      other: { ...CURRENT, redeem: 150_000_001n },
      expected: false,
    },
  ])("$name", ({ other, expected }) => {
    expect(sameVaultFeeLimits(CURRENT, other)).toBe(expected);
  });
});

describe("formatVaultFeeLimits", () => {
  it("renders every limit in sun", () => {
    expect(formatVaultFeeLimits(CURRENT)).toBe(
      "withdraw 100000000, approve 50000000, swap 300000000, supply 150000000, redeem 150000000 sun",
    );
  });
});
