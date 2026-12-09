import { buildEntrypointEnv } from "../src/entrypoint-env.ts";
import { setLendPairOnVault } from "../src/set-lend-pair.ts";

await setLendPairOnVault(buildEntrypointEnv());
