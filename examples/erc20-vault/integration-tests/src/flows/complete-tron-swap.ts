import { bytesToBigint, OutputKind, requestIdHex } from "@sig-net/midnight";
import {
  readVaultLedger,
  type TronSwapRequest,
  vaultTronTokenConfig,
} from "@sig-net/midnight-examples-erc20-vault-contract";

import type { VaultContext } from "../vault-context.ts";
import { queueAndFlushAttestation } from "./queue-attestation.ts";
import type { RespondOutcome } from "./respond-output.ts";
import { tronAttestedUnits } from "./tron-vault-request.ts";

/** What {@link settleTronSwap} settled. */
export interface TronSwapSettlement {
  /** The swap request the settled args held. */
  readonly request: TronSwapRequest;
  /**
   * The input an executed swap spent, in the sold token's coin units: the attested
   * base spend rounded up by its factor, so the cap minus this spend equals the
   * change the circuit mints; `undefined` when the verdict refunds.
   */
  readonly amountIn: bigint | undefined;
}

/**
 * Settle a resolved Tron swap outcome: {@link queueAndFlushAttestation}, then
 * `completeTronSwap` with the request id, the output bytes and two random nonces. An
 * executed swap mints the exact bought amount plus the unspent input as change: the
 * cap scaled back up minus the base spend, floored to input coin units. The remainder,
 * under one coin unit, stays in the vault's Tron account. A failed or unviable one
 * re-mints the surrendered cap. The fee is kept either way. Either mint goes to this
 * wallet, which must be the swapper's.
 *
 * @param context - The flow context, of the wallet that started the swap
 * @param outcome - The attested outcome of the swap
 * @returns The settled request and the input an executed swap spent
 * @throws {Error} If the request is not open on the vault ledger
 */
export async function settleTronSwap(
  context: VaultContext,
  outcome: RespondOutcome,
): Promise<TronSwapSettlement> {
  const requestId = outcome.event.requestId;
  console.log(`request id:      ${requestIdHex(requestId)}`);
  const ledger = await readVaultLedger(
    context.providers.publicDataProvider,
    context.vaultContractAddress,
  );
  if (!ledger.evictionMap.member(requestId)) {
    throw new Error(`Tron swap ${requestIdHex(requestId)} is not open on the vault ledger`);
  }
  const { entry } = ledger.outputRequestBuffer.lookup(ledger.evictionMap.lookup(requestId));
  const { request } = ledger.tronSwapArgsMap.lookup(entry.inIndex);

  let amountIn: bigint | undefined;
  if (outcome.event.outputKind === OutputKind.executed) {
    const factor = vaultTronTokenConfig(ledger, request.tokenAddressIn).factor;
    const floored = tronAttestedUnits(outcome.serializedOutput, factor);
    // Round the spend up: the circuit floors the change after subtracting the base
    // spend from the scaled cap, so the cap minus a floored spend would overstate
    // change by one coin unit on a dusty spend.
    const dusty = bytesToBigint(outcome.serializedOutput) % factor !== 0n;
    amountIn = dusty ? floored + 1n : floored;
  }
  await queueAndFlushAttestation(context, outcome);
  const serializedOutput = amountIn === undefined ? new Uint8Array(32) : outcome.serializedOutput;
  const result = await context.vault.callTx.completeTronSwap(
    requestId,
    serializedOutput,
    crypto.getRandomValues(new Uint8Array(32)),
    crypto.getRandomValues(new Uint8Array(32)),
  );
  console.log(`completeTronSwap settled in tx ${result.public.txId}`);
  return { request, amountIn };
}
