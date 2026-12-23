vi.mock("../src/wallet-funding.ts", { spy: true });

vi.mock("@sig-net/midnight-contract-deploy", async (importOriginal) => {
  const actual = await importOriginal<typeof funding>();
  return { ...actual };
});

import * as funding from "@sig-net/midnight-contract-deploy";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as pipeline from "../src/wallet-funding.ts";
import {
  ensureWalletsFunded,
  groupsOf,
  runThenClose,
  walletSyncConcurrency,
} from "../src/wallets.ts";

const ENV: NodeJS.ProcessEnv = {
  ROOT_SEED: "root",
  DEPLOYER_SEED: "deployer",
  USER_SEED: "user",
  MPC_RESPONDER_SEED: "mpc",
  BEARER_SEED: "bearer",
};
const FUNDED: funding.AccountFunding = {
  addresses: { unshielded: "night", shielded: "shielded", dust: "dust" },
  night: 100n,
  dust: 10n,
};

const planned: pipeline.WalletFundingRecipient[] = [];
beforeEach(() => {
  planned.length = 0;
  vi.spyOn(pipeline, "fundWalletsFromRoot").mockImplementation(
    async (_wallets, _rootSeed, recipients) => {
      for await (const recipient of recipients) planned.push(recipient);
      return planned.length;
    },
  );
});
afterEach(() => vi.restoreAllMocks());

describe("child funding decisions", () => {
  it.each([
    { name: "DUST without NIGHT", night: 0n, dust: 10n },
    { name: "NIGHT awaiting DUST", night: 100n, dust: 0n },
    { name: "NIGHT and DUST", night: 100n, dust: 10n },
  ])("does not open an unfunded root for $name", async ({ night, dust }) => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(funding, "readAccountFunding").mockResolvedValue({ ...FUNDED, night, dust });
    const root = vi
      .spyOn(funding, "assertRootFunded")
      .mockRejectedValue(new Error("unfunded root"));
    const transfer = vi.mocked(pipeline.fundWalletsFromRoot);
    const wallets = new funding.WalletRegistry(
      funding.getMidnightNodeConfig({ NETWORK_ID: "preview" }),
      {},
    );
    await ensureWalletsFunded(ENV, wallets);
    expect(root).not.toHaveBeenCalled();
    expect(transfer).not.toHaveBeenCalled();
  });

  it("funds only empty wallets and preserves root's weighted reserve", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const read = vi
      .spyOn(funding, "readAccountFunding")
      .mockImplementation((_registry, seed) =>
        Promise.resolve(seed === "user" ? { ...FUNDED, night: 0n, dust: 0n } : FUNDED),
      );
    const root = vi
      .spyOn(funding, "assertRootFunded")
      .mockResolvedValue({ ...FUNDED, night: 600n });
    const transfer = vi.mocked(pipeline.fundWalletsFromRoot);
    const wallets = new funding.WalletRegistry(
      funding.getMidnightNodeConfig({ NETWORK_ID: "preview" }),
      {},
    );
    await ensureWalletsFunded(ENV, wallets);
    expect(read).toHaveBeenCalledTimes(5);
    expect(root).toHaveBeenCalledOnce();
    expect(transfer).toHaveBeenCalledOnce();
    expect(planned).toEqual([{ seed: "user", label: "user", amount: 300n }]);
  });

  it("rechecks a child before opening root", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(funding, "readAccountFunding")
      .mockResolvedValueOnce({ ...FUNDED, night: 0n, dust: 0n })
      .mockResolvedValue(FUNDED);
    const root = vi
      .spyOn(funding, "assertRootFunded")
      .mockRejectedValue(new Error("must not open root"));
    const wallets = new funding.WalletRegistry(
      funding.getMidnightNodeConfig({ NETWORK_ID: "preview" }),
      {},
    );
    await ensureWalletsFunded(ENV, wallets);
    expect(root).not.toHaveBeenCalled();
  });
});

