import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import assert from 'node:assert/strict';
import { baseUnits } from '@kynesyslabs/dacs/canonical';
import { contentHash } from '@kynesyslabs/dacs';
import { machine, unopened } from './helpers/negotiation-peer.mjs';
import { createDurableRfqLifecycleClient } from '@kynesyslabs/dacs/negotiate';
import { jobId } from './helpers/negotiation-gate.mjs';
import { now } from './helpers/negotiation-limits.mjs';
import { buyerTalkService } from '../src/dacs/rfq-adoption.mjs';
import { RECHECK, WITHDRAWN, WITHDRAWN_COMMITTED, view } from '../src/dacs/negotiation-view.mjs';

async function setup() {
  const s = await machine();
  const { host, live, facts, talk } = s;
  unopened(s);
  talk.slots[0].id = ['opening'];
  host.createDurableRfqLifecycleClient = createDurableRfqLifecycleClient;
  const { entry, binding, limits, operationId, accountId } = talk;
  const { listing, pin } = binding.authority.verifiedListing;
  const auth = { operationId, jobId, token: 'local' };
  const terms = { listing: pin, preparedAt: new Date(now).toISOString(),
    buyer: { accountId, wallet: '0x' + binding.buyer.split(':').at(-1) },
    seller: { claim: binding.seller, payee: '0x' + binding.seller.split(':').at(-1) },
    protocol: { jobId, partyCheck: 'two-sided', substrate: 'source-pinned-native-rfq' } };
  const row = { accountId, id: operationId, status: 'agreement_pending', kind: 'purchase', terms,
    termsHash: contentHash(terms), state: { protocol: { listing } } };
  const calls = [];
  facts.talk = null;
  s.restart();
  const ports = {
    host,
    read(id, token) { assert.equal(id, operationId); assert.equal(token, auth.token); return structuredClone(row); },
    setTalkEnd(id, job, expiresAt) {
      assert.equal(id, operationId);
      assert.equal(job, jobId);
      assert.equal(facts.talk.sessionEnd, expiresAt);
      row.expiresAt = new Date(expiresAt).toISOString();
      calls.push('end');
      return { talkEnd: facts.talk.end, expiresAt };
    },
    async entry(operation, id, gate) {
      assert.equal(operation.id, operationId);
      assert.equal(id, jobId);
      assert.ok((await gate.talkAllowed(jobId)).ok);
      calls.push('entry');
      return structuredClone(entry);
    },
  };
  host.verifyEntry = async (id, value) => {
    assert.equal(id, jobId);
    assert.deepEqual(value, entry);
    calls.push('verified');
    const before = facts.talk;
    Object.assign(before, structuredClone(talk), { revision: before.revision + 1 });
    delete before.channelId;
    delete before.openedAt;
    return { ok: true, value };
  };
  const restart = () => buyerTalkService(ports);
  return Object.assign(s, { auth, row, calls, ports, restartPath: restart, limits, live });
}

test('Start persists consent before setting the end. No session or traffic before both passes', async t => {
  const verify = t.mock.method(crypto, 'verify', () => true);
  syncBuiltinESMExports();
  t.after(() => { verify.mock.restore(); syncBuiltinESMExports(); });
  const s = await setup();
  const { auth, limits, facts, live, calls, restartPath } = s;
  const service = restartPath();
  const start = () => service.startTalk({ ...auth, limits });
  { const result = await start(); assert.equal(result.ok, true, result.code); }
  assert.deepEqual(facts.talk.limits, limits);
  assert.deepEqual(calls, ['end']);
  assert.deepEqual(s.events, []);
  { const result = await start(); assert.equal(result.ok, true, result.code); }
  assert.equal((await service.startTalk({ ...auth, limits: { ...limits, topPrice: '99' } })).ok, false);
  assert.equal((await service.talkStep({ ...auth, jobId: 'other' })).ok, false);
  live.reverse = 'deny';
  assert.equal((await service.talkStep(auth)).ok, false);
  assert.equal(calls.includes('entry'), false);
  live.reverse = 'pass';
  const step = await service.talkStep(auth);
  assert.deepEqual(step, { ok: false, code: 'unconfirmed' });
  assert.equal(facts.lifecycle.outbox.length, 1);
  assert.deepEqual(calls.slice(-2), ['entry', 'verified']);
  assert.equal(s.events.filter(event => event === 'relay').length, 1);
  assert.ok(facts.lifecycle);
  await service.talkStep(auth);
  assert.equal(calls.filter(item => item === 'entry').length, 1);
  s.restart();
  await restartPath().talkStep(auth);
  assert.equal(facts.talk.paused, true);
  assert.equal(calls.filter(item => item === 'entry').length, 1);
});

