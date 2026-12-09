import { deployVault } from "../src/deploy-vault.ts";
import { buildEntrypointEnv } from "../src/entrypoint-env.ts";

await deployVault(buildEntrypointEnv());
