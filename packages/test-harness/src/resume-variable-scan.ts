import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** What a package's sources say about its resume variables. */
export interface ResumeVariableScan {
  /** Every scanned file, relative to the package root, sorted. */
  readonly files: readonly string[];
  /** Each upper-case `*_REQUEST_ID` name the sources spell out, with the files that spell it. */
  readonly named: ReadonlyMap<string, readonly string[]>;
  /** Each `ResumeVariable` member the sources reference as `ResumeVariable.<Member>`. */
  readonly referencedMembers: ReadonlySet<string>;
}

const SCANNED_DIRECTORIES = ["src", "tests", "scripts"];

const RESUME_VARIABLE_NAME = /\b[A-Z][A-Z0-9_]*_REQUEST_ID\b/g;

const RESUME_VARIABLE_MEMBER = /\bResumeVariable\.([A-Za-z0-9]+)\b/g;

/**
 * Read a package's TypeScript sources under `src/`, `tests/` and `scripts/` for what they say
 * about its resume variables: every upper-case `*_REQUEST_ID` name they spell out (in an `env`
 * read, a string, a log line or a comment) and every member of its `ResumeVariable` enum they
 * reference.
 *
 * @param packageRoot - The package's directory.
 * @param excluded - Files to skip, relative to `packageRoot`, such as the enum's own file.
 * @returns The scanned files and what they name and reference.
 */
export function scanResumeVariables(
  packageRoot: string,
  excluded: readonly string[],
): ResumeVariableScan {
  const files = SCANNED_DIRECTORIES.filter((directory) => existsSync(join(packageRoot, directory)))
    .flatMap((directory) =>
      readdirSync(join(packageRoot, directory), { recursive: true, encoding: "utf8" }).map((file) =>
        join(directory, file),
      ),
    )
    .filter((file) => file.endsWith(".ts") && !excluded.includes(file))
    .sort();
  const named = new Map<string, string[]>();
  const referencedMembers = new Set<string>();
  for (const file of files) {
    const source = readFileSync(join(packageRoot, file), "utf8");
    for (const [name] of source.matchAll(RESUME_VARIABLE_NAME)) {
      const namers = named.get(name) ?? [];
      if (!namers.includes(file)) namers.push(file);
      named.set(name, namers);
    }
    for (const [, member] of source.matchAll(RESUME_VARIABLE_MEMBER)) {
      if (member !== undefined) referencedMembers.add(member);
    }
  }
  return { files, named, referencedMembers };
}
