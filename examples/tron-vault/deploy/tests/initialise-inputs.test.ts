// The arguments `initialise` seals, resolved offline: every case pins TRON_START_HEIGHT or
// leaves TRON_RPC_URL unset, so no chain is consulted.

import {
  deriveMidnightResponseKey,
  formatSecp256k1PublicKey,
  SIGNET_DEFAULT_KEY_VERSION,
} from "@sig-net/midnight";
import {
  deriveAccountKeys,
  GENESIS_MINT_WALLET_SEED,
  MidnightNetwork,
} from "@sig-net/midnight-contract-deploy";
import { deriveVaultTronAddress } from "@sig-net/midnight-examples-tron-vault-contract";
import { afterEach, describe, expect, it, vi } from "vitest";

import * as deployerVault from "../src/deployer-vault.ts";
import {
  initialiseVault,
  InitialiseVaultOutcome,
  resolveInitialiseAddressFreeInputs,
  resolveInitialiseConfig,
  type VaultInitialiseConfig,
} from "../src/initialise-vault.ts";

// The Preview MPC root public key as the MPC team hands it out (NEAR form), its canonical SEC1
// spelling, and its compressed twin.
const MPC_KEY_NEAR_FORM =
  "secp256k1:54hU5wcCmVUPFWLDALXMh1fFToZsVXrx9BbTbHzSfQq1Kd1rJZi52iPa4QQxo6s5TgjWqgpY8HamYuUDzG6fAaUq";
const MPC_KEY_CANONICAL =
  "0x04cb41bab8bc97121f4902514ca57a284f167b9239ecb8176831d1ef0fede87c61ca3e59da1c194aa90108098a9e5cdc55d3b3297cdefbc085ffafd0f2c34ae61a";
const MPC_KEY_COMPRESSED = "0x02cb41bab8bc97121f4902514ca57a284f167b9239ecb8176831d1ef0fede87c61";

const VAULT_CONTRACT_ADDRESS = "ab".repeat(32);
const VAULT_TRON_ADDRESS = deriveVaultTronAddress(MPC_KEY_CANONICAL, VAULT_CONTRACT_ADDRESS);
const MPC_RESPONSE_KEY = formatSecp256k1PublicKey(
  deriveMidnightResponseKey(MPC_KEY_CANONICAL, VAULT_CONTRACT_ADDRESS),
);

const USDT_BASE58 = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t";
const USDT_HEX = "0xa614f803b6fd780986a42c78ec9c7f77e6ded13c";
const ZERO_ADDRESS = `0x${"00".repeat(20)}`;

// The deploy SDK's deployer on the local stack when DEPLOYER_SEED is unset.
const LOCAL_DEPLOYER_KEYS = deriveAccountKeys(
  GENESIS_MINT_WALLET_SEED,
  MidnightNetwork.Undeployed,
).shieldedSecretKeys;
const FEE_RECIPIENT_COIN_KEY = "ab".repeat(32);
const FEE_RECIPIENT_ENC_KEY = "cd".repeat(32);

// The smallest environment initialise accepts on the local stack, which publishes no MPC key.
const VALID_INPUTS = {
  MPC_SECP256K1_PUBKEY: MPC_KEY_CANONICAL,
  TRON_START_HEIGHT: "64100",
} as const;

