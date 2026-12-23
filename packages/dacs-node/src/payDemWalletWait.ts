import type { WalletSpendAuthorityV1 } from "@kynesyslabs/dacs";

import { DacsLiveEffectInputControlError } from "./liveEffects.js";

/**
 * Makes a purchase on a host's own rail wait while the wallet authority would refuse a DEM hold for a reason
 * that can pass by itself: the balance cannot be read, or other purchases hold the wallet. It runs before
 * anything is claimed or signed. What the spending limits allow is decided by the reservation, not here.
 */
export async function requireFreeDemWallet(
  authority: Readonly<Pick<WalletSpendAuthorityV1, "inspect">>,
): Promise<void> {
  let status: Awaited<ReturnType<WalletSpendAuthorityV1["inspect"]>>;
  try {
    status = await authority.inspect();
  } catch {
    throw new DacsLiveEffectInputControlError("pending-retry", "wallet-spend-authority-unavailable");
  }
  if (status.assets.some(({ asset, balance }) => asset === "DEM" && balance === null)) {
    throw new DacsLiveEffectInputControlError("pending-retry", "wallet-spend-balance-unavailable");
  }
  if (status.activeEffects >= status.maximumConcurrentEffects) {
    throw new DacsLiveEffectInputControlError("pending-retry", "wallet-spend-concurrency-limit");
  }
}
