// Pins each exported event-map path constant to the compiler's recorded field index.
// Any ledger declaration change re-chunks the state tree and can move every path, so
// this is the tripwire that turns that drift into a unit-test failure instead of an MPC
// that never answers requests. The simulator tests pin the other half: each send's
// notification names the exported path, and a raw read there finds the request sent.

import { describe, expect, it } from "vitest";

import {
  VAULT_APPROVE_REQUESTS_PATH,
  VAULT_DEPOSIT_REQUESTS_PATH,
  VAULT_REDEEM_REQUESTS_PATH,
  VAULT_REPLACE_NONCE_REQUESTS_PATH,
  VAULT_SUPPLY_REQUESTS_PATH,
  VAULT_SWAP_REQUESTS_PATH,
  VAULT_WITHDRAW_REQUESTS_PATH,
} from "../src/index.ts";
import { compiledField, type CompiledType, instancePrefixes } from "./compiled-ledger.ts";

describe("exported ledger paths match the compiled contract-info.json", () => {
  it("lists one SignetQueuedEvmRequests instance per action, in import order", () => {
    expect(instancePrefixes).toEqual([
      "ReplaceNonce",
      "Approve",
      "Deposit",
      "Withdraw",
      "Swap",
      "Supply",
      "Redeem",
    ]);
  });

  it.each([
    ["Deposit_requests", VAULT_DEPOSIT_REQUESTS_PATH, [1, 5], 2, 34],
    ["Withdraw_requests", VAULT_WITHDRAW_REQUESTS_PATH, [1, 6], 2, 34],
    ["Approve_requests", VAULT_APPROVE_REQUESTS_PATH, [1, 4], 2, 34],
    ["ReplaceNonce_requests", VAULT_REPLACE_NONCE_REQUESTS_PATH, [1, 3], 2, 2],
    ["Swap_requests", VAULT_SWAP_REQUESTS_PATH, [1, 7], 7, 38],
    ["Supply_requests", VAULT_SUPPLY_REQUESTS_PATH, [1, 8], 2, 36],
    ["Redeem_requests", VAULT_REDEEM_REQUESTS_PATH, [1, 9], 3, 36],
    // The literal column is deliberate: the path generics of each import in
    // erc20-vault.compact are hand-written, so a re-chunk that moves a path must fail
    // here even when the exported constant was updated with it.
  ] as const)("%s", (fieldName, exportedPath, compiledPath, calldataWords, outputSchemaBytes) => {
    const field = compiledField(fieldName);
    expect(field.index).toEqual(compiledPath);
    expect(exportedPath).toEqual(compiledPath);
    // The instance's own request widths, so a mis-paired instance cannot pass.
    expect(compiledLength(field.value, "words")).toBe(calldataWords);
    expect(compiledLength(field.value, "outputDeserializationSchema")).toBe(outputSchemaBytes);
  });
});

/**
 * The length of the first vector or bytes element named `element` within `type`.
 *
 * @param type - The compiled type to search.
 * @param element - The struct element's name.
 * @returns The element type's length, or undefined when no such element exists.
 */
function compiledLength(type: CompiledType | undefined, element: string): number | undefined {
  for (const child of type?.elements ?? []) {
    if (child.name === element) return child.type.length;
    const nested = compiledLength(child.type, element);
    if (nested !== undefined) return nested;
  }
  return type?.type ? compiledLength(type.type, element) : undefined;
}
