// The split deploy's fee estimate and the resume's guards, offline: the builders are spied on,
// the estimator is a stub, the resume reads a stubbed indexer against digests a test may pin, and
// the tests that read the contract package's own verifier keys are skipped without
// `compile:tron-vault:zk`.

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { computeSha256Hex } from "@midnight-ntwrk/midnight-js/utils";
import type { IndexerPublicDataProvider } from "@midnight-ntwrk/midnight-js-indexer-public-data-provider";
import * as ledger from "@midnightntwrk/ledger-v9";
import type { SplitDeployTransaction } from "@sig-net/midnight-examples-lib";
import * as deployBuilders from "@sig-net/midnight-examples-lib";
import { expectedVk } from "@sig-net/midnight-examples-tron-vault-contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  assertMaintenanceKeySealed,
  estimateVaultDeploymentFee,
  missingCircuitIds,
  readDeferredCircuits,
  resumeVaultDeploy,
} from "../src/deploy-vault.ts";
import * as vaultBinding from "../src/vault-contract-binding.ts";
import { VAULT_MANAGED_PATH } from "../src/vault-contract-binding.ts";

const pinnedDigests = vi.hoisted(() => ({
  expectedVk: undefined as Readonly<Record<string, string>> | undefined,
}));

// `expectedVk` reads the contract package's own digests unless a test pins `pinnedDigests`.
vi.mock(import("@sig-net/midnight-examples-tron-vault-contract"), async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    get expectedVk() {
      return pinnedDigests.expectedVk ?? original.expectedVk;
    },
  };
});

const indexer = vi.hoisted(() => ({ provider: vi.fn<() => IndexerPublicDataProvider>() }));

vi.mock(
  import("@midnight-ntwrk/midnight-js-indexer-public-data-provider"),
  async (importOriginal) => ({
    ...(await importOriginal()),
    indexerPublicDataProvider: indexer.provider,
  }),
);

const KEYS_DIR = join(VAULT_MANAGED_PATH, "keys");
const HAS_VERIFIER_KEYS = existsSync(KEYS_DIR);
const SOME_ADDRESS = "00".repeat(32);

