// globalSetup runs the compile/deploy/derive pipeline ONCE in the main process before any test
// file (also when one file is selected), and hands the env accumulator to the workers via
// provide/inject. Spec files share chain state and one MPC responder, so they never run in
// parallel, and the sequencer pins their order: vitest's default orders by its results cache.
// --bail and --disable-console-intercept stay on the test:e2e script.
import { basename } from "node:path";

import { defineConfig } from "vitest/config";
import { BaseSequencer, type TestSpecification } from "vitest/node";

// Unknown files run last, name-ordered. happy-day runs first: it initialises the vault, lists the
// tokens and sets the lend pair, the router and the vault's approvals every later spec relies on.
// The arrange specs do only that, for a CI shard without happy-day, and pass through a vault
// happy-day already configured.
const FILE_ORDER = [
  "happy-day-e2e.test.ts",
  "arrange-initialise-e2e.test.ts",
  "arrange-share-approval-e2e.test.ts",
  "arrange-router-approval-e2e.test.ts",
  "refund-e2e.test.ts",
  "deposit-refund-e2e.test.ts",
  "authorisation-e2e.test.ts",
  "plain-token-e2e.test.ts",
  "share-coin-e2e.test.ts",
  "in-flight-e2e.test.ts",
];

const rank = (moduleId: string): number => {
  const index = FILE_ORDER.indexOf(basename(moduleId));
  return index === -1 ? FILE_ORDER.length : index;
};

// A copy of erc20-vault's sequencer: delete it when the sequencer is hoisted to
// packages/test-harness.
class PipelineSequencer extends BaseSequencer {
  override sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    return Promise.resolve(
      [...files].sort(
        (a, b) => rank(a.moduleId) - rank(b.moduleId) || a.moduleId.localeCompare(b.moduleId),
      ),
    );
  }
}

export default defineConfig({
  test: {
    globalSetup: "./src/setup.ts",
    fileParallelism: false,
    sequence: { sequencer: PipelineSequencer },
  },
});
