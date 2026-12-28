// The write that holds the seller's wallet, for `dacs-seller status`: read from the transport and artifact journals, which it never
// writes to. Uses the shared blocking-row rule in wallet-lane-hold.mjs so `held` matches what blocks the next write.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { keptCreates } from '../devnet-demo/artifact-projection-check.mjs';
import { SELLER_ISSUANCE_JOURNALS } from '../devnet-demo/operator-approval.mjs';
import { recoveryKeyOf } from '../devnet-demo/retained-create-recovery.mjs';
import { findHeldWrite } from '../devnet-demo/wallet-lane-hold.mjs';

const [TRANSPORT_JOURNAL, ARTIFACT_JOURNAL] = SELLER_ISSUANCE_JOURNALS;
const SIDE_FILES = ['', '-wal', '-shm'];

/** The passive Listing reader's `keptBy` for the seller in `dataDirectory`: the anchor's own rule over both journals, read only. */
export const keptCreatesIn = (dataDirectory) => keptCreates(async () => {
  const { readDurableWalletJournalUsage } = await import('@kynesyslabs/dacs-client/wallet/durable-journal');
  return [TRANSPORT_JOURNAL, ARTIFACT_JOURNAL].flatMap((name) => readDurableWalletJournalUsage({ path: join(dataDirectory, name), describe: (key, value) => value })
    .rows.map(({ key, facts }) => [key, facts]));
});

/**
 * Reads which write holds the wallet of the seller in `dataDirectory`: `{ state }` `free` or `closed`, or `{ state: 'held', write }`
 * with `write` `{ hash, kind, nonce, tries, lastTryAt, reason }`, a member undefined when its row does not hold it. `closed` means
 * that a journal is missing or lacks a write-ahead file, as after a clean stop: a read of it could create files or miss the newest
 * row. Creates and writes nothing. Rejects with the journal reader's own error for a journal that is not intact.
 */
export async function readHeldWrite(dataDirectory) {
  const [transport, artifacts] = [TRANSPORT_JOURNAL, ARTIFACT_JOURNAL].map((name) => join(dataDirectory, name));
  if (![transport, artifacts].every((path) => SIDE_FILES.every((suffix) => existsSync(path + suffix)))) return { state: 'closed' };
  const [{ readDurableWalletJournalUsage }, { isNativeWalletLaneKey }] = await Promise.all([
    import('@kynesyslabs/dacs-client/wallet/durable-journal'), import('@kynesyslabs/dacs-client/wallet/effect-history')]);
  const entries = (path, wanted) => readDurableWalletJournalUsage({ path, describe: (key, value) => (wanted(key, value) ? value : undefined) })
    .rows.filter(({ facts }) => facts !== undefined).map(({ key, facts }) => [key, facts]);
  const sourceRows = entries(transport, (key, value) => isNativeWalletLaneKey(key)
    || (value !== null && typeof value === 'object' && (value.signedTransaction != null || value.hash != null)));
  const artifactRows = entries(artifacts, (key) => key.startsWith('demo/wallet/') || key.startsWith('demo/artifact/') || key.startsWith('demo/recovery/'));
  return findHeldWrite({ sourceRows, artifactRows, isNativeWalletLaneKey, recoveryKeyOf });
}
