import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { isProvenUnsignedAbsence } from '../src/dacs/native-dem-delivery-consumer.mjs';
import { parsePolicyLedger } from '../src/devnet-demo/operator-approval.mjs';
import { unsignedProofOf } from '../src/devnet-demo/retained-resume.mjs';
import { endedVetWrite, onlyVetIntent, vetDecisionHistory } from '../src/devnet-demo/unsigned-vet.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const jobId = '01J8N4YV7YVYQ4DB7M8TWWWWWW', logicalAddress = `dacs2:composite:${jobId}:seller`;
const key = 'demo/artifact/first', owner = 'wallet', artifactKind = 'CompositeVerificationRecord', writer = 'seller';
const input = { logicalAddress, artifactKind, writer, receiptContentHash: 'receipt', artifact: { jobId } };
const create = { data: input.artifact, metadata: { logicalAddress, artifactBinding: { jobId, logicalAddress, artifactKind, writer } } };
const network = { network: 'test', chainIdentity: 'chain' };
const transaction = { hash: '', signature: null, content: { ...network, from: owner, data: ['storageProgram', create], nonce: 7, timestamp: 9 } };
const intent = { input, inputHash: hash(JSON.stringify(input)), signatureDomain: { activated: false, chainId: null }, transaction, stage: 'intent' };
const denial = { ...intent, stage: 'denied', error: 'user_rejected' };
const proves = (history, row) => endedVetWrite(history, row, key, owner, JSON.stringify);

// Each parsed ledger line has its own request object, even across decisions for the same bytes.
function question(id, yes) {
  const request = { content: { ...network, owner: writer, wallet: owner, logicalAddress, jobId, artifactKind, nonce: 7, timestamp: 9,
    contentHash: input.receiptContentHash, exactCreate: JSON.stringify(create) } };
  const approvalHash = hash(JSON.stringify(request));
  const row = { attemptId: id, artifactKind, approvalHash, request };
  const hold = { ...row, policy: true, decision: 'rejected' };
  const answer = { ...row, request: structuredClone(request), policy: false, decision: yes ? 'approved' : 'rejected' };
  const reservation = yes ? { ...row, request: structuredClone(request), policy: true, decision: 'approved', signAuthorized: true,
    reservationId: `${id}-reservation`, operationId: key, vetAskVersion: 1, outcome: 'released', confirmed: null, walletAsked: false } : null;
  const attempt = { approvalHash, reservation, answered: true, manual: yes, outcome: 'released', reason: yes ? 'wallet-released' : 'manual-declined' };
  return { id, attempt, rows: [hold, answer, ...(reservation ? [reservation] : [])] };
}

function history(...questions) {
  const rows = questions.flatMap(q => q.rows);
  const attempts = new Map(questions.map(q => [q.id, q.attempt]));
  const written = rows.map(row => ({ request: row.request, approvalHash: row.approvalHash, approved: row.decision === 'approved' }));
  return vetDecisionHistory({ rows, attempts, written }, logicalAddress, true, () => true, () => {});
}

function policyHistory(...reasons) {
  const { request, approvalHash } = question(null, false).rows[0];
  const text = reasons.map(policyReason => JSON.stringify({
    format: 'dacs-node2-operator-approval-evidence/v1', approvalMode: 'policy', decision: 'rejected',
    policyReason, requestBytes: JSON.stringify(request), approvalHash,
  })).join('\n') + '\n';
  return vetDecisionHistory(parsePolicyLedger(text), logicalAddress, true, () => true, () => {});
}

test('a first Vet fee cap closes a denial while an hourly limit waits', () => {
  const capped = policyHistory('write-fee-cap');
  assert.equal(proves(capped, denial), true);
  assert.equal(proves(capped, intent), false);
  for (const reason of ['hourly-write-limit', 'hourly-dem-limit']) {
    const waiting = policyHistory(reason);
    assert.equal(waiting[0].pending, true);
    assert.equal(proves(waiting, denial), false);
  }
});

test('a question without an attempt stays pending before a first Vet fee cap', () => {
  const decisions = policyHistory('seller-record-missing', 'write-fee-cap');
  assert.equal(decisions[0].pending, true);
  assert.equal(decisions[1].vetEnd, 'refused');
  assert.equal(proves(decisions, denial), false);
});

