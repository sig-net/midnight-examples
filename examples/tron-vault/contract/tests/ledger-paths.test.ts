// A ledger declaration change can move the event map's path, and an MPC reading a stale
// path never answers a request: this test turns that drift into a failure.

import { describe, expect, it } from "vitest";

import {
  VAULT_APPROVE_REQUESTS_PATH,
  VAULT_DEPOSIT_REQUESTS_PATH,
  VAULT_REDEEM_REQUESTS_PATH,
  VAULT_SUPPLY_REQUESTS_PATH,
  VAULT_SWAP_REQUESTS_PATH,
  VAULT_WITHDRAW_REQUESTS_PATH,
} from "../src/index.ts";
import { compiledFieldIndex } from "./compiled-ledger.ts";

describe("exported ledger paths match the compiled contract-info.json", () => {
  it.each([
    // Each row reads the field's path from contract-info.json and expects it, and the exported
    // path, to equal the literal its start circuit writes in tron-vault.compact.
    ["bidirectionalDepositMap", VAULT_DEPOSIT_REQUESTS_PATH, [2, 0]],
    ["bidirectionalWithdrawMap", VAULT_WITHDRAW_REQUESTS_PATH, [2, 2]],
    ["bidirectionalSwapMap", VAULT_SWAP_REQUESTS_PATH, [2, 6]],
    ["bidirectionalApproveMap", VAULT_APPROVE_REQUESTS_PATH, [1, 11]],
    ["bidirectionalSupplyMap", VAULT_SUPPLY_REQUESTS_PATH, [2, 11]],
    ["bidirectionalRedeemMap", VAULT_REDEEM_REQUESTS_PATH, [2, 13]],
  ] as const)("%s", (fieldName, exportedPath, compiledPath) => {
    expect(compiledFieldIndex(fieldName)).toEqual(compiledPath);
    expect(exportedPath).toEqual(compiledPath);
  });
});
