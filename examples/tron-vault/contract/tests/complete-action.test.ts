import type { EncodedShieldedCoinInfo } from "@midnight-ntwrk/compact-runtime";
import { OutputKind } from "@sig-net/midnight";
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
  attest,
  bytes,
  colourOf,
  deployInitialisedVault,
  flush,
  ledgerOf,
  respond,
  TOKEN_FEES,
  TRON_START_HEIGHT,
  type VaultContext,
} from "./vault-simulator.ts";

describe("complete circuits", () => {
  it.each(COMPLETE_ACTION_CASES)(
    "complete$complete refuses an attested $other request, which complete$other then completes",
    async ({ complete: action, other }) => {
      const { contract, ctx, requestIds } = await attestedRequestOfEveryAction();
      const requestId = requestIds[other];

      await expect(complete(contract, ctx, action, requestId)).rejects.toThrow(/Wrong action/);
      expect(ledgerOf(ctx).outputRequestBuffer.member(requestId)).toBe(true);
      expect(ledgerOf(ctx).outputAttestationBuffer.member(requestId)).toBe(true);

      const completed = await complete(contract, ctx, other, requestId);
      expect(ledgerOf(completed).outputRequestBuffer.member(requestId)).toBe(false);
      expect(ledgerOf(completed).outputAttestationBuffer.member(requestId)).toBe(false);
    },
  );
});

type Action = "Deposit" | "Withdraw" | "Approve" | "Supply" | "Redeem";

interface CompleteActionCase {
  complete: Action;
  other: Action;
}

/**
 * Calls the complete circuit of `action` on a failed verdict, with the arguments that action
 * takes.
 *
 * @returns The context the complete left.
 */
async function complete(
  contract: Contract<VaultPrivateState>,
  ctx: VaultContext,
  action: Action,
  requestId: Uint8Array,
): Promise<VaultContext> {
  const circuits = contract.circuits;
  switch (action) {
    case "Deposit":
      return (
        await circuits.completeDeposit(ctx, requestId, OUTPUT_BOOL, MINT_NONCE, CALLER_RECIPIENT)
      ).context;
    case "Withdraw":
      return (await circuits.completeWithdraw(ctx, requestId, OUTPUT_BOOL, MINT_NONCE)).context;
    case "Approve":
      return (await circuits.completeApprove(ctx, requestId, OUTPUT_BOOL)).context;
    case "Supply":
      return (await circuits.completeSupply(ctx, requestId, OUTPUT_AMOUNT, MINT_NONCE)).context;
    case "Redeem":
      return (await circuits.completeRedeem(ctx, requestId, OUTPUT_AMOUNT, MINT_NONCE)).context;
  }
}

/**
 * The vault initialised, its tokens listed and its lend pair set, holding one sent request
 * of each action with its failed attestation flushed.
 */
async function attestedRequestOfEveryAction(): Promise<{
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
  next = await flush(contract, redeem.context, {
    requestIds: Object.values(requestIds),
    attestationIds: [],
  });
  for (const action of ACTIONS) {
    next = (await contract.circuits[`send${action}`](next, requestIds[action])).context;
    next = await attest(
      contract,
      next,
      respond(requestIds[action], OutputKind.failed, OUTPUT_EMPTY, TRON_ATTESTED_HEIGHT),
    );
  }
  return { contract, ctx: next, requestIds };
}

const ACTIONS: Action[] = ["Deposit", "Withdraw", "Approve", "Supply", "Redeem"];

// Each complete is handed the request of the next action round the cycle.
const COMPLETE_ACTION_CASES: CompleteActionCase[] = [
  { complete: "Deposit", other: "Withdraw" },
  { complete: "Withdraw", other: "Approve" },
  { complete: "Approve", other: "Supply" },
  { complete: "Supply", other: "Redeem" },
  { complete: "Redeem", other: "Deposit" },
];

const TRC20 = bytes(20, 0x7a);
const UNDERLYING = bytes(20, 0x8a);
const SHARE_TOKEN = bytes(20, 0x9a);
const UNSHIFTED = 1n;
const MIN_SUPPLY = 1n;
const AMOUNT = 1_000_000n;
const TRON_ATTESTED_HEIGHT = TRON_START_HEIGHT + 10n;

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

const MINT_NONCE = bytes(32, 0x2e);
const OUTPUT_EMPTY = new Uint8Array(0);
// What a caller presents for an output a failed verdict leaves unread.
const OUTPUT_BOOL = new Uint8Array(1);
const OUTPUT_AMOUNT = new Uint8Array(32);
const CALLER_RECIPIENT = {
  is_some: false,
  value: {
    is_left: true,
    left: { bytes: new Uint8Array(32) },
    right: { bytes: new Uint8Array(32) },
  },
};
