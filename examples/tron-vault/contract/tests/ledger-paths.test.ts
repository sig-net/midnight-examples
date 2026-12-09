// A ledger declaration change can move the event map's path, and an MPC reading a stale
// path never answers a request: this test turns that drift into a failure.

import { describe, expect, it } from "vitest";

import { VAULT_DEPOSIT_REQUESTS_PATH } from "../src/index.ts";
import { compiledFieldIndex } from "./compiled-ledger.ts";

describe("exported ledger paths match the compiled contract-info.json", () => {
  it.each([
    // The literal column pins the notification vector hand-written in tron-vault.compact,
    // which moves with neither of the other two.
    ["bidirectionalDepositMap", VAULT_DEPOSIT_REQUESTS_PATH, [13]],
  ] as const)("%s", (fieldName, exportedPath, compiledPath) => {
    expect(compiledFieldIndex(fieldName)).toEqual(compiledPath);
    expect(exportedPath).toEqual(compiledPath);
  });
});
