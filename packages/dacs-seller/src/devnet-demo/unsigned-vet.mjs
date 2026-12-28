// Evidence for the first Vet CREATE of a failed context start. The approval reader
// and the address reader each rebuild their view while cleanup holds the job lease.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

const VET = 'CompositeVerificationRecord';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

// The parser shares each decoded request between its decision and its policy row.
// Use that identity: identical request bytes can belong to distinct attempts.
// `answerable(attemptId)` says whether this process still waits for the operator's answer to that question. The question of a process that
// ended can get no answer: without a saved approval and authorization its key is never asked.
export function vetDecisionHistory({ rows, attempts, written }, address, asked, valid, sync, answerable = () => true) {
  if (!written.length || (asked && !written.some(line => line.request?.content?.logicalAddress === address))) return null;
  if (typeof address !== 'string' || !address.startsWith('dacs2:composite:')) return written;
  const byRequest = new Map(rows.filter(row => !row.openAttempt).map(row => [row.request, row]));
  const history = written.map(line => {
    const row = byRequest.get(line.request);
    if (line.request?.content?.logicalAddress !== address) return row?.operationId ? { ...line, operationId: row.operationId } : line;
    const attempt = attempts.get(row?.attemptId);
    if (!row || row.openQuestion || row.artifactKind !== VET || !valid(row.request) || row.approvalHash !== line.approvalHash) return { ...line, vetEnd: null, pending: true };
    // A restart ends the question, but cannot end the reservation once the wallet was asked.
    if (row.walletAsked && row.outcome === null) return { ...line, vetEnd: null, operationId: row.operationId, pending: true };
    if (row.finalVetRefusal === true) return { ...line, vetEnd: 'refused' };
    if (!attempt) return { ...line, vetEnd: !row.policy && row.decision === 'rejected' ? 'declined' : null };
    const closed = attempt.outcome === 'released' && attempt.approvalHash === row.approvalHash;
    const declined = closed && attempt.answered && !attempt.manual && !attempt.reservation && attempt.reason === 'manual-declined';
    // Version 1 links the authorization to the synchronous wallet-asked save
    // before the key. The parser binds the end to this reservation and attempt.
    const sign = attempt.reservation;
    const released = closed && attempt.answered && attempt.manual && ['wallet-released', 'never-signed'].includes(attempt.reason)
      && sign?.signAuthorized === true && sign.vetAskVersion === 1 && sign.attemptId === row.attemptId
      && sign.approvalHash === row.approvalHash && sign.outcome === 'released' && sign.confirmed === null && sign.walletAsked === false;
    return { ...line, vetEnd: declined ? 'declined' : released ? 'released' : null, operationId: sign?.operationId, pending: attempt.outcome === null && answerable(row.attemptId) };
  });
  // An earlier append can have left a complete line whose sync still needs to finish.
  if (history.some(line => line.vetEnd)) sync();
  return history;
}

function namesAddress(row, address) {
  const names = content => content?.data?.[1]?.metadata?.logicalAddress === address
    || content?.data?.[1]?.metadata?.artifactBinding?.logicalAddress === address;
  if (row?.logicalAddress === address || row?.input?.logicalAddress === address
    || names(row?.transaction?.content) || names(row?.signedTransaction?.content) || names(row?.supersedes?.transaction?.content)) return true;
  if (row?.state !== 'signed') return false;
  const bytes = Buffer.from(row.bytes, 'base64');
  if (bytes.toString('base64') !== row.bytes || digest(bytes) !== row.artifactHash) return true;
  const { content } = JSON.parse(bytes.toString('utf8'));
  return !content || names(content);
}

// Inspect even superseded entries, and signatures recorded under earlier operation ids.
export function onlyVetIntent({ sourceRows, walletRows }, key, address, retained) {
  let found = false;
  for (const [name, row] of walletRows) {
    if (name === key) {
      if (found || !isDeepStrictEqual(row, retained)) return false;
      found = true;
    } else if (row?.operationId === key || namesAddress(row, address)) return false;
  }
  return found === Boolean(retained) && !sourceRows.some(([, row]) => row?.operationId === key || namesAddress(row, address));
}

// The last decision must name the stored transaction, including its scope and
// numbers. Every earlier question for the address needs its own closed end.
export function endedVetWrite(decisions, retained, key, owner, canonicalize) {
  const { input, inputHash, transaction, stage, error } = retained;
  const denied = stage === 'denied' && error === 'user_rejected';
  const nonceChanged = stage === 'unsigned' && error === 'nonce-lane-changed';
  if (!denied && !nonceChanged && (stage !== 'intent' || Object.hasOwn(retained, 'error'))) return false;
  // The mark `asked` is saved after an approval and before the last checks. The approval's own closed end, required below, says whether the key was asked.
  if (Object.hasOwn(retained, 'asked') && (denied || retained.asked !== true)) return false;
  const fields = ['input', 'inputHash', 'transaction', 'signatureDomain', 'stage', 'error', 'asked'];
  // The anchor saves its initial confirmation timer even on a refusal before signing.
  // Only a final policy denial can carry that exact mark here. A retry stays held.
  const timed = Object.hasOwn(retained, 'confirmationTries');
  if (timed) {
    const mark = retained.confirmationTries;
    if (!denied || !Number.isSafeInteger(mark?.lastAt) || mark.lastAt < 0
      || !isDeepStrictEqual(mark, { count: 0, lastAt: mark.lastAt })) return false;
    fields.push('confirmationTries');
  }
  if (Object.keys(retained).some(name => !fields.includes(name))
    || !retained.signatureDomain || inputHash !== digest(canonicalize(input))
    || transaction?.signature !== null || transaction.hash !== '') return false;
  const { content } = transaction, create = content.data[1], binding = create.metadata.artifactBinding;
  if (content.from !== owner || binding?.writer !== input.writer || binding.artifactKind !== VET
    || binding.logicalAddress !== input.logicalAddress || binding.jobId !== input.logicalAddress.split(':')[2]
    || canonicalize(create.data) !== canonicalize(input.artifact)) return false;
  const { logicalAddress } = input;
  if (!decisions || decisions.some(line => typeof line.request?.content?.logicalAddress !== 'string'
    || (line.operationId === key && line.request.content.logicalAddress !== logicalAddress))) return false;
  const own = decisions.filter(line => line.request.content.logicalAddress === logicalAddress);
  const last = own.at(-1);
  if (timed && last?.vetEnd !== 'refused') return false;
  if (denied && last?.vetEnd === 'refused') {
    // A policy refusal cannot account for an earlier approval, even one later released.
    if (last.approved !== false || !own.slice(0, -1).every(line => line.vetEnd === 'declined' && line.approved === false)) return false;
  } else {
    if (last?.vetEnd !== (denied ? 'declined' : 'released')) return false;
    if (!own.every(line => line.vetEnd === 'declined' ? line.approved === false
      : line.vetEnd === 'released' && line.operationId === key)) return false;
  }
  const c = last.request.content;
  return c.network === content.network && c.chainIdentity === content.chainIdentity && c.contentHash === input.receiptContentHash
    && c.owner === input.writer && c.wallet === owner && c.jobId === binding.jobId && c.artifactKind === VET
    && c.nonce === content.nonce && c.timestamp === content.timestamp && c.exactCreate === canonicalize(create);
}
