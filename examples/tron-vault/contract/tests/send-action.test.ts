import type { EncodedShieldedCoinInfo } from "@midnight-ntwrk/compact-runtime";
import { describe, expect, it } from "vitest";

import {
  type Contract,
  type DepositRequest,
  pureCircuits,
  type RedeemRequest,
  type SupplyRequest,
  type TxFields,
  type TxWindow,
  type VaultPrivateState,
  type WithdrawRequest,
} from "../src/index.ts";
import {
  bytes,
  colourOf,
  deployInitialisedVault,
  flush,
  ledgerOf,
  TOKEN_FEES,
  type VaultContext,
} from "./vault-simulator.ts";

describe("send circuits", () => {
  it.each(SEND_ACTION_CASES)(
    "send$send refuses a flushed $other request, which send$other then sends",
    async ({ send, other }) => {
      const { contract, ctx, requestIds } = await flushedRequestOfEveryAction();
      const requestId = requestIds[other];

      await expect(contract.circuits[`send${send}`](ctx, requestId)).rejects.toThrow(
        /Wrong action/,
      );
      expect(ledgerOf(ctx).outputRequestBuffer.lookup(requestId).sent).toBe(false);

      const sent = (await contract.circuits[`send${other}`](ctx, requestId)).context;
      expect(ledgerOf(sent).outputRequestBuffer.lookup(requestId).sent).toBe(true);
    },
  );
});

type Action = "Deposit" | "Withdraw" | "Approve" | "Supply" | "Redeem";

interface SendActionCase {
  send: Action;
  other: Action;
}

/**
 * The vault initialised, its tokens listed and its lend pair set, holding one flushed
 * request of each action.
 */
async function flushedRequestOfEveryAction(): Promise<{
  contract: Contract<VaultPrivateState>;
  ctx: VaultContext;
  requestIds: Record<Action, Uint8Array>;
}> {
  const { contract, ctx } = await deployInitialisedVault();
  let next = (await contract.circuits.addAllowedToken(ctx, TRC20, TOKEN_FEES, UNSHIFTED)).context;
  next = (await contract.circuits.addAllowedToken(next, UNDERLYING, TOKEN_FEES, UNSHIFTED)).context;
  next = (await contract.circuits.addAllowedToken(next, SHARE_TOKEN, TOKEN_FEES, UNSHIFTED))
    .context;
  next = (await contract.circuits.setLendPair(next, UNDERLYING, SHARE_TOKEN, MIN_SUPPLY)).context;

  const deposit = await contract.circuits.startDeposit(next, TRON_TX, DEPOSIT);
  const withdraw = await contract.circuits.startWithdraw(
    deposit.context,
    WITHDRAW,
    WINDOW,
    WITHDRAW_COIN,
  );
  const approve = await contract.circuits.startApprove(withdraw.context, WINDOW);
  const supply = await contract.circuits.startSupply(approve.context, SUPPLY, WINDOW, SUPPLY_COIN);
  const redeem = await contract.circuits.startRedeem(supply.context, REDEEM, WINDOW, REDEEM_COIN);
  const requestIds: Record<Action, Uint8Array> = {
    Deposit: deposit.result,
    Withdraw: withdraw.result,
    Approve: approve.result,
    Supply: supply.result,
    Redeem: redeem.result,
  };
  const flushed = await flush(contract, redeem.context, {
    requestIds: Object.values(requestIds),
    attestationIds: [],
  });
  return { contract, ctx: flushed, requestIds };
}

// Each send is handed the request of the next action round the cycle.
const SEND_ACTION_CASES: SendActionCase[] = [
  { send: "Deposit", other: "Withdraw" },
  { send: "Withdraw", other: "Approve" },
  { send: "Approve", other: "Supply" },
  { send: "Supply", other: "Redeem" },
  { send: "Redeem", other: "Deposit" },
];

const TRC20 = bytes(20, 0x7a);
const UNDERLYING = bytes(20, 0x8a);
const SHARE_TOKEN = bytes(20, 0x9a);
const UNSHIFTED = 1n;
const MIN_SUPPLY = 1n;
const AMOUNT = 1_000_000n;

const WINDOW: TxWindow = {
  refBlockBytes: Uint8Array.of(0x12, 0x34),
  refBlockHash: bytes(8, 0x56),
  timestamp: 1_700_000_000_000n,
  expiration: 1_700_003_600_000n,
};
const TRON_TX: TxFields = { ...WINDOW, feeLimit: 100_000_000n };

const DEPOSIT: DepositRequest = { tokenAddress: TRC20, amount: AMOUNT };
const WITHDRAW: WithdrawRequest = {
  tokenAddress: TRC20,
  amount: AMOUNT,
  destAddress: bytes(20, 0x77),
};
const SUPPLY: SupplyRequest = { amount: AMOUNT };
const REDEEM: RedeemRequest = { shares: AMOUNT };

const WITHDRAW_COIN: EncodedShieldedCoinInfo = {
  nonce: bytes(32, 0x0c),
  color: colourOf(pureCircuits.tokenDomainSeparator(TRC20)),
  value: AMOUNT + TOKEN_FEES.withdraw,
};
const SUPPLY_COIN: EncodedShieldedCoinInfo = {
  nonce: bytes(32, 0x0d),
  color: colourOf(pureCircuits.tokenDomainSeparator(UNDERLYING)),
  value: AMOUNT + TOKEN_FEES.supply,
};
const REDEEM_COIN: EncodedShieldedCoinInfo = {
  nonce: bytes(32, 0x0e),
  color: colourOf(pureCircuits.tokenDomainSeparator(SHARE_TOKEN)),
  value: AMOUNT + TOKEN_FEES.redeem,
};
