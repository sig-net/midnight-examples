vi.mock("@sig-net/midnight-contract-deploy", async (importOriginal) => ({
  ...(await importOriginal<typeof funding>()),
}));

import * as funding from "@sig-net/midnight-contract-deploy";
import { afterEach, describe, expect, it, vi } from "vitest";

import { transferNightOutputs } from "../src/night-transfer.ts";

const CONFIG = funding.getMidnightNodeConfig({ NETWORK_ID: "preview" });
const KEYS = funding.deriveAccountKeys("01".repeat(32), CONFIG.networkId);
const FIRST = funding.deriveAddresses(
  funding.deriveAccountKeys("02".repeat(32), CONFIG.networkId),
  CONFIG.networkId,
).unshielded;
const SECOND = funding.deriveAddresses(
  funding.deriveAccountKeys("03".repeat(32), CONFIG.networkId),
  CONFIG.networkId,
).unshielded;
const UNSHIELDED = { balances: { night: 1000n } } as Partial<
  funding.FacadeState["unshielded"]
> as funding.FacadeState["unshielded"];
const STATE = { unshielded: UNSHIELDED } as Partial<funding.FacadeState> as funding.FacadeState;

// A funder facade whose every step succeeds; a test overrides the step it exercises.
function arrangeFacade() {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  const transfer = { transaction: "unproven" };
  const facade = {
    transferTransaction: vi.fn().mockResolvedValue(transfer),
    balanceUnprovenTransaction: vi.fn().mockResolvedValue("recipe"),
    revert: vi.fn().mockResolvedValue(undefined),
    signRecipe: vi.fn().mockResolvedValue("signed"),
    finalizeRecipe: vi.fn().mockResolvedValue("finalized"),
    submitTransaction: vi.fn().mockResolvedValue("transaction id"),
    waitForSyncedState: vi.fn().mockResolvedValue(STATE),
  };
  return {
    transfer,
    facade,
    wallet: facade as Partial<funding.WalletFacade> as funding.WalletFacade,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("transferNightOutputs", () => {
  it("pays every recipient in one unshielded transfer, submitted once", async () => {
    const now = Date.parse("2026-01-01T00:00:00Z");
    vi.useFakeTimers({ toFake: ["Date"], now });
    const ttl = new Date(now + funding.TRANSACTION_TTL_MS);
    const { facade, wallet } = arrangeFacade();
    await expect(
      transferNightOutputs(
        wallet,
        KEYS,
        STATE,
        [
          { toUnshieldedAddress: FIRST, amount: 100n },
          { toUnshieldedAddress: SECOND, amount: 300n },
        ],
        CONFIG.networkId,
      ),
    ).resolves.toBe("transaction id");
    expect(facade.transferTransaction).toHaveBeenCalledExactlyOnceWith(
      [
        {
          type: "unshielded",
          outputs: [
            expect.objectContaining({ type: "night", amount: 100n }),
            expect.objectContaining({ type: "night", amount: 300n }),
          ],
        },
      ],
      { ttl, payFees: false },
    );
    expect(facade.balanceUnprovenTransaction).toHaveBeenCalledExactlyOnceWith("unproven", {
      ttl,
      tokenKindsToBalance: ["dust"],
    });
    expect(facade.signRecipe).toHaveBeenCalledExactlyOnceWith(
      "recipe",
      KEYS.unshieldedKeystore.signDataAsync,
    );
    expect(facade.finalizeRecipe).toHaveBeenCalledExactlyOnceWith("signed");
    expect(facade.submitTransaction).toHaveBeenCalledExactlyOnceWith("finalized");
  });

  it("refuses an empty recipient list before building a transfer", async () => {
    const { facade, wallet } = arrangeFacade();
    await expect(transferNightOutputs(wallet, KEYS, STATE, [], CONFIG.networkId)).rejects.toThrow(
      "at least one output",
    );
    expect(facade.transferTransaction).not.toHaveBeenCalled();
  });

  it("waits for a named DUST shortfall, then balances the same transfer again", async () => {
    const { facade, wallet } = arrangeFacade();
    const refusal = new Error("dust refusal");
    facade.balanceUnprovenTransaction.mockRejectedValueOnce(refusal);
    vi.spyOn(funding, "isInsufficientDust").mockReturnValue(true);
    vi.spyOn(funding, "dustShortfall").mockReturnValue({ have: 1n, need: 5n });
    const dustWait = vi.spyOn(funding, "waitForSpendableDust").mockResolvedValue(5n);
    await transferNightOutputs(
      wallet,
      KEYS,
      STATE,
      [{ toUnshieldedAddress: FIRST, amount: 100n }],
      CONFIG.networkId,
    );
    expect(dustWait).toHaveBeenCalledOnce();
    expect(dustWait.mock.calls.at(0)?.[1]).toBe(5n);
    expect(facade.transferTransaction).toHaveBeenCalledOnce();
    expect(facade.balanceUnprovenTransaction).toHaveBeenCalledTimes(2);
    expect(facade.revert).not.toHaveBeenCalled();
    expect(facade.submitTransaction).toHaveBeenCalledOnce();
  });

  it("releases the NIGHT inputs and rethrows a balancing failure that is not a DUST refusal", async () => {
    const { transfer, facade, wallet } = arrangeFacade();
    const failure = new Error("balancing failed");
    facade.balanceUnprovenTransaction.mockRejectedValueOnce(failure);
    await expect(
      transferNightOutputs(
        wallet,
        KEYS,
        STATE,
        [{ toUnshieldedAddress: FIRST, amount: 100n }],
        CONFIG.networkId,
      ),
    ).rejects.toBe(failure);
    expect(facade.revert).toHaveBeenCalledExactlyOnceWith(transfer);
    expect(facade.submitTransaction).not.toHaveBeenCalled();
  });

  it("releases the NIGHT inputs when the wait for a named DUST shortfall fails", async () => {
    const { transfer, facade, wallet } = arrangeFacade();
    const timeout = new Error("dust never generated");
    facade.balanceUnprovenTransaction.mockRejectedValueOnce(new Error("dust refusal"));
    vi.spyOn(funding, "isInsufficientDust").mockReturnValue(true);
    vi.spyOn(funding, "dustShortfall").mockReturnValue({ have: 1n, need: 5n });
    vi.spyOn(funding, "waitForSpendableDust").mockRejectedValue(timeout);
    await expect(
      transferNightOutputs(
        wallet,
        KEYS,
        STATE,
        [{ toUnshieldedAddress: FIRST, amount: 100n }],
        CONFIG.networkId,
      ),
    ).rejects.toBe(timeout);
    expect(facade.revert).toHaveBeenCalledExactlyOnceWith(transfer);
    expect(facade.submitTransaction).not.toHaveBeenCalled();
  });

  it("bounds a named shortfall's wait by what is left of the retry window", async () => {
    vi.useFakeTimers();
    const { facade, wallet } = arrangeFacade();
    facade.balanceUnprovenTransaction.mockImplementationOnce(() => {
      vi.advanceTimersByTime(2 * 60 * 1000);
      return Promise.reject(new Error("dust refusal"));
    });
    vi.spyOn(funding, "isInsufficientDust").mockReturnValue(true);
    vi.spyOn(funding, "dustShortfall").mockReturnValue({ have: 1n, need: 5n });
    const dustWait = vi.spyOn(funding, "waitForSpendableDust").mockResolvedValue(5n);
    await transferNightOutputs(
      wallet,
      KEYS,
      STATE,
      [{ toUnshieldedAddress: FIRST, amount: 100n }],
      CONFIG.networkId,
    );
    expect(dustWait.mock.calls.at(0)?.[2]).toBe(4 * 60 * 1000);
  });

  it("resyncs after an unnamed DUST refusal, then balances the same transfer again", async () => {
    vi.useFakeTimers();
    const { facade, wallet } = arrangeFacade();
    facade.balanceUnprovenTransaction.mockRejectedValueOnce(new Error("dust refusal"));
    vi.spyOn(funding, "isInsufficientDust").mockReturnValue(true);
    vi.spyOn(funding, "dustShortfall").mockReturnValue(undefined);
    const result = transferNightOutputs(
      wallet,
      KEYS,
      STATE,
      [{ toUnshieldedAddress: FIRST, amount: 100n }],
      CONFIG.networkId,
    );
    await vi.advanceTimersByTimeAsync(14_999);
    expect(facade.balanceUnprovenTransaction).toHaveBeenCalledOnce();
    expect(facade.waitForSyncedState).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toBe("transaction id");
    expect(facade.waitForSyncedState).toHaveBeenCalledOnce();
    expect(facade.balanceUnprovenTransaction).toHaveBeenCalledTimes(2);
    expect(facade.revert).not.toHaveBeenCalled();
  });

  it("gives up once unnamed DUST refusals outlast the retry window, releasing the NIGHT inputs", async () => {
    vi.useFakeTimers();
    const { transfer, facade, wallet } = arrangeFacade();
    const refusal = new Error("dust refusal");
    facade.balanceUnprovenTransaction.mockRejectedValue(refusal);
    vi.spyOn(funding, "isInsufficientDust").mockReturnValue(true);
    vi.spyOn(funding, "dustShortfall").mockReturnValue(undefined);
    await Promise.all([
      expect(
        transferNightOutputs(
          wallet,
          KEYS,
          STATE,
          [{ toUnshieldedAddress: FIRST, amount: 100n }],
          CONFIG.networkId,
        ),
      ).rejects.toBe(refusal),
      vi.advanceTimersByTimeAsync(6 * 60 * 1000 + 15_000),
    ]);
    // One attempt every 15 s from the start of the 6-minute window to its end.
    expect(facade.balanceUnprovenTransaction).toHaveBeenCalledTimes(25);
    expect(facade.revert).toHaveBeenCalledExactlyOnceWith(transfer);
    expect(facade.submitTransaction).not.toHaveBeenCalled();
  });
});
