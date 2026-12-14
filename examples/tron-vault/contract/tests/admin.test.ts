import {
  CompactTypeBytes,
  CompactTypeVector,
  keccak256,
  transientHash,
  upgradeFromTransient,
} from "@midnight-ntwrk/compact-runtime";
import { evmAddressAbiWord, hexToBytes } from "@sig-net/midnight";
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
  SIGNET_ADDRESS,
  SWAP_ROUTER,
  TOKEN_FEES,
  TRON_START_HEIGHT,
  USDT,
  VAULT_ADDRESS,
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

  it("stores the fee recipient and the default fee limits in sun", async () => {
    const { ctx } = await deployInitialisedVault();
    const state = ledgerOf(ctx);
    expect(state.feeRecipientCoinPublicKey).toEqual(FEE_RECIPIENT_COIN_KEY);
    expect(state.feeRecipientEncryptionPublicKey).toEqual(FEE_RECIPIENT_ENCRYPTION_KEY);
    expect(state.vaultFeeLimits).toEqual({
      withdraw: 100_000_000n,
      approve: 50_000_000n,
      swap: 300_000_000n,
      supply: 150_000_000n,
      redeem: 150_000_000n,
    });
  });

  it("stores the vault's Tron address as its ABI word, 12 zero bytes then the address", async () => {
    const { ctx } = await deployInitialisedVault();
    expect(ledgerOf(ctx).vaultAddressWord).toEqual(
      Uint8Array.of(...new Uint8Array(12), ...VAULT_TRON),
    );
  });

  it("sets the swap fee limit to 300 TRX", async () => {
    const sunPerTrx = 1_000_000n;
    const { ctx } = await deployInitialisedVault();
    expect(ledgerOf(ctx).vaultFeeLimits.swap).toBe(300n * sunPerTrx);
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

  it.each([
    { name: "key version 1, which predates bidirectional keys", keyVersion: 1n },
    { name: "key version 3, beyond the latest the MPC serves", keyVersion: 3n },
  ])("refuses $name", async ({ keyVersion }) => {
    const { contract, ctx } = await deployVault(SECRET_KEY);
    await expect(
      contract.circuits.initialise(
        ctx,
        VAULT_TRON,
        MPC_RESPONSE_KEY,
        keyVersion,
        TRON_START_HEIGHT,
        USDT,
        FEE_RECIPIENT_COIN_KEY,
        FEE_RECIPIENT_ENCRYPTION_KEY,
      ),
    ).rejects.toThrow(/keyVersion must be 2/);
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
      abiWord: evmAddressAbiWord(TOKEN),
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
      abiWord: evmAddressAbiWord(TOKEN),
    });
  });

  it("stores the token's ABI word, 12 zero bytes then the address", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const listed = (await contract.circuits.addAllowedToken(ctx, TOKEN, TOKEN_FEES, SHIFT_12))
      .context;
    expect(ledgerOf(listed).allowedTokens.lookup(TOKEN).abiWord).toEqual(
      Uint8Array.of(...new Uint8Array(12), ...TOKEN),
    );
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

describe("setTokenFees", () => {
  const REPRICED_FEES = { withdraw: 101n, swap: 103n, supply: 107n, redeem: 109n };

  it.each([
    { name: "an unshifted", factor: UNSHIFTED },
    { name: "a shifted", factor: SHIFT_12 },
  ])("reprices $name token and keeps its factor and colour", async ({ factor }) => {
    const { contract, ctx } = await deployInitialisedVault();
    const listed = (await contract.circuits.addAllowedToken(ctx, TOKEN, TOKEN_FEES, factor))
      .context;
    const repriced = (await contract.circuits.setTokenFees(listed, TOKEN, REPRICED_FEES)).context;
    expect(ledgerOf(repriced).allowedTokens.lookup(TOKEN)).toEqual({
      fees: REPRICED_FEES,
      factor,
      colour: pureCircuits.coinColour(TOKEN, factor),
      abiWord: evmAddressAbiWord(TOKEN),
    });
  });

  it("reprices the swap fee alone and keeps the other fees", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const listed = (await contract.circuits.addAllowedToken(ctx, TOKEN, TOKEN_FEES, UNSHIFTED))
      .context;
    const repriced = (
      await contract.circuits.setTokenFees(listed, TOKEN, { ...TOKEN_FEES, swap: 0n })
    ).context;
    expect(ledgerOf(repriced).allowedTokens.lookup(TOKEN).fees).toEqual({
      withdraw: TOKEN_FEES.withdraw,
      swap: 0n,
      supply: TOKEN_FEES.supply,
      redeem: TOKEN_FEES.redeem,
    });
  });

  it("refuses a token the vault does not allow", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const listed = (await contract.circuits.addAllowedToken(ctx, TOKEN, TOKEN_FEES, UNSHIFTED))
      .context;
    await expect(
      contract.circuits.setTokenFees(listed, OTHER_TOKEN, REPRICED_FEES),
    ).rejects.toThrow(/Token not allowed/);
  });

  it("is deployer-gated", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const listed = (await contract.circuits.addAllowedToken(ctx, TOKEN, TOKEN_FEES, UNSHIFTED))
      .context;
    await expect(
      contract.circuits.setTokenFees(asCaller(listed, OTHER_SECRET_KEY), TOKEN, REPRICED_FEES),
    ).rejects.toThrow(/Not the deployer/);
  });

  it("refuses before initialise", async () => {
    const { contract, ctx } = await deployVault(SECRET_KEY);
    await expect(contract.circuits.setTokenFees(ctx, TOKEN, REPRICED_FEES)).rejects.toThrow(
      /Not initialised/,
    );
  });
});

