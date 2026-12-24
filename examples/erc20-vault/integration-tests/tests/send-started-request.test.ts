// Offline unit tests of the shared send flow: the vault's ledger reads are stubbed, and the
// action's send circuit is a mock whose calls the tests count.

import {
  type AnySignBidirectionalEvent,
  calculateRequestId,
  hexToBytes,
  type RequestId,
  requestIdBytes,
  requestIdHex,
  type SignBidirectionalEvent,
  SIGNET_DEFAULT_KEY_VERSION,
  TxParamType,
} from "@sig-net/midnight";
import type { VaultLedgerState } from "@sig-net/midnight-examples-erc20-vault-contract";
import * as vaultContract from "@sig-net/midnight-examples-erc20-vault-contract";
import { VAULT_PATH_BYTES } from "@sig-net/midnight-examples-erc20-vault-contract";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";

import { sendStartedRequest, type StartedRequestSend } from "../src/flows/send-started-request.ts";
import { TRANSFER_RESULT_MPC_ROUTING } from "../src/mpc-routing.ts";
import { INDEXER_LAG_MS } from "../src/read-within-indexer-lag.ts";
import type { VaultContext } from "../src/vault-context.ts";

const VAULT_ADDRESS = "ef".repeat(32);
const CONTEXT = {
  vaultContractAddress: VAULT_ADDRESS,
  evmVaultAddress: "0x" + "11".repeat(20),
  providers: { publicDataProvider: {} },
} as VaultContext;

const IN_INDEX = 42n;
const EVM_NONCE = 7n;
const EVM_CHAIN_ID = 11_155_111n;
const TO = new Uint8Array(20).fill(0x22);
const GAS = { gasLimit: 100_000n, maxFeePerGas: 30n, maxPriorityFeePerGas: 2n };
const CALLDATA = {
  selector: Uint8Array.of(0xa9, 0x05, 0x9c, 0xbb),
  noWords: 0n,
  words: [],
};

// The event the send circuit records for the request under IN_INDEX.
const SENT_EVENT: SignBidirectionalEvent = {
  sender: { bytes: hexToBytes(VAULT_ADDRESS) },
  keyVersion: SIGNET_DEFAULT_KEY_VERSION,
  path: VAULT_PATH_BYTES,
  ...TRANSFER_RESULT_MPC_ROUTING,
  txParamType: TxParamType.evmType2,
  txParams: {
    to: TO,
    chainId: EVM_CHAIN_ID,
    nonce: EVM_NONCE,
    ...GAS,
    value: 0n,
    accessListEntryCount: 0n,
    accessList: [],
    calldata: { is_some: true, value: CALLDATA },
  },
};
const SENT_ID_HEX = requestIdHex(calculateRequestId(SENT_EVENT));
const SENT_EVENT_MAP: [RequestId, AnySignBidirectionalEvent][] = [
  [requestIdBytes(SENT_ID_HEX), SENT_EVENT],
];

/** A vault ledger holding the index's nonce when `held`, its start when `started`, and `events`. */
interface LedgerShape {
  readonly held: boolean;
  readonly started: boolean;
  readonly events: Iterable<[RequestId, AnySignBidirectionalEvent]>;
}

/** The ledger fields the send flow reads, everything else left out. */
function ledgerOf({ held, started, events }: LedgerShape): VaultLedgerState {
  return {
    evmChainId: EVM_CHAIN_ID,
    vaultNonces: {
      member: (index: bigint) => held && index === IN_INDEX,
      lookup: (index: bigint) => (index === IN_INDEX ? EVM_NONCE : -1n),
    },
    startedRequests: { member: (index: bigint) => started && index === IN_INDEX },
    bidirectionalWithdrawMap: events,
  } as VaultLedgerState;
}

/** The action's side of the send, with the send circuit a mock. */
function withdrawSend(): StartedRequestSend & { call: Mock<StartedRequestSend["call"]> } {
  return {
    action: "withdraw",
    routing: TRANSFER_RESULT_MPC_ROUTING,
    transaction: () => ({ to: TO, gas: GAS, calldata: CALLDATA }),
    call: vi.fn<StartedRequestSend["call"]>().mockResolvedValue({ public: { txId: "tx" } }),
    eventMap: (state) => state.bidirectionalWithdrawMap,
  };
}

