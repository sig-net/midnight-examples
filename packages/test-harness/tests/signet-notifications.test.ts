import type { RequestIdHex } from "@sig-net/midnight";
import { afterEach, describe, expect, it, vi } from "vitest";

import { pollSignetNotification } from "../src/signet-notifications.ts";

describe("pollSignetNotification", () => {
  const BASE_ENV: NodeJS.ProcessEnv = {
    NETWORK_ID: "undeployed",
    MIDNIGHT_NODE_INDEXER_URL: "http://indexer.example/api/v4/graphql",
    MIDNIGHT_SIGNER_CONTRACT_ADDRESS: "ab".repeat(32),
  };

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    {
      name: "from the block MIDNIGHT_SIGNET_EVENTS_FROM_BLOCK names",
      env: { ...BASE_ENV, MIDNIGHT_SIGNET_EVENTS_FROM_BLOCK: "4000" },
      fromBlock: 4000,
    },
    { name: "from the first event when it is unset", env: BASE_ENV, fromBlock: undefined },
    {
      name: "from the first event when it is blank",
      env: { ...BASE_ENV, MIDNIGHT_SIGNET_EVENTS_FROM_BLOCK: "" },
      fromBlock: undefined,
    },
  ])("reads the signer's events $name", async ({ env, fromBlock }) => {
    const fetchStub = vi.fn<typeof fetch>(() =>
      Promise.resolve(new Response(JSON.stringify({ data: { contractEvents: [] } }))),
    );
    vi.stubGlobal("fetch", fetchStub);

    await expect(
      pollSignetNotification({
        env,
        callerAddress: "cd".repeat(32),
        requestsPath: [2, 5],
        requestId: `0x${"00".repeat(32)}` as RequestIdHex,
        description: "for the test request",
        timeoutMs: 50,
      }),
    ).rejects.toThrow("no notification event for the test request");

    const bodies = fetchStub.mock.calls
      .map(([, init]) => init?.body)
      .filter((body) => typeof body === "string");
    expect(bodies.length).toBeGreaterThan(0);
    for (const body of bodies) {
      const { variables } = JSON.parse(body) as { variables: { filter: { fromBlock?: number } } };
      expect(variables.filter.fromBlock).toBe(fromBlock);
    }
  });
});