describe("setFeeRecipient", () => {
  const OTHER_RECIPIENT_COIN_KEY = { bytes: bytes(32, 0xfc) };
  const OTHER_RECIPIENT_ENCRYPTION_KEY = bytes(32, 0xfb);

  it("moves the fee recipient", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const moved = (
      await contract.circuits.setFeeRecipient(
        ctx,
        OTHER_RECIPIENT_COIN_KEY,
        OTHER_RECIPIENT_ENCRYPTION_KEY,
      )
    ).context;
    const state = ledgerOf(moved);
    expect(state.feeRecipientCoinPublicKey).toEqual(OTHER_RECIPIENT_COIN_KEY);
    expect(state.feeRecipientEncryptionPublicKey).toEqual(OTHER_RECIPIENT_ENCRYPTION_KEY);
  });

  it("is deployer-gated", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    await expect(
      contract.circuits.setFeeRecipient(
        asCaller(ctx, OTHER_SECRET_KEY),
        OTHER_RECIPIENT_COIN_KEY,
        OTHER_RECIPIENT_ENCRYPTION_KEY,
      ),
    ).rejects.toThrow(/Not the deployer/);
  });

  it("refuses before initialise", async () => {
    const { contract, ctx } = await deployVault(SECRET_KEY);
    await expect(
      contract.circuits.setFeeRecipient(
        ctx,
        OTHER_RECIPIENT_COIN_KEY,
        OTHER_RECIPIENT_ENCRYPTION_KEY,
      ),
    ).rejects.toThrow(/Not initialised/);
  });
});

describe("setFeeLimits", () => {
  const INT64_MAX = 9223372036854775807n;
  const NEW_FEE_LIMITS = {
    withdraw: 110_000_000n,
    approve: 60_000_000n,
    swap: 310_000_000n,
    supply: 160_000_000n,
    redeem: 170_000_000n,
  };

  it.each([
    { name: "new limits", limits: NEW_FEE_LIMITS },
    {
      name: "the int64 maximum for every action",
      limits: {
        withdraw: INT64_MAX,
        approve: INT64_MAX,
        swap: INT64_MAX,
        supply: INT64_MAX,
        redeem: INT64_MAX,
      },
    },
  ])("stores $name", async ({ limits }) => {
    const { contract, ctx } = await deployInitialisedVault();
    const next = (await contract.circuits.setFeeLimits(ctx, limits)).context;
    expect(ledgerOf(next).vaultFeeLimits).toEqual(limits);
  });

  it.each([
    {
      name: "a zero withdraw",
      limits: { ...NEW_FEE_LIMITS, withdraw: 0n },
      throws: /Fee limit must be positive/,
    },
    {
      name: "a zero approve",
      limits: { ...NEW_FEE_LIMITS, approve: 0n },
      throws: /Fee limit must be positive/,
    },
    {
      name: "a zero swap",
      limits: { ...NEW_FEE_LIMITS, swap: 0n },
      throws: /Fee limit must be positive/,
    },
    {
      name: "a zero supply",
      limits: { ...NEW_FEE_LIMITS, supply: 0n },
      throws: /Fee limit must be positive/,
    },
    {
      name: "a zero redeem",
      limits: { ...NEW_FEE_LIMITS, redeem: 0n },
      throws: /Fee limit must be positive/,
    },
    {
      name: "a withdraw above int64",
      limits: { ...NEW_FEE_LIMITS, withdraw: INT64_MAX + 1n },
      throws: /Fee limit exceeds int64/,
    },
    {
      name: "an approve above int64",
      limits: { ...NEW_FEE_LIMITS, approve: INT64_MAX + 1n },
      throws: /Fee limit exceeds int64/,
    },
    {
      name: "a swap above int64",
      limits: { ...NEW_FEE_LIMITS, swap: INT64_MAX + 1n },
      throws: /Fee limit exceeds int64/,
    },
    {
      name: "a supply above int64",
      limits: { ...NEW_FEE_LIMITS, supply: INT64_MAX + 1n },
      throws: /Fee limit exceeds int64/,
    },
    {
      name: "a redeem above int64",
      limits: { ...NEW_FEE_LIMITS, redeem: INT64_MAX + 1n },
      throws: /Fee limit exceeds int64/,
    },
  ])("refuses $name fee limit and keeps the defaults", async ({ limits, throws }) => {
    const { contract, ctx } = await deployInitialisedVault();
    const defaults = ledgerOf(ctx).vaultFeeLimits;
    await expect(contract.circuits.setFeeLimits(ctx, limits)).rejects.toThrow(throws);
    expect(ledgerOf(ctx).vaultFeeLimits).toEqual(defaults);
  });

  it("is deployer-gated", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    await expect(
      contract.circuits.setFeeLimits(asCaller(ctx, OTHER_SECRET_KEY), NEW_FEE_LIMITS),
    ).rejects.toThrow(/Not the deployer/);
  });

  it("refuses before initialise", async () => {
    const { contract, ctx } = await deployVault(SECRET_KEY);
    await expect(contract.circuits.setFeeLimits(ctx, NEW_FEE_LIMITS)).rejects.toThrow(
      /Not initialised/,
    );
  });
});

