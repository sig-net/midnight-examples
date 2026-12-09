import { addAllowedTokensToVault } from "../src/add-allowed-tokens.ts";
import { buildEntrypointEnv } from "../src/entrypoint-env.ts";

await addAllowedTokensToVault(buildEntrypointEnv());