test('an earlier operator question keeps the first Vet intent held', async t => {
  const { request, approvalHash } = question(null, false).rows[0];
  const record = { format: 'dacs-node2-operator-approval-evidence/v1', approvalMode: 'policy', decision: 'rejected',
    policyReason: 'cancellation-unknown', requestBytes: JSON.stringify(request), approvalHash };
  const ledger = parsePolicyLedger(JSON.stringify(record) + '\n');
  const history = vetDecisionHistory(ledger, logicalAddress, true, () => true, () => {});
  const signRpc = t.mock.fn(), reopen = t.mock.fn();
  const anchor = {
    claim: writer, owner, keyFor: () => key, signRpc, withheldReopen: { reopen },
    journal: { withWalletLock: (_, read) => read(), get: () => intent },
    retainedValidInVetMode: () => true, signedNothing: () => true, hasOperationHistory: () => false,
    approvedCreateRequests: () => history,
    snapshot: () => ({ sourceRows: [], walletRows: [[key, intent]], classify: () => 'unsigned' }),
  };
  const proof = await unsignedProofOf(anchor, { logicalAddress, artifactKind }, () => true);
  assert.deepEqual({ signatures: signRpc.mock.callCount(), sends: reopen.mock.callCount(), releases: Number(isProvenUnsignedAbsence(proof)) },
    { signatures: 0, sends: 0, releases: 0 });
  assert.equal(proof, null);
  assert.deepEqual(history.map(({ vetEnd, pending }) => [vetEnd, pending]), [[null, true]]);
});

test('the first Vet decision belongs to the exact saved CREATE and its seller', () => {
  for (const [yes, row] of [[false, denial], [true, intent]]) {
    const lines = history(question('one', yes));
    assert.equal(proves(lines, row), true);
    for (const changed of [{ hash: '' }, { signedTransaction: transaction }, { walletAsked: true }, { supersedes: {} }, { inputHash: 'other' },
      { transaction: { ...transaction, signature: {} } }, { transaction: { ...transaction, content: { ...transaction.content, nonce: 8 } } }]) {
      assert.equal(proves(lines, { ...row, ...changed }), false);
    }
    assert.equal(proves(null, row), false);
    assert.equal(proves([], row), false);
    assert.equal(proves(lines, yes ? denial : intent), false);
  }
  assert.equal(proves(history(question('one', false)), { ...denial, error: 'unavailable' }), false);
});

test('each approval of the same bytes needs its own closed and unasked reservation, including before a decline', () => {
  for (const [yes, row] of [[false, denial], [true, intent]]) {
    const earlier = question('first', true), last = question('last', yes);
    const proven = () => proves(history(earlier, last), row);
    assert.equal(proven(), true);
    const { reservation } = earlier.attempt;
    for (const changed of [{ vetAskVersion: undefined }, { walletAsked: true }, { walletAsked: undefined }, { operationId: 'other' },
      { confirmed: 'approved' }, { approvalHash: 'other' }, { attemptId: 'last' }, { outcome: null }]) {
      earlier.attempt.reservation = { ...reservation, ...changed };
      assert.equal(proven(), false);
    }
    earlier.attempt.reservation = reservation;
    earlier.attempt.outcome = null;
    assert.equal(proven(), false);
  }
});

test('journal evidence covers earlier operations and the signed bytes of other attempts at the address', () => {
  const walletRows = [[key, denial]];
  const clear = (sourceRows, extra = []) => onlyVetIntent({ sourceRows, walletRows: [...walletRows, ...extra] }, key, logicalAddress, denial);
  assert.equal(clear([]), true);
  assert.equal(clear([['source', { operationId: 'other' }]]), true);
  const bytes = Buffer.from(JSON.stringify(transaction));
  for (const record of [intent, { hash: 'held', logicalAddress }, { signedTransaction: transaction },
    { operationId: key, walletAsked: true }, { supersedes: { transaction } },
    { state: 'signed', bytes: bytes.toString('base64'), artifactHash: hash(bytes), operationId: 'earlier' }]) {
    assert.equal(clear([['other', record]]), false);
    assert.equal(clear([], [['other', record]]), false);
  }
  assert.equal(onlyVetIntent({ sourceRows: [], walletRows: [] }, key, logicalAddress, denial), false);
});
