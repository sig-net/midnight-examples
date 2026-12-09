// A ledger declaration change can move the event map's path, and an MPC reading a stale
// path never answers a request: this test turns that drift into a failure.

import { describe, expect, it } from "vitest";

import {
  VAULT_APPROVE_REQUESTS_PATH,
  VAULT_DEPOSIT_REQUESTS_PATH,
  VAULT_REDEEM_REQUESTS_PATH,
  VAULT_SUPPLY_REQUESTS_PATH,
  VAULT_WITHDRAW_REQUESTS_PATH,
} from "../src/index.ts";
import { compiledFieldIndex } from "./compiled-ledger.ts";

describe("exported ledger paths match the compiled contract-info.json", () => {
  it.each([
    // Each row checks the path the compiled contract-info.json records and the exported path
    // against the literal, which is the path each send circuit hand-writes in tron-vault.compact.
    ["bidirectionalDepositMap", VAULT_DEPOSIT_REQUESTS_PATH, [1, 3]],
    ["bidirectionalWithdrawMap", VAULT_WITHDRAW_REQUESTS_PATH, [1, 5]],
    ["bidirectionalApproveMap", VAULT_APPROVE_REQUESTS_PATH, [1, 10]],
    ["bidirectionalSupplyMap", VAULT_SUPPLY_REQUESTS_PATH, [1, 11]],
    ["bidirectionalRedeemMap", VAULT_REDEEM_REQUESTS_PATH, [1, 13]],
  ] as const)("%s", (fieldName, exportedPath, compiledPath) => {
    expect(compiledFieldIndex(fieldName)).toEqual(compiledPath);
    expect(exportedPath).toEqual(compiledPath);
  });
});
