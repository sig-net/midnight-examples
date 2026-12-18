// A NIGHT transfer to several recipients in one transaction: one proof, one fee and one finality
// wait however many role wallets the setup funds. It duplicates the SDK's `transferNightOutputs`,
// which @sig-net/midnight-contract-deploy 0.28.0-rc.0 does not export: delete this file and its
// test, and import that function, once the pinned SDK release exports it.
import { MidnightBech32m, UnshieldedAddress } from "@midnightntwrk/wallet-sdk-address-format";
import {
  type AccountKeys,
  dustShortfall,
  type FacadeState,
  isInsufficientDust,
  type NetworkId,
  TRANSACTION_TTL_MS,
  waitForSpendableDust,
  type WalletFacade,
} from "@sig-net/midnight-contract-deploy";

// The retry cadence and give-up deadline of a DUST refusal that names no shortfall.
const DUST_RETRY_INTERVAL_MS = 15_000;
const DUST_RETRY_TIMEOUT_MS = 6 * 60 * 1000;

/**
 * Run a DUST balancing call, retrying while the fee is still generating: a refusal naming its
 * shortfall waits for exactly that DUST, one naming none sleeps, resyncs and tries again, until
 * {@link DUST_RETRY_TIMEOUT_MS}. Any other failure, or the deadline, rethrows.
 *
 * @param facade - The funder's facade.
 * @param balance - The balancing call to retry.
 * @returns What `balance` resolves to.
 */
async function balanceWhileDustGenerates<T>(
  facade: WalletFacade,
  balance: () => Promise<T>,
): Promise<T> {
  const deadline = Date.now() + DUST_RETRY_TIMEOUT_MS;
  for (;;) {
    try {
      return await balance();
    } catch (error) {
      const shortfall = dustShortfall(error);
      if ((!isInsufficientDust(error) && !shortfall) || Date.now() >= deadline) throw error;
      console.log("the funder cannot cover the transfer fee yet (DUST still generating)");
      if (shortfall) {
        await waitForSpendableDust(facade, shortfall.need, deadline - Date.now());
      } else {
        await new Promise((resolve) => setTimeout(resolve, DUST_RETRY_INTERVAL_MS));
        await facade.waitForSyncedState();
      }
    }
  }
}

/** One recipient of {@link transferNightOutputs}: an unshielded address and its NIGHT. */
export interface NightOutput {
  /** The recipient's unshielded address (bech32m, network-prefixed). */
  readonly toUnshieldedAddress: string;
  /** NIGHT to send, in base units. */
  readonly amount: bigint;
}

/**
 * Transfer unshielded NIGHT to every recipient in ONE transaction. Fees are paid
 * in the sender's DUST, balanced in a separate dust-only step (the transfer is
 * built with `payFees: false`); a DUST refusal is retried while the fee generates,
 * and the reserved NIGHT inputs are released when balancing gives up.
 *
 * @param facade - A started, synced, dust-generating wallet facade (the funder).
 * @param keys - The funder's key material, for signing the balancing inputs.
 * @param state - The funder's synced state, read for its NIGHT token type.
 * @param outputs - The recipients and their amounts, at least one.
 * @param networkId - The network every wallet lives on (decodes the addresses).
 * @returns The submitted transaction's identifier.
 * @throws {Error} If `outputs` is empty, the sender holds no unshielded NIGHT, the DUST
 *   never covers the fee, or proving/submission fails.
 */
export async function transferNightOutputs(
  facade: WalletFacade,
  keys: AccountKeys,
  state: FacadeState,
  outputs: readonly NightOutput[],
  networkId: NetworkId,
): Promise<string> {
  if (outputs.length === 0) {
    throw new Error("a NIGHT transfer needs at least one output");
  }
  const nightTokenType = Object.keys(state.unshielded.balances)[0];
  if (!nightTokenType) {
    throw new Error("funder wallet holds no unshielded NIGHT to transfer");
  }
  const ttl = new Date(Date.now() + TRANSACTION_TTL_MS);
  const transfer = await facade.transferTransaction(
    [
      {
        type: "unshielded",
        outputs: outputs.map((output) => ({
          type: nightTokenType,
          receiverAddress: MidnightBech32m.parse(output.toUnshieldedAddress).decode(
            UnshieldedAddress,
            networkId,
          ),
          amount: output.amount,
        })),
      },
    ],
    { ttl, payFees: false },
  );
  const recipe = await balanceWhileDustGenerates(facade, () =>
    facade.balanceUnprovenTransaction(transfer.transaction, {
      ttl,
      tokenKindsToBalance: ["dust"],
    }),
  ).catch(async (error: unknown) => {
    await facade.revert(transfer).catch((revertError: unknown) => {
      console.error("Failed to release NIGHT transfer inputs:", revertError);
    });
    throw error;
  });
  const signed = await facade.signRecipe(recipe, keys.unshieldedKeystore.signDataAsync);
  const finalized = await facade.finalizeRecipe(signed);
  return facade.submitTransaction(finalized);
}
