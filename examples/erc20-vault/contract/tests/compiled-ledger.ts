import { readFileSync } from "node:fs";

/**
 * The ledger field `name` as `yarn compile` recorded it in contract-info.json. A field
 * of a SignetQueuedEvmRequests instance is named `<Prefix>_<field>`, as the generated
 * `ledger()` names it.
 *
 * @param name - The ledger field's name, as the generated `ledger()` names it.
 * @returns The field's record.
 * @throws {Error} When contract-info.json records no ledger field of that name.
 */
export const compiledField = (name: string): LedgerFieldInfo => {
  const direct = contractInfo.ledger.filter((candidate) => candidate.name === name);
  const unique = direct.at(0);
  if (unique && direct.length === 1) return unique;
  const separator = name.indexOf("_");
  const instance = instancePrefixes.indexOf(name.slice(0, separator));
  const occurrences = contractInfo.ledger.filter(
    (candidate) => candidate.name === name.slice(separator + 1),
  );
  const field = occurrences.at(instance);
  if (separator < 1 || instance < 0 || occurrences.length !== instancePrefixes.length || !field) {
    throw new Error(`contract-info.json records no ledger field named "${name}"`);
  }
  return field;
};

/**
 * The ledger-tree path `yarn compile` recorded in contract-info.json for a vault
 * ledger field.
 *
 * @param name - The ledger field's name, as the generated `ledger()` names it.
 * @returns The field's path: its chunk, then its offset within the chunk.
 * @throws {Error} When contract-info.json records no ledger field of that name.
 */
export const compiledFieldIndex = (name: string): readonly number[] => compiledField(name).index;

/** A compact type as contract-info.json records it, narrowed to what these tests read. */
export interface CompiledType {
  readonly "type-name": string;
  readonly name?: string;
  readonly length?: number;
  readonly type?: CompiledType;
  readonly elements?: readonly { readonly name: string; readonly type: CompiledType }[];
}

/** One ledger field as contract-info.json records it. */
export interface LedgerFieldInfo {
  readonly name: string;
  readonly index: readonly number[];
  readonly value?: CompiledType;
}

const contractInfo = JSON.parse(
  readFileSync(
    new URL("../src/managed/erc20-vault/compiler/contract-info.json", import.meta.url),
    "utf8",
  ),
) as { readonly ledger: readonly LedgerFieldInfo[] };

/**
 * The prefix of each SignetQueuedEvmRequests instance, in import order. contract-info.json
 * lists an instance's fields by their unprefixed name once per instance in that order, and
 * the `<Prefix>_` instance's `args` map stores `<Prefix>Args`.
 */
export const instancePrefixes: readonly string[] = contractInfo.ledger
  .filter((field) => field.name === "args")
  .map((field) => {
    const argsType = field.value?.name ?? "";
    if (!argsType.endsWith("Args")) {
      throw new Error(`the args map at ${JSON.stringify(field.index)} stores ${argsType}`);
    }
    return argsType.slice(0, -"Args".length);
  });
