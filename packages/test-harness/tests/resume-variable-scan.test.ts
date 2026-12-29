import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

import { scanResumeVariables } from "../src/resume-variable-scan.ts";

describe("scanResumeVariables", () => {
  interface Case {
    readonly name: string;
    readonly files: Readonly<Record<string, string>>;
    readonly excluded: readonly string[];
    readonly scanned: readonly string[];
    readonly named: ReadonlyMap<string, readonly string[]>;
    readonly referencedMembers: readonly string[];
  }

  const CASES: readonly Case[] = [
    {
      name: "collects names and members from src, tests and scripts",
      files: {
        "src/flows/start.ts": "const id = env.ERC20_SUPPLY_REQUEST_ID;",
        "tests/a.test.ts":
          'resumedRequestId(env, ResumeVariable.Deposit); log("resume with ERC20_DEPOSIT_REQUEST_ID=")',
        "scripts/read.ts": "// rerun with ERC20_SUPPLY_REQUEST_ID set",
      },
      excluded: [],
      scanned: ["scripts/read.ts", "src/flows/start.ts", "tests/a.test.ts"],
      named: new Map([
        ["ERC20_SUPPLY_REQUEST_ID", ["scripts/read.ts", "src/flows/start.ts"]],
        ["ERC20_DEPOSIT_REQUEST_ID", ["tests/a.test.ts"]],
      ]),
      referencedMembers: ["Deposit"],
    },
    {
      name: "skips excluded files and files that are not TypeScript",
      files: {
        "src/resume-variable.ts": 'Deposit = "ERC20_DEPOSIT_REQUEST_ID", ResumeVariable.Deposit',
        "src/notes.md": "ERC20_WITHDRAW_REQUEST_ID",
        "tests/b.test.ts": "const x = 1;",
      },
      excluded: ["src/resume-variable.ts"],
      scanned: ["tests/b.test.ts"],
      named: new Map(),
      referencedMembers: [],
    },
    {
      name: "ignores a lower-case or unprefixed name",
      files: { "src/a.ts": "deposit_REQUEST_ID _REQUEST_ID UNKNOWN_REQUEST_IDS" },
      excluded: [],
      scanned: ["src/a.ts"],
      named: new Map(),
      referencedMembers: [],
    },
  ];

  it.each(CASES)("$name", ({ files, excluded, scanned, named, referencedMembers }) => {
    const root = mkdtempSync(join(tmpdir(), "resume-scan-"));
    for (const [file, source] of Object.entries(files)) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), source);
    }

    const scan = scanResumeVariables(root, excluded);

    expect(scan.files).toEqual(scanned);
    expect(scan.named).toEqual(named);
    expect([...scan.referencedMembers]).toEqual(referencedMembers);
  });
});
