// The vault account's two approvals, as approve-e2e runs them and the arrange specs replay
// one of them: the start and send of each, and the allowance each grants.
import { bytesToHex, type RequestIdHex } from "@sig-net/midnight";
import type { VaultLedgerState } from "@sig-net/midnight-examples-erc20-vault-contract";
import type { ContractReadMethod } from "@sig-net/midnight-examples-test-harness";
import { ethers } from "ethers";

import { sendApprove } from "./flows/send-approve.ts";
import { startApproveRouter, startApproveStata } from "./flows/start-approve.ts";
import { ResumeVariable } from "./resume-variable.ts";
import type { VaultContext } from "./vault-context.ts";

/** The ERC20 an approval is sent to and the spender it grants, as 0x hex. */
export interface Allowance {
  /** The ERC20 the approval is sent to. */
  readonly token: string;
  /** The spender the approval grants. */
  readonly spender: string;
}

/** One approval the vault account runs through the seven steps. */
export interface ApprovalStage {
  /** The approval, as the stage names read. */
  readonly name: string;
  /** The env variable that resumes this approval's open request. */
  readonly resumeVariable: ResumeVariable;
  /**
   * Start the approval and send it, returning its request id.
   *
   * @param context - The flow context.
   * @returns The request id as 64-char lowercase hex.
   */
  readonly start: (context: VaultContext) => Promise<RequestIdHex>;
  /**
   * The allowance the approval grants, from the suite's ERC20 and the ledger's pins.
   *
   * @param context - The flow context.
   * @param state - The vault ledger state.
   * @returns The ERC20 and the spender.
   */
  readonly allowance: (context: VaultContext, state: VaultLedgerState) => Allowance;
}

/** The Uniswap router's allowance on the suite's ERC20, which a swap out of it needs. */
export const ROUTER_APPROVAL: ApprovalStage = {
  name: "router approval",
  resumeVariable: ResumeVariable.ApproveRouter,
  start: async (context) =>
    sendApprove(context, await startApproveRouter(context, { erc20Address: context.erc20Address })),
  allowance: (context, state) => ({
    token: context.erc20Address,
    spender: `0x${bytesToHex(state.uniswapRouter)}`,
  }),
};

/** The stataToken wrapper's allowance on its underlying, which a supply needs. */
export const STATA_APPROVAL: ApprovalStage = {
  name: "stata approval",
  resumeVariable: ResumeVariable.ApproveStata,
  start: async (context) => sendApprove(context, await startApproveStata(context)),
  allowance: (_context, state) => ({
    token: `0x${bytesToHex(state.stataUnderlying)}`,
    spender: `0x${bytesToHex(state.stataToken)}`,
  }),
};

/**
 * Read an ERC20 allowance on the EVM side.
 *
 * @param rpcUrl - The EVM JSON-RPC endpoint.
 * @param owner - The account that granted the allowance.
 * @param allowance - The ERC20 and the spender.
 * @returns What `spender` may still spend of `owner`'s balance.
 */
export const erc20Allowance = (
  rpcUrl: string,
  owner: string,
  allowance: Allowance,
): Promise<bigint> =>
  new ethers.Contract(
    allowance.token,
    ["function allowance(address,address) view returns (uint256)"],
    new ethers.JsonRpcProvider(rpcUrl),
  ).getFunction<ContractReadMethod<bigint>>("allowance")(owner, allowance.spender);
