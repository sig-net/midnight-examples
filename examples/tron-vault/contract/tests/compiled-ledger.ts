import { readFileSync } from "node:fs";

/**
 * The ledger-tree path `yarn compile` recorded in contract-info.json for a vault ledger
 * field.
 *
 * @param name - The ledger field's name, as tron-vault.compact declares it.
 * @returns The field's path: a bare index for a flat tree, chunk then offset for a chunked one.
 * @throws {Error} When contract-info.json records no ledger field of that name.
 */
export const compiledFieldIndex = (name: string): readonly number[] => {
  const field = contractInfo.ledger.find((candidate) => candidate.name === name);
  if (!field) {
    throw new Error(`contract-info.json records no ledger field named "${name}"`);
  }
  return typeof field.index === "number" ? [field.index] : field.index;
};

interface LedgerFieldInfo {
  readonly name: string;
  readonly index: number | readonly number[];
}

const contractInfo = JSON.parse(
  readFileSync(
    new URL("../src/managed/tron-vault/compiler/contract-info.json", import.meta.url),
    "utf8",
  ),
) as { readonly ledger: readonly LedgerFieldInfo[] };
