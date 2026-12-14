import { buildEntrypointEnv } from "../src/entrypoint-env.ts";
import { setFeeLimitsOnVault } from "../src/set-fee-limits.ts";

await setFeeLimitsOnVault(buildEntrypointEnv());
