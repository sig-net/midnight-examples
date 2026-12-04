// EVM value helpers shared by the vault flows.

// EIP-1559 gas parameters for the deposit sweep the MPC signs: the envelope the
// deposit flow chooses at startDeposit, which the caller's derived account pays.
// A Sepolia USDC transfer that creates the recipient's balance slot estimates at
// ~154k gas, and the fee caps are generous.

/** Gas ceiling of an MPC-signed ERC20 transfer. */
export const ERC20_TRANSFER_GAS_LIMIT = 200_000n;

/** Max total fee per gas of an MPC-signed ERC20 transfer, wei (30 gwei). */
export const ERC20_TRANSFER_MAX_FEE_PER_GAS = 30_000_000_000n;

/** Max priority fee per gas of an MPC-signed ERC20 transfer, wei (1 gwei). */
export const ERC20_TRANSFER_MAX_PRIORITY_FEE_PER_GAS = 1_000_000_000n;
