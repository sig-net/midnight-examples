// The funder's errors against a stubbed `fetch` standing in for a keyed remote Tron node.

import { afterEach, describe, expect, it, vi } from "vitest";

import { resolveTronFunder } from "../src/tron-context.ts";

const KEYED_URLS = [
  { name: "in the path", url: "https://tron.example:8443/v1/PLANTED-KEY" },
  { name: "in the query", url: "https://tron.example:8443/?apikey=PLANTED-KEY" },
  { name: "as userinfo", url: "https://user:PLANTED-KEY@tron.example:8443" },
];

describe("resolveTronFunder names only the origin of TRON_RPC_URL", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each(KEYED_URLS)("when a node with a key $name answers HTTP 404", async ({ url }) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(new Response("", { status: 404 }))),
    );
    const error = await resolveTronFunder({ TRON_RPC_URL: url }).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(
      "https://tron.example:8443 answered HTTP 404 on /admin/accounts-json",
    );
    expect((error as Error).message).not.toContain("PLANTED-KEY");
  });

  it.each(KEYED_URLS)("when a node with a key $name lists no key", async ({ url }) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(Response.json({ privateKeys: [] }))),
    );
    const error = await resolveTronFunder({ TRON_RPC_URL: url }).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("https://tron.example:8443 lists no prefunded key");
    expect((error as Error).message).not.toContain("PLANTED-KEY");
  });

  it("refuses a value that is not a URL without echoing it", async () => {
    vi.stubGlobal("fetch", vi.fn());
    const error = await resolveTronFunder({ TRON_RPC_URL: "PLANTED-KEY" }).catch(
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/^TRON_RPC_URL is not a URL/);
    expect((error as Error).message).not.toContain("PLANTED-KEY");
    expect(fetch).not.toHaveBeenCalled();
  });
});
