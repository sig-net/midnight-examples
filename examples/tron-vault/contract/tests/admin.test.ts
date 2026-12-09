import {
  CompactTypeBytes,
  CompactTypeVector,
  transientHash,
  upgradeFromTransient,
} from "@midnight-ntwrk/compact-runtime";
import { describe, expect, it } from "vitest";

import { pureCircuits } from "../src/index.ts";
import {
  asCaller,
  bytes,
  deployInitialisedVault,
  deployVault,
  FEE_RECIPIENT_COIN_KEY,
  FEE_RECIPIENT_ENCRYPTION_KEY,
  ledgerOf,
  MPC_KEY_VERSION,
  MPC_RESPONSE_KEY,
  OTHER_SECRET_KEY,
  SECRET_KEY,
  TOKEN_FEES,
  TRON_START_HEIGHT,
  USDT,
  VAULT_TRON,
} from "./vault-simulator.ts";

describe("initialise", () => {
  it("stores the vault's configuration and sets lastSeen to the start height", async () => {
    const { ctx } = await deployInitialisedVault();
    const state = ledgerOf(ctx);
    expect(state.initialised).toBe(true);
    expect(state.vaultTronAddress).toEqual(VAULT_TRON);
    expect(state.mpcResponseKey).toEqual(MPC_RESPONSE_KEY);
    expect(state.mpcKeyVersion).toBe(MPC_KEY_VERSION);
    expect(state.lastSeen).toBe(TRON_START_HEIGHT);
    expect(state.usdtAddress).toEqual(USDT);
  });

  it("runs once", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    await expect(
      contract.circuits.initialise(
        ctx,
        VAULT_TRON,
        MPC_RESPONSE_KEY,
        MPC_KEY_VERSION,
        TRON_START_HEIGHT,
        USDT,
        FEE_RECIPIENT_COIN_KEY,
        FEE_RECIPIENT_ENCRYPTION_KEY,
      ),
    ).rejects.toThrow(/Already initialised/);
  });

  it("is deployer-gated", async () => {
    const { contract, ctx } = await deployVault(SECRET_KEY);
    await expect(
      contract.circuits.initialise(
        asCaller(ctx, OTHER_SECRET_KEY),
        VAULT_TRON,
        MPC_RESPONSE_KEY,
        MPC_KEY_VERSION,
        TRON_START_HEIGHT,
        USDT,
        FEE_RECIPIENT_COIN_KEY,
        FEE_RECIPIENT_ENCRYPTION_KEY,
      ),
    ).rejects.toThrow(/Not the deployer/);
  });

  it("refuses a key version other than 1", async () => {
    const { contract, ctx } = await deployVault(SECRET_KEY);
    await expect(
      contract.circuits.initialise(
        ctx,
        VAULT_TRON,
        MPC_RESPONSE_KEY,
        2n,
        TRON_START_HEIGHT,
        USDT,
        FEE_RECIPIENT_COIN_KEY,
        FEE_RECIPIENT_ENCRYPTION_KEY,
      ),
    ).rejects.toThrow(/keyVersion must be 1/);
  });
});

describe("addAllowedToken", () => {
  it("lists an unshifted token with factor 1 and its domain separator as colour", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const listed = (await contract.circuits.addAllowedToken(ctx, TOKEN, TOKEN_FEES, UNSHIFTED))
      .context;
    expect(ledgerOf(listed).allowedTokens.lookup(TOKEN)).toEqual({
      fees: TOKEN_FEES,
      factor: UNSHIFTED,
      colour: pureCircuits.tokenDomainSeparator(TOKEN),
    });
  });

  it("lists a shifted token with its factor and its shifted colour", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const listed = (await contract.circuits.addAllowedToken(ctx, TOKEN, TOKEN_FEES, SHIFT_12))
      .context;
    expect(ledgerOf(listed).allowedTokens.lookup(TOKEN)).toEqual({
      fees: TOKEN_FEES,
      factor: SHIFT_12,
      colour: pureCircuits.coinColour(TOKEN, SHIFT_12),
    });
  });

  it.each([
    {
      name: "the zero address",
      token: new Uint8Array(20),
      factor: UNSHIFTED,
      throws: /Token address cannot be zero/,
    },
    { name: "a zero factor", token: OTHER_TOKEN, factor: 0n, throws: /Factor must be positive/ },
    {
      name: "a listed token at the same factor",
      token: TOKEN,
      factor: UNSHIFTED,
      throws: /Token already allowed/,
    },
    {
      name: "a listed token at another factor",
      token: TOKEN,
      factor: SHIFT_12,
      throws: /Token already allowed/,
    },
  ])("refuses $name and keeps the listing", async ({ token, factor, throws }) => {
    const { contract, ctx } = await deployInitialisedVault();
    const listed = (await contract.circuits.addAllowedToken(ctx, TOKEN, TOKEN_FEES, UNSHIFTED))
      .context;
    await expect(
      contract.circuits.addAllowedToken(listed, token, TOKEN_FEES, factor),
    ).rejects.toThrow(throws);
    expect(ledgerOf(listed).allowedTokens.lookup(TOKEN).factor).toBe(UNSHIFTED);
  });

  it("is deployer-gated", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    await expect(
      contract.circuits.addAllowedToken(
        asCaller(ctx, OTHER_SECRET_KEY),
        TOKEN,
        TOKEN_FEES,
        UNSHIFTED,
      ),
    ).rejects.toThrow(/Not the deployer/);
  });

  it("refuses before initialise", async () => {
    const { contract, ctx } = await deployVault(SECRET_KEY);
    await expect(
      contract.circuits.addAllowedToken(ctx, TOKEN, TOKEN_FEES, UNSHIFTED),
    ).rejects.toThrow(/Not initialised/);
  });
});

