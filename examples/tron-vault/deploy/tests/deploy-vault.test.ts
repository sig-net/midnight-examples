// The split deploy's fee estimate and the resume's guards, offline: the builders are spied on,
// the estimator is a stub, and the verifier-key reads run against the contract package's compiled
// output (the tests that need its keys are skipped without `compile:tron-vault:zk`).

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { computeSha256Hex } from "@midnight-ntwrk/midnight-js/utils";
import * as ledger from "@midnightntwrk/ledger-v9";
import type { DeferredCircuit, SplitDeployTransaction } from "@sig-net/midnight-examples-lib";
import * as deployBuilders from "@sig-net/midnight-examples-lib";
import { expectedVk } from "@sig-net/midnight-examples-tron-vault-contract";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  estimateVaultDeploymentFee,
  readDeferredCircuits,
  resumeVaultDeploy,
} from "../src/deploy-vault.ts";
import { VAULT_MANAGED_PATH } from "../src/vault-contract-binding.ts";

const KEYS_DIR = join(VAULT_MANAGED_PATH, "keys");
const HAS_VERIFIER_KEYS = existsSync(KEYS_DIR);
const SOME_ADDRESS = "00".repeat(32);

const circuit = (circuitId: string): DeferredCircuit => ({
  circuitId,
  verifierKey: new Uint8Array([circuitId.length]),
});

describe("estimateVaultDeploymentFee", () => {
  afterEach(() => vi.restoreAllMocks());

  it("sums unequal fees and binds each insertion to its own maintenance counter", async () => {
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
      deferred: [circuit("startDeposit"), circuit("addAllowedToken")],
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
      build.mock.calls.map(([, , address, id, , state]) => ({
        address,
        id,
        counter: ledger.ContractState.deserialize(state).maintenanceAuthority.counter,
      })),
    ).toEqual([
      { address: deploy.address, id: "startDeposit", counter: 0n },
      { address: deploy.address, id: "addAllowedToken", counter: 1n },
    ]);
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

describe("readDeferredCircuits", () => {
  it("throws on a circuit the compiled output has no key for", () => {
    expect(() => readDeferredCircuits(["noSuchCircuit"])).toThrow(
      /no verifier key for noSuchCircuit/,
    );
  });
});

describe.skipIf(!HAS_VERIFIER_KEYS)(
  "readDeferredCircuits with keys (SKIPPED without the contract's src/managed keys: run `yarn compile:tron-vault:zk`)",
  () => {
    it("reads every provable circuit's verifier key, matching the generated module's digest", () => {
      const circuitIds = Object.keys(expectedVk);
      expect(circuitIds).toHaveLength(27);
      const deferred = readDeferredCircuits(circuitIds);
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
