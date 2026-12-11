// The settings table every deployer-wallet run prints: the deploy SDK's
// node-config rows with the vault's own rows after them.

import { DeploySettingSource, getMidnightNodeConfig } from "@sig-net/midnight-contract-deploy";
import { describe, expect, it } from "vitest";

import { deployerRunSettingsTable } from "../src/deployer-run-report.ts";

const LOCAL_ENV = { NETWORK_ID: "undeployed" };

describe("deployerRunSettingsTable", () => {
  it.each([
    {
      name: "a variable set in the environment",
      env: { ...LOCAL_ENV, TRON_START_HEIGHT: "64100" },
      vaultSettings: { TRON_START_HEIGHT: "64100" },
      expected: {
        TRON_START_HEIGHT: { value: "64100", source: DeploySettingSource.Environment },
      },
    },
    {
      name: "a variable the run resolved a built-in value for",
      env: LOCAL_ENV,
      vaultSettings: { TRON_USDT_ADDRESS: "0x0000000000000000000000000000000000000000" },
      expected: {
        TRON_USDT_ADDRESS: {
          value: "0x0000000000000000000000000000000000000000",
          source: DeploySettingSource.Default,
        },
      },
    },
    {
      name: "a blank variable, which counts as unset",
      env: { ...LOCAL_ENV, TRON_USDT_ADDRESS: "  " },
      vaultSettings: { TRON_USDT_ADDRESS: "0x0000000000000000000000000000000000000000" },
      expected: {
        TRON_USDT_ADDRESS: {
          value: "0x0000000000000000000000000000000000000000",
          source: DeploySettingSource.Default,
        },
      },
    },
    {
      name: "a variable nothing supplies",
      env: LOCAL_ENV,
      vaultSettings: { TRON_TOKEN_FACTORS: undefined },
      expected: { TRON_TOKEN_FACTORS: { value: "(none)", source: DeploySettingSource.Default } },
    },
    {
      name: "a URL, cut to its origin",
      env: { ...LOCAL_ENV, TRON_RPC_URL: "https://rpc.example/v1/apikey?key=secret" },
      vaultSettings: { TRON_RPC_URL: "https://rpc.example/v1/apikey?key=secret" },
      expected: {
        TRON_RPC_URL: {
          value: "https://rpc.example",
          source: DeploySettingSource.Environment,
        },
      },
    },
    {
      name: "a URL that does not parse, shown as redacted",
      env: { ...LOCAL_ENV, TRON_RPC_URL: "rpc.example/apikey" },
      vaultSettings: { TRON_RPC_URL: "rpc.example/apikey" },
      expected: {
        TRON_RPC_URL: { value: "<redacted URL>", source: DeploySettingSource.Environment },
      },
    },
    {
      name: "a setting that is not a URL, shown as it is",
      env: LOCAL_ENV,
      vaultSettings: { TRON_TOKEN_FACTORS: "TXYZ:3" },
      expected: {
        TRON_TOKEN_FACTORS: { value: "TXYZ:3", source: DeploySettingSource.Default },
      },
    },
  ])("tabulates $name", ({ env, vaultSettings, expected }) => {
    expect(deployerRunSettingsTable(env, getMidnightNodeConfig(env), vaultSettings)).toMatchObject(
      expected,
    );
  });

  it("lists the node-config rows ahead of the vault's", () => {
    const table = deployerRunSettingsTable(LOCAL_ENV, getMidnightNodeConfig(LOCAL_ENV), {
      TRON_ALLOWED_TOKENS: "",
    });
    expect(Object.keys(table)).toEqual([
      "NETWORK_ID",
      "MIDNIGHT_NODE_URL",
      "MIDNIGHT_NODE_INDEXER_URL",
      "MIDNIGHT_NODE_INDEXER_WS_URL",
      "MIDNIGHT_NODE_PROOF_SERVER_URL",
      "MIDNIGHT_FAUCET_URL",
      "TRON_ALLOWED_TOKENS",
    ]);
  });
});
