// Every key a request writes lives exactly as long as the request: a complete on any verdict
// leaves every set and map of the vault as it was before the request opened, and keeps the
// two counters.

import { describe, expect, it } from "vitest";

import { Action, type VaultLedgerState } from "../src/index.ts";
import {
  attestationOf,
  ATTESTED_HEIGHT,
  completeRequest,
  deployInitialisedVault,
  EVM_START_HEIGHT,
  ledgerOf,
  openRequest,
  startReplaceNonce,
  Verdict,
} from "./vault-simulator.ts";

describe("a complete leaves no key of its request", () => {
  it.each(
    [
      { action: Action.deposit, verdict: Verdict.Executed, nextNonce: 0n, height: ATTESTED_HEIGHT },
      { action: Action.deposit, verdict: Verdict.Failed, nextNonce: 0n, height: ATTESTED_HEIGHT },
      { action: Action.deposit, verdict: Verdict.Unviable, nextNonce: 0n, height: ATTESTED_HEIGHT },
      { action: Action.deposit, verdict: Verdict.Stale, nextNonce: 0n, height: EVM_START_HEIGHT },
      {
        action: Action.withdraw,
        verdict: Verdict.Executed,
        nextNonce: 1n,
        height: ATTESTED_HEIGHT,
      },
      { action: Action.withdraw, verdict: Verdict.Failed, nextNonce: 1n, height: ATTESTED_HEIGHT },
      {
        action: Action.withdraw,
        verdict: Verdict.Unviable,
        nextNonce: 1n,
        height: ATTESTED_HEIGHT,
      },
      { action: Action.withdraw, verdict: Verdict.Stale, nextNonce: 1n, height: EVM_START_HEIGHT },
      { action: Action.swap, verdict: Verdict.Executed, nextNonce: 1n, height: ATTESTED_HEIGHT },
      { action: Action.swap, verdict: Verdict.Failed, nextNonce: 1n, height: ATTESTED_HEIGHT },
      { action: Action.swap, verdict: Verdict.Unviable, nextNonce: 1n, height: ATTESTED_HEIGHT },
      { action: Action.swap, verdict: Verdict.Stale, nextNonce: 1n, height: EVM_START_HEIGHT },
      { action: Action.supply, verdict: Verdict.Executed, nextNonce: 1n, height: ATTESTED_HEIGHT },
      { action: Action.supply, verdict: Verdict.Failed, nextNonce: 1n, height: ATTESTED_HEIGHT },
      { action: Action.supply, verdict: Verdict.Unviable, nextNonce: 1n, height: ATTESTED_HEIGHT },
      { action: Action.supply, verdict: Verdict.Stale, nextNonce: 1n, height: EVM_START_HEIGHT },
      { action: Action.redeem, verdict: Verdict.Executed, nextNonce: 1n, height: ATTESTED_HEIGHT },
      { action: Action.redeem, verdict: Verdict.Failed, nextNonce: 1n, height: ATTESTED_HEIGHT },
      { action: Action.redeem, verdict: Verdict.Unviable, nextNonce: 1n, height: ATTESTED_HEIGHT },
      { action: Action.redeem, verdict: Verdict.Stale, nextNonce: 1n, height: EVM_START_HEIGHT },
      { action: Action.approve, verdict: Verdict.Executed, nextNonce: 1n, height: ATTESTED_HEIGHT },
      { action: Action.approve, verdict: Verdict.Failed, nextNonce: 1n, height: ATTESTED_HEIGHT },
      { action: Action.approve, verdict: Verdict.Unviable, nextNonce: 1n, height: ATTESTED_HEIGHT },
      { action: Action.approve, verdict: Verdict.Stale, nextNonce: 1n, height: EVM_START_HEIGHT },
    ].map((row) => ({ ...row, name: Action[row.action] })),
  )(
    "$name on a $verdict attestation: every set and map empty, the next nonce $nextNonce, the height $height",
    async ({ action, verdict, nextNonce, height }) => {
      const { contract, ctx } = await deployInitialisedVault();
      const opened = await openRequest(contract, ctx, action, 1n);
      const attested = await contract.circuits.recordAttestation(
        opened.context,
        attestationOf(action, opened.requestId, verdict),
      );

      const completed = await completeRequest(
        contract,
        attested.context,
        action,
        opened.requestId,
        verdict === Verdict.Executed,
      );

      const state = ledgerOf(completed.context);
      expect(keyCounts(state)).toEqual(ALL_EMPTY);
      expect(state.vaultNonces.read()).toBe(nextNonce);
      expect(state.lastSeen.read()).toBe(height);
    },
  );

  // The replaced withdrawal is closed after its replacement, as the MPC attests it unviable
  // once the replacement takes its nonce.
  it.each([
    { verdict: Verdict.Executed },
    { verdict: Verdict.Failed },
    { verdict: Verdict.Unviable },
    { verdict: Verdict.Stale },
  ])(
    "replaceNonce on a $verdict attestation, then the replaced withdrawal: every set and map empty",
    async ({ verdict }) => {
      const { contract, ctx } = await deployInitialisedVault();
      const replaced = await openRequest(contract, ctx, Action.withdraw, 1n);
      const replacement = await startReplaceNonce(
        contract,
        replaced.context,
        replaced.requestId,
        Action.withdraw,
      );
      const attested = await contract.circuits.recordAttestation(
        replacement.context,
        attestationOf(Action.replaceNonce, replacement.requestId, verdict),
      );
      const replacementCompleted = await completeRequest(
        contract,
        attested.context,
        Action.replaceNonce,
        replacement.requestId,
        verdict === Verdict.Executed,
      );
      const replacedAttested = await contract.circuits.recordAttestation(
        replacementCompleted.context,
        attestationOf(Action.withdraw, replaced.requestId, Verdict.Unviable),
      );

      const completed = await completeRequest(
        contract,
        replacedAttested.context,
        Action.withdraw,
        replaced.requestId,
        false,
      );

      const state = ledgerOf(completed.context);
      expect(keyCounts(state)).toEqual(ALL_EMPTY);
      expect(state.vaultNonces.read()).toBe(1n);
      expect(state.lastSeen.read()).toBe(ATTESTED_HEIGHT);
    },
  );
});

