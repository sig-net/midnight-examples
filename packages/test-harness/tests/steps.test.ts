// The setup steps testable without a stack: which MPC a run faces (fakenet
// root key held, or a real MPC named by its public key), what an unanswering
// EVM RPC's error shows of its URL, and the one node rejection the steps
// translate (which errors get the stack-reset hint, and that every other
// error passes through untouched).

import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type * as ExamplesLib from "@sig-net/midnight-examples-lib";
import { describe, expect, it, vi } from "vitest";

import {
  ensureMpcRootKey,
  ensureMpcSecp256k1Pubkey,
  explainDustSpendRejection,
  resolveEvmChain,
} from "../src/steps.ts";

vi.mock("@sig-net/midnight-examples-lib", async (importOriginal) => ({
  ...(await importOriginal<typeof ExamplesLib>()),
  getEvmChainId: () => Promise.reject(new Error("connect ECONNREFUSED")),
}));

// The secp256k1 generator point: the public key of root key 1, in the
// canonical spelling the steps write.
const GENERATOR_UNCOMPRESSED =
  "0x0479be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8";
const GENERATOR_COMPRESSED = "0x0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
const ROOT_KEY_ONE = `0x${"00".repeat(31)}01`;
// The Preview MPC root public key as the MPC team hands it out (NEAR form)
// and its canonical spelling.
const PREVIEW_NEAR_FORM =
  "secp256k1:54hU5wcCmVUPFWLDALXMh1fFToZsVXrx9BbTbHzSfQq1Kd1rJZi52iPa4QQxo6s5TgjWqgpY8HamYuUDzG6fAaUq";
const PREVIEW_CANONICAL =
  "0x04cb41bab8bc97121f4902514ca57a284f167b9239ecb8176831d1ef0fede87c61ca3e59da1c194aa90108098a9e5cdc55d3b3297cdefbc085ffafd0f2c34ae61a";

