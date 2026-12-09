import { buildEntrypointEnv } from "../src/entrypoint-env.ts";
import { setFeeRecipientOnVault } from "../src/set-fee-recipient.ts";

await setFeeRecipientOnVault(buildEntrypointEnv());
