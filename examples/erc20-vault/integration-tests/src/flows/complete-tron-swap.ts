import { OutputKind, requestIdHex } from "@sig-net/midnight";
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
   * The input an executed swap spent, in the sold token's coin units (the attested
   * base spend floored by its factor); `undefined` when the verdict refunds.
   */
  readonly amountIn: bigint | undefined;
}

/**
 * Settle a resolved Tron swap outcome: {@link queueAndFlushAttestation}, then
 * `completeTronSwap` with the request id, the output bytes and two random nonces. An
 * executed swap mints the exact bought amount plus the unspent input as change, floored
 * to input coin units; the remainder, under one coin unit, stays in the vault's Tron
 * account. A failed or unviable one re-mints the surrendered cap. The fee is kept either
 * way. Either mint goes to this wallet, which must be the swapper's.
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

  const amountIn =
    outcome.event.outputKind === OutputKind.executed
      ? tronAttestedUnits(
          outcome.serializedOutput,
          vaultTronTokenConfig(ledger, request.tokenAddressIn).factor,
        )
      : undefined;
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