test('Consent save survives interruption before the purchase end and holds conflicting limits', async () => {
  const s = await setup();
  const { auth, limits, facts, ports, restartPath } = s;
  const end = ports.setTalkEnd;
  ports.setTalkEnd = () => { throw new Error('interrupted'); };
  await assert.rejects(restartPath().startTalk({ ...auth, limits }), /interrupted/);
  const saved = structuredClone(facts.talk);
  s.restart();
  ports.setTalkEnd = end;
  assert.equal((await restartPath().startTalk({ ...auth, limits })).ok, true);
  assert.equal(facts.talk.end, saved.end);
  assert.equal(facts.talk.paused, true);
  assert.deepEqual(s.events, []);
});

test('Only one caller may open a job and a failed entry verifier cannot open a relay', async () => {
  const s = await setup();
  const service = s.restartPath();
  await service.startTalk({ ...s.auth, limits: s.limits });
  const blocked = Promise.withResolvers(), entered = Promise.withResolvers();
  s.host.verifyEntry = async () => { entered.resolve(); await blocked.promise; return { ok: false, code: 'entry' }; };
  const first = service.talkStep(s.auth);
  await entered.promise;
  assert.deepEqual(await service.talkStep(s.auth), { ok: false, code: 'busy' });
  blocked.resolve();
  assert.equal((await first).code, 'entry');
  assert.deepEqual(s.events, []);
});

import { accepted } from './helpers/negotiation-agreement.mjs';

async function afterAccept(mode) {
  const s = await accepted(mode);
  const { host, talk, facts } = s;
  const { binding, operationId, accountId } = talk;
  const { listing, pin } = binding.authority.verifiedListing;
  const auth = { operationId, jobId, token: 'buyer' };
  const terms = { listing: pin, preparedAt: new Date(talk.terms.preparedAt).toISOString(),
    buyer: { accountId, wallet: '0x' + binding.buyer.split(':').at(-1) },
    seller: { claim: binding.seller, payee: '0x' + binding.seller.split(':').at(-1) },
    protocol: { jobId, partyCheck: 'two-sided', substrate: 'source-pinned-native-rfq' } };
  const row = { accountId, id: operationId, status: 'agreement_pending', kind: 'purchase', terms,
    expiresAt: new Date(talk.sessionEnd).toISOString(), termsHash: contentHash(terms), state: { protocol: { listing } } };
  const calls = [];
  const purchase = {
    async adopt(operation, hash) {
      assert.equal(operation.id, operationId);
      assert.equal(hash, facts.talk.plan.agreementHash);
      assert.equal(hash, contentHash(facts.lifecycle.agreement.finalized));
      assert.ok(facts.talk.closedAt);
      assert.equal(facts.lifecycle.outbox.at(-1).state, 'acknowledged');
      calls.push('adopt');
      const { amount } = facts.lifecycle.session.agreed;
      facts.talk.purchase = { jobId, operationId, agreementHash: hash };
      Object.assign(terms, { agreementHash: hash, price: { currency: 'DEM', amount, amountOs: baseUnits(amount, 9) } });
      row.termsHash = contentHash(terms);
      if (s.interrupted) throw new Error('after adoption');
      return { ok: true };
    },
    async commit(operation) {
      assert.equal(operation.termsHash, row.termsHash);
      calls.push('commit');
      row.status = 'awaiting_approval';
      return { ok: true };
    },
  };
  const serve = () => {
    const service = buyerTalkService({ host, purchase, read: () => structuredClone(row) });
    const run = (action = 'run', more) => service.talkStep({ ...auth, action, ...more });
    return Object.assign(run, { close: service.close });
  };
  // A single manual step ends its own repeats before the next program starts.
  async function step(...input) {
    const run = serve();
    try { return await run(...input); } finally { await run.close(); }
  }
  return Object.assign(s, { calls, serve, step, row, purchase });
}

