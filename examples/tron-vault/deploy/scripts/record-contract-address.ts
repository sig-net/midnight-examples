// Records a deployed tron-vault's address in the contract package's per-network table
// (`yarn record-contract-address:tron-vault --network <id> --address <hex>`), writing the file
// only after the rewrite succeeded.

import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

import { contractAddressFromHex } from "@sig-net/midnight";

import {
  parseDeployedNetwork,
  recordContractAddress,
  VAULT_ADDRESSES_PATH,
} from "../src/record-contract-address.ts";

const { values } = parseArgs({
  options: { network: { type: "string" }, address: { type: "string" } },
});
if (values.network === undefined || values.address === undefined) {
  throw new Error("usage: --network <id> --address <64-hex>");
}
const network = parseDeployedNetwork(values.network);
const address = contractAddressFromHex(values.address);

const recorded = recordContractAddress(
  readFileSync(VAULT_ADDRESSES_PATH, "utf8"),
  network,
  address,
);
writeFileSync(VAULT_ADDRESSES_PATH, recorded.source);

console.log(`recorded the ${network} tron-vault contract address in ${VAULT_ADDRESSES_PATH}`);
console.log(`  ${recorded.previousEntry} -> ${recorded.entry}`);