describe("sendStartedRequest", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("sends a started request and returns its id from the event map", async () => {
    vi.spyOn(vaultContract, "readVaultLedger")
      .mockResolvedValueOnce(ledgerOf({ held: true, started: true, events: [] }))
      .mockResolvedValueOnce(ledgerOf({ held: true, started: false, events: SENT_EVENT_MAP }));
    const send = withdrawSend();

    await expect(sendStartedRequest(CONTEXT, IN_INDEX, send)).resolves.toBe(SENT_ID_HEX);
    expect(send.call).toHaveBeenCalledExactlyOnceWith(IN_INDEX);
  });

  it("returns the id of a request another wallet sent, without a call", async () => {
    vi.spyOn(vaultContract, "readVaultLedger").mockResolvedValueOnce(
      ledgerOf({ held: true, started: false, events: SENT_EVENT_MAP }),
    );
    const send = withdrawSend();

    await expect(sendStartedRequest(CONTEXT, IN_INDEX, send)).resolves.toBe(SENT_ID_HEX);
    expect(send.call).not.toHaveBeenCalled();
  });

  it("returns the id of a send that lands between the read and the call", async () => {
    vi.spyOn(vaultContract, "readVaultLedger")
      .mockResolvedValueOnce(ledgerOf({ held: true, started: true, events: [] }))
      .mockResolvedValueOnce(ledgerOf({ held: true, started: false, events: SENT_EVENT_MAP }));
    const send = withdrawSend();
    send.call.mockRejectedValueOnce(new Error("Request not started"));

    await expect(sendStartedRequest(CONTEXT, IN_INDEX, send)).resolves.toBe(SENT_ID_HEX);
    expect(send.call).toHaveBeenCalledExactlyOnceWith(IN_INDEX);
  });

  it("returns the id of a send by another wallet that is seen late by the indexer", async () => {
    vi.useFakeTimers();
    vi.spyOn(vaultContract, "readVaultLedger")
      .mockResolvedValueOnce(ledgerOf({ held: true, started: true, events: [] }))
      .mockResolvedValueOnce(ledgerOf({ held: true, started: true, events: [] }))
      .mockResolvedValueOnce(ledgerOf({ held: true, started: true, events: [] }))
      .mockResolvedValueOnce(ledgerOf({ held: true, started: false, events: SENT_EVENT_MAP }));
    const send = withdrawSend();
    send.call.mockRejectedValueOnce(new Error("Request not started"));

    const sent = sendStartedRequest(CONTEXT, IN_INDEX, send);
    await vi.runAllTimersAsync();

    await expect(sent).resolves.toBe(SENT_ID_HEX);
    expect(vaultContract.readVaultLedger).toHaveBeenCalledTimes(4);
  });

  it("throws the rejection once the indexer's lag passes with the request still started", async () => {
    vi.useFakeTimers();
    const startedAt = Date.now();
    vi.spyOn(vaultContract, "readVaultLedger").mockResolvedValue(
      ledgerOf({ held: true, started: true, events: [] }),
    );
    const send = withdrawSend();
    send.call.mockRejectedValueOnce(new Error("transaction refused for its declared gas"));

    const sent = sendStartedRequest(CONTEXT, IN_INDEX, send);
    const settled = Promise.allSettled([sent]);
    await vi.runAllTimersAsync();
    await settled;

    await expect(sent).rejects.toThrow("transaction refused for its declared gas");
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(INDEXER_LAG_MS);
  });

  it("throws when the vault holds no request under the index", async () => {
    vi.spyOn(vaultContract, "readVaultLedger").mockResolvedValueOnce(
      ledgerOf({ held: false, started: false, events: [] }),
    );
    const send = withdrawSend();

    await expect(sendStartedRequest(CONTEXT, IN_INDEX, send)).rejects.toThrow(
      /the vault holds no request under input index 42/,
    );
    expect(send.call).not.toHaveBeenCalled();
  });
});