for (const [code, sentence] of [['recheck', RECHECK], ['withdrawn', WITHDRAWN]]) test(`A yes on a proof that is ${code === 'recheck' ? 'out of reach' : 'gone for good'} is not signed, and the person reads why`, async () => {
  const s = await afterAccept('ask'), owed = new Map(), { host, facts } = s, read = host.readAdmission, step = s.serve();
  host.takeRecheck = id => { const code = owed.get(id); owed.delete(id); return code; };
  await s.worker.run();
  const seen = await step('status');
  assert.equal(seen.ok, true, seen.code);
  const { revision, agreementHash } = seen.value;
  assert.equal(agreementHash, facts.talk.plan.agreementHash);
  host.readAdmission = () => { owed.set(jobId, code); return { ok: false, code: 'denied' }; };
  assert.deepEqual(await step('approveAgreement', { revision, agreementHash }), { ok: false, code, sentence });
  await new Promise(resolve => setImmediate(resolve)); // Let the immediate repeat leave the job lock.
  for (let i = 0; i < 2; i++) {
    const shown = await step('status');
    assert.equal(shown.ok, true);
    assert.equal(shown.value.state, 'held');
    assert.equal(shown.value.sentence, sentence);
    assert.equal(shown.value.agreementHash, agreementHash);
    assert.equal(shown.value.question, undefined);
  }
  assert.equal(facts.talk.agreementApproval, undefined);
  assert.equal(facts.talk.plan.approvedAgreementHash, undefined);
  assert.deepEqual([facts.lifecycle.agreement, s.sent], [undefined, []]);
  // An older refusal says nothing about a later step.
  owed.set(jobId, code);
  host.readAdmission = read;
  assert.equal((await step('approveAgreement', { revision, agreementHash: '0'.repeat(64) })).code === code, false);
  assert.equal(owed.size, 0);
  await new Promise(resolve => setImmediate(resolve));
  assert.notEqual((await step('status')).value.sentence, sentence);
  await step.close();
});

for (const [code, sentence] of [['recheck', RECHECK], ['withdrawn', WITHDRAWN]]) test(`A refused Go on with ${code} shows the check sentence instead of paused`, async t => {
  const s = await afterAccept('ask'), owed = new Map(), { host } = s, step = s.serve();
  t.after(step.close);
  host.takeRecheck = id => { const held = owed.get(id); owed.delete(id); return held; };
  await s.worker.run();
  const paused = await step('pause');
  assert.equal(paused.ok, true, paused.code);
  assert.equal(paused.value.state, 'paused');
  assert.equal(s.facts.talk.paused, true);
  host.readAdmission = () => { owed.set(jobId, code); return { ok: false, code: 'denied' }; };
  assert.deepEqual(await step('goOn', { revision: paused.value.revision }), { ok: false, code, sentence });
  const shown = await step('status');
  assert.equal(shown.ok, true, shown.code);
  assert.equal(shown.value.state, 'held');
  assert.equal(shown.value.sentence, sentence);
  assert.notEqual(shown.value.sentence, 'Choose Go on to continue.');
  assert.equal(shown.value.question, undefined);
});

