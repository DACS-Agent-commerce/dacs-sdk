import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BASE_REQUIREMENT, identityBundleHash, sha256Hex } from '@kynesyslabs/dacs';
import { createTalkAnswers } from '../src/dacs/negotiation/answering.mjs';
import { createSellerAuthority } from '../src/dacs/negotiation/authority.mjs';
import { createTalkCheckPorts } from '../src/dacs/negotiation/check-ports.mjs';
import { lastStop } from '../src/dacs/negotiation/last-receipt.mjs';
import { provenEnd } from '../src/dacs/negotiation/proven-end.mjs';
import { TALK_OPTIONAL_FIELDS } from '../src/dacs/negotiation/talk-schema.mjs';
import { talkView } from '../src/dacs/negotiation/view.mjs';
import { controlledBinding, LOCAL, JOB as jobId, BUYER, SELLER } from './helpers/seller-key-fixture.mjs';
import { JOB as RECORD_JOB } from './helpers/protocol-fixture.mjs';
import { indexedPeer } from './helpers/seller-peer-index.mjs';

const buyer = BUYER.claim, seller = SELLER.claim;
const denied = { ok: false, code: 'denied', reason: 'The buyer is no longer allowed to continue this talk.' };
const unknown = { ok: false, code: 'unknown', reason: 'The seller cannot check the buyer right now.' };

// All checks and storage are local doubles. No listener, relay or seller program.
// `peer` gives the real reader of the other party's check record (`receiptOf`) and that record.
async function reading(t, peer) {
  const { binding } = await controlledBinding();
  const nonce = 'nonce', buyerBundle = { presentedBy: buyer, sessionNonce: nonce, claims: [] };
  const buyerBundleHash = identityBundleHash(buyerBundle);
  const challenge = { accepted: { buyerBundleText: JSON.stringify(buyerBundle), buyerBundleHash } };
  const challenges = { jobBinding: () => ({ nonce, buyerBundleHash }), retained: () => challenge, acceptedForEntry: () => true };
  const context = { input: { seller: { vetRecordRef: {} } }, vetRequirements: [{ vetRecordRef: {}, requirement: BASE_REQUIREMENT }] };
  const side = () => ({ copies: [{ receipt: { state: 'finalized' } }] });
  let failure;
  const host = {
    local: { profile: binding.profile }, readKept: () => ({ presentation: { bundle: { claims: [] } }, seller: context }),
    expectedEvaluations: () => ({ evaluations: {} }), readVetPair: () => ({ presented: {}, receiptOf: peer?.receiptOf }), ownSide: side,
    otherSide: peer ? async (rows, arrived, question, deps, receiptOf) => {
      const found = await receiptOf(peer.record);
      return { copies: found ? [{ receipt: found.receipt }] : [] };
    } : side,
    beforeSigning(id, hash) {
      assert.equal(id, jobId);
      assert.equal(hash, buyerBundleHash);
      if (failure) throw Object.assign(new Error('private details'), { code: failure });
    },
    readSavedRequest: t.mock.fn(() => ({ saved: { bytes: Buffer.from('{}'), hash: sha256Hex('{}') } })),
    decidePair: t.mock.fn(() => ({})),
  };
  const now = Date.now(), row = { jobId, binding: { buyer, seller, listingPin: {}, session: { expiresAt: now + 120_000 } },
    lastClock: now, B: now + 60_000, stopped: false, revision: 1, signatureSlots: { entry: { signature: 'saved' } }, admission: {} };
  const talk = { load: () => ({ status: 'ok', record: row }), withJob: (_, run) => run(), directoryOf: () => import.meta.dirname,
    compareAndSwap: (_, id, revision, next) => {
      assert.equal(id, jobId);
      assert.equal(revision, row.revision);
      Object.assign(row, next);
      return { status: 'written', record: row };
    } };
  const lifecycle = { load: () => ({ status: 'missing' }) };
  const wire = { now: () => now, binding, local: () => LOCAL, signer: { claim: seller }, stopped: () => false, store: { challenges } };
  const ports = createTalkCheckPorts({ talk, wire, read: () => row, records: {}, admissionRecord: () => null,
    facts: { checks: () => host, listing: { offering: { title: 'item' } }, fees: {},
      agent: { listingPin: {}, assertListingNotRevoked() {}, readPayment: () => null } } });
  assert.equal(await ports.renew(jobId), true);
  return { ports, host, row, talk, lifecycle, fail: code => { failure = code; } };
}

