// Whether a retained native transaction can ever have reached the node, read from its whole dispatch history.
// classifyDispatchHistory is also exported from the package's `./wallet/effect-history` entry.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { savedNodeVersion, savedWindowBuild } from '@kynesyslabs/dacs/substrate';
import { canonicalize } from '@kynesyslabs/dacs/canonical';
import { savedForks, unprovenCreate } from './create-end.mjs';
import { createEffectHistory, operationMetadata } from './effect-history.mjs';

/** Whether a lane or intent record was finished by the broadcast's last check, before anything was sent. Never throws. */
export const withheldRow = (record) => record?.stage === 'failed' && record.failure?.withheld === true;

/**
 * Whether such a record holds no lane and its bytes may be confirmed and broadcast again: only until they are closed. A row with a
 * `closing` can never be confirmed or sent again. Its `block` starts as null and then records the confirmed number and hash.
 * For a payment with both broadcast rows, `closing.stage` identifies the dispatch throughout the proof, including after a restart.
 * A missing record returns false.
 */
export const withheldBroadcast = (record) => withheldRow(record) && record.closing === undefined;

export function validClosing(closing) {
  if (closing === undefined) return true;
  const block = closing?.block;
  return block === null || (savedWindowBuild(closing?.build) && Number.isSafeInteger(block?.number) && block.number >= 0
    && typeof block.hash === 'string' && /^[0-9a-f]{64}$/.test(block.hash));
}

// Older journals could stop after saving the intent. Only the same close may finish the lane.
export function interruptedClose(lane, intent, pins, nonce) {
  const { stage, networkBinding: older } = lane, { closing, networkBinding: current } = intent;
  if (!['broadcast-started', 'broadcast-answered', 'broadcast-accepted'].includes(stage) || lane.failure !== undefined
    || !closing || closing.stage !== stage || !validClosing(closing) || intent.nonce !== nonce
    || JSON.stringify(lane.signedTransaction) !== JSON.stringify(intent.signedTransaction)) return false;
  const failed = intent.stage === 'failed';
  if (failed) {
    if (!provenEnd(intent, lane.signedTransaction, pins, nonce) || !isDeepStrictEqual(lane.closing, closing)
      || !isDeepStrictEqual(intent.failure, { blockNumber: closing.block.number, nonceFence: nonce - 1 })) return false;
  } else if (closing.block === null ? lane.closing !== undefined : !isDeepStrictEqual(lane.closing, { block: null, stage })) return false;
  // The mark and final save refresh the same binding on the current connection.
  if (failed || closing.block === null) {
    const { connectionId, observedAt, expiresAt } = current;
    if (typeof older?.connectionId !== 'string' || !older.connectionId || !connectionId
      || !Number.isSafeInteger(older.observedAt) || !Number.isSafeInteger(older.expiresAt) || older.observedAt > observedAt
      || older.expiresAt - older.observedAt !== expiresAt - observedAt
      || !isDeepStrictEqual({ ...older, connectionId, observedAt, expiresAt }, current)) return false;
  } else if (!isDeepStrictEqual(older, current)) return false;
  // The first mark can add the confirmation height before the lane save. The close rechecks the dispatch history.
  const { storageWriteReferenceBlock } = intent;
  const firstHeight = closing.block === null && !Object.hasOwn(lane, 'storageWriteReferenceBlock')
    && Number.isSafeInteger(storageWriteReferenceBlock) && storageWriteReferenceBlock >= 0 ? { storageWriteReferenceBlock } : {};
  return isDeepStrictEqual({ ...lane, ...firstHeight, networkBinding: current, closing, ...(failed ? { stage: 'failed', failure: intent.failure } : {}) }, intent);
}

/**
 * How a closed record ended for good: `{ neverExecuted: true }` when the chain showed that these signed bytes can never run, or null while that
 * is not proven. The end names the closing block its proof started from, or the block the write failed in (`usedByFailure`); a closing mark beside
 * any other failure is a proof that is still running. A record that an older version closed because another transaction held its number
 * (`supersededByHash`) proves nothing: null.
 */
