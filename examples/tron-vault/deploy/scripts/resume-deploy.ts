// Installs the circuits a split deploy left missing on the vault named by
// MIDNIGHT_VAULT_CONTRACT_ADDRESS, for a run that died after it printed "deployed tron-vault base at
// <address>": a second deploy would create a second contract.

import { resumeVaultDeploy } from "../src/deploy-vault.ts";
import { buildEntrypointEnv } from "../src/entrypoint-env.ts";

await resumeVaultDeploy(buildEntrypointEnv());