describe("resolveInitialiseConfig", () => {
  it("resolves every argument from the smallest environment", async () => {
    await expect(resolveInitialiseConfig(VALID_INPUTS, VAULT_CONTRACT_ADDRESS)).resolves.toEqual({
      vaultTronAddress: VAULT_TRON_ADDRESS,
      tronStartHeight: 64_100n,
      usdtAddress: ZERO_ADDRESS,
      mpcResponseKey: MPC_RESPONSE_KEY,
      mpcKeyVersion: SIGNET_DEFAULT_KEY_VERSION,
      feeRecipient: {
        coinPublicKey: LOCAL_DEPLOYER_KEYS.coinPublicKey,
        encryptionPublicKey: LOCAL_DEPLOYER_KEYS.encryptionPublicKey,
      },
    });
  });

  /** An environment the resolution accepts, and what it must resolve to. */
  interface AcceptedCase {
    readonly name: string;
    readonly env: Record<string, string | undefined>;
    readonly expected: Partial<VaultInitialiseConfig>;
  }

  const ACCEPTED: readonly AcceptedCase[] = [
    {
      name: "the NEAR form of the MPC key",
      env: { ...VALID_INPUTS, MPC_SECP256K1_PUBKEY: MPC_KEY_NEAR_FORM },
      expected: { vaultTronAddress: VAULT_TRON_ADDRESS, mpcResponseKey: MPC_RESPONSE_KEY },
    },
    {
      name: "the compressed MPC key",
      env: { ...VALID_INPUTS, MPC_SECP256K1_PUBKEY: MPC_KEY_COMPRESSED },
      expected: { vaultTronAddress: VAULT_TRON_ADDRESS, mpcResponseKey: MPC_RESPONSE_KEY },
    },
    {
      name: "start height 0",
      env: { ...VALID_INPUTS, TRON_START_HEIGHT: "0" },
      expected: { tronStartHeight: 0n },
    },
    {
      name: "a USDT in base58",
      env: { ...VALID_INPUTS, TRON_USDT_ADDRESS: USDT_BASE58 },
      expected: { usdtAddress: USDT_HEX },
    },
    {
      name: "a known USDT allowed with that USDT sealed",
      env: { ...VALID_INPUTS, TRON_USDT_ADDRESS: USDT_BASE58, TRON_ALLOWED_TOKENS: USDT_BASE58 },
      expected: { usdtAddress: USDT_HEX },
    },
    {
      name: "pins that match the derivation, the response key in upper case",
      env: {
        ...VALID_INPUTS,
        TRON_VAULT_ADDRESS: VAULT_TRON_ADDRESS.base58,
        MPC_RESPONSE_KEY: MPC_RESPONSE_KEY.toUpperCase(),
      },
      expected: { vaultTronAddress: VAULT_TRON_ADDRESS, mpcResponseKey: MPC_RESPONSE_KEY },
    },
    {
      name: "a fee recipient named by both keys",
      env: {
        ...VALID_INPUTS,
        VAULT_FEE_RECIPIENT_COIN_PUBLIC_KEY: FEE_RECIPIENT_COIN_KEY,
        VAULT_FEE_RECIPIENT_ENCRYPTION_PUBLIC_KEY: FEE_RECIPIENT_ENC_KEY,
      },
      expected: {
        feeRecipient: {
          coinPublicKey: FEE_RECIPIENT_COIN_KEY,
          encryptionPublicKey: FEE_RECIPIENT_ENC_KEY,
        },
      },
    },
    {
      name: "blank pins from an emptied .env",
      env: { ...VALID_INPUTS, TRON_VAULT_ADDRESS: "", MPC_RESPONSE_KEY: " " },
      expected: { mpcResponseKey: MPC_RESPONSE_KEY },
    },
  ];

  it.each(ACCEPTED)("accepts $name", async ({ env, expected }) => {
    await expect(resolveInitialiseConfig(env, VAULT_CONTRACT_ADDRESS)).resolves.toMatchObject(
      expected,
    );
  });

  /** An environment the resolution refuses, and the refusal. */
  interface RefusedCase {
    readonly name: string;
    readonly env: Record<string, string | undefined>;
    readonly error: RegExp;
  }

  const REFUSED: readonly RefusedCase[] = [
    {
      name: "neither a start height nor an RPC to read it from",
      env: { MPC_SECP256K1_PUBKEY: MPC_KEY_CANONICAL },
      error: /TRON_START_HEIGHT or TRON_RPC_URL is required/,
    },
    {
      name: "a malformed start height",
      env: { ...VALID_INPUTS, TRON_START_HEIGHT: "01" },
      error: /TRON_START_HEIGHT must be a non-negative integer/,
    },
    {
      name: "an MPC key that is not a secp256k1 public key",
      env: { ...VALID_INPUTS, MPC_SECP256K1_PUBKEY: "0x04ab" },
      error: /not a secp256k1 public key/,
    },
    {
      name: "no MPC key on the local stack, which publishes none",
      env: { ...VALID_INPUTS, MPC_SECP256K1_PUBKEY: undefined },
      error: /MPC_SECP256K1_PUBKEY is required on "undeployed"/,
    },
    {
      name: "a known USDT allowed with no USDT sealed",
      env: { ...VALID_INPUTS, TRON_ALLOWED_TOKENS: USDT_BASE58 },
      error: /Set TRON_USDT_ADDRESS to that USDT/,
    },
    {
      name: "a Tron vault address pinned for another vault",
      env: { ...VALID_INPUTS, TRON_VAULT_ADDRESS: USDT_BASE58 },
      error: /TRON_VAULT_ADDRESS is set to .*, but the vault contract derives/,
    },
    {
      name: "a response key pinned for another vault",
      env: { ...VALID_INPUTS, MPC_RESPONSE_KEY: `04${"cd".repeat(64)}` },
      error: /MPC_RESPONSE_KEY is set to .*, but the vault contract derives/,
    },
    {
      name: "a fee recipient named by one key alone",
      env: { ...VALID_INPUTS, VAULT_FEE_RECIPIENT_COIN_PUBLIC_KEY: FEE_RECIPIENT_COIN_KEY },
      error: /set both or neither/,
    },
  ];

  it.each(REFUSED)("refuses $name", async ({ env, error }) => {
    await expect(resolveInitialiseConfig(env, VAULT_CONTRACT_ADDRESS)).rejects.toThrow(error);
  });
});

describe("initialiseVault with a preflight", () => {
  afterEach(() => vi.restoreAllMocks());

  // TRON_START_HEIGHT and TRON_RPC_URL are both unset, so only the preflight can supply a height.
  const ENV_WITHOUT_HEIGHT = { MPC_SECP256K1_PUBKEY: MPC_KEY_CANONICAL } as const;

  it("seals the start height the preflight read", async () => {
    const preflight = await resolveInitialiseAddressFreeInputs(VALID_INPUTS);
    const withDeployerVault = vi
      .spyOn(deployerVault, "withDeployerVault")
      .mockResolvedValue(InitialiseVaultOutcome.AlreadyInitialised);
    await expect(
      initialiseVault(ENV_WITHOUT_HEIGHT, VAULT_CONTRACT_ADDRESS, undefined, preflight),
    ).resolves.toBe(InitialiseVaultOutcome.AlreadyInitialised);
    expect(
      withDeployerVault.mock.calls.map(([, , , settings]) => settings.TRON_START_HEIGHT),
    ).toEqual(["64100"]);
  });

  it("refuses the same environment without one", async () => {
    const withDeployerVault = vi.spyOn(deployerVault, "withDeployerVault");
    await expect(initialiseVault(ENV_WITHOUT_HEIGHT, VAULT_CONTRACT_ADDRESS)).rejects.toThrow(
      /TRON_START_HEIGHT or TRON_RPC_URL is required/,
    );
    expect(withDeployerVault).not.toHaveBeenCalled();
  });
});
