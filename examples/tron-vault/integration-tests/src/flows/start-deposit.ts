import {
  calculateRequestId,
  evmAddressAbiWord,
  getSolidifiedTronReferenceBlock,
  hexToBytes,
  MPC_PARAMS_BYTES,
  MPCDestination,
  MPCSignatureAlgorithm,
  numericAbiWord,
  pureCircuits as signetCircuits,
  type RequestIdHex,
  requestIdHex,
  type SignBidirectionalEvent,
  SIGNET_DEFAULT_KEY_VERSION,
  stripHexPrefix,
  tronAddressFromEvm,
  type TronTriggerSmartContractTxParams,
  TxParamType,
} from "@sig-net/midnight";
import {
  pureCircuits,
  readVaultLedger,
  type TxFields,
  vaultTokenConfig,
} from "@sig-net/midnight-examples-tron-vault-contract";

import type { TronContext } from "../tron-context.ts";
import { getTrc20Balance } from "../tron-http.ts";
import type { VaultContext } from "../vault-context.ts";
import { flushUntil } from "./vault-queue.ts";

/**
 * Start a deposit and notify the MPC: compute the request id the vault will key it by, call
 * `startDeposit`, flush the request and call `sendDeposit` with that id.
 *
 * @param context - The flow context.
 * @param tron - The Tron context the user's balance and the reference block are read through.
 * @param options - The token and amount to deposit.
 * @returns The request id as 64-char lowercase hex.
 * @throws {Error} If the amount is not positive, the vault is not initialised or does not list
 *   the token, the user's Tron account holds less than the deposit, or the vault's deposit map
 *   lacks the computed request id after `startDeposit`.
 */
export async function startDeposit(
  context: VaultContext,
  tron: TronContext,
  options: StartDepositOptions,
): Promise<RequestIdHex> {
  if (options.amount <= 0n) {
    throw new Error(`amount must be a positive integer; got ${String(options.amount)}.`);
  }
  const token = tronAddressFromEvm(options.tokenAddress);
  console.log(`vault contract:    ${context.vaultContractAddress}`);
  console.log(`Tron owner:        ${tron.tronUserAddress.base58}`);

  const before = await readVaultLedger(
    context.providers.publicDataProvider,
    context.vaultContractAddress,
  );
  if (!before.initialised) {
    throw new Error("vault is not initialised: initialise it first");
  }
  const baseAmount = pureCircuits.baseOfUnits(
    options.amount,
    vaultTokenConfig(before, options.tokenAddress).factor,
  );

  const balance = await getTrc20Balance(tron.tronRpcUrl, token, tron.tronUserAddress.bytes);
  if (balance < baseAmount) {
    throw new Error(
      `${tron.tronUserAddress.base58} holds ${String(balance)} base units of the TRC-20, less ` +
        `than the deposit's ${String(baseAmount)}: fund it on Tron and rerun`,
    );
  }

  const reference = await getSolidifiedTronReferenceBlock(tron.tronRpcUrl);
  const timestamp = BigInt(Date.now());
  const tronTx: TxFields = {
    refBlockBytes: reference.refBlockBytes,
    refBlockHash: reference.refBlockHash,
    timestamp,
    expiration: timestamp + DEPOSIT_WINDOW_MS,
    feeLimit: DEPOSIT_FEE_LIMIT,
  };

  // Must build the event `startDeposit` builds, field for field.
  const expectedEvent: SignBidirectionalEvent<TronTriggerSmartContractTxParams> = {
    sender: { bytes: hexToBytes(stripHexPrefix(context.vaultContractAddress)) },
    keyVersion: SIGNET_DEFAULT_KEY_VERSION,
    path: context.identity.commitment,
    algo: MPCSignatureAlgorithm.ecdsa,
    signatureDest: MPCDestination.unused,
    params: new Uint8Array(MPC_PARAMS_BYTES),
    executionDest: signetCircuits.tronCaip2Id(),
    outputDeserializationSchema: pureCircuits.vaultOutputSchema(),
    respondSerializationSchema: new Uint8Array(0),
    txParamType: TxParamType.tronTriggerSmartContract,
    txParams: {
      ...tronTx,
      contractAddress: token,
      callValue: 0n,
      calldata: {
        is_some: true,
        value: {
          selector: TRC20_TRANSFER_SELECTOR,
          noWords: 2n,
          words: [evmAddressAbiWord(before.vaultTronAddress), numericAbiWord(baseAmount)],
        },
      },
    },
  };
  const requestId = calculateRequestId(expectedEvent);
  const requestIdText = requestIdHex(requestId);

  const started = await context.vault.callTx.startDeposit(tronTx, {
    tokenAddress: options.tokenAddress,
    amount: options.amount,
  });
  console.log(`deposit started in tx ${started.public.txId}`);

  // A mismatch here otherwise surfaces only as a responder that never answers.
  const afterStart = await readVaultLedger(
    context.providers.publicDataProvider,
    context.vaultContractAddress,
  );
  if (!afterStart.bidirectionalDepositMap.member(requestId)) {
    throw new Error(
      `computed request id ${requestIdText} is not a key of the vault's deposit map ` +
        `(present ids: [${[...afterStart.bidirectionalDepositMap].map(([id]) => requestIdHex(id)).join(", ")}])`,
    );
  }

  await flushUntil(context, (state) => state.outputRequestBuffer.member(requestId), {
    requestIds: [requestId],
    attestationIds: [],
  });
  const sent = await context.vault.callTx.sendDeposit(requestId);
  console.log(`deposit sent in tx ${sent.public.txId}`);
  console.log(`request id:        ${requestIdText}`);
  return requestIdText;
}

// Must equal the transfer(address,uint256) selector `startDeposit` writes: this copy goes once the
// contract package exports one.
const TRC20_TRANSFER_SELECTOR = Uint8Array.of(0xa9, 0x05, 0x9c, 0xbb);

/** How long after its timestamp a deposit's Tron transaction stays includable. */
export const DEPOSIT_WINDOW_MS = 3_600_000n;

/** The most TRX, in sun, a deposit's transfer may burn for energy. */
export const DEPOSIT_FEE_LIMIT = 100_000_000n;

/** What {@link startDeposit} deposits. */
export interface StartDepositOptions {
  /** The TRC-20 to deposit, as its 20 EVM-form bytes: the vault must list it. */
  readonly tokenAddress: Uint8Array;
  /** Deposit amount in the TRC-20's coin units: the transfer moves amount·factor base units. */
  readonly amount: bigint;
}