test('A withdrawn check after seller commitment checks the record instead of asking to buy again', () => {
  const before = view({ code: 'withdrawn' });
  assert.equal(before.state, 'held');
  assert.equal(before.sentence, WITHDRAWN);
  for (const extra of [{}, { talk: { paused: true } }, { talk: { closedAt: now }, lifecycle: { agreement: { finalized: {} } } }, { talk: { terminalCause: 'stopped' } }]) {
    const after = view({ ...extra, payment: 'committed', code: 'withdrawn' });
    assert.equal(after.state, 'held');
    assert.equal(after.sentence, WITHDRAWN_COMMITTED);
    assert.doesNotMatch(after.sentence, /cancel|start a new one/i);
    assert.match(after.sentence, /record is being checked/i);
    assert.match(after.sentence, /do not buy again yet/i);
  }
  assert.equal(view({ payment: 'committed', code: 'recheck' }).sentence, RECHECK);
  assert.equal(view({ payment: 'committed' }).state, 'committed');
});

// Deliver the final reply either between repeats or at the first scheduled repeat.
function completeWhileListening(s, elapsed) {
  let delivered = false;
  s.wire.wait = async () => {
    if (delivered) return;
    delivered = true;
    s.time += elapsed;
    await s.complete();
  };
}

for (const elapsed of [1000, 5000]) test(`A final reply after ${elapsed} ms advances the purchase once without another signature`, async t => {
  const s = await afterAccept();
  completeWhileListening(s, elapsed);
  const step = s.serve();
  t.after(step.close);
  await step();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(s.facts.talk.closedAt);
  assert.deepEqual(s.calls, ['adopt', 'commit']);
  assert.equal(s.row.status, 'awaiting_approval');
  await step('status');
  await step();
  assert.deepEqual(s.calls, ['adopt', 'commit']);
  assert.equal(s.events.filter(event => event === 'sign agreement').length, 1);
  assert.equal(s.sent.length, 1);
});

for (const [code, sentence] of [['recheck', RECHECK], ['withdrawn', WITHDRAWN]]) test(`Status shows a ${code} refusal during automatic adoption`, async t => {
  const s = await afterAccept();
  completeWhileListening(s, 1000);
  s.purchase.adopt = async () => { s.calls.push('held'); return { ok: false, code }; };
  const step = s.serve();
  t.after(step.close);
  await step();
  await new Promise(resolve => setImmediate(resolve));
  const shown = await step('status');
  assert.equal(shown.value.state, 'held');
  assert.equal(shown.value.sentence, sentence);
  assert.deepEqual(s.calls, ['held']);
  assert.equal(s.row.status, 'agreement_pending');
  assert.equal(s.events.filter(event => event === 'sign agreement').length, 1);
});

test('Status leaves a closed talk paused on restart and Go on resumes only the purchase', async t => {
  const s = await afterAccept();
  await s.worker.run();
  await s.complete();
  await s.worker.status();
  assert.ok(s.facts.talk.closedAt);
  s.restart();
  const step = s.serve();
  t.after(step.close);
  const shown = await step('status');
  assert.equal(s.facts.talk.paused, true);
  assert.deepEqual(s.calls, []);
  const resumed = await step('goOn', { revision: shown.value.revision });
  assert.equal(resumed.ok, true, resumed.code);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(s.calls, ['adopt', 'commit']);
  assert.equal(s.events.filter(event => event === 'sign agreement').length, 1);
  assert.equal(s.sent.length, 1);
});

test('The purchase dispatches only after the closed final, recovers adoption and never commits twice', async () => {
  const s = await afterAccept();
  await s.step();
  assert.deepEqual(s.calls, []);
  await s.complete();
  s.interrupted = true;
  await assert.rejects(s.step(), /after adoption/);
  assert.deepEqual(s.calls, ['adopt']);
  s.restart();
  assert.equal((await s.step()).ok, true);
  await s.step();
  assert.deepEqual(s.calls, ['adopt', 'commit']);
});

