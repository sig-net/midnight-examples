// The split deploy's fee estimate, offline: the builders are spied on and the estimator is a
// stub.

import * as ledger from "@midnightntwrk/ledger-v9";
import type { DeferredCircuit, SplitDeployTransaction } from "@sig-net/midnight-examples-lib";
import * as deployBuilders from "@sig-net/midnight-examples-lib";
import { afterEach, describe, expect, it, vi } from "vitest";

import { estimateVaultDeploymentFee } from "../src/deploy-vault.ts";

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