describe("estimateVaultDeploymentFee", () => {
  afterEach(() => vi.restoreAllMocks());

  it("sums unequal fees and binds each batch to its own maintenance counter", async () => {
    const deploy = new ledger.ContractDeploy(new ledger.ContractState());
    const transaction = ledger.Transaction.fromPartsRandomized(
      "preview",
      undefined,
      undefined,
      ledger.Intent.new(new Date(Date.now() + 60_000)).addDeploy(deploy),
    );
    const deployment: SplitDeployTransaction = {
      contractAddress: deploy.address,
      serializedTransaction: transaction.serialize(),
      deferred: [
        { circuitId: "startDeposit", verifierKey: new Uint8Array(9_000) },
        { circuitId: "addAllowedToken", verifierKey: new Uint8Array(4_000) },
        { circuitId: "startWithdraw", verifierKey: new Uint8Array(9_000) },
      ],
    };
    const build = vi
      .spyOn(deployBuilders, "buildMaintenanceInsertTransaction")
      .mockReturnValueOnce({ serializedTransaction: Uint8Array.of(1) })
      .mockReturnValueOnce({ serializedTransaction: Uint8Array.of(2) });
    const estimateFee = vi
      .fn<(bytes: Uint8Array) => Promise<bigint>>()
      .mockResolvedValueOnce(100n)
      .mockResolvedValueOnce(10n)
      .mockResolvedValueOnce(20n);
    const total = await estimateVaultDeploymentFee(deployment, "preview", {}, estimateFee);
    expect(total).toBe(130n);
    expect(estimateFee.mock.calls.map(([bytes]) => bytes)).toEqual([
      deployment.serializedTransaction,
      Uint8Array.of(1),
      Uint8Array.of(2),
    ]);
    expect(
      build.mock.calls.map(([, , address, batch, state]) => ({
        address,
        ids: batch.map((deferred) => deferred.circuitId),
        counter: ledger.ContractState.deserialize(state).maintenanceAuthority.counter,
      })),
    ).toEqual([
      { address: deploy.address, ids: ["startDeposit", "addAllowedToken"], counter: 0n },
      { address: deploy.address, ids: ["startWithdraw"], counter: 1n },
    ]);
  });

  it.each([
    { name: "unset", env: {}, expected: [["startDeposit", "addAllowedToken"], ["startWithdraw"]] },
    {
      name: "a budget that fits every key",
      env: { MAINTENANCE_BATCH_KEY_BYTES: "30000" },
      expected: [["startDeposit", "addAllowedToken", "startWithdraw"]],
    },
    {
      name: "a budget below every pair of keys",
      env: { MAINTENANCE_BATCH_KEY_BYTES: "8000" },
      expected: [["startDeposit"], ["addAllowedToken"], ["startWithdraw"]],
    },
  ])("sizes the batches by MAINTENANCE_BATCH_KEY_BYTES: $name", async ({ env, expected }) => {
    const deploy = new ledger.ContractDeploy(new ledger.ContractState());
    const transaction = ledger.Transaction.fromPartsRandomized(
      "preview",
      undefined,
      undefined,
      ledger.Intent.new(new Date(Date.now() + 60_000)).addDeploy(deploy),
    );
    const build = vi
      .spyOn(deployBuilders, "buildMaintenanceInsertTransaction")
      .mockReturnValue({ serializedTransaction: Uint8Array.of(1) });
    await estimateVaultDeploymentFee(
      {
        contractAddress: deploy.address,
        serializedTransaction: transaction.serialize(),
        deferred: [
          { circuitId: "startDeposit", verifierKey: new Uint8Array(9_000) },
          { circuitId: "addAllowedToken", verifierKey: new Uint8Array(4_000) },
          { circuitId: "startWithdraw", verifierKey: new Uint8Array(9_000) },
        ],
      },
      "preview",
      env,
      (): Promise<bigint> => Promise.resolve(1n),
    );
    expect(
      build.mock.calls.map(([, , , batch]) => batch.map((deferred) => deferred.circuitId)),
    ).toEqual(expected);
  });

  it("rejects a malformed MAINTENANCE_BATCH_KEY_BYTES", async () => {
    const deploy = new ledger.ContractDeploy(new ledger.ContractState());
    const transaction = ledger.Transaction.fromPartsRandomized(
      "preview",
      undefined,
      undefined,
      ledger.Intent.new(new Date(Date.now() + 60_000)).addDeploy(deploy),
    );
    await expect(
      estimateVaultDeploymentFee(
        {
          contractAddress: deploy.address,
          serializedTransaction: transaction.serialize(),
          deferred: [{ circuitId: "startDeposit", verifierKey: new Uint8Array(9_000) }],
        },
        "preview",
        { MAINTENANCE_BATCH_KEY_BYTES: "16k" },
        (): Promise<bigint> => Promise.resolve(1n),
      ),
    ).rejects.toThrow("MAINTENANCE_BATCH_KEY_BYTES must be a positive whole number of bytes");
  });

  it("rejects a transaction without a deployment", async () => {
    const transaction = ledger.Transaction.fromPartsRandomized(
      "preview",
      undefined,
      undefined,
      ledger.Intent.new(new Date(Date.now() + 60_000)),
    );
    await expect(
      estimateVaultDeploymentFee(
        {
          contractAddress: "00".repeat(32),
          serializedTransaction: transaction.serialize(),
          deferred: [],
        },
        "preview",
        {},
        (): Promise<bigint> => Promise.resolve(100n),
      ),
    ).rejects.toThrow("fee estimation requires a base contract deployment");
  });

  it("prices a deployment with no deferred circuits once", async () => {
    const deploy = new ledger.ContractDeploy(new ledger.ContractState());
    const transaction = ledger.Transaction.fromPartsRandomized(
      "preview",
      undefined,
      undefined,
      ledger.Intent.new(new Date(Date.now() + 60_000)).addDeploy(deploy),
    );
    let estimates = 0;
    await expect(
      estimateVaultDeploymentFee(
        {
          contractAddress: deploy.address,
          serializedTransaction: transaction.serialize(),
          deferred: [],
        },
        "preview",
        {},
        (): Promise<bigint> => {
          estimates += 1;
          return Promise.resolve(100n);
        },
      ),
    ).resolves.toBe(100n);
    expect(estimates).toBe(1);
  });
});