test('The purchase cannot adopt a changed final, earlier stop, lower ceiling or different purchase on restart', async () => {
  for (const change of [
    ({ lifecycle }) => { lifecycle.agreement.finalized.terms.price.amount = '99'; },
    ({ talk }) => { talk.limits.topPrice = '0.01'; },
    ({ talk }) => { talk.operationId = 'other'; },
    ({ talk }) => { talk.buyerStopped = true; },
  ]) {
    const s = await afterAccept();
    await s.worker.run();
    await s.complete();
    await s.worker.status();
    change(s.facts);
    s.restart();
    for (let i = 0; i < 2; i++) assert.equal((await s.step()).ok, false);
    assert.deepEqual(s.calls, []);
  }
});

test('A restart before entry needs a current Go on, status never sends and the original cutoff holds', async () => {
  const s = await setup();
  const { auth, limits, calls, facts, restartPath } = s;
  await restartPath().startTalk({ ...auth, limits });
  const signBy = facts.talk.signBy;
  s.restart();
  const step = restartPath().talkStep;
  const status = await step({ ...auth, action: 'status' });
  assert.equal(status.value.state, 'paused');
  assert.equal(status.value.revision.lifecycle, null);
  const resume = revision => step({ ...auth, action: 'goOn', revision });
  assert.equal((await resume({ talk: -1, lifecycle: null })).ok, false);
  // Time passes between what the user is shown and their click.
  s.time += 5;
  assert.equal((await resume(status.value.revision)).ok, true);
  assert.equal(facts.talk.paused, false);
  assert.equal(facts.talk.signBy, signBy);
  assert.deepEqual(calls, ['end']);
  s.time = signBy + 1;
  assert.equal((await step(auth)).code, 'late');
  assert.equal(facts.talk.terminalCause, 'late');
  s.restart();
  assert.equal((await restartPath().talkStep(auth)).code, 'late');
  assert.deepEqual(calls, ['end']);
  assert.deepEqual(s.events, []);
});

test('Status and invalid actions before entry never send. Stop closes only this unpaid purchase', async () => {
  const s = await setup();
  const { auth, limits, ports, calls, restartPath } = s;
  let closed = 0;
  ports.host.savedJob = () => s.facts;
  ports.unpaid = { get: () => structuredClone(s.row), transaction: run => run(), provenUnpaid: () => true };
  ports.cancel = ({ accountId, operationId }) => {
    assert.equal(accountId, s.row.accountId);
    assert.equal(operationId, s.row.id);
    closed++;
    s.row.status = 'cancelled';
    return { cancelled: true };
  };
  const path = restartPath();
  await path.startTalk({ ...auth, limits });
  await path.talkStep({ ...auth, action: 'status' });
  await path.talkStep({ ...auth, action: 'unknown' });
  assert.deepEqual(calls, ['end']);
  await path.talkStep({ ...auth, action: 'stop' });
  await restartPath().talkStep(auth);
  assert.deepEqual(calls, ['end']);
  assert.equal(closed, 1);
  assert.deepEqual(s.events, []);
});

test('only an explicit capacity refusal allows a fresh create after a missing row', async () => {
  for (const status of ['busy', 'unavailable']) {
    const s = await setup();
    const store = s.host.store.talk, create = store.create;
    let attempts = 0;
    store.create = record => ++attempts === 1 ? { status } : create(record);
    s.restart();
    const service = s.restartPath();
    const start = () => service.startTalk({ ...s.auth, limits: s.limits });
    assert.equal((await start()).code, status === 'busy' ? 'busy' : 'store');
    assert.deepEqual(s.calls, []);
    const retry = await start();
    if (status === 'busy') {
      assert.equal(retry.ok, true);
      assert.equal(attempts, 2);
      assert.deepEqual(s.calls, ['end']);
    } else {
      assert.equal(retry.code, 'missing');
      assert.equal(attempts, 1);
      assert.deepEqual(s.calls, []);
    }
  }
});
