// A circuit call on the vault, and landing several calls built against one ledger state:
// every call after the first lands on a ledger the earlier ones have already changed, which
// is how the suite shows the flushless vault's shared counters take no contention.

import {
  createUnprovenCallTx,
  type Ledger9CallTxOptions,
  submitCallTx,
  submitTx,
} from "@midnight-ntwrk/midnight-js/contracts";
import { type FinalizedTxRead, SucceedEntirely } from "@midnight-ntwrk/midnight-js/types";
import type {
  Contract,
  VaultCircuitId,
  VaultPrivateState,
} from "@sig-net/midnight-examples-erc20-vault-flushless-contract";

import type { VaultContext } from "../vault-context.ts";

/** A vault circuit call and the session context whose wallet submits it. */
export interface VaultCall {
  /** The context whose providers build, prove, balance and submit the call. */
  readonly context: VaultContext;
  /** The call, as `createCallTxOptions` builds it. */
  readonly options: Ledger9CallTxOptions<Contract<VaultPrivateState>, VaultCircuitId>;
}

/**
 * Build every call against the ledger as it stands now, then prove, balance and submit them
 * one after another, each waiting for the previous one to finalise. A call that read any
 * value an earlier call changed would fail on landing, so all of them succeeding shows the
 * calls never read what the others write.
 *
 * @param calls - The calls, in landing order.
 * @returns The finalised transactions, in landing order.
 * @throws {Error} If any transaction is rejected or does not succeed entirely.
 */
export async function landInTurn(calls: readonly VaultCall[]): Promise<FinalizedTxRead[]> {
  const built = [];
  for (const call of calls) {
    built.push({
      call,
      unproven: await createUnprovenCallTx(call.context.providers, withPrivateState(call)),
    });
  }
  console.log(`built ${String(calls.length)} calls against one ledger state, landing them in turn`);
  const landed: FinalizedTxRead[] = [];
  for (const { call, unproven } of built) {
    const finalised = await submitTx(call.context.providers, {
      unprovenTx: unproven.private.unprovenTx,
      circuitId: call.options.circuitId,
    });
    if (finalised.status !== SucceedEntirely) {
      throw new Error(
        `${call.options.circuitId} built against the shared state landed as ${finalised.status}`,
      );
    }
    console.log(`${call.options.circuitId} landed in tx ${finalised.txId}`);
    landed.push(finalised);
  }
  return landed;
}

/**
 * Build, prove, balance and submit each call in turn, building each only after the previous
 * one has finalised.
 *
 * @param calls - The calls, in landing order.
 * @returns The finalised transactions, in landing order.
 * @throws {Error} If any transaction is rejected or does not succeed entirely.
 */
export async function landEach(calls: readonly VaultCall[]): Promise<FinalizedTxRead[]> {
  const landed: FinalizedTxRead[] = [];
  for (const call of calls) {
    const { public: finalised } = await submitCallTx(
      call.context.providers,
      withPrivateState(call),
    );
    console.log(`${call.options.circuitId} landed in tx ${finalised.txId}`);
    landed.push(finalised);
  }
  return landed;
}

/**
 * The call's options narrowed to the variant naming a private-state id, which every vault
 * call carries: the vault's witness reads the caller's secret from private state.
 *
 * @param call - The call.
 * @returns The same options, narrowed.
 * @throws {Error} If the options name no private-state id.
 */
function withPrivateState(
  call: VaultCall,
): Extract<VaultCall["options"], { readonly privateStateId: string }> {
  if (!("privateStateId" in call.options)) {
    throw new Error(`${call.options.circuitId} names no private-state id`);
  }
  return call.options;
}
