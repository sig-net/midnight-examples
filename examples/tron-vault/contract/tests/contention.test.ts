import type { CircuitResults, EncodedShieldedCoinInfo } from "@midnightntwrk/compact-runtime-v1";
import { describe, expect, it } from "vitest";

import {
  ApproveSpender,
  type Contract,
  type TxWindow,
  type VaultPrivateState,
} from "../src/index.ts";
import {
  asCaller,
  BASE_WINDOW,
  bytes,
  deployPairVault,
  OTHER_SECRET_KEY,
  PAIR_REDEEM,
  PAIR_REDEEM_COIN,
  PAIR_SUPPLY,
  PAIR_SUPPLY_COIN,
  PAIR_UNDERLYING,
  READ_CONFLICT,
  replay,
  stateOf,
  type VaultContext,
  WITHDRAW,
  WITHDRAW_COIN,
} from "./vault-simulator.ts";

describe("contention between two starts built on one state", () => {
  it.each(DIFFERENT_STARTS_CASES)(
    "$name: the two starts both apply, in either order",
    async ({ first, second }) => {
      const { contract, ctx } = await deployPairVault();
      const firstRun = await first(contract, ctx);
      const secondRun = await second(contract, ctx);

      expect(replay(stateOf(firstRun.context), secondRun)).toBe("applied");
      expect(replay(stateOf(secondRun.context), firstRun)).toBe("applied");
    },
  );

  it.each(SAME_REQUEST_CASES)(
    "$name: two starts of one request conflict, whichever lands first",
    async ({ first, second }) => {
      const { contract, ctx } = await deployPairVault();
      const firstRun = await first(contract, ctx);
      const secondRun = await second(contract, ctx);
      expect(firstRun.result).toEqual(secondRun.result);

      expect(replay(stateOf(ctx), firstRun)).toBe("applied");
      expect(replay(stateOf(ctx), secondRun)).toBe("applied");
      expect(replay(stateOf(firstRun.context), secondRun)).toMatch(READ_CONFLICT);
      expect(replay(stateOf(secondRun.context), firstRun)).toMatch(READ_CONFLICT);
    },
  );
});

interface ContentionCase {
  name: string;
  first: StartCall;
  second: StartCall;
}

type StartCall = (
  contract: Contract<VaultPrivateState>,
  ctx: VaultContext,
) => Promise<CircuitResults<VaultPrivateState, Uint8Array>>;

// A second start differs from the first only in its window's timestamp, which the request id
// covers, and is made by a stranger wherever the circuit admits one.
const DIFFERENT_STARTS_CASES: ContentionCase[] = [
  {
    name: "startWithdraw, withdrawer and stranger",
    first: (contract, ctx) =>
      contract.circuits.startWithdraw(ctx, WITHDRAW, BASE_WINDOW, WITHDRAW_COIN),
    second: (contract, ctx) =>
      contract.circuits.startWithdraw(
        asCaller(ctx, OTHER_SECRET_KEY),
        WITHDRAW,
        LATER_WINDOW,
        WITHDRAW_COPY_COIN,
      ),
  },
  {
    name: "startApprove, twice by the deployer",
    first: (contract, ctx) =>
      contract.circuits.startApprove(
        ctx,
        BASE_WINDOW,
        PAIR_UNDERLYING,
        ApproveSpender.lendShareToken,
      ),
    second: (contract, ctx) =>
      contract.circuits.startApprove(
        ctx,
        LATER_WINDOW,
        PAIR_UNDERLYING,
        ApproveSpender.lendShareToken,
      ),
  },
  {
    name: "startSupply, supplier and stranger",
    first: (contract, ctx) =>
      contract.circuits.startSupply(ctx, PAIR_SUPPLY, BASE_WINDOW, PAIR_SUPPLY_COIN),
    second: (contract, ctx) =>
      contract.circuits.startSupply(
        asCaller(ctx, OTHER_SECRET_KEY),
        PAIR_SUPPLY,
        LATER_WINDOW,
        PAIR_SUPPLY_COPY_COIN,
      ),
  },
  {
    name: "startRedeem, redeemer and stranger",
    first: (contract, ctx) =>
      contract.circuits.startRedeem(ctx, PAIR_REDEEM, BASE_WINDOW, PAIR_REDEEM_COIN),
    second: (contract, ctx) =>
      contract.circuits.startRedeem(
        asCaller(ctx, OTHER_SECRET_KEY),
        PAIR_REDEEM,
        LATER_WINDOW,
        PAIR_REDEEM_COPY_COIN,
      ),
  },
];

// The second start names the same request with another coin and by a stranger, except an
// approval, which only the deployer starts and which carries no coin.
const SAME_REQUEST_CASES: ContentionCase[] = [
  {
    name: "startWithdraw, withdrawer and stranger",
    first: (contract, ctx) =>
      contract.circuits.startWithdraw(ctx, WITHDRAW, BASE_WINDOW, WITHDRAW_COIN),
    second: (contract, ctx) =>
      contract.circuits.startWithdraw(
        asCaller(ctx, OTHER_SECRET_KEY),
        WITHDRAW,
        BASE_WINDOW,
        WITHDRAW_COPY_COIN,
      ),
  },
  {
    name: "startApprove, twice by the deployer",
    first: (contract, ctx) =>
      contract.circuits.startApprove(
        ctx,
        BASE_WINDOW,
        PAIR_UNDERLYING,
        ApproveSpender.lendShareToken,
      ),
    second: (contract, ctx) =>
      contract.circuits.startApprove(
        ctx,
        BASE_WINDOW,
        PAIR_UNDERLYING,
        ApproveSpender.lendShareToken,
      ),
  },
  {
    name: "startSupply, supplier and stranger",
    first: (contract, ctx) =>
      contract.circuits.startSupply(ctx, PAIR_SUPPLY, BASE_WINDOW, PAIR_SUPPLY_COIN),
    second: (contract, ctx) =>
      contract.circuits.startSupply(
        asCaller(ctx, OTHER_SECRET_KEY),
        PAIR_SUPPLY,
        BASE_WINDOW,
        PAIR_SUPPLY_COPY_COIN,
      ),
  },
  {
    name: "startRedeem, redeemer and stranger",
    first: (contract, ctx) =>
      contract.circuits.startRedeem(ctx, PAIR_REDEEM, BASE_WINDOW, PAIR_REDEEM_COIN),
    second: (contract, ctx) =>
      contract.circuits.startRedeem(
        asCaller(ctx, OTHER_SECRET_KEY),
        PAIR_REDEEM,
        BASE_WINDOW,
        PAIR_REDEEM_COPY_COIN,
      ),
  },
];

const LATER_WINDOW: TxWindow = { ...BASE_WINDOW, timestamp: BASE_WINDOW.timestamp + 1n };

const WITHDRAW_COPY_COIN: EncodedShieldedCoinInfo = { ...WITHDRAW_COIN, nonce: bytes(32, 0x1c) };
const PAIR_SUPPLY_COPY_COIN: EncodedShieldedCoinInfo = {
  ...PAIR_SUPPLY_COIN,
  nonce: bytes(32, 0x1d),
};
const PAIR_REDEEM_COPY_COIN: EncodedShieldedCoinInfo = {
  ...PAIR_REDEEM_COIN,
  nonce: bytes(32, 0x1e),
};
