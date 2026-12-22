// Whether a retained native transaction can ever have reached the node, read from its whole dispatch history.
// classifyDispatchHistory is also exported from the package's `./wallet/effect-history` entry.
import { isDeepStrictEqual } from 'node:util';
import { operationMetadata } from './effect-history.mjs';

/**
 * Whether a lane or intent record was finished by the broadcast's last check, before anything was sent: it holds no lane and
 * its bytes may be confirmed and broadcast again. Returns false for a missing record; never throws.
 */
export const withheldBroadcast = (record) => record?.stage === 'failed' && record.failure?.withheld === true;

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