describe("missingCircuitIds", () => {
  const EXPECTED_DIGESTS: Readonly<Record<string, string>> = {
    initialise: "aa",
    startDeposit: "bb",
    addAllowedToken: "cc",
  };

  it.each<{ name: string; installed: readonly string[]; missing: readonly string[] }>([
    {
      name: "the base alone",
      installed: ["initialise"],
      missing: ["startDeposit", "addAllowedToken"],
    },
    {
      name: "one circuit short",
      installed: ["initialise", "startDeposit"],
      missing: ["addAllowedToken"],
    },
    {
      name: "every circuit",
      installed: ["addAllowedToken", "initialise", "startDeposit"],
      missing: [],
    },
  ])("lists what $name lacks, in the module's order", ({ installed, missing }) => {
    expect(missingCircuitIds(EXPECTED_DIGESTS, installed)).toEqual(missing);
  });

  it("refuses a module that expects no verifier keys", () => {
    expect(() => missingCircuitIds({}, ["initialise"])).toThrow(/--skip-zk compile/);
  });
});

describe("assertMaintenanceKeySealed", () => {
  const SEALED_KEY = "11".repeat(32);
  const sealedState = (): Uint8Array => {
    const state = new ledger.ContractState();
    state.maintenanceAuthority = new ledger.ContractMaintenanceAuthority(
      [ledger.signatureVerifyingKey(ledger.signingKeyFromBip340(Buffer.from(SEALED_KEY, "hex")))],
      1,
      3n,
    );
    return state.serialize();
  };

  it.each<{ name: string; key: string }>([
    { name: "the sealed key", key: SEALED_KEY },
    { name: "the sealed key with 0x, upper case", key: `0x${SEALED_KEY.toUpperCase()}` },
  ])("accepts $name", ({ key }) => {
    expect(() => {
      assertMaintenanceKeySealed({ MAINTENANCE_SIGNING_KEY: key }, sealedState());
    }).not.toThrow();
  });

  it.each<{ name: string; key: string | undefined; error: RegExp }>([
    { name: "another key", key: "22".repeat(32), error: /is not the maintenance authority sealed/ },
    { name: "no key", key: undefined, error: /MAINTENANCE_SIGNING_KEY is required to resume/ },
    { name: "a malformed key", key: "11", error: /must be 32 bytes of hex/ },
  ])("refuses $name", ({ key, error }) => {
    expect(() => {
      assertMaintenanceKeySealed({ MAINTENANCE_SIGNING_KEY: key }, sealedState());
    }).toThrow(error);
  });
});

describe("readDeferredCircuits", () => {
  const KEY_BYTES = Uint8Array.of(1, 2, 3);
  let keysDir: string;
  beforeEach(() => {
    keysDir = mkdtempSync(join(tmpdir(), "tron-vault-keys-"));
    writeFileSync(join(keysDir, "startDeposit.verifier"), KEY_BYTES);
  });
  afterEach(() => {
    rmSync(keysDir, { recursive: true, force: true });
  });

  it("reads a key whose digest the module expects", () => {
    expect(
      readDeferredCircuits(["startDeposit"], keysDir, {
        startDeposit: computeSha256Hex(KEY_BYTES),
      }),
    ).toEqual([{ circuitId: "startDeposit", verifierKey: KEY_BYTES }]);
  });

  it("refuses a key whose digest the module does not expect", () => {
    expect(() =>
      readDeferredCircuits(["startDeposit"], keysDir, { startDeposit: "00".repeat(32) }),
    ).toThrow(/the keys and the module come from different compiles/);
  });

  it("throws on a circuit the keys directory has no key for", () => {
    expect(() =>
      readDeferredCircuits(["noSuchCircuit"], keysDir, { noSuchCircuit: "00".repeat(32) }),
    ).toThrow(/no verifier key for noSuchCircuit/);
  });
});

