import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalize } from '@kynesyslabs/dacs';
import { isProvenUnsignedAbsence } from '../src/dacs/native-dem-delivery-consumer.mjs';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { acquireSellerStateLock } from '../src/devnet-demo/seller-state-lock.mjs';
import { address, seller, sourceBinding, artifactAuthority, pin, JOBS, requestFor } from './helpers/d5-policy-fixtures.mjs';
import { addressHistory } from '../src/devnet-demo/approval-history.mjs';
import { composeSellerApproval, createExactOperatorApproval, parsePolicyLedger } from '../src/devnet-demo/operator-approval.mjs';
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

async function composedHistory(t, secondTime) {
  const directory = await mkdtemp(join(tmpdir(), 'vet-history-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const request = requestFor({ artifactKind }), c = request.content, requestBytes = JSON.stringify(request);
  const save = async (name, recordedAt) => {
    const path = join(directory, name);
    await writeFile(path, JSON.stringify({
      format: 'dacs-node2-operator-approval-evidence/v1', approvalMode: 'policy', decision: 'rejected',
      policyReason: 'write-fee-cap', requestBytes, approvalHash: hash(requestBytes), recordedAt,
    }) + '\n');
    return path;
  };
  const evidencePath = await save('policy', 1), maxTotalOs = '10000000000';
  const policy = createExactOperatorApproval({ evidencePath, maxTotalOs, sellerApproval: { mode: 'policy' },
    policy: { address, seller, sourceBinding, listingPin: () => pin, resolvePurchase: () => null } });
  const manual = createExactOperatorApproval({ evidencePath: secondTime === undefined ? evidencePath : await save('manual', secondTime),
    maxTotalOs, sellerApproval: { mode: 'manual' } });
  t.after(() => Promise.all([policy.stop(), manual.stop()]));
  const approval = composeSellerApproval({ mode: 'policy', policy, manual });
  const decisions = await approval.approvedCreateRequests({ seller, address, sourceBinding, writesTo: c.logicalAddress, asked: true });
  const op = JSON.parse(c.exactCreate);
  const saved = { logicalAddress: c.logicalAddress, artifactKind, writer: seller, receiptContentHash: c.contentHash, artifact: op.data };
  const retained = { ...denial, input: saved, inputHash: hash(canonicalize(saved)), transaction: { hash: '', signature: null,
    content: { network: c.network, chainIdentity: c.chainIdentity, from: address, nonce: c.nonce, timestamp: c.timestamp, data: ['storageProgram', op] } } };
  return { entries: decisions.length, ended: endedVetWrite(decisions, retained, key, address, canonicalize) };
}

test('policy and manual readers share one first Vet refusal', async t => {
  assert.deepEqual(await composedHistory(t), { entries: 1, ended: true });
});

test('first Vet refusals recorded at different times stay separate', async t => {
  assert.deepEqual(await composedHistory(t, 2), { entries: 2, ended: false });
});

test('only exact final policy reasons end a first Vet denial', () => {
  const final = ['operator-fee-budget', 'request-shape', 'debit', 'write-fee-cap', 'artifact', 'artifact-structure',
    'logical-address', 'purchase-closed', 'evaluated-party', 'job-write-limit', 'request-changed'];
  const held = ['other-reason', ' write-fee-cap ', '', '   ', undefined, 'create-bytes', 'purchase', 'seller-record-missing',
    'cancellation-unknown', 'hourly-write-limit', 'hourly-dem-limit', 'sign-authorization-open'];
  for (const reason of [...final, ...held]) {
    const history = policyHistory(reason);
    assert.equal(proves(history, denial), final.includes(reason), JSON.stringify(reason));
  }
});

test('only the initial confirmation timer on a final Vet refusal permits cleanup', () => {
  const lastAt = 1700000000000;
  const timed = { ...denial, confirmationTries: { count: 0, lastAt } };
  for (const reason of ['operator-fee-budget', 'write-fee-cap']) {
    const decisions = policyHistory(reason);
    for (const mark of [null, { count: 1, lastAt }, { count: 0, lastAt: -1 }, { count: 0, lastAt: 1.5 },
      { count: 0, lastAt, asked: true }, { lastAt }]) {
      assert.equal(proves(decisions, { ...timed, confirmationTries: mark }), false);
    }
    assert.equal(proves(decisions, { ...timed, asked: true }), false);
    assert.equal(proves(decisions, { ...timed, signedTransaction: transaction }), false);
    assert.equal(proves(decisions, timed), true);
    assert.equal(proves(policyHistory('seller-record-missing', reason), timed), false);
  }
  assert.equal(proves(history(question('one', false)), timed), false);
  assert.equal(proves(policyHistory('payment-already-observed'), timed), false);
});

test('a first Vet denial stays held after payment is observed', () => {
  const history = policyHistory('payment-already-observed');
  assert.equal(proves(history, denial), false);
  assert.equal(history[0].pending, true);
});

test('a first Vet fee cap closes a denial while an hourly limit records neither a question nor a refusal', () => {
  const capped = policyHistory('write-fee-cap');
  assert.equal(proves(capped, denial), true);
  assert.equal(proves(capped, intent), false);
  for (const reason of ['hourly-write-limit', 'hourly-dem-limit']) {
    const waiting = policyHistory(reason);
    assert.equal(waiting[0].pending, undefined);
    assert.equal(waiting[0].vetEnd, null);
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

test('a first Vet question belongs to its waiting approver until the seller lock changes hands', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'vet-question-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const evidencePath = join(directory, 'seller-approvals.jsonl');
  const policy = { address, seller, sourceBinding, artifactAuthority, listingPin: () => pin, resolvePurchase: async () => null };
  const open = () => createExactOperatorApproval({ evidencePath, policy, maxTotalOs: '10000000000', sellerApproval: { mode: 'policy' } });
  const request = requestFor({ artifactKind });
  const read = approval => approval.approvedCreateRequests({ address, seller, sourceBinding, writesTo: request.content.logicalAddress, asked: true });
  const unlocked = open(), first = await acquireSellerStateLock(directory);
  t.after(() => first.release());
  const waiting = open();
  assert.equal((await waiting.decide(request)).outcome, 'held');
  assert.equal(await read(waiting), null);
  first.release();
  assert.equal(await read(open()), null);
  const next = await acquireSellerStateLock(directory);
  t.after(() => next.release());
  const current = open();
  assert.equal(await read(unlocked), null);
  assert.equal(await read(waiting), null);
  const history = await read(current);
  assert.deepEqual(history?.map(({ approved, pending }) => [approved, pending]), [[false, false]]);
  next.release();
  assert.equal(await read(current), null);
});

function sellerQuestion(job, outcome) {
  const request = requestFor({ artifactKind, job, party: seller });
  return { request, approvalHash: hash(canonicalize(request)), answered: false, reservation: null, outcome };
}

function buyerHistory(...questions) {
  const attempts = new Map(questions.map((question, index) => [index, question]));
  const buyer = requestFor({ artifactKind, job: JOBS[1] }).content.logicalAddress;
  return addressHistory({ attempts, written: [] }, buyer, false, undefined, () => true);
}

const unapproved = ({ request, approvalHash }) => ({ request, approvalHash, approved: false });

test('a released seller question records no approval for the buyer Vet address', () => {
  const ended = sellerQuestion(JOBS[1], 'released');
  assert.deepEqual(buyerHistory(ended), [unapproved(ended)]);
});

test('an earlier released question and the current open seller question record no buyer Vet approval', () => {
  const earlier = sellerQuestion(JOBS[0], 'released'), current = sellerQuestion(JOBS[1], null);
  assert.deepEqual(buyerHistory(earlier, current), [unapproved(earlier), unapproved(current)]);
});

for (const [state, change] of [
  ['answered', { answered: true }],
  ['reserved', { reservation: { reservationId: 'one' } }],
  ['spent', { outcome: 'spent' }],
]) {
  test(`a seller question marked ${state} keeps the buyer Vet address held without a decision`, () => {
    assert.equal(buyerHistory({ ...sellerQuestion(JOBS[1], 'released'), ...change }), null);
  });
}

test('both Vet addresses of an order are unsigned after a lock change with just the first question recorded', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'vet-pair-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const evidencePath = join(directory, 'seller-approvals.jsonl');
  const policy = { address, seller, sourceBinding, artifactAuthority, listingPin: () => pin, resolvePurchase: async () => null };
  const open = () => createExactOperatorApproval({ evidencePath, policy, maxTotalOs: '10000000000', sellerApproval: { mode: 'policy' } });
  const request = requestFor({ artifactKind, party: seller }), first = request.content;
  const other = requestFor({ artifactKind }).content;
  const commitment = requestFor({ artifactKind: 'FinalityCommitmentRecord' }).content;
  const create = JSON.parse(first.exactCreate);
  const input = { logicalAddress: first.logicalAddress, artifactKind, writer: seller, receiptContentHash: first.contentHash, artifact: create.data };
  const row = { ...intent, input, inputHash: hash(canonicalize(input)), transaction: { hash: '', signature: null,
    content: { network: first.network, chainIdentity: first.chainIdentity, from: address, nonce: first.nonce, timestamp: first.timestamp, data: ['storageProgram', create] } } };
  const proof = (approval, { logicalAddress, artifactKind }) => unsignedProofOf({
    claim: seller, owner: address, keyFor: name => name === first.logicalAddress ? key : name,
    journal: { withWalletLock: (_, read) => read(), get: name => name === key ? row : null },
    retainedValidInVetMode: () => true, signedNothing: () => true, hasOperationHistory: () => false,
    approvedCreateRequests: scope => approval.approvedCreateRequests({ address, seller, sourceBinding, ...scope }),
    snapshot: () => ({ sourceRows: [], walletRows: [[key, row]], classify: () => 'unsigned' }),
  }, { logicalAddress, artifactKind }, () => true);

  const prior = await acquireSellerStateLock(directory);
  t.after(() => prior.release());
  assert.equal((await open().decide(request)).outcome, 'held');
  prior.release();
  assert.equal(await proof(open(), first), null);
  const next = await acquireSellerStateLock(directory);
  t.after(() => next.release());
  const current = open();
  assert.equal(await proof(current, commitment), null);
  assert.equal(isProvenUnsignedAbsence(await proof(current, first)), true);
  assert.equal(isProvenUnsignedAbsence(await proof(current, other)), true);
  writeFileSync(evidencePath, '');
  assert.equal(await proof(current, other), null);
});

test('Vet history lists one entry per question even when two questions have identical bytes', () => {
  const request = requestFor({ artifactKind }), other = structuredClone(request);
  const written = [{ request, approvalHash: 'same', approved: false }];
  const attempts = new Map([request, other].map((value, id) => [id, { request: value, approvalHash: 'same', outcome: null }]));
  const lines = addressHistory({ attempts, written }, request.content.logicalAddress, true, () => true);
  assert.equal(lines.length, 2);
  assert.equal(lines[0].request, request);
  assert.equal(lines[1].request, other);
});
