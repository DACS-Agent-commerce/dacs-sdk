// The prepared command is positive evidence that its request has never entered dispatch.
// Compare the owner in the same transaction that hands the matching rows to the new request.
const preparedOwner = `EXISTS (SELECT 1 FROM delegated_command_requests AS owner
  WHERE owner.capabilityDigest = payment.capabilityDigest AND owner.requestId = payment.resumedBy
    AND owner.jobId = payment.jobId AND owner.route = payment.route AND owner.wireBody = payment.wireBody
    AND owner.pointer = payment.scope AND owner.state = 'prepared' AND owner.revision = 1 AND owner.envelope IS NULL)`;
const suspended = `capabilityDigest = ? AND jobId = ? AND route = ? AND scope = ? AND wireBody = ?
  AND (state = 'suspended' OR (state = 'resuming' AND text IS NOT NULL))`;
// The first command can finish with the signed progress answer while the wire attempt continues.
// Keep its answer and revision intact when assigning the next request.
export const PROGRESS_ANSWER_SQL = `(state = 'completed' AND status = 200 AND peerHeader IS NOT NULL AND derivedHeader IS NOT NULL
  AND json_extract(CASE WHEN json_valid(text) THEN text END, '$.result.answer') = '{"reason":"payment_in_progress","status":"held"}')`;
const progress = `(pointer IS NULL AND ${PROGRESS_ANSWER_SQL})`;
export const PROGRESS_OWNER_SQL = `SELECT *, ${PROGRESS_ANSWER_SQL} AS progress FROM delegated_command_requests
  WHERE capabilityDigest = ? AND requestId = ?`;
export const REBIND_PROGRESS_SQL = `UPDATE delegated_command_requests SET resumedBy = ?
  WHERE capabilityDigest = ? AND requestId = ? AND resumedBy = ? AND scope = ? AND ${progress}`;
export const HAS_HELD_PARENT_SQL = `SELECT 1 FROM delegated_command_requests
  WHERE capabilityDigest = ? AND resumedBy = ? AND (${progress} OR state IN ('pending', 'resuming'))`;
const unanswered = `capabilityDigest = ? AND jobId = ? AND route = ? AND ((state = 'pending' AND text IS NULL) OR ${progress}) AND envelope IS NOT NULL
  AND (pointer IS NULL OR pointer = ?) AND wireBody = ? AND (resumedBy IS NULL OR (scope = ? AND ${preparedOwner}))`;

const select = 'SELECT requestId, resumedBy, revision FROM delegated_command_requests AS payment WHERE ';
const update = 'UPDATE delegated_command_requests AS payment SET ';
export const RESUMABLE_SQL = 'SELECT * FROM delegated_command_requests AS payment WHERE ' + suspended;
export const RESUMING_SQL = update + `state = 'resuming', resumedBy = ?, revision = revision + 1 WHERE ${suspended}`;
export const UNANSWERED_SQL = select + unanswered + ' ORDER BY requestId';
// Binding a pending payment preserves its revision so a concurrent retry can save its answer. Each transition into or out of 'resuming' advances it.
export const BIND_SQL = update + `scope = ?, resumedBy = ? WHERE ${unanswered}`;

// Both a prepared retry and the transaction saving its envelope must still own the payment.
export const OWNS_PAYMENT_SQL = `SELECT 1 FROM delegated_command_requests WHERE capabilityDigest = ? AND jobId = ?
  AND route = ? AND scope = ? AND wireBody = ? AND resumedBy = ? AND (state IN ('pending', 'resuming') OR ${progress})`;