describe("WALLET_SYNC_CONCURRENCY", () => {
  it.each([
    { name: "unset", value: undefined, expected: undefined },
    { name: "blank", value: "  ", expected: undefined },
    { name: "one", value: "1", expected: 1 },
    { name: "padded", value: " 3 ", expected: 3 },
  ])("reads $name", ({ value, expected }) => {
    expect(walletSyncConcurrency({ WALLET_SYNC_CONCURRENCY: value })).toBe(expected);
  });

  it.each(["0", "-1", "1.5", "two", "01"])("refuses %s", (value) => {
    expect(() => walletSyncConcurrency({ WALLET_SYNC_CONCURRENCY: value })).toThrow(
      "WALLET_SYNC_CONCURRENCY must be a positive integer",
    );
  });

  it.each([
    { size: 1, expected: [["a"], ["b"], ["c"]] },
    { size: 2, expected: [["a", "b"], ["c"]] },
    { size: 5, expected: [["a", "b", "c"]] },
  ])("groups three items by $size", ({ size, expected }) => {
    expect(groupsOf(["a", "b", "c"], size)).toEqual(expected);
  });

  it.each([
    { limit: "1", inspections: [1, 1, 1, 1] },
    { limit: "3", inspections: [3, 1] },
  ])(
    "opens at most $limit wallets at once and leaves the run's registry unused",
    async ({ limit, inspections }) => {
      vi.spyOn(console, "log").mockImplementation(() => undefined);
      const readsByRegistry = new Map<funding.WalletRegistry, number>();
      vi.spyOn(funding, "readAccountFunding").mockImplementation((registry, seed) => {
        readsByRegistry.set(registry, (readsByRegistry.get(registry) ?? 0) + 1);
        return Promise.resolve(seed === "user" ? { ...FUNDED, night: 0n, dust: 0n } : FUNDED);
      });
      vi.spyOn(funding, "assertRootFunded").mockResolvedValue({ ...FUNDED, night: 600n });
      const transfer = vi.mocked(pipeline.transferNightFromRoot).mockResolvedValue();
      const confirm = vi.mocked(pipeline.awaitWalletFeeReady).mockResolvedValue();
      const wallets = new funding.WalletRegistry(
        funding.getMidnightNodeConfig({ NETWORK_ID: "preview" }),
        {},
      );

      await ensureWalletsFunded({ ...ENV, WALLET_SYNC_CONCURRENCY: limit }, wallets);

      expect([...readsByRegistry.values()]).toEqual(inspections);
      expect(readsByRegistry.has(wallets)).toBe(false);
      expect(transfer).toHaveBeenCalledExactlyOnceWith(expect.anything(), "root", [
        { seed: "user", label: "user", amount: 300n },
      ]);
      expect(confirm).toHaveBeenCalledExactlyOnceWith(expect.anything(), "user", "user");
      expect(vi.mocked(pipeline.fundWalletsFromRoot)).not.toHaveBeenCalled();
    },
  );
});

describe("NIGHT amount guard", () => {
  const HEX_SEED_ENV: NodeJS.ProcessEnv = {
    ROOT_SEED: "01".repeat(32),
    DEPLOYER_SEED: "02".repeat(32),
    USER_SEED: "03".repeat(32),
    MPC_RESPONDER_SEED: "04".repeat(32),
    BEARER_SEED: "05".repeat(32),
  };

  it.each([
    { path: "one registry", env: { ...HEX_SEED_ENV, FUND_CHILD_NIGHT: "0" } },
    {
      path: "grouped registries",
      env: { ...HEX_SEED_ENV, FUND_CHILD_NIGHT: "0", WALLET_SYNC_CONCURRENCY: "2" },
    },
  ])("refuses a zero NIGHT transfer on the $path path", async ({ env }) => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.mocked(pipeline.fundWalletsFromRoot).mockReset();
    vi.mocked(pipeline.transferNightFromRoot).mockReset();
    vi.spyOn(funding, "readAccountFunding").mockImplementation((_registry, seed) =>
      Promise.resolve(seed === "03".repeat(32) ? { ...FUNDED, night: 0n, dust: 0n } : FUNDED),
    );
    vi.spyOn(funding, "assertRootFunded").mockResolvedValue({ ...FUNDED, night: 600n });
    const opened = vi
      .spyOn(funding.WalletRegistry.prototype, "wallet")
      .mockRejectedValue(new Error("opened a wallet"));
    const sent = vi.spyOn(funding, "transferNight");
    const wallets = new funding.WalletRegistry(
      funding.getMidnightNodeConfig({ NETWORK_ID: "preview" }),
      {},
    );

    await expect(ensureWalletsFunded(env, wallets)).rejects.toThrow(
      "NIGHT amount must be positive: user",
    );
    expect(opened).not.toHaveBeenCalled();
    expect(sent).not.toHaveBeenCalled();
  });
});

describe("runThenClose", () => {
  const RUN_FAILED = new Error("run failed");
  const CLOSE_FAILED = new Error("close failed");

  it.each([
    {
      name: "run fails and close fails",
      runError: RUN_FAILED,
      closeError: CLOSE_FAILED,
      thrown: RUN_FAILED,
      logged: [["close failed after an earlier failure:", CLOSE_FAILED]],
    },
    {
      name: "run fails and close succeeds",
      runError: RUN_FAILED,
      closeError: undefined,
      thrown: RUN_FAILED,
      logged: [],
    },
    {
      name: "run succeeds and close fails",
      runError: undefined,
      closeError: CLOSE_FAILED,
      thrown: CLOSE_FAILED,
      logged: [],
    },
    {
      name: "run and close succeed",
      runError: undefined,
      closeError: undefined,
      thrown: undefined,
      logged: [],
    },
  ])("closes once when $name", async ({ runError, closeError, thrown, logged }) => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const close = vi.fn(() =>
      closeError === undefined ? Promise.resolve() : Promise.reject(closeError),
    );

    const settled = await runThenClose({ close }, () =>
      runError === undefined ? Promise.resolve() : Promise.reject(runError),
    ).then(
      () => undefined,
      (reason: unknown) => reason,
    );

    expect(settled).toBe(thrown);
    expect(close).toHaveBeenCalledOnce();
    expect(error.mock.calls).toEqual(logged);
  });
});
