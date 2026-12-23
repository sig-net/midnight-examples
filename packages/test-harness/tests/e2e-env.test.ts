import { describe, expect, it } from "vitest";

import { optionalEnv, resumedRequestId, signetEventsFromBlock } from "../src/e2e-env.ts";

describe("optionalEnv", () => {
  it.each([
    { raw: undefined, expected: undefined },
    { raw: "", expected: undefined },
    { raw: "   ", expected: undefined },
    { raw: "value", expected: "value" },
    { raw: " value ", expected: "value" },
  ])("reads $raw as $expected", ({ raw, expected }) => {
    expect(optionalEnv({ NAME: raw }, "NAME")).toBe(expected);
  });
});

describe("resumedRequestId", () => {
  const ID = "ab".repeat(32);

  it.each([
    { raw: undefined, expected: undefined },
    { raw: "", expected: undefined },
    { raw: " ", expected: undefined },
    { raw: ID, expected: ID },
    { raw: ` 0x${"AB".repeat(32)} `, expected: ID },
  ])("reads $raw as $expected", ({ raw, expected }) => {
    expect(resumedRequestId({ TRON_DEPOSIT_REQUEST_ID: raw }, "TRON_DEPOSIT_REQUEST_ID")).toBe(
      expected,
    );
  });

  it.each([{ raw: "0x01" }, { raw: "zz".repeat(32) }])("refuses $raw", ({ raw }) => {
    expect(() =>
      resumedRequestId({ TRON_DEPOSIT_REQUEST_ID: raw }, "TRON_DEPOSIT_REQUEST_ID"),
    ).toThrow("not a 32-byte request id in hex");
  });
});

describe("signetEventsFromBlock", () => {
  it.each([
    { raw: undefined, expected: undefined },
    { raw: "", expected: undefined },
    { raw: "   ", expected: undefined },
    { raw: "0", expected: 0 },
    { raw: "3961270", expected: 3961270 },
    { raw: " 42 ", expected: 42 },
  ])("reads $raw as $expected", ({ raw, expected }) => {
    expect(signetEventsFromBlock({ MIDNIGHT_SIGNET_EVENTS_FROM_BLOCK: raw })).toBe(expected);
  });

  it.each([{ raw: "-1" }, { raw: "1.5" }, { raw: "0x10" }, { raw: "ten" }, { raw: "007" }])(
    "refuses $raw",
    ({ raw }) => {
      expect(() => signetEventsFromBlock({ MIDNIGHT_SIGNET_EVENTS_FROM_BLOCK: raw })).toThrow(
        "MIDNIGHT_SIGNET_EVENTS_FROM_BLOCK must be a non-negative integer",
      );
    },
  );
});
