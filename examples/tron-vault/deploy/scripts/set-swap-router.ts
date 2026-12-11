import { buildEntrypointEnv } from "../src/entrypoint-env.ts";
import { setSwapRouterOnVault } from "../src/set-swap-router.ts";

await setSwapRouterOnVault(buildEntrypointEnv());