test("a talk reads the buyer's check record by the history of its writer and waits while the history does not hold it", async t => {
  const w = await indexedPeer(t), record = await w.create(RECORD_JOB);
  w.open();
  const { ports } = await reading(t, { record, receiptOf: one => w.receipt(one) });
  assert.equal(w.requests('getTransactionHistory').length, 1);
  assert.equal(w.verified.hash, w.fixture.signed.hash);
  const history = w.history;
  w.history = [];
  assert.equal(await ports.refresh(jobId), false);
  assert.deepEqual(ports.current(jobId), unknown);
  w.history = history;
  assert.equal(await ports.refresh(jobId), true);
});

for (const [code, refusal] of [['buyer_access_closed', denied], ['PROFILE-JOB-MISSING', denied],
  ['PROFILE-JOB-HELD', unknown], ['unexpected', unknown]]) {
  test('a signing check returns a plain refusal for ' + code, async t => {
    const { ports, host, fail } = await reading(t);
    fail(code);
    assert.deepEqual(ports.current(jobId), refusal);
    assert.equal(host.readSavedRequest.mock.callCount(), 0);
    assert.equal(host.decidePair.mock.callCount(), 0);
    if (refusal === unknown) {
      fail(null);
      assert.equal(await ports.renew(jobId), true);
      assert.equal(ports.current(jobId).ok, true);
      assert.equal(host.decidePair.mock.callCount(), 1);
    }
  });
}

test('the worker holds an unknown check and ends a denied talk without signing', async t => {
  const { ports, row, talk, lifecycle, fail } = await reading(t);
  const answers = createTalkAnswers({ ports, talk, lifecycle, wall: Date.now, signal: new AbortController().signal,
    stopped: () => false, authority: () => gate });
  const sign = t.mock.fn();
  const gate = createSellerAuthority({ talk, lifecycle, current: answers.current, read: answers.read, now: Date.now,
    effectBoundary: { signPass: sign }, effectSigner: { sign } });
  fail('PROFILE-JOB-HELD');
  await answers.processJob(jobId, { kind: 'timer' });
  assert.deepEqual(answers.current(jobId), unknown);
  assert.equal(row.terminalCause, undefined);
  fail(null);
  assert.equal(answers.current(jobId).ok, true);
  fail('buyer_access_closed');
  await answers.processJob(jobId, { kind: 'timer' });
  assert.deepEqual(answers.current(jobId), denied);
  assert.equal(row.terminalCause, 'stopped');
  assert.equal(row.stopped, true);
  assert.equal(gate.talkAllowed(jobId), false);
  for (const kind of ['turn', 'receipt', 'proof']) assert.equal(gate.terminalAllowed(jobId, kind), false);
  assert.equal(await answers.owes(row), false);
  assert.equal(sign.mock.callCount(), 0);
});