describe("setSwapRouter", () => {
  const OTHER_ROUTER = bytes(20, 0x5f);

  it("stores the router and its ABI word, 12 zero bytes then the address", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    const routed = (await contract.circuits.setSwapRouter(ctx, SWAP_ROUTER)).context;
    const state = ledgerOf(routed);
    expect(state.swapRouter).toEqual(SWAP_ROUTER);
    expect(state.swapRouterAddressWord).toEqual(
      Uint8Array.of(...new Uint8Array(12), ...SWAP_ROUTER),
    );
  });

  it("leaves the router at the zero address until it is set", async () => {
    const { ctx } = await deployInitialisedVault();
    expect(ledgerOf(ctx).swapRouter).toEqual(new Uint8Array(20));
  });

  it("refuses the zero address", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    await expect(contract.circuits.setSwapRouter(ctx, new Uint8Array(20))).rejects.toThrow(
      /Router cannot be zero/,
    );
  });

  it.each([
    { name: "another router", router: OTHER_ROUTER },
    { name: "the same router", router: SWAP_ROUTER },
  ])("is one-shot: $name is refused, keeping the first", async ({ router }) => {
    const { contract, ctx } = await deployInitialisedVault();
    const routed = (await contract.circuits.setSwapRouter(ctx, SWAP_ROUTER)).context;
    await expect(contract.circuits.setSwapRouter(routed, router)).rejects.toThrow(
      /Swap router already set/,
    );
    expect(ledgerOf(routed).swapRouter).toEqual(SWAP_ROUTER);
    expect(ledgerOf(routed).swapRouterAddressWord).toEqual(
      Uint8Array.of(...new Uint8Array(12), ...SWAP_ROUTER),
    );
  });

  it("is deployer-gated", async () => {
    const { contract, ctx } = await deployInitialisedVault();
    await expect(
      contract.circuits.setSwapRouter(asCaller(ctx, OTHER_SECRET_KEY), SWAP_ROUTER),
    ).rejects.toThrow(/Not the deployer/);
  });

  it("refuses before initialise", async () => {
    const { contract, ctx } = await deployVault(SECRET_KEY);
    await expect(contract.circuits.setSwapRouter(ctx, SWAP_ROUTER)).rejects.toThrow(
      /Not initialised/,
    );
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

describe("baseOfUnits and unitsOfBaseFloor", () => {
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

  it.each([
    { name: "an exact multiple", base: 5n * SHIFT_12, q: 5n },
    { name: "the largest remainder", base: 6n * SHIFT_12 - 1n, q: 5n },
    { name: "a base below one unit", base: SHIFT_12 - 1n, q: 0n },
    { name: "the Uint<64> maximum quotient", base: UINT64_MAX * SHIFT_12 + 1n, q: UINT64_MAX },
  ])("unitsOfBaseFloor accepts the floor quotient of $name", ({ base, q }) => {
    expect(pureCircuits.unitsOfBaseFloor(base, SHIFT_12, q)).toBe(q);
  });

  it.each([
    {
      name: "one too large",
      base: 5n * SHIFT_12,
      factor: SHIFT_12,
      q: 6n,
      throws: /Quotient too large/,
    },
    {
      name: "short by one whole factor",
      base: 5n * SHIFT_12,
      factor: SHIFT_12,
      q: 4n,
      throws: /Quotient too small/,
    },
    {
      name: "one too small",
      base: 6n * SHIFT_12 - 1n,
      factor: SHIFT_12,
      q: 4n,
      throws: /Quotient too small/,
    },
    {
      name: "unshifted one too large",
      base: AMOUNT,
      factor: UNSHIFTED,
      q: AMOUNT + 1n,
      throws: /Quotient too large/,
    },
    {
      name: "unshifted one too small",
      base: AMOUNT,
      factor: UNSHIFTED,
      q: AMOUNT - 1n,
      throws: /Quotient too small/,
    },
  ])("unitsOfBaseFloor refuses a quotient $name", ({ base, factor, q, throws }) => {
    expect(() => pureCircuits.unitsOfBaseFloor(base, factor, q)).toThrow(throws);
  });
});

describe("feeMintNonce", () => {
  const COIN_NONCE = bytes(32, 0x0c);

  // The definition recomputed with the runtime's own transientHash: a change to the tag or
  // the input order renames every fee coin minted afterwards.
  it("is hash(vault:fee:, coin nonce)", () => {
    const hashType = new CompactTypeVector(2, new CompactTypeBytes(32));
    expect(pureCircuits.feeMintNonce(COIN_NONCE)).toEqual(
      upgradeFromTransient(transientHash(hashType, [padded("vault:fee:"), COIN_NONCE])),
    );
  });

  it("differs between two coin nonces and from the nonce itself", () => {
    const nonce = pureCircuits.feeMintNonce(COIN_NONCE);
    expect(nonce).not.toEqual(pureCircuits.feeMintNonce(bytes(32, 0x0d)));
    expect(nonce).not.toEqual(COIN_NONCE);
  });
});

describe("Tron call encoding", () => {
  it.each([
    { signature: "transfer(address,uint256)", selector: pureCircuits.transferSelector() },
    { signature: "approve(address,uint256)", selector: pureCircuits.approveSelector() },
    { signature: "deposit(uint256,address)", selector: pureCircuits.depositSelector() },
    { signature: "redeem(uint256,address,address)", selector: pureCircuits.redeemSelector() },
  ])("the $signature selector is its keccak's first four bytes", ({ signature, selector }) => {
    const text = new TextEncoder().encode(signature);
    expect(selector).toEqual(keccak256(new CompactTypeBytes(text.length), text).subarray(0, 4));
  });

  it.each([
    {
      name: "supplyOutputSchema is the deposit's shares",
      schema: pureCircuits.supplyOutputSchema(),
      json: '[{"name":"shares","type":"uint256"}]',
    },
    {
      name: "redeemOutputSchema is the redeem's assets",
      schema: pureCircuits.redeemOutputSchema(),
      json: '[{"name":"assets","type":"uint256"}]',
    },
  ])("$name", ({ schema, json }) => {
    expect(schema).toEqual(new TextEncoder().encode(json));
  });

  it("unlimitedAllowance is the Uint<128> maximum", () => {
    expect(pureCircuits.unlimitedAllowance()).toBe(2n ** 128n - 1n);
  });
});

describe("identity commitments", () => {
  it("deployerCommitment is hash(secret, tron-vault:deployer:)", () => {
    const hashType = new CompactTypeVector(2, new CompactTypeBytes(32));
    expect(pureCircuits.deployerCommitment(SECRET_KEY)).toEqual(
      upgradeFromTransient(transientHash(hashType, [SECRET_KEY, padded("tron-vault:deployer:")])),
    );
  });

  it("userCommitment is hash(secret, vault address, tron-vault:user:)", () => {
    const hashType = new CompactTypeVector(3, new CompactTypeBytes(32));
    const vault = hexToBytes(VAULT_ADDRESS);
    expect(pureCircuits.userCommitment(SECRET_KEY, { bytes: vault })).toEqual(
      upgradeFromTransient(
        transientHash(hashType, [SECRET_KEY, vault, padded("tron-vault:user:")]),
      ),
    );
  });

  it("userCommitment of one secret differs between two vaults", () => {
    expect(
      pureCircuits.userCommitment(SECRET_KEY, { bytes: hexToBytes(VAULT_ADDRESS) }),
    ).not.toEqual(pureCircuits.userCommitment(SECRET_KEY, { bytes: hexToBytes(SIGNET_ADDRESS) }));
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