export function closedEnd(record) {
  if (record?.stage !== 'failed' || !savedForks(record.closing) || !validClosing(record.closing)) return null;
  const { supersededByHash, nonceFence, blockNumber, usedByFailure } = record.failure ?? {};
  if (record.signedTransaction?.content?.type === 'native') {
    const block = record.closing?.block;
    if (!Number.isSafeInteger(blockNumber) || blockNumber < 0 || block?.number !== blockNumber
      || typeof block.hash !== 'string' || !/^[0-9a-f]{64}$/.test(block.hash)
      || (typeof usedByFailure === 'boolean' && record.failure.blockHash !== block.hash)) return null;
  }
  const named = typeof usedByFailure === 'boolean' || (Number.isSafeInteger(blockNumber) && record.closing?.block?.number === blockNumber);
  return named && supersededByHash === undefined && Number.isSafeInteger(nonceFence) ? { neverExecuted: true } : null;
}

// Only this transfer's own end on this chain counts. A closing mark must name the block of that end.
export function provenEnd(row, transaction, pins, nonce) {
  const failure = row?.failure;
  if (row?.stage !== 'failed' || !transaction || !row.signedTransaction || row.hash !== transaction.hash || row.nonce !== nonce
      || row.networkBinding?.network !== pins.network || row.networkBinding.chainIdentity !== pins.chainIdentity || row.networkBinding.pinVersion !== pins.pinVersion
      || failure?.withheld || !Number.isSafeInteger(failure?.blockNumber) || failure.blockNumber < 0
      || canonicalize(row.signedTransaction) !== canonicalize(transaction)) return false;
  return failure.supersededByHash === undefined && failure.unsent !== true && failure.nonceFence === nonce - 1
    && closedEnd(row) !== null;
}

// The dispatch history records that never mean the bytes were sent: the signed bytes, every confirm record (the node
// only checks the bytes), and a dispatch pass refused before its send (`dispatch-started` paired with `dispatch-withheld`).
export const UNSENT_STATES = new Set(['signed', 'confirm-started', 'confirm-withheld', 'confirm-unknown', 'confirm-acknowledged', 'dispatch-started', 'dispatch-withheld']);
// Whether nothing in a signed artifact's history may have sent it: no unpaired or answered dispatch, and no recovery
// or held record. Only then may a new lease continue the operation that signed these bytes.
export const nothingSent = (records) => records.every((record) => UNSENT_STATES.has(record.state)
  && (record.state !== 'dispatch-started' || records.some((other) => other.state === 'dispatch-withheld' && other.passId === record.passId)));

/**
 * Classifies the records of one artifact, in commit order, as `{ status: 'never-transmitted' }`,
 * `{ status: 'earlier-possible', message }` or `{ status: 'unavailable', message }`.
 * `never-transmitted`: `nothingSent` holds and every `dispatch-withheld` comes after its own pass's `dispatch-started`.
 * `unavailable`: a `dispatch-withheld` record with no start of its own before it. `earlier-possible`: any other history,
 * which may have sent the bytes.
 */
export function classifyDispatchHistory(records) {
  const started = new Set();
  for (const { state, passId } of records) {
    if (state === 'dispatch-started') started.add(passId);
    else if (state === 'dispatch-withheld' && !started.has(passId)) return { status: 'unavailable', message: `the ${state} record of pass ${passId} has no start` };
  }
  return nothingSent(records) ? { status: 'never-transmitted' } : { status: 'earlier-possible', message: 'a record in the history may mean the bytes reached the node' };
}

/**
 * Whether the records of one artifact, in commit order, are those of a send that stopped while it saved its rows: its dispatch started,
 * nothing followed that start but a refusal before the send, and no earlier record may mean one. The last start can precede both rows.
 */
export function stoppedAtItsRows(records) {
  const open = records.at(-1)?.state === 'dispatch-started';
  const signed = new Set();
  for (const record of records) {
    if (!sameOperation(record, records[0])) return false;
    if (record.state === 'signed') signed.add(record.passId);
    else if (!signed.has(record.passId)) return false;
  }
  return records.some(({ state }) => state === 'dispatch-started')
    && classifyDispatchHistory(open ? records.slice(0, -1) : records).status === 'never-transmitted';
}

// The states, in order, of a payment whose confirmation was answered and that stopped before its broadcast rows were saved.
const CONFIRMED_BEFORE_ROWS = ['signed', 'confirm-started', 'confirm-acknowledged', 'signed', 'dispatch-started'];

/**
 * Whether `records`, all records of one payment in commit order, are one answered confirmation, alone or followed by one dispatch
 * pass that stopped at its signed record or its start. The transport saves both broadcast rows after that start and before it
 * sends, so the caller must also find neither row. This only admits the payment to its whole-window proof. It ends nothing itself.
 */