describe("ensureMpcRootKey", () => {
  it("keeps a held root key", () => {
    const env: NodeJS.ProcessEnv = { NETWORK_ID: "undeployed", MPC_ROOT_KEY: ROOT_KEY_ONE };
    ensureMpcRootKey(env);
    expect(env.MPC_ROOT_KEY).toBe(ROOT_KEY_ONE);
  });

  it("generates a root key when nothing names an MPC", () => {
    const env: NodeJS.ProcessEnv = { NETWORK_ID: "undeployed" };
    ensureMpcRootKey(env);
    expect(env.MPC_ROOT_KEY).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it("generates no root key beside a preset public key on a deployed network (a real MPC)", () => {
    const env: NodeJS.ProcessEnv = {
      NETWORK_ID: "preview",
      MPC_SECP256K1_PUBKEY: PREVIEW_NEAR_FORM,
    };
    ensureMpcRootKey(env);
    expect(env.MPC_ROOT_KEY).toBeUndefined();
  });

  it("refuses a preset public key without a root key on the local stack (no real MPC there)", () => {
    const env: NodeJS.ProcessEnv = {
      NETWORK_ID: "undeployed",
      MPC_SECP256K1_PUBKEY: PREVIEW_NEAR_FORM,
    };
    expect(() => {
      ensureMpcRootKey(env);
    }).toThrow(/without MPC_ROOT_KEY on the local/);
  });
});

const scratchEnvFile = (): string => join(mkdtempSync(join(tmpdir(), "steps-test-")), ".env");

describe("ensureMpcSecp256k1Pubkey", () => {
  interface Case {
    readonly name: string;
    readonly env: NodeJS.ProcessEnv;
    readonly expected: string;
  }

  const CANONICALISED: readonly Case[] = [
    {
      name: "derives the key from a held root key",
      env: { NETWORK_ID: "undeployed", MPC_ROOT_KEY: ROOT_KEY_ONE },
      expected: GENERATOR_UNCOMPRESSED,
    },
    {
      name: "accepts a compressed preset agreeing with the root key, canonicalised",
      env: {
        NETWORK_ID: "undeployed",
        MPC_ROOT_KEY: ROOT_KEY_ONE,
        MPC_SECP256K1_PUBKEY: GENERATOR_COMPRESSED,
      },
      expected: GENERATOR_UNCOMPRESSED,
    },
    {
      name: "canonicalises a NEAR-form preset without a root key (a real MPC)",
      env: { NETWORK_ID: "preview", MPC_SECP256K1_PUBKEY: PREVIEW_NEAR_FORM },
      expected: PREVIEW_CANONICAL,
    },
    {
      name: "keeps a canonical preset without a root key",
      env: { NETWORK_ID: "preview", MPC_SECP256K1_PUBKEY: PREVIEW_CANONICAL },
      expected: PREVIEW_CANONICAL,
    },
    {
      name: "takes the SDK's published key for a deployed network when nothing is preset",
      env: { NETWORK_ID: "preview" },
      expected: PREVIEW_CANONICAL,
    },
  ];

  it.each(CANONICALISED)("$name", ({ env, expected }) => {
    const accumulator = { ...env };
    ensureMpcSecp256k1Pubkey(accumulator, scratchEnvFile());
    expect(accumulator.MPC_SECP256K1_PUBKEY).toBe(expected);
  });

  it("appends a freshly derived key to .env under a provenance comment", () => {
    const file = scratchEnvFile();
    const existing = `MPC_ROOT_KEY=${ROOT_KEY_ONE}\n`;
    writeFileSync(file, existing, "utf8");

    ensureMpcSecp256k1Pubkey({ NETWORK_ID: "undeployed", MPC_ROOT_KEY: ROOT_KEY_ONE }, file);

    const written = readFileSync(file, "utf8");
    expect(written.startsWith(existing)).toBe(true);
    expect(written.slice(existing.length)).toMatch(
      new RegExp(
        "^\\n# appended by the test-harness setup \\(.*\\): MPC_SECP256K1_PUBKEY derived from MPC_ROOT_KEY\\n" +
          `MPC_SECP256K1_PUBKEY=${GENERATOR_UNCOMPRESSED}\\n$`,
      ),
    );
  });

  it.each([
    {
      name: "the key was preset",
      env: {
        NETWORK_ID: "undeployed",
        MPC_ROOT_KEY: ROOT_KEY_ONE,
        MPC_SECP256K1_PUBKEY: GENERATOR_COMPRESSED,
      },
      fileContent: "",
    },
    {
      name: "the shell blanks a key .env already holds",
      env: { NETWORK_ID: "undeployed", MPC_ROOT_KEY: ROOT_KEY_ONE, MPC_SECP256K1_PUBKEY: "" },
      fileContent: `MPC_SECP256K1_PUBKEY=${GENERATOR_COMPRESSED}\n`,
    },
    {
      name: "a real MPC's published key is taken",
      env: { NETWORK_ID: "preview" },
      fileContent: "",
    },
  ])("leaves .env untouched when $name", ({ env, fileContent }) => {
    const file = scratchEnvFile();
    writeFileSync(file, fileContent, "utf8");

    ensureMpcSecp256k1Pubkey({ ...env }, file);

    expect(readFileSync(file, "utf8")).toBe(fileContent);
  });

  interface RefusedCase {
    readonly name: string;
    readonly env: NodeJS.ProcessEnv;
    readonly error: RegExp;
  }

  const REFUSED: readonly RefusedCase[] = [
    {
      name: "a preset disagreeing with the held root key",
      env: {
        NETWORK_ID: "undeployed",
        MPC_ROOT_KEY: ROOT_KEY_ONE,
        MPC_SECP256K1_PUBKEY: PREVIEW_CANONICAL,
      },
      error: /should be derived from MPC_ROOT_KEY/,
    },
    {
      name: "a malformed preset",
      env: { NETWORK_ID: "preview", MPC_SECP256K1_PUBKEY: "0x04abcd" },
      error: /not a secp256k1 public key/,
    },
    {
      name: "no root key, no preset and nothing published for the network",
      env: { NETWORK_ID: "undeployed" },
      error: /no MPC to face/,
    },
    {
      name: "a preset disagreeing with the SDK's published key for the network",
      env: { NETWORK_ID: "preview", MPC_SECP256K1_PUBKEY: GENERATOR_UNCOMPRESSED },
      error: /disagrees with the MPC root public key the SDK publishes/,
    },
  ];

  it.each(REFUSED)("refuses $name", ({ env, error }) => {
    expect(() => {
      ensureMpcSecp256k1Pubkey({ ...env }, scratchEnvFile());
    }).toThrow(error);
  });
});

describe("explainDustSpendRejection", () => {
  it("returns what the action resolves to", async () => {
    await expect(explainDustSpendRejection("step", () => Promise.resolve(42))).resolves.toBe(42);
  });

  const EXPLAINED: readonly string[] = [
    "1010: Invalid Transaction: Custom error: 170",
    "submission failed: Custom error: 170",
    "InvalidDustSpendProof",
  ];

  it.each(EXPLAINED)("wraps %j with the stack-reset hint, keeping the cause", async (text) => {
    const original = new Error(text);
    const wrapped = await explainDustSpendRejection("deploy", () => Promise.reject(original)).catch(
      (error: unknown) => error,
    );
    expect(wrapped).toBeInstanceOf(Error);
    expect(wrapped).not.toBe(original);
    expect((wrapped as Error).message).toContain("deploy: node rejected the dust spend");
    expect((wrapped as Error).message).toContain(text);
    expect((wrapped as Error).cause).toBe(original);
  });

  it("names the commands that reset the stack under its compose profiles", async () => {
    const wrapped = await explainDustSpendRejection("deploy", () =>
      Promise.reject(new Error(EXPLAINED[0])),
    ).catch((error: unknown) => error);
    expect((wrapped as Error).message).toContain("`docker compose down`");
    expect((wrapped as Error).message).toContain("`docker compose --profile <evm|tron> up -d`");
  });

  const PASSED_THROUGH: readonly string[] = [
    "wallet holds 1010 NIGHT",
    "connect ECONNREFUSED 127.0.0.1:1010",
    "timed out waiting for block 1010",
    "Custom error: 171",
    "insufficient funds",
  ];

  it.each(PASSED_THROUGH)("rethrows %j as the same object", async (text) => {
    const original = new Error(text);
    const thrown = await explainDustSpendRejection("deploy", () => Promise.reject(original)).catch(
      (error: unknown) => error,
    );
    expect(thrown).toBe(original);
  });
});

describe("resolveEvmChain", () => {
  it.each([
    { name: "in the path", url: "https://evm.example:8545/v2/PLANTED-KEY" },
    { name: "in the query", url: "https://evm.example:8545/?apikey=PLANTED-KEY" },
  ])(
    "names only the origin of an EVM_RPC_URL that does not answer, with a key $name",
    async ({ url }) => {
      const error = await resolveEvmChain({ EVM_RPC_URL: url }).catch((thrown: unknown) => thrown);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain("https://evm.example:8545");
      expect((error as Error).message).not.toContain("PLANTED-KEY");
    },
  );

  it("refuses a value that is not a URL without echoing it", async () => {
    await expect(resolveEvmChain({ EVM_RPC_URL: "PLANTED-KEY" })).rejects.toThrow(
      /^EVM_RPC_URL is not a URL/,
    );
  });
});
