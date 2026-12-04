// globalSetup runs the compile/deploy/derive pipeline ONCE in the main process before the
// spec, and hands the env accumulator to the worker via provide/inject. The one spec drives
// a shared chain, one MPC responder and real EVM nonces, so nothing runs in parallel.
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globalSetup: "./src/setup.ts",
    fileParallelism: false,
  },
});
