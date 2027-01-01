// A paid delivery pass keeps its reads local to the job and the claim. Each new pass
// starts with empty proofs. Only the anchor can match a read to its signed history.
import { AsyncLocalStorage } from 'node:async_hooks';
import { canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs';
import { deadRefusedCreate, isDeadRefusedCreate, isProvenUnsignedAbsence, mayPublishAgain } from '../dacs/native-dem-delivery-consumer.mjs';

const passes = new AsyncLocalStorage();
const held = reason => { throw Object.assign(new Error(reason), { code: 'indeterminate' }); };
const addressOf = (kind, jobId) => kind === 'Deliverable' ? `dacs4:deliverable:${jobId}`
  : kind === 'SettlementEvidence' ? `dacs4:evidence:${jobId}` : null;

function live(pass, kind) {
  const { session, released } = pass;
  return session.nativeEvidenceWork?.nativeReceipt && session.settlementCredit !== 'indeterminate'
    && session.stage === (kind === 'Deliverable' ? 'native-payment-evidenced' : 'delivery-ready')
    && !session.deliveryEvidenceWork?.receipt && released?.(session.jobId) === false;
}

// The evidence follows a verified Deliverable. Its recorded predecessors count
// towards the same order budget, including when a new process finishes it.
async function checkBudget(anchor, session, kind, prior) {
  let count = prior.earlier.length + 1;
  if (kind === 'SettlementEvidence') {
    const address = addressOf('Deliverable', session.jobId);
    const delivered = await anchor.journal.get(anchor.keyFor(address));
    if (delivered?.stage !== 'verified' || delivered.input?.logicalAddress !== address
        || delivered.hash !== session.deliveryReady?.anchorReceipt?.transactionRef?.value) held('the verified Deliverable history is unavailable');
    if (delivered.supersedes) {
      const { earlier, approvalHash } = delivered.supersedes;
      if (!Array.isArray(earlier) && !approvalHash) held('the Deliverable replacement history is unavailable');
      count += (earlier?.length ?? 0) + 1;
    }
  }
  if (count > 3) held('the paid delivery replacement limit is reached');
}

// A saved unsigned replacement still needs the chain proof for each earlier signature.
async function review(anchor, retained, answer, nextNumber) {
  const pass = passes.getStore(), { input, supersedes } = retained;
  if (!pass) return answer;
  const incomplete = supersedes && !Array.isArray(supersedes.earlier);
  const retry = isDeadRefusedCreate(answer) || (supersedes && isProvenUnsignedAbsence(answer));
  // The anchor can also report its history limit before marking the current write as ended.
  if (!retry && !(incomplete && answer.status === 'rejected' && retained.stage !== 'denied')) return answer;
  const { logicalAddress, artifactKind, artifact } = input;
  if (addressOf(artifactKind, pass.session.jobId) !== logicalAddress) return answer;
  try {
    if (!live(pass, artifactKind) || artifact.jobId !== pass.session.jobId) held('the paid delivery is not open');
    // A ledger release is recorded only after reading the original signed job.
    if (supersedes?.approvalHash) held('the signed delivery predecessor needs its closing block and full window proof');
    if (incomplete) held('the delivery signature history is unavailable, operator review is required');
    const prior = isDeadRefusedCreate(answer) ? {
      hash: await anchor.retainedHash(input, retained), transaction: retained.transaction,
      earlier: supersedes ? [...supersedes.earlier, supersedes.hash] : [],
    } : supersedes;
    if (retained.inputHash !== sha256Hex(canonicalize(input)) || canonicalize(prior.transaction.content.data[1].data) !== canonicalize(artifact)) {
      held('the retained write differs from the paid delivery');
    }
    await checkBudget(anchor, pass.session, artifactKind, prior);
    const number = await nextNumber(prior);
    if (number !== prior.transaction.content.nonce && deliverySweep.needsOriginalNumber()) held('the delivery write needs its original account number');
    const history = canonicalize(prior), previous = pass.proofs.get(logicalAddress);
    if (previous && previous.prior !== history) held('the retained delivery history changed');
    pass.proofs.set(logicalAddress, { prior: history, hash: contentHash(artifact), signed: isDeadRefusedCreate(answer) });
    return deadRefusedCreate('the delivery write is absent through its execution window', logicalAddress);
  } catch (error) {
    return { status: 'indeterminate', reason: String(error?.message ?? 'the delivery proof is unavailable').slice(0, 240), noResend: true };
  }
}

function proven(read, address, hash, projection, binding) {
  const proof = passes.getStore()?.proofs.get(address);
  if (!isDeadRefusedCreate(read) || typeof hash !== 'string' || proof?.hash !== hash) return false;
  if (!binding) return true;
  const prior = JSON.parse(proof.prior), op = projection?.content?.data?.[1], metadata = op?.metadata;
  return proof.signed && mayPublishAgain(read, address) && typeof prior.hash === 'string' && projection?.hash === prior.hash
    && metadata?.logicalAddress === address && metadata.artifactKind === 'Deliverable' && metadata.contentHash === hash
    && canonicalize(metadata.deliveryBinding ?? null) === canonicalize(binding)
    && canonicalize(projection.content.data) === canonicalize(prior.transaction.content.data)
    && projection.content.nonce === prior.transaction.content.nonce;
}

// The same signed storage records must be present at preparation and under the approval.
function checkPublication(input, prior) {
  const pass = passes.getStore();
  if (!pass) return;
  const { artifactKind, logicalAddress, artifact } = input;
  const proof = pass.proofs.get(logicalAddress);
  if (!prior && !proof) return;
  if (!prior || !proof || !live(pass, artifactKind) || addressOf(artifactKind, pass.session.jobId) !== logicalAddress
      || proof.hash !== contentHash(artifact) || proof.prior !== canonicalize(prior)) {
    held('the retained delivery history needs a fresh proof');
  }
}

// The storage address follows from the account number, so an earlier write at a lower number has another one.
const withoutAddress = ([kind, operation]) => canonicalize([kind, Object.fromEntries(Object.entries(operation).filter(([name]) => name !== 'storageAddress'))]);

function checkSigned(anchor, prior, hash, signed) {
  const pass = passes.getStore();
  if (!pass) return;
  const { nonce, data } = signed.content, { artifactKind, logicalAddress } = data[1].metadata, last = prior.transaction.content;
  const same = nonce === last.nonce ? canonicalize(data) === canonicalize(last.data)
    : hash !== prior.hash && nonce < last.nonce && data.length === last.data.length && withoutAddress(data) === withoutAddress(last.data);
  const ordinary = deliverySweep.needsOriginalNumber();
  if (!same || (ordinary && nonce !== last.nonce) || !anchor.projectionAuthentic(signed, { transactionRef: { value: hash } }) || logicalAddress !== addressOf(artifactKind, pass.session.jobId)) {
    held(ordinary ? 'the saved delivery writes need the same account number and content' : 'the saved delivery writes need the account number and content of their order');
  }
}

export const deliverySweep = Object.freeze({
  run: (session, released, work, twoSidedOrder) => passes.run({ session, released, twoSidedOrder, proofs: new Map() }, work),
  needsOriginalNumber(pass = passes.getStore()) {
    try { return !!pass && pass.twoSidedOrder?.(pass.session.jobId) !== true; } catch { return true; }
  },
  active: () => passes.getStore() !== undefined,
  review, proven, checkPublication, checkSigned,
});
