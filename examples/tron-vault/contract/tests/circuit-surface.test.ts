import { describe, expect, it } from "vitest";

import { Contract, type VaultPrivateState, witnesses } from "../src/index.ts";

describe("the compiled contract", () => {
  it("exports exactly the vault's provable circuits", () => {
    const contract = new Contract<VaultPrivateState>(witnesses);
    expect(Object.keys(contract.provableCircuits).sort()).toEqual(PROVABLE_CIRCUITS);
  });

  it("takes exactly the vault's witnesses", () => {
    expect(Object.keys(witnesses).sort()).toEqual(WITNESSES);
  });
});

const PROVABLE_CIRCUITS = [
  "addAllowedToken",
  "completeApprove",
  "completeDeposit",
  "completeRedeem",
  "completeSupply",
  "completeSwap",
  "completeWithdraw",
  "flushQueue",
  "initialise",
  "queueAttestation",
  "sendApprove",
  "sendDeposit",
  "sendRedeem",
  "sendSupply",
  "sendSwap",
  "sendWithdraw",
  "setFeeLimits",
  "setFeeRecipient",
  "setLendPair",
  "setSwapRouter",
  "setTokenFees",
  "startApprove",
  "startDeposit",
  "startRedeem",
  "startSupply",
  "startSwap",
  "startWithdraw",
];

const WITNESSES = ["callerSecretKey", "unitsOfBase"];