describe("coinColour", () => {
  // The definitions recomputed with the runtime's own transientHash: a change to a tag, an
  // input or their order renames coins already minted.
  it.each([
    {
      name: "an unshifted token is hash(vault:token:, token)",
      factor: UNSHIFTED,
      inputs: [padded("vault:token:"), fieldBytes(TOKEN)],
    },
    {
      name: "a shifted token is hash(vault:token:shifted:, token, factor)",
      factor: SHIFT_12,
      inputs: [padded("vault:token:shifted:"), fieldBytes(TOKEN), fieldBytes(SHIFT_12)],
    },
  ])("$name", ({ factor, inputs }) => {
    const hashType = new CompactTypeVector(inputs.length, new CompactTypeBytes(32));
    expect(pureCircuits.coinColour(TOKEN, factor)).toEqual(
      upgradeFromTransient(transientHash(hashType, inputs)),
    );
  });

  it("keeps an unshifted token's colour at its domain separator", () => {
    expect(pureCircuits.coinColour(TOKEN, UNSHIFTED)).toEqual(
      pureCircuits.tokenDomainSeparator(TOKEN),
    );
  });

  it.each([
    { name: "the same token unshifted", token: TOKEN, factor: UNSHIFTED },
    { name: "the same token at another factor", token: TOKEN, factor: SHIFT_6 },
    { name: "another token at the same factor", token: OTHER_TOKEN, factor: SHIFT_12 },
  ])("gives a shifted token a colour apart from $name", ({ token, factor }) => {
    expect(pureCircuits.coinColour(TOKEN, SHIFT_12)).not.toEqual(
      pureCircuits.coinColour(token, factor),
    );
  });
});

describe("baseOfUnits", () => {
  it.each([
    { name: "an unshifted amount", units: AMOUNT, factor: UNSHIFTED, base: AMOUNT },
    { name: "a 10^12 shift", units: AMOUNT, factor: SHIFT_12, base: AMOUNT * SHIFT_12 },
    {
      name: "the Uint<64> maximum at the Uint<64> maximum factor",
      units: UINT64_MAX,
      factor: UINT64_MAX,
      base: UINT64_MAX * UINT64_MAX,
    },
  ])("scales $name to base units", ({ units, factor, base }) => {
    expect(pureCircuits.baseOfUnits(units, factor)).toBe(base);
  });
});

describe("identity commitments", () => {
  it("userCommitment is hash(secret, vault:user:)", () => {
    const hashType = new CompactTypeVector(2, new CompactTypeBytes(32));
    expect(pureCircuits.userCommitment(SECRET_KEY)).toEqual(
      upgradeFromTransient(transientHash(hashType, [SECRET_KEY, padded("vault:user:")])),
    );
  });

  it("ownershipCommitment is hash(secret, request id, vault:request:)", () => {
    const hashType = new CompactTypeVector(3, new CompactTypeBytes(32));
    expect(pureCircuits.ownershipCommitment(REQUEST_ID, SECRET_KEY)).toEqual(
      upgradeFromTransient(
        transientHash(hashType, [SECRET_KEY, REQUEST_ID, padded("vault:request:")]),
      ),
    );
  });

  it("vaultOutputSchema is the TRC-20 transfer's bool return", () => {
    expect(pureCircuits.vaultOutputSchema()).toEqual(
      new TextEncoder().encode('[{"name":"success","type":"bool"}]'),
    );
  });
});

const TOKEN = bytes(20, 0x7a);
const OTHER_TOKEN = bytes(20, 0x6b);
const UNSHIFTED = 1n;
const SHIFT_6 = 10n ** 6n;
const SHIFT_12 = 10n ** 12n;
const AMOUNT = 1_000_000n;
const UINT64_MAX = 18446744073709551615n;
const REQUEST_ID = bytes(32, 0x3c);

/** `value` as `Bytes<32>`: little-endian, zero-padded, as Compact's `as Field as Bytes<32>`. */
function fieldBytes(value: Uint8Array | bigint): Uint8Array {
  const out = new Uint8Array(32);
  if (typeof value === "bigint") {
    let rest = value;
    for (let i = 0; rest > 0n; i += 1, rest >>= 8n) out[i] = Number(rest & 0xffn);
  } else {
    out.set(value);
  }
  return out;
}

/** `pad(32, text)`: the ASCII bytes, zero-padded. */
function padded(text: string): Uint8Array {
  return fieldBytes(new TextEncoder().encode(text));
}
