// Evidence for the first Vet CREATE of a failed context start. The approval reader
// and the address reader each rebuild their view while cleanup holds the job lease.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

const VET = 'CompositeVerificationRecord';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

// The parser shares each decoded request between its decision and its policy row.
// Use that identity: identical request bytes can belong to distinct attempts.
export function vetDecisionHistory({ rows, attempts, written }, address, asked, valid, sync) {
  if (!written.length || (asked && !written.some(line => line.request?.content?.logicalAddress === address))) return null;
  if (typeof address !== 'string' || !address.startsWith('dacs2:composite:')) return written;
  const byRequest = new Map(rows.filter(row => !row.openAttempt).map(row => [row.request, row]));
  const history = written.map(line => {
    if (line.request?.content?.logicalAddress !== address) return line;
    const row = byRequest.get(line.request);
    const attempt = attempts.get(row?.attemptId);
    if (!row || row.artifactKind !== VET || !valid(row.request) || row.approvalHash !== line.approvalHash) return { ...line, vetEnd: null };
    if (!attempt) return { ...line, vetEnd: !row.policy && row.decision === 'rejected' ? 'declined' : null };
    const closed = attempt.outcome === 'released' && attempt.approvalHash === row.approvalHash;
    const declined = closed && attempt.answered && !attempt.manual && !attempt.reservation && attempt.reason === 'manual-declined';
    return { ...line, vetEnd: declined ? 'declined' : null, pending: attempt.outcome === null };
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
  return found && !sourceRows.some(([, row]) => row?.operationId === key || namesAddress(row, address));
}

// The last question must name the stored transaction, including its scope and
// numbers. Every earlier question for the address needs its own closed end.
export function endedVetWrite(decisions, retained, owner, canonicalize) {
  const { input, inputHash, transaction, stage, error } = retained;
  if (stage !== 'denied' || error !== 'user_rejected') return false;
  if (Object.keys(retained).some(name => !['input', 'inputHash', 'transaction', 'signatureDomain', 'stage', 'error'].includes(name))
    || !retained.signatureDomain || inputHash !== digest(canonicalize(input))
    || transaction?.signature !== null || transaction.hash !== '') return false;
  const { content } = transaction, create = content.data[1], binding = create.metadata.artifactBinding;
  if (content.from !== owner || binding?.writer !== input.writer || binding.artifactKind !== VET
    || binding.logicalAddress !== input.logicalAddress || binding.jobId !== input.logicalAddress.split(':')[2]
    || canonicalize(create.data) !== canonicalize(input.artifact)) return false;
  const { logicalAddress } = input;
  if (!decisions || decisions.some(line => typeof line.request?.content?.logicalAddress !== 'string')) return false;
  const own = decisions.filter(line => line.request.content.logicalAddress === logicalAddress);
  if (!own.length || own.some(line => line.approved !== false || line.vetEnd !== 'declined')) return false;
  const c = own.at(-1).request.content;
  return c.owner === input.writer && c.wallet === owner && c.jobId === binding.jobId && c.artifactKind === VET
    && c.nonce === content.nonce && c.timestamp === content.timestamp && c.exactCreate === canonicalize(create);
}
