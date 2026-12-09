import { buildEntrypointEnv } from "../src/entrypoint-env.ts";
import { setTokenFeesOnVault } from "../src/set-token-fees.ts";

await setTokenFeesOnVault(buildEntrypointEnv());