async function savedStop(t, code) {
  const { ports, row, talk, lifecycle, fail } = await reading(t);
  row.evidence = [{ kind: 'receipt' }];
  if (code) fail(code);
  else {
    const dir = await mkdtemp(join(tmpdir(), 'operator-stop-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, 'stop.json'), JSON.stringify({ jobId, kind: 'stop' }), { mode: 0o600 });
    talk.directoryOf = () => dir;
  }
  const answers = createTalkAnswers({ ports, talk, lifecycle, wall: Date.now, signal: new AbortController().signal,
    stopped: () => false });
  await answers.processJob(jobId, { kind: 'timer' });
  const saved = JSON.parse(JSON.stringify(row));
  assert.equal(saved.terminalCause, 'stopped');
  assert.equal(saved.stopped, true);
  assert.equal(TALK_OPTIONAL_FIELDS.evidence(saved.evidence), true);
  assert.deepEqual(saved.evidence[0], { kind: 'receipt' });
  assert.equal(talkView({ ...saved, evidence: undefined }, null, null, saved.lastClock).sentence, 'The talk stopped.');
  return talkView(saved, null, null, saved.lastClock);
}

test('the saved end tells a closed buyer list from the operator pressing Stop', async t => {
  assert.equal((await savedStop(t, 'buyer_access_closed')).sentence, 'Buyer access closed.');
  assert.equal((await savedStop(t)).sentence, 'The operator pressed Stop.');
});

test('a missing buyer check has its own saved explanation without exposing the check error', async t => {
  const view = await savedStop(t, 'PROFILE-JOB-MISSING');
  assert.equal(view.sentence, 'The buyer check ended or could not be verified.');
  assert.equal(view.state, 'stopped');
  assert.equal(view.next, null);
});

for (const code of ['buyer_access_closed', 'PROFILE-JOB-MISSING']) {
  test('an open talk ended by ' + code + ' owes no unsigned stop, including after restart', async t => {
    const { ports, row, talk, lifecycle, fail } = await reading(t);
    const now = row.lastClock;
    const record = { revision: 1, outbox: [], session: { status: 'open', awaitingSince: now, timeoutMs: 120_000 } };
    lifecycle.load = () => ({ status: 'ok', record });
    const answers = createTalkAnswers({ ports, talk, lifecycle, wall: () => now, signal: new AbortController().signal,
      stopped: () => false });
    fail(code);
    await answers.processJob(jobId, { kind: 'timer' });
    assert.equal(await answers.owes(row), false);
    const saved = structuredClone(row);
    assert.equal(provenEnd(saved, record, now), 'stopped');
    assert.equal(lastStop(saved, record, now), null);
    for (const evidence of [undefined, [{ kind: 'operator-stop' }]]) {
      const other = { ...saved, evidence };
      assert.equal(provenEnd(other, record, now), 'stopped');
      assert.deepEqual(lastStop(other, record, now), { id: null, kind: 'turn', bytes: null });
    }
  });
}

test('a refused terminal receipt expires and the worker releases the job', async t => {
  const { ports, row, talk, lifecycle, fail } = await reading(t);
  const channelId = 'c'.repeat(64), messageHash = 'a'.repeat(64), sequence = 2;
  let now = row.lastClock;
  Object.assign(row, { terminalCause: 'rejected', channelId, first: { [messageHash]: { verifiedAt: now } },
    processedMessages: [{ sequence, messageHash, eligibleReceipt: true }] });
  row.signatureSlots[['receipt', channelId, sequence, messageHash].join(':')] =
    { signature: 'saved', signer: seller, target: { channelId, sequence, messageHash } };
  lifecycle.load = () => ({ status: 'ok', record: { revision: 1, session: {
    status: 'rejected', lastMessageHash: messageHash, timeoutMs: 120_000 } } });
  const answers = createTalkAnswers({ ports, talk, lifecycle, wall: () => now, signal: new AbortController().signal,
    stopped: () => false, authority: () => gate });
  const gate = createSellerAuthority({ talk, lifecycle, current: answers.current, read: answers.read, now: () => now });
  fail('PROFILE-JOB-MISSING');
  await answers.processJob(jobId, { kind: 'timer' });
  assert.equal(gate.terminalAllowed(jobId, 'receipt'), false);
  assert.equal(await answers.owes(row), true);
  now = row.B + 1;
  await answers.processJob(jobId, { kind: 'timer' });
  assert.equal(await answers.owes(row), false);
  assert.equal(row.terminalCause, 'rejected');
});