export function confirmedBeforeRows(records) {
  return records.length >= 3 && records.length <= CONFIRMED_BEFORE_ROWS.length
    && records.every((record, i) => record.state === CONFIRMED_BEFORE_ROWS[i] && sameOperation(record, records[0]))
    && (records.length < 5 || records[4].passId === records[3].passId);
}

// A returned refusal records stage_answer_not_accepted. Only a transport loss or the open first pass qualifies.
export function unansweredConfirmation(records) {
  const [signed, start, lost] = records;
  return (records.length === 2 || (records.length === 3 && lost.state === 'confirm-unknown'
      && isDeepStrictEqual(lost.cause, { code: 'effect_failed' })))
    && signed.state === 'signed' && signed.cause === undefined && start.state === 'confirm-started' && start.cause === undefined
    && records.every(r => r.passId === 'p1' && r.confirmation === undefined && sameOperation(r, signed));
}
export function unansweredClose(closing, last) {
  return savedNodeVersion(closing?.build)?.version === '1.0.0-rc.35' && validClosing(closing)
    && Number.isSafeInteger(closing.head) && closing.head >= last && (closing.block === null || closing.block.number >= closing.head);
}
// The old intent-first refusal could stop before its history append. An open
// dispatch identifies the split for readback only, never a proven refusal.
export function interruptedWithholdHistory(records, pinVersion) {
  return ['dispatch-started', 'dispatch-withheld'].includes(records?.at(-1)?.state)
    && pinVersion && records.every(record => record.pinVersion === pinVersion) && stoppedAtItsRows(records);
}

/**
 * Whether a write on the wallet lane `lane` that was signed and never sent still keeps its account number: its row or its signed record is in
 * `journal` and no proof ended it. The account number is not read: a used one frees nothing.
 * Returns the first held hash, true for unreadable records and false for a free lane.
 */
export async function keepsUnsentNumber({ journal, lane }) {
  const keeps = (row, signed) => unprovenCreate(row, row?.networkBinding, signed)
    || ((withheldRow(row) || row?.failure?.unsent === true) && closedEnd(row) === null)
    || (row?.closing !== undefined && row.failure?.supersededByHash !== undefined && row.signedTransaction?.content?.type === 'storageProgram');
  const latest = await journal.get(lane), held = new Set(keeps(latest) ? [latest.hash] : []);
  const passes = new Map();
  const records = await createEffectHistory({ journal }).readLane({ lane });
  for (const record of records) {
    const { state, bytes, artifactHash, passId, operationId } = record;
    if (typeof operationId !== 'string' || !operationId) return true;
    const key = `${artifactHash}/${passId}`;
    if (state !== 'signed') {
      const first = passes.get(key);
      if (!first || !sameOperation(record, first)) return true;
      continue;
    }
    let signed;
    try {
      const raw = Buffer.from(bytes, 'base64');
      if (raw.toString('base64') !== bytes || createHash('sha256').update(raw).digest('hex') !== artifactHash) return true;
      signed = JSON.parse(raw.toString('utf8'));
    } catch { return true; }
    if (!Number.isSafeInteger(signed?.content?.nonce) || typeof signed.hash !== 'string' || typeof signed.content.from !== 'string') return true;
    passes.set(key, record);
    if (held.has(signed.hash)) continue;
    const row = await journal.get(`devnet/native-transfer/${signed.hash}`);
    if (!row || keeps(row, signed) || (row.failure?.supersededByHash !== undefined
        && classifyDispatchHistory(records.filter(item => item.artifactHash === artifactHash)).status === 'never-transmitted')) held.add(signed.hash);
  }
  return held.size === 0 ? false : held.values().next().value || true;
}

// The first pass of a signature the client held right after recording it: `signed`, then `signed-held`.
const HELD_PASS = [['p1', 'signed'], ['p1', 'signed-held']];
// The records the first send of such held bytes writes after the held pass, in the effect boundary's order: its confirmation
// pass p2 and its dispatch pass p3, each opened with a copy of the signed record.
const HELD_SEND = [['p2', 'signed'], ['p2', 'confirm-started'], ['p2', 'confirm-acknowledged'], ['p3', 'signed'], ['p3', 'dispatch-started']];
// Whether `record` names the same artifact and operation as `first`.
const sameOperation = (record, first) => record.artifactHash === first.artifactHash && isDeepStrictEqual(operationMetadata(record), operationMetadata(first));

