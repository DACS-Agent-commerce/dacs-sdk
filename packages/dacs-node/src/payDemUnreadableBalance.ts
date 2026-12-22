import type { WalletSpendAuthorityV1 } from "@kynesyslabs/dacs";

import { DacsLiveEffectInputControlError } from "./liveEffects.js";

/** Why a purchase waits when the wallet's balance could not be read. */
const WALLET_BALANCE_UNAVAILABLE = "wallet-spend-balance-unavailable";

/**
 * Makes the purchase wait while the wallet authority cannot read the DEM balance.
 * It runs before anything is claimed or signed. How much a balance allows is
 * decided by the reservation, not here.
 */
export async function requireReadableDemBalance(
  authority: Readonly<Pick<WalletSpendAuthorityV1, "inspect">>,
): Promise<void> {
  let status: Awaited<ReturnType<WalletSpendAuthorityV1["inspect"]>>;
  try {
    status = await authority.inspect();
  } catch {
    throw new DacsLiveEffectInputControlError("pending-retry", "wallet-spend-authority-unavailable");
  }
  if (status.assets.some(({ asset, balance }) => asset === "DEM" && balance === null)) {
    throw new DacsLiveEffectInputControlError("pending-retry", WALLET_BALANCE_UNAVAILABLE);
  }
}
