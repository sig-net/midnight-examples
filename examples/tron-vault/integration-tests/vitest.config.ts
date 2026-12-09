// globalSetup runs the compile/deploy/derive pipeline ONCE in the main process
// before any test file, and hands the env accumulator to the workers via
// provide/inject. Flow files share chain state and one MPC responder, so they
// never run in parallel. --bail and --disable-console-intercept stay on the
// test:e2e script.
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globalSetup: "./src/setup.ts",
    fileParallelism: false,
  },
});
