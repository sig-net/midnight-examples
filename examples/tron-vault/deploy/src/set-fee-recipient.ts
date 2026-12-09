// `setFeeRecipient`: the deployer points the vault's fee coins at another wallet. A vault already
// minting to that wallet is left alone, so a rerun submits nothing.

import type { PublicDataProvider } from "@midnight-ntwrk/midnight-js/types";
import { bytesToHex, hexToBytes } from "@sig-net/midnight";
import type { WalletRegistry } from "@sig-net/midnight-contract-deploy";
import {
  type DeployedVaultContract,
  readVaultLedger,
} from "@sig-net/midnight-examples-tron-vault-contract";

import { resolveVaultContractAddress, withDeployerVault } from "./deployer-vault.ts";
import { type FeeRecipientKeys, resolveFeeRecipient } from "./fee-config.ts";

/** What a {@link setFeeRecipientOnVaultContract} call did. */
export enum SetFeeRecipientOutcome {
  /** The circuit ran and recorded the recipient in this call. */
  Set = "set",
  /** The ledger already held the recipient, so nothing was submitted. */
  AlreadySet = "already-set",
}

/**
 * Join a deployed vault as the deployer and mint its fee coins to the wallet
 * {@link resolveFeeRecipient} resolves: the standalone counterpart of
 * {@link setFeeRecipientOnVaultContract} for entrypoints that hold no session.
 *
 * @param env - The environment: the variables {@link resolveFeeRecipient} reads and everything
 *   {@link withDeployerVault} reads. Defaults to `process.env`.
 * @param contractAddress - The vault to configure. Defaults to `MIDNIGHT_VAULT_CONTRACT_ADDRESS`.
 * @param wallets - A registry to take the deployer wallet from, when the caller keeps wallets
 *   open across steps. Without one the wallet is opened for this call and closed after it.
 * @returns What the call did.
 * @throws {WalletUnfundedError} If the deployer wallet holds neither NIGHT nor DUST.
 * @throws {Error} If no contract address is available, the recipient does not resolve, or the
 *   call fails as {@link setFeeRecipientOnVaultContract} does.
 */
export async function setFeeRecipientOnVault(
  env: Record<string, string | undefined> = process.env,
  contractAddress?: string,
  wallets?: WalletRegistry,
): Promise<SetFeeRecipientOutcome> {
  const vaultContractAddress = resolveVaultContractAddress(
    env,
    contractAddress,
    "set the fee recipient of",
  );
  const recipient = resolveFeeRecipient(env);
  return withDeployerVault(
    env,
    vaultContractAddress,
    "setting the fee recipient of",
    {
      VAULT_FEE_RECIPIENT_COIN_PUBLIC_KEY: recipient.coinPublicKey,
      VAULT_FEE_RECIPIENT_ENCRYPTION_PUBLIC_KEY: recipient.encryptionPublicKey,
    },
    (vault, publicDataProvider) =>
      setFeeRecipientOnVaultContract(vault, publicDataProvider, vaultContractAddress, recipient),
    wallets,
  );
}

/**
 * Call the vault's `setFeeRecipient` circuit with `recipient`, unless the ledger already holds
 * it. The caller must hold the DEPLOYER identity.
 *
 * @param vault - The joined vault contract handle.
 * @param publicDataProvider - The provider to read the vault's current ledger state through.
 * @param vaultContractAddress - The vault contract's address.
 * @param recipient - The wallet to mint fee coins to, from {@link resolveFeeRecipient}.
 * @returns Whether this call recorded the recipient or found it already recorded.
 * @throws {Error} If the vault is not initialised or the circuit rejects the caller.
 */
export async function setFeeRecipientOnVaultContract(
  vault: DeployedVaultContract,
  publicDataProvider: PublicDataProvider,
  vaultContractAddress: string,
  recipient: FeeRecipientKeys,
): Promise<SetFeeRecipientOutcome> {
  const state = await readVaultLedger(publicDataProvider, vaultContractAddress);
  if (!state.initialised) {
    throw new Error("the vault is not initialised: run `yarn initialise:tron-vault` first");
  }
  const held: FeeRecipientKeys = {
    coinPublicKey: bytesToHex(state.feeRecipientCoinPublicKey.bytes),
    encryptionPublicKey: bytesToHex(state.feeRecipientEncryptionPublicKey),
  };
  if (
    held.coinPublicKey === recipient.coinPublicKey &&
    held.encryptionPublicKey === recipient.encryptionPublicKey
  ) {
    console.log(`fee recipient already coin ${held.coinPublicKey}, skipping`);
    return SetFeeRecipientOutcome.AlreadySet;
  }
  const result = await vault.callTx.setFeeRecipient(
    { bytes: hexToBytes(recipient.coinPublicKey) },
    hexToBytes(recipient.encryptionPublicKey),
  );
  console.log(
    `fee recipient was coin ${held.coinPublicKey}, enc ${held.encryptionPublicKey}\n` +
      `fee recipient set to coin ${recipient.coinPublicKey}, enc ` +
      `${recipient.encryptionPublicKey} in tx ${result.public.txId}`,
  );
  return SetFeeRecipientOutcome.Set;
}
