// Whether a retained native transaction can ever have reached the node, read from its whole dispatch history.
// classifyDispatchHistory is also exported from the package's `./wallet/effect-history` entry.
import { isDeepStrictEqual } from 'node:util';
import { operationMetadata } from './effect-history.mjs';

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
// A confirmation pass the client withheld before its request left, opened with a copy of the signed record: it sent nothing.
const WITHDRAWN_ATTEMPT = ['signed', 'confirm-started', 'confirm-withheld'];
// The records the first send of such held bytes writes after the held pass and any withdrawn attempts, in the effect boundary's order:
// its confirmation pass and its dispatch pass, each opened with a copy of the signed record. A pass is numbered after the signed
// records before it, so the send's confirmation pass follows the withdrawn attempts.
const heldSend = (n) => [[`p${n}`, 'signed'], [`p${n}`, 'confirm-started'], [`p${n}`, 'confirm-acknowledged'], [`p${n + 1}`, 'signed'], [`p${n + 1}`, 'dispatch-started']];
// Whether `record` names the same artifact and operation as `first`.
const sameOperation = (record, first) => record.artifactHash === first.artifactHash && isDeepStrictEqual(operationMetadata(record), operationMetadata(first));

/**
 * Whether `records`, one operation's whole history in commit order, are exactly the held pass (`p1 signed`, `p1 signed-held`),
 * then any number of withdrawn confirmation attempts (`signed`, `confirm-started`, `confirm-withheld` of one pass each, numbered
 * from p2), then the first `count` records of the first send's own sequence: `signed`, `confirm-started`, `confirm-acknowledged`
 * of the next pass, then `signed`, `dispatch-started` of the one after it. Every record must repeat the operation of `p1 signed`,
 * and each copied `signed` record must hold its exact bytes. Any other record, order or length answers false.
 */
export function isSignedHeldSendHistory(records, count) {
  let attempts = 0;
  while (WITHDRAWN_ATTEMPT.every((state, offset) => records[HELD_PASS.length + attempts * WITHDRAWN_ATTEMPT.length + offset]?.state === state)) attempts += 1;
  const withdrawn = Array.from({ length: attempts }, (_, attempt) => WITHDRAWN_ATTEMPT.map((state) => [`p${attempt + 2}`, state])).flat();
  const expected = [...HELD_PASS, ...withdrawn, ...heldSend(attempts + 2).slice(0, count)];
  if (records.length !== expected.length) return false;
  const [first] = records;
  return records.every((record, index) => record.passId === expected[index][0] && record.state === expected[index][1]
    && sameOperation(record, first) && (record.state !== 'signed' || record.bytes === first.bytes));
}