/**
 * Whether `records`, one operation's whole history in commit order, are exactly the held pass (`p1 signed`, `p1 signed-held`)
 * followed by the first `count` records of the first send's own sequence: `p2 signed`, `p2 confirm-started`,
 * `p2 confirm-acknowledged`, `p3 signed`, `p3 dispatch-started`. Every record must repeat the operation of `p1 signed`, and each
 * copied `signed` record must hold its exact bytes. Any other record, order or length answers false.
 */
export function isSignedHeldSendHistory(records, count) {
  const expected = [...HELD_PASS, ...HELD_SEND.slice(0, count)];
  if (records.length !== expected.length) return false;
  const [first] = records;
  return records.every((record, index) => record.passId === expected[index][0] && record.state === expected[index][1]
    && sameOperation(record, first) && (record.state !== 'signed' || record.bytes === first.bytes));
}

// Every pass needs its own signed bytes and start. A missing end counts as unknown for that pass.
// Only the final dispatch can have reached the node: with the row at broadcast-started its end may be missing, unknown or acknowledged.
// An earlier dispatch needs dispatch-withheld. A final refusal can supply the
// history for a full window proof, but never establishes an end on its own.
// Only that proof can also use an answer saved before its acknowledgement.
export function completePaymentPasses(records, accepts, stage, { forWindowProof = false } = {}) {
  if (!Array.isArray(records) || records.length === 0) return false;
  const meta = canonicalize(operationMetadata(records[0]));
  let confirmed = false, ended = false, pass = 0;
  for (let i = 0; i < records.length;) {
    const signed = records[i], start = records[i + 1];
    const end = i + 2 < records.length && records[i + 2].state !== 'signed' ? records[i + 2] : null;
    const next = i + (end ? 3 : 2);
    const passId = `p${++pass}`;
    if (!start || signed.state !== 'signed' || signed.passId !== passId || start.passId !== passId
        || (end && end.passId !== passId)
        || [signed, start, ...(end ? [end] : [])].some(record => canonicalize(operationMetadata(record)) !== meta)) return false;
    const isLast = next === records.length;
    ended = false;
    if (start.state === 'confirm-started') {
      if (end && !['confirm-acknowledged', 'confirm-unknown', 'confirm-withheld'].includes(end.state)) return false;
      confirmed = end?.state === 'confirm-acknowledged' && accepts(end.confirmation);
    } else if (confirmed && start.state === 'dispatch-started') {
      if (isLast) {
        ended = stage === 'broadcast-started'
          ? (!end || end.state === 'dispatch-unknown' || end.state === 'dispatch-acknowledged'
            || (forWindowProof && end.state === 'dispatch-withheld'))
          : end?.state === 'dispatch-acknowledged'
            || (forWindowProof && ['broadcast-accepted', 'broadcast-answered'].includes(stage)
              && (!end || end.state === 'dispatch-unknown'));
        if (!ended) return false;
      } else if (end?.state !== 'dispatch-withheld') return false;
    } else return false;
    i = next;
  }
  return ended;
}

// A confirmation can extend the execution window. Missing or lower heights cannot shorten it.
export function referenceBlockOf(confirmation, prior = null) {
  const block = confirmation?.response?.data?.reference_block;
  if (!Number.isSafeInteger(block) || block < 0) return prior;
  return Number.isSafeInteger(prior) && prior > block ? prior : block;
}

export function highestConfirmation(records) {
  let height = null;
  for (const record of records) {
    if (record.state === 'confirm-acknowledged') height = referenceBlockOf(record.confirmation, height);
  }
  return height;
}

// Highest confirmed reference block recorded in `lane` for transaction `hash`, never below `prior`.
export async function highestConfirmedForHash(journal, lane, hash, prior = null) {
  let height = Number.isSafeInteger(prior) && prior >= 0 ? prior : null;
  const records = await createEffectHistory({ journal }).readLane({ lane });
  const matched = new Set();
  for (const record of records) {
    if (record.state !== 'signed') continue;
    try {
      const raw = Buffer.from(record.bytes, 'base64');
      if (raw.toString('base64') !== record.bytes || createHash('sha256').update(raw).digest('hex') !== record.artifactHash) continue;
      if (JSON.parse(raw.toString('utf8'))?.hash === hash) matched.add(record.artifactHash);
    } catch { /* unrelated unreadable records do not supply a reference block */ }
  }
  for (const record of records) {
    if (record.state === 'confirm-acknowledged' && matched.has(record.artifactHash)) {
      height = referenceBlockOf(record.confirmation, height);
    }
  }
  return height;
}
