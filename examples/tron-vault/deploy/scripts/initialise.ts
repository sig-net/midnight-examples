import { buildEntrypointEnv } from "../src/entrypoint-env.ts";
import { initialiseVault } from "../src/initialise-vault.ts";

await initialiseVault(buildEntrypointEnv());