// What a vault holds of no open request.
const ALL_EMPTY = {
  vaultNonces: 0n,
  lastSeen: 0n,
  startedRequests: 0n,
  sentRequests: 0n,
  attestations: 0n,
  bidirectionalDepositMap: 0n,
  depositArgsMap: 0n,
  bidirectionalWithdrawMap: 0n,
  withdrawArgsMap: 0n,
  bidirectionalSwapMap: 0n,
  swapArgsMap: 0n,
  bidirectionalSupplyMap: 0n,
  supplyArgsMap: 0n,
  bidirectionalRedeemMap: 0n,
  redeemArgsMap: 0n,
  bidirectionalApproveMap: 0n,
  approveArgsMap: 0n,
  bidirectionalReplaceNonceMap: 0n,
  replaceNonceArgsMap: 0n,
};

const keyCounts = (state: VaultLedgerState): typeof ALL_EMPTY => ({
  vaultNonces: state.vaultNonces.size(),
  lastSeen: state.lastSeen.size(),
  startedRequests: state.startedRequests.size(),
  sentRequests: state.sentRequests.size(),
  attestations: state.attestations.size(),
  bidirectionalDepositMap: state.bidirectionalDepositMap.size(),
  depositArgsMap: state.depositArgsMap.size(),
  bidirectionalWithdrawMap: state.bidirectionalWithdrawMap.size(),
  withdrawArgsMap: state.withdrawArgsMap.size(),
  bidirectionalSwapMap: state.bidirectionalSwapMap.size(),
  swapArgsMap: state.swapArgsMap.size(),
  bidirectionalSupplyMap: state.bidirectionalSupplyMap.size(),
  supplyArgsMap: state.supplyArgsMap.size(),
  bidirectionalRedeemMap: state.bidirectionalRedeemMap.size(),
  redeemArgsMap: state.redeemArgsMap.size(),
  bidirectionalApproveMap: state.bidirectionalApproveMap.size(),
  approveArgsMap: state.approveArgsMap.size(),
  bidirectionalReplaceNonceMap: state.bidirectionalReplaceNonceMap.size(),
  replaceNonceArgsMap: state.replaceNonceArgsMap.size(),
});
