import type { CircuitResults, EncodedShieldedCoinInfo } from "@midnight-ntwrk/compact-runtime";
import { describe, expect, it } from "vitest";

import {
  ApproveSpender,
  type Contract,
  pureCircuits,
  type RedeemRequest,
  type SupplyRequest,
  type TxWindow,
  type VaultPrivateState,
} from "../src/index.ts";
import {
  AMOUNT,
  asCaller,
  bytes,
  colourOf,
  deployInitialisedVault,
  OTHER_SECRET_KEY,
  READ_CONFLICT,
  replay,
  stateOf,
  TOKEN_FEES,
  TRC20,
  UNSHIFTED,
  type VaultContext,
  WINDOW,
  WITHDRAW,
  WITHDRAW_COIN,
} from "./vault-simulator.ts";

describe("contention between two starts built on one state", () => {
  it.each(DIFFERENT_STARTS_CASES)(
    "$name: the two starts both apply, in either order",
    async ({ first, second }) => {
      const { contract, ctx } = await arrangedVault();
      const firstRun = await first(contract, ctx);
      const secondRun = await second(contract, ctx);

      expect(replay(stateOf(firstRun.context), secondRun)).toBe("applied");
      expect(replay(stateOf(secondRun.context), firstRun)).toBe("applied");
    },
  );

  it.each(SAME_REQUEST_CASES)(
    "$name: two starts of one request conflict, whichever lands first",
    async ({ first, second }) => {
      const { contract, ctx } = await arrangedVault();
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
    name: "startWithdraw, by the withdrawer and a stranger",
    first: (contract, ctx) => contract.circuits.startWithdraw(ctx, WITHDRAW, WINDOW, WITHDRAW_COIN),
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
      contract.circuits.startApprove(ctx, WINDOW, UNDERLYING, ApproveSpender.lendShareToken),
    second: (contract, ctx) =>
      contract.circuits.startApprove(ctx, LATER_WINDOW, UNDERLYING, ApproveSpender.lendShareToken),
  },
  {
    name: "startSupply, by the supplier and a stranger",
    first: (contract, ctx) => contract.circuits.startSupply(ctx, SUPPLY, WINDOW, SUPPLY_COIN),
    second: (contract, ctx) =>
      contract.circuits.startSupply(
        asCaller(ctx, OTHER_SECRET_KEY),
        SUPPLY,
        LATER_WINDOW,
        SUPPLY_COPY_COIN,
      ),
  },
  {
    name: "startRedeem, by the redeemer and a stranger",
    first: (contract, ctx) => contract.circuits.startRedeem(ctx, REDEEM, WINDOW, REDEEM_COIN),
    second: (contract, ctx) =>
      contract.circuits.startRedeem(
        asCaller(ctx, OTHER_SECRET_KEY),
        REDEEM,
        LATER_WINDOW,
        REDEEM_COPY_COIN,
      ),
  },
];

// The second start names the same request with another coin and by a stranger, except an
// approval, which only the deployer starts and which carries no coin.
const SAME_REQUEST_CASES: ContentionCase[] = [
  {
    name: "startWithdraw, by the withdrawer and a stranger",
    first: (contract, ctx) => contract.circuits.startWithdraw(ctx, WITHDRAW, WINDOW, WITHDRAW_COIN),
    second: (contract, ctx) =>
      contract.circuits.startWithdraw(
        asCaller(ctx, OTHER_SECRET_KEY),
        WITHDRAW,
        WINDOW,
        WITHDRAW_COPY_COIN,
      ),
  },
  {
    name: "startApprove, twice by the deployer",
    first: (contract, ctx) =>
      contract.circuits.startApprove(ctx, WINDOW, UNDERLYING, ApproveSpender.lendShareToken),
    second: (contract, ctx) =>
      contract.circuits.startApprove(ctx, WINDOW, UNDERLYING, ApproveSpender.lendShareToken),
  },
  {
    name: "startSupply, by the supplier and a stranger",
    first: (contract, ctx) => contract.circuits.startSupply(ctx, SUPPLY, WINDOW, SUPPLY_COIN),
    second: (contract, ctx) =>
      contract.circuits.startSupply(
        asCaller(ctx, OTHER_SECRET_KEY),
        SUPPLY,
        WINDOW,
        SUPPLY_COPY_COIN,
      ),
  },
  {
    name: "startRedeem, by the redeemer and a stranger",
    first: (contract, ctx) => contract.circuits.startRedeem(ctx, REDEEM, WINDOW, REDEEM_COIN),
    second: (contract, ctx) =>
      contract.circuits.startRedeem(
        asCaller(ctx, OTHER_SECRET_KEY),
        REDEEM,
        WINDOW,
        REDEEM_COPY_COIN,
      ),
  },
];

/** The vault initialised, with TRC20 listed and a lend pair of two unshifted tokens set. */
async function arrangedVault(): Promise<{
  contract: Contract<VaultPrivateState>;
  ctx: VaultContext;
}> {
  const { contract, ctx } = await deployInitialisedVault();
  let next = (await contract.circuits.addAllowedToken(ctx, TRC20, TOKEN_FEES, UNSHIFTED)).context;
  next = (await contract.circuits.addAllowedToken(next, UNDERLYING, TOKEN_FEES, UNSHIFTED)).context;
  next = (await contract.circuits.addAllowedToken(next, SHARE_TOKEN, TOKEN_FEES, UNSHIFTED))
    .context;
  next = (await contract.circuits.setLendPair(next, UNDERLYING, SHARE_TOKEN, MIN_SUPPLY)).context;
  return { contract, ctx: next };
}

const UNDERLYING = bytes(20, 0x8a);
const SHARE_TOKEN = bytes(20, 0x9a);
const MIN_SUPPLY = 1n;
const LATER_WINDOW: TxWindow = { ...WINDOW, timestamp: WINDOW.timestamp + 1n };

const WITHDRAW_COPY_COIN: EncodedShieldedCoinInfo = { ...WITHDRAW_COIN, nonce: bytes(32, 0x1c) };

const SUPPLY: SupplyRequest = { amount: AMOUNT };
const SUPPLY_COIN: EncodedShieldedCoinInfo = {
  nonce: bytes(32, 0x0d),
  color: colourOf(pureCircuits.tokenDomainSeparator(UNDERLYING)),
  value: AMOUNT + TOKEN_FEES.supply,
};
const SUPPLY_COPY_COIN: EncodedShieldedCoinInfo = { ...SUPPLY_COIN, nonce: bytes(32, 0x1d) };

const REDEEM: RedeemRequest = { shares: AMOUNT };
const REDEEM_COIN: EncodedShieldedCoinInfo = {
  nonce: bytes(32, 0x0e),
  color: colourOf(pureCircuits.tokenDomainSeparator(SHARE_TOKEN)),
  value: AMOUNT + TOKEN_FEES.redeem,
};
const REDEEM_COPY_COIN: EncodedShieldedCoinInfo = { ...REDEEM_COIN, nonce: bytes(32, 0x1e) };
