// Mirrors examples/erc20-vault/deploy/src/record-contract-address.ts, as each example reads
// standalone: a fix to the table surgery belongs in both.

import { join } from "node:path";

import {
  bytesToHex,
  type ContractAddress,
  type DeployedNetwork,
  MidnightNetwork,
} from "@sig-net/midnight";

import { VAULT_CONTRACT_ENTRY_DIR } from "./vault-contract-package.ts";

/**
 * Record a deployed vault's address for one network in the source text of vault-addresses.ts:
 * a single exact-match replace of that network's row inside the `vaultContractAddresses`
 * literal. A missing or unclosed table, or a row that matches zero or several times, throws
 * without producing a source.
 *
 * @param source - The current vault-addresses.ts source text.
 * @param network - The network whose row to rewrite.
 * @param address - The deployed vault's address.
 * @returns The rewritten source with the rows before and after.
 * @throws {Error} If the table or the network's row cannot be located exactly once.
 */
export function recordContractAddress(
  source: string,
  network: DeployedNetwork,
  address: ContractAddress,
): RecordedContractAddress {
  const memberName = Object.entries(MidnightNetwork).find(([, id]) => id === network)?.[0];
  if (memberName === undefined) {
    throw new Error(`"${network}" is not a MidnightNetwork member`);
  }

  const tableStart = source.indexOf(`const ${TABLE_NAME}`);
  if (tableStart === -1) {
    throw new Error(`no "${TABLE_NAME}" table in the source`);
  }
  const tableEnd = source.indexOf("\n};", tableStart);
  if (tableEnd === -1) {
    throw new Error(`the "${TABLE_NAME}" table is not closed by "\\n};"`);
  }
  const table = source.slice(tableStart, tableEnd);

  const rowPattern = new RegExp(`\\[MidnightNetwork\\.${memberName}\\]: "[0-9a-fA-F]*"`, "g");
  const rows = table.match(rowPattern) ?? [];
  const previousEntry = rows.at(0);
  if (rows.length !== 1 || previousEntry === undefined) {
    throw new Error(
      `expected exactly one ${network} row in ${TABLE_NAME}, found ${String(rows.length)}`,
    );
  }

  const entry = `[MidnightNetwork.${memberName}]: "${bytesToHex(address.bytes)}"`;
  return {
    source:
      source.slice(0, tableStart) + table.replace(previousEntry, entry) + source.slice(tableEnd),
    previousEntry,
    entry,
  };
}

/** The outcome of {@link recordContractAddress}: the new source and the diff it made. */
export interface RecordedContractAddress {
  /** The full vault-addresses.ts source with the entry rewritten. */
  source: string;
  /** The table row as it was, e.g. `[MidnightNetwork.Preview]: ""`. */
  previousEntry: string;
  /** The table row as it is now. */
  entry: string;
}

/** The vault-addresses.ts table {@link recordContractAddress} edits. */
const TABLE_NAME = "vaultContractAddresses";

/**
 * Resolve a network id to a deployed network. The local standalone stack has no row, as every
 * e2e run deploys its own vault there.
 *
 * @param networkId - The network id to resolve, e.g. `preview`.
 * @returns The id as a {@link DeployedNetwork}.
 * @throws {Error} If the id names no deployed network.
 */
export function parseDeployedNetwork(networkId: string): DeployedNetwork {
  if (!isDeployedNetwork(networkId)) {
    throw new Error(
      `unknown network "${networkId}": expected one of ${DEPLOYED_NETWORKS.join(", ")}`,
    );
  }
  return networkId;
}

/**
 * Whether a network id names a deployed network: one with a row in the published table.
 *
 * @param networkId - The network id to classify.
 * @returns Whether the id is a {@link DeployedNetwork}.
 */
function isDeployedNetwork(networkId: string): networkId is DeployedNetwork {
  const ids: readonly string[] = DEPLOYED_NETWORKS;
  return ids.includes(networkId);
}

/** Every network with a row in the published table. */
const DEPLOYED_NETWORKS: readonly DeployedNetwork[] = Object.values(MidnightNetwork).filter(
  (network): network is DeployedNetwork => network !== MidnightNetwork.Undeployed,
);

/** Absolute path of the contract package's vault-addresses.ts, the file the command rewrites. */
export const VAULT_ADDRESSES_PATH = join(VAULT_CONTRACT_ENTRY_DIR, "vault-addresses.ts");