describe.skipIf(!HAS_VERIFIER_KEYS)(
  "readDeferredCircuits with keys (SKIPPED without the contract's src/managed keys: run `yarn compile:tron-vault:zk`)",
  () => {
    it("reads every provable circuit's verifier key, matching the generated module's digest", () => {
      const circuitIds = Object.keys(expectedVk);
      expect(circuitIds).toHaveLength(27);
      const deferred = readDeferredCircuits(circuitIds, KEYS_DIR, expectedVk);
      expect(deferred.map((c) => c.circuitId)).toEqual(circuitIds);
      for (const { circuitId, verifierKey } of deferred) {
        expect(verifierKey).toEqual(
          new Uint8Array(readFileSync(join(KEYS_DIR, `${circuitId}.verifier`))),
        );
        expect(computeSha256Hex(verifierKey)).toBe(expectedVk[circuitId]);
      }
    });
  },
);

describe("resumeVaultDeploy", () => {
  it("throws without a contract address", async () => {
    await expect(resumeVaultDeploy({}, " ")).rejects.toThrow(
      /MIDNIGHT_VAULT_CONTRACT_ADDRESS is required to resume a deploy/,
    );
  });
});

describe("resumeVaultDeploy against a stubbed vault", () => {
  const SEALED_KEY = "11".repeat(32);
  const ENV = { NETWORK_ID: "undeployed", MIDNIGHT_VAULT_CONTRACT_ADDRESS: SOME_ADDRESS } as const;

  // A live vault holding `installed`, its maintenance authority sealed to SEALED_KEY.
  const stubVault = (installed: readonly string[]): void => {
    const state = new ledger.ContractState();
    state.maintenanceAuthority = new ledger.ContractMaintenanceAuthority(
      [ledger.signatureVerifyingKey(ledger.signingKeyFromBip340(Buffer.from(SEALED_KEY, "hex")))],
      1,
      0n,
    );
    const pdp = {
      queryContractState: () => Promise.resolve({ contractState: state }),
      dispose: () => Promise.resolve(),
    } as unknown as IndexerPublicDataProvider;
    indexer.provider.mockReturnValue(pdp);
    vi.spyOn(deployBuilders, "installedCircuitIds").mockReturnValue([...installed]);
    vi.spyOn(vaultBinding, "assertVaultKeysPresent").mockReturnValue();
  };

  afterEach(() => {
    pinnedDigests.expectedVk = undefined;
    vi.restoreAllMocks();
  });

  it("installs nothing on a vault that holds every circuit", async () => {
    pinnedDigests.expectedVk = { initialise: "aa", startDeposit: "bb" };
    stubVault(["initialise", "startDeposit"]);
    await expect(resumeVaultDeploy(ENV)).resolves.toEqual({
      contractAddress: SOME_ADDRESS,
      installed: [],
    });
  });

  it("refuses a malformed MAINTENANCE_BATCH_KEY_BYTES before it reads the chain", async () => {
    vi.spyOn(vaultBinding, "assertVaultKeysPresent").mockReturnValue();
    indexer.provider.mockClear();
    await expect(resumeVaultDeploy({ ...ENV, MAINTENANCE_BATCH_KEY_BYTES: "16k" })).rejects.toThrow(
      "MAINTENANCE_BATCH_KEY_BYTES must be a positive whole number of bytes",
    );
    expect(indexer.provider).not.toHaveBeenCalled();
  });

  it("refuses a module that expects no verifier keys instead of calling the vault whole", async () => {
    pinnedDigests.expectedVk = {};
    stubVault(["initialise"]);
    await expect(resumeVaultDeploy(ENV)).rejects.toThrow(/--skip-zk compile/);
  });

  it("refuses a maintenance key the vault did not seal before it reads a verifier key", async () => {
    pinnedDigests.expectedVk = { initialise: "aa", startDeposit: "bb" };
    stubVault(["initialise"]);
    await expect(
      resumeVaultDeploy({ ...ENV, MAINTENANCE_SIGNING_KEY: "22".repeat(32) }),
    ).rejects.toThrow(/is not the maintenance authority sealed/);
  });
});

describe.skipIf(HAS_VERIFIER_KEYS)(
  "resumeVaultDeploy without keys (SKIPPED where the contract's src/managed keys exist)",
  () => {
    it("refuses before it reads the chain", async () => {
      await expect(
        resumeVaultDeploy({ MIDNIGHT_VAULT_CONTRACT_ADDRESS: SOME_ADDRESS }),
      ).rejects.toThrow(/no zk keys under .*compile:tron-vault:zk/);
    });
  },
);
