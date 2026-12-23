// The guard that keeps ResumeVariable whole: the setup leaves the signet event scans unbounded
// only for a declared variable, so a spec that resumes from an undeclared one polls past its
// request's events.
import { join } from "node:path";

import { scanResumeVariables } from "@sig-net/midnight-examples-test-harness";
import { describe, expect, it } from "vitest";

import { ResumeVariable } from "../src/resume-variable.ts";

const SCAN = scanResumeVariables(join(import.meta.dirname, ".."), [
  "src/resume-variable.ts",
  "tests/resume-variable.test.ts",
]);

const DECLARED: readonly string[] = Object.values(ResumeVariable);

describe("ResumeVariable", () => {
  it("scans the specs, which name and read resume variables", () => {
    expect(SCAN.files).toContain("tests/happy-day-e2e.test.ts");
    expect(SCAN.named.size).toBeGreaterThan(0);
    expect(SCAN.referencedMembers.size).toBeGreaterThan(0);
  });

  it.each([...SCAN.named])("declares %s, which the sources name", (name, files) => {
    expect(DECLARED, `named in ${files.join(", ")}`).toContain(name);
  });

  it.each(Object.keys(ResumeVariable))("has its member %s read by a source", (member) => {
    expect([...SCAN.referencedMembers]).toContain(member);
  });
});
