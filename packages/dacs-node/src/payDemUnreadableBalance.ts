import type { WalletSpendAuthorityV1 } from "@kynesyslabs/dacs";

import { DacsLiveEffectInputControlError, type DacsLiveEffectFenceV1 } from "./liveEffects.js";
import type { DacsNodeSqliteDatabase } from "./sqlite.js";

/** Why a purchase waits when the wallet's balance could not be read. */
export const WALLET_BALANCE_UNAVAILABLE = "wallet-spend-balance-unavailable";
const UNSENT_CHECKPOINT = "pay-dem-unsent-transfer";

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

/** Records that this attempt's signed transfer was refused a hold and never released for broadcast. */
export async function recordUnsentTransfer(
  fence: Readonly<DacsLiveEffectFenceV1>,
  txHash: string,
): Promise<void> {
  await fence.checkpoint(UNSENT_CHECKPOINT, { txHash });
}

/**
 * The proof that the latest prepared transfer was never sent, or undefined. A
 * record left by an earlier attempt says nothing about a later transfer, so both
 * records must come from the same attempt.
 */
export function unsentTransferProof(
  database: Readonly<Pick<DacsNodeSqliteDatabase, "loadEffectCheckpoint">>,
  effectId: string,
  preparedCheckpoint: string,
): string | undefined {
  const prepared = database.loadEffectCheckpoint("payment", effectId, preparedCheckpoint);
  const unsent = database.loadEffectCheckpoint("payment", effectId, UNSENT_CHECKPOINT);
  return unsent !== undefined && unsent.generation === prepared?.generation
    ? unsent.valueHash
    : undefined;
}
