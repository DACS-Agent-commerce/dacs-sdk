import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize, contentHash } from '@kynesyslabs/dacs/canonical';
import { paidReport, rejectDraft } from '../src/dacs/paid-report.mjs';

function purchase() {
  const agreement = { jobId: 'test-job' }, settlementId = 'test-payment';
  const base = { jobId: agreement.jobId, agreementHash: contentHash(agreement), settlementId };
  let saved = { agreement, jobId: agreement.jobId, nativeEvidenceWork: { intake: { settlementId }, reportDraft: null } };
  let calls = 0, writes = 0;
  const produce = () => ({ ...base, text: 'report ' + ++calls });
  const persist = session => { saved = structuredClone(session); writes++; };
  const open = () => structuredClone(saved);
  return { open, persist, first: { ...base, text: 'report 1' }, counts: () => [calls, writes],
    read: (session, check = () => null, save = persist) => paidReport(session, settlementId, produce, check, save) };
}

test('the first paid text is durable when production returns, before any binding or submission', () => {
  const order = purchase();
  const report = order.read(order.open());
  assert.deepEqual(report, order.first);
  assert.equal(order.open().nativeEvidenceWork.reportDraft, canonicalize(order.first));
  assert.equal(order.open().deliverySentReport, undefined);
  report.text = 'changed by caller';
  for (const step of ['binding', 'reconciliation', 'preparation', 'schema check', 'submission']) {
    assert.deepEqual(order.read(order.open()), order.first, step);
  }
  assert.deepEqual(order.counts(), [1, 1]);
});

test('a failed save stops the caller and leaves no uncommitted report in the live job', () => {
  const order = purchase(), session = order.open();
  assert.throws(() => order.read(session, undefined, () => { throw new Error('test save failed'); }), /test save failed/);
  assert.deepEqual(session, order.open());
  assert.equal(session.nativeEvidenceWork.reportDraft, null);
  assert.deepEqual(order.counts(), [1, 0]);
});

test('wrong size and explicit rejection before consumption leave room for correction', () => {
  const order = purchase();
  order.read(order.open(), () => 'wrong size');
  assert.equal(order.open().nativeEvidenceWork.reportDraft, null);
  assert.equal(order.read(order.open()).text, 'report 2');
  rejectDraft(order.open(), order.persist);
  assert.equal(order.open().nativeEvidenceWork.reportDraft, null);
  assert.equal(order.read(order.open()).text, 'report 3');
  assert.equal(order.read(order.open()).text, 'report 3');
  assert.deepEqual(order.counts(), [3, 3]);
});

test('an unreadable or foreign draft never causes fresh production', () => {
  const order = purchase();
  order.read(order.open());
  for (const draft of ['{', ...['jobId', 'agreementHash', 'settlementId'].map(key => canonicalize({ ...order.first, [key]: 'other' }))]) {
    const session = order.open();
    session.nativeEvidenceWork.reportDraft = draft;
    assert.throws(() => order.read(session));
  }
  assert.deepEqual(order.counts(), [1, 1]);
});

test('an older order without its text never adopts a new answer as the original', () => {
  const order = purchase(), session = order.open();
  delete session.nativeEvidenceWork.reportDraft;
  assert.notDeepEqual(order.read(session), order.read(session));
  assert.equal(Object.hasOwn(session.nativeEvidenceWork, 'reportDraft'), false);
  assert.deepEqual(order.counts(), [2, 0]);
});
