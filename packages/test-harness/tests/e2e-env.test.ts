import { describe, expect, it } from "vitest";

import { signetEventsFromBlock } from "../src/e2e-env.ts";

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
