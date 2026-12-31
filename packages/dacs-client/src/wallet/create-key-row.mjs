import { createHash, randomUUID } from 'node:crypto';
import { canonicalize } from '@kynesyslabs/dacs';
import { OperationError } from '../client-errors.mjs';
import { agreementRequestHash } from '../dacs/demos-sr2-wallet-bridge.mjs';
import { saveEarlierEnds } from './earlier-agreements.mjs';
import { createJournals, registeredJournal } from './journal-identity.mjs';
import { createNonceRefusal, nonceLock, withOpenCreate } from './key-calls.mjs';
import { keyCallLane, walletLane, walletLaneKey } from './wallet-lane.mjs';

// Both wallet views take the request under the wallet lock and replace only that exact row under the number locks.
export function createKeyRows(transport, refuse, canonicalOrNull) {
  const { network: laneNetwork, chainIdentity } = transport.pins;
  const admitted = new Set(); // the request ids of the direct requests that are with the provider
  const rowLane = ({ from, to }) => keyCallLane({ network: laneNetwork, chainIdentity, address: from, nativeAddress: to });
  async function saveRow(store, lane, row) {
    await store.put(lane, row);
    if (canonicalOrNull(await store.get(lane)) !== canonicalize(row)) throw new OperationError('journal_error', 'the key-call row was not retained exactly; nothing was signed');
  }
  async function checkNonce(record, content, ownRow) {
    for (const store of record.journals.stores) {
      const refusal = await createNonceRefusal(store, record.transportStore, transport.pins, content, store === record.rowStore ? ownRow : undefined);
      if (refusal) throw refuse(refusal.code);
    }
  }
  // A new request id gives only its holder the right to record the key call.
  async function takeRow(record, store, { from, to, nonce }, takeRefusal) {
    const row = { stage: 'request-taken', requestHash: agreementRequestHash(record.copy.params[0]), nonce, requestId: randomUUID() };
    // Only the selected journal holds this request. Both histories can hold the number.
    record.rowStore = keyCallLane.store(store, transport.journal);
    record.transportStore = transport.journal ?? record.rowStore;
    record.journals = createJournals(record.rowStore, record.transportStore);
    const take = async () => {
      const lane = rowLane({ from, to }), previous = await store.get(lane);
      // A direct retry replaces only the exact unsigned request. The older holder must still match its own id at saveKeyCall.
      if (previous != null && (!record.direct || typeof previous.requestId !== 'string' || !previous.requestId
        || canonicalOrNull(previous) !== canonicalize({ ...row, requestId: previous.requestId }))) throw refuse('paid_approval_used');
      if (admitted.has(previous?.requestId)) throw refuse('busy');
      await checkNonce(record, { from, to, nonce }, previous);
      if (!previous && store !== record.rowStore) await saveEarlierEnds(record, transport.pins, lane, row, to, saveRow);
      const error = takeRefusal?.();
      if (error) throw error;
      await saveRow(store, lane, row);
    };
    await store.withWalletLock(walletLane({ network: laneNetwork, chainIdentity, address: from }), () =>
      record.journals.stores.length === 1 ? take() : record.journals.withLock(nonceLock(transport.pins, { from, nonce }), take));
    record.row = row;
  }
  // A direct request goes on only while the saved row is its own. The wallet lock orders this check with takeRow: from here on another
  // direct request leaves the row alone until `leave`, and a request that was replaced before stops here.
  async function admit(record, store, { from, to }) {
    admitted.add(record.row.requestId);
    const own = await store.withWalletLock(walletLane({ network: laneNetwork, chainIdentity, address: from }), async () =>
      canonicalOrNull(await store.get(rowLane({ from, to }))) === canonicalize(record.row));
    if (!own) throw refuse('paid_approval_used');
  }
  const leave = record => { admitted.delete(record.row?.requestId); };
  // Closes this request's own row when the key was never called. A durable journal checks the row and both locks in the same
  // transaction. Another journal compares and writes under those locks, through the view that saved the row.
  async function closeUnread(record, view, content) {
    const { rowStore, row } = record, taken = rowLane(content), closed = { stage: 'key-closed', requestHash: row.requestHash };
    const lane = walletLane({ ...transport.pins, address: content.from }), number = nonceLock(transport.pins, content);
    const key = name => view === rowStore ? name : walletLaneKey(name);
    await view.withWalletLock(lane, () => record.journals.withLock(number, async () => {
      if (record.keyCallBegun) return;
      if (registeredJournal(rowStore) && keyCallLane.store(view) === rowStore) await rowStore.compareAndPut(key(taken), row, closed, [key(lane), number]);
      else if (canonicalOrNull(await view.get(taken)) === canonicalize(row)) await saveRow(view, taken, closed);
    }));
  }
  async function saveKeyCall(record, journal, content) {
    if (record.state === 'closed' || record.keyCallBegun) throw refuse('paid_approval_used');
    const lane = rowLane(content), { row } = record;
    // Entry can precede another provider's key call. The direct and scoped wallet locks
    // have different names, so serialize the final check and write across both views.
    const lock = nonceLock(transport.pins, content);
    await record.journals.withLock(lock, async () => {
      if (canonicalOrNull(await journal.get(lane)) !== canonicalOrNull(row)) throw refuse('paid_approval_used');
      await checkNonce(record, content, row);
      const contentJson = JSON.stringify(content);
      const hash = createHash('sha256').update(contentJson).digest('hex');
      const called = { ...row, stage: 'key-called', contentJson, hash, referenceBlock: content.reference_block };
      // Another CREATE can take this number while we wait. Only the attempted
      // key-called save makes the outcome too uncertain for closeUnread.
      if (record.state === 'closed' || record.keyCallBegun) throw refuse('paid_approval_used');
      record.keyCallBegun = true;
      await saveRow(journal, lane, called);
      record.savedCall = called;
    });
  }
  function withKeyCall(record, content, start) {
    if (!record?.savedCall) throw refuse('paid_approval_used');
    return withOpenCreate(record.rowStore, transport.pins, { content, hash: record.savedCall.hash }, start);
  }
  async function abandon(record, journal, content) {
    await record.rowStore.withWalletLock(nonceLock(transport.pins, content), async () => {
      const lane = rowLane(content), saved = await journal.get(lane);
      if (saved && canonicalOrNull(saved) === canonicalOrNull(record.savedCall)) {
        await saveRow(journal, lane, { stage: 'key-closed', requestHash: record.row.requestHash });
      }
    }).catch(() => {});
  }
  return { takeRow, admit, leave, saveKeyCall, withKeyCall, abandon, closeUnread };
}
