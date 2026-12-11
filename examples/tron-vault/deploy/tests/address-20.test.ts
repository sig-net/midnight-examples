import { describe, expect, it } from "vitest";

import { address20Bytes, address20Hex } from "../src/address-20.ts";

const USDT_BASE58 = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t";
const USDT_HEX = "0xa614f803b6fd780986a42c78ec9c7f77e6ded13c";
const OTHER_TOKEN = "0x1c7d4b196cb0c7b01d743fbc6116a902379c7238";

describe("address20Hex", () => {
  it.each([
    { name: "a base58 address", entry: USDT_BASE58, address: USDT_HEX },
    { name: "a 20-byte hex address", entry: OTHER_TOKEN, address: OTHER_TOKEN },
    {
      name: "a hex address without its 0x prefix, in upper case",
      entry: OTHER_TOKEN.slice(2).toUpperCase(),
      address: OTHER_TOKEN,
    },
  ])("normalises $name", ({ entry, address }) => {
    expect(address20Hex(entry)).toBe(address);
  });
});

describe("address20Bytes", () => {
  it("reads a base58 address as its 20 bytes, without the 0x41 prefix", () => {
    expect(address20Bytes(USDT_BASE58)).toEqual(
      Uint8Array.from(Buffer.from(USDT_HEX.slice(2), "hex")),
    );
  });
});
