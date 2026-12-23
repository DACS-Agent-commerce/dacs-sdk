// The write that holds the seller's wallet, for `dacs-seller status`: read from the transport and artifact journals, which it never
// writes to.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { SELLER_ISSUANCE_JOURNALS } from '../devnet-demo/operator-approval.mjs';
import { recoveryKeyOf } from '../devnet-demo/retained-create-recovery.mjs';

const [TRANSPORT_JOURNAL, ARTIFACT_JOURNAL] = SELLER_ISSUANCE_JOURNALS;
const SIDE_FILES = ['', '-wal', '-shm'];
// The stages of the wallet's lane row after which the next write may go out.
const FREE_STAGES = new Set(['observed', 'failed']);

// Why the bytes of the lane row are still pending. A write without an artifact binding, such as payment evidence, has its own rule.
function reasonOf({ signedTransaction, storageWriteTries }, recovery) {
  if (signedTransaction?.content?.data?.[1]?.metadata?.artifactBinding === undefined) return 'not_sent_again';
  return storageWriteTries === undefined ? 'saved_before_resend_rule' : recovery?.reason ?? 'none';
}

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
  const find = (path, wanted) => readDurableWalletJournalUsage({ path, describe: (key, value) => (wanted(key, value) ? value : undefined) })
    .rows.find(({ facts }) => facts !== undefined)?.facts;
  const lane = find(transport, (key, value) => isNativeWalletLaneKey(key) && !FREE_STAGES.has(value?.stage));
  if (lane === undefined) return { state: 'free' };
  const recovery = find(artifacts, (key) => key === recoveryKeyOf(lane.hash));
  return { state: 'held', write: { hash: lane.hash, kind: lane.signedTransaction?.content?.data?.[1]?.metadata?.artifactKind, nonce: lane.nonce,
    tries: lane.storageWriteTries?.count, lastTryAt: lane.storageWriteTries?.lastAt, reason: reasonOf(lane, recovery) } };
}
