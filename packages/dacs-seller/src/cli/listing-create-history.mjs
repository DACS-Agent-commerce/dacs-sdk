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

// Whether a record of one of `stages` may have reached the node: a started pass its own withheld record does not discharge,
// or an unknown or acknowledged answer.
function mayHaveReached(records, stages) {
  const withheld = new Set(records.filter((record) => stageOf(record, stages) && record.state.endsWith('-withheld'))
    .map((record) => `${stageOf(record, stages)}:${record.passId}`));
  return records.some((record) => {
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

/**
 * Returns what the retained Listing CREATE history `{ signed: { tx }, records }` allows, deciding by stage before anything else:
 * `{ action: 'readback' }` when a send may have reached the node or the CREATE was observed (only a passive readback may follow);
 * `{ action: 'dispatch' }` for one explicit send of the retained bytes, after a usable confirmation or when nothing may have
 * reached the node; otherwise a refusal `{ code, detail }` that sends nothing: `listing_publication_unresolved` with
 * `confirmation-not-usable` or `confirmation-unknown` for a confirmation that may have reached the node, and
 * `listing_publication_held` with `outcome_unknown` for a CREATE held after its signature. A usable confirmation only selects the
 * send: the send asks the node to confirm the bytes again. Reads nothing; never throws for a well-formed history.
 */
export function retainedCreateAction({ signed, records }) {
  if (records.some((record) => record.state === 'observed') || mayHaveReached(records, BROADCAST_STAGES)) return { action: 'readback' };
  if (records.some((record) => usableConfirmation(record, signed.tx))) return { action: 'dispatch' };
  const confirmations = records.filter((record) => stageOf(record, CONFIRM_STAGES) !== undefined);
  if (mayHaveReached(confirmations, CONFIRM_STAGES)) {
    const notUsable = confirmations.some((record) => record.state.endsWith('-acknowledged')
      || (record.state.endsWith('-unknown') && NOT_USABLE_CAUSES.includes(record.cause?.code)));
    return { code: 'listing_publication_unresolved', detail: notUsable ? 'confirmation-not-usable' : 'confirmation-unknown' };
  }
  if (records.some((record) => record.state === 'signed-held')) return { code: 'listing_publication_held', detail: 'outcome_unknown' };
  return { action: 'dispatch' };
}
