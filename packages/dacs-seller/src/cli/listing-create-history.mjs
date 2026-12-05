// What a retained Listing CREATE's dispatch history allows `listing publish` to do next. The client boundary records each pass
// of the CREATE by stage: `confirm` (the node checks the signed bytes; never a send) and `dispatch` (the send), and their
// recovery twins. A held or withheld record proves only that its own pass sent nothing, so a later one never discharges an
// earlier pass that may have reached the node.
import { canonicalize } from '@kynesyslabs/dacs';

const CONFIRM_STAGES = ['confirm', 'recovery-confirm'];
const BROADCAST_STAGES = ['dispatch', 'recovery-dispatch'];
// A confirmation the node answered without accepting these exact bytes.
const NOT_USABLE_CAUSES = ['stage_answer_not_accepted', 'signed_bytes_changed'];

const stageOf = (record, stages) => stages.find((stage) => record.state.startsWith(`${stage}-`));

// The records of `stages`, in order, that may have reached the node: a started pass its own withheld record does not discharge,
// or an unknown or acknowledged answer.
function reachedRecords(records, stages) {
  const withheld = new Set(records.filter((record) => stageOf(record, stages) && record.state.endsWith('-withheld'))
    .map((record) => `${stageOf(record, stages)}:${record.passId}`));
  return records.filter((record) => {
    const stage = stageOf(record, stages);
    if (stage === undefined) return false;
    if (record.state === `${stage}-started`) return !withheld.has(`${stage}:${record.passId}`);
    return record.state === `${stage}-unknown` || record.state === `${stage}-acknowledged`;
  });
}

// Whether `record` is a node confirmation that accepted exactly the retained transaction `tx`, as the transport keeps it.
const usableConfirmation = (record, tx) => record.state === 'confirm-acknowledged' && record.confirmation?.result === 200
  && record.confirmation.response?.data?.valid === true && Object.hasOwn(record, 'gasOperation')
  && canonicalize(record.confirmation.response.data.transaction ?? null) === canonicalize(tx);

// The pass the client held right after recording the signature, then the records of a confirmation pass it withheld before its
// request left: each opens with a copy of the signed record, and passes are numbered after the signed records before them.
const HELD_PASS = ['signed', 'signed-held'];
const WITHDRAWN_CONFIRMATION = ['signed', 'confirm-started', 'confirm-withheld'];

// Whether `records` are only that held pass, followed by any number of such withdrawn confirmation passes: nothing was ever sent.
const heldPassOnly = (records) => records.length >= HELD_PASS.length && (records.length - HELD_PASS.length) % WITHDRAWN_CONFIRMATION.length === 0
  && records.every((record, index) => {
    if (index < HELD_PASS.length) return record.passId === 'p1' && record.state === HELD_PASS[index];
    const at = index - HELD_PASS.length;
    return record.state === WITHDRAWN_CONFIRMATION[at % WITHDRAWN_CONFIRMATION.length] && record.passId === `p${Math.floor(at / WITHDRAWN_CONFIRMATION.length) + 2}`;
  });

/**
 * Returns what the retained Listing CREATE history `{ signed: { tx }, records }` allows, deciding by stage before anything else:
 * `{ action: 'readback' }` when a send may have reached the node or the CREATE was observed (only a passive readback may follow);
 * `{ action: 'dispatch' }` for one explicit send of the retained bytes, when the latest confirmation that may have reached the
 * node is usable or nothing may have reached it; `{ action: 'dispatch', signedHeld: true }` for the first send of a CREATE the
 * client held right after its signature, when the history holds that held pass and at most confirmation passes the client withheld
 * before they sent anything; otherwise a refusal
 * `{ code, detail }` that sends nothing: `listing_publication_unresolved` with `confirmation-not-usable` or `confirmation-unknown`
 * for a confirmation that may have reached the node, and `listing_publication_held` with `outcome_unknown` for any other history
 * holding a held signature. A usable confirmation only selects the send: the send asks the node to confirm the bytes again. The
 * client proves the signed-held case again from its own history before it sends. Reads nothing; never throws for a well-formed history.
 */
export function retainedCreateAction({ signed, records }) {
  if (records.some((record) => record.state === 'observed') || reachedRecords(records, BROADCAST_STAGES).length > 0) return { action: 'readback' };
  const held = records.some((record) => record.state === 'signed-held') ? { code: 'listing_publication_held', detail: 'outcome_unknown' } : null;
  // The latest confirmation that may have reached the node decides: a later lost, refused or changed answer overrides an
  // earlier usable one, whose bytes the node was since asked about again.
  const latest = reachedRecords(records, CONFIRM_STAGES).at(-1);
  if (latest !== undefined) {
    if (usableConfirmation(latest, signed.tx)) return held ?? { action: 'dispatch' };
    const notUsable = latest.state.endsWith('-acknowledged') || NOT_USABLE_CAUSES.includes(latest.cause?.code);
    return { code: 'listing_publication_unresolved', detail: notUsable ? 'confirmation-not-usable' : 'confirmation-unknown' };
  }
  if (held !== null) return heldPassOnly(records) ? { action: 'dispatch', signedHeld: true } : held;
  return { action: 'dispatch' };
}
