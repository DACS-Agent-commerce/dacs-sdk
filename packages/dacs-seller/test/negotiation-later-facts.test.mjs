import test from 'node:test';
import assert from 'node:assert/strict';
import { createTalkReservations } from '../src/dacs/negotiation/reservations.mjs';
import { createTalkStore } from '../src/dacs/negotiation/store.mjs';
import { LATER_FACTS } from '../src/dacs/negotiation/talk-schema.mjs';
import { reservedPart, start, world } from './helpers/negotiation-authority.mjs';

const ok = value => ({ ok: true, value });
const reservedWorld = t => world(t, false, undefined, true);

test('the later facts and both check records join a reserved place in one write, and only once', async t => {
  const w = await reservedWorld(t);
  assert.deepEqual(w.row.binding, reservedPart(w.live.binding));
  assert.equal(w.allowed(), false);

  assert.deepEqual(await w.admit(), ok(true));
  assert.equal(w.row.revision, 1);
  assert.deepEqual(w.row.binding, w.live.binding);
  assert.deepEqual(w.row.admission.mutual, w.live.decision.mutual);
  // The same content is accepted again and writes nothing.
  assert.deepEqual(await w.admit(), ok(true));
  assert.deepEqual(w.events, ['admit']);
  assert.equal(w.row.revision, 1);

  const { payFeeCeilingOs } = w.live.binding;
  w.live.binding.payFeeCeilingOs = '200';
  assert.equal((await w.admit()).ok, false);
  assert.equal(w.allowed(), false);
  assert.equal(w.row.binding.payFeeCeilingOs, payFeeCeilingOs);
  w.live.binding.payFeeCeilingOs = payFeeCeilingOs;
  assert.equal(w.allowed(), true);

  await w.restart();
  assert.equal(w.allowed(), true);
  assert.deepEqual(await w.admit(), ok(true));
  assert.deepEqual(w.events, ['admit']);
});

test('a failed check, a missing fact or a changed reserved value saves nothing', async t => {
  const w = await reservedWorld(t);
  const before = structuredClone(w.row);
  const refused = async name => {
    assert.equal((await w.admit()).ok, false, name);
    assert.deepEqual((await w.talk.load('seller', w.row.jobId)).record, before, name);
  };
  for (const name of LATER_FACTS) {
    const value = w.live.binding[name];
    delete w.live.binding[name];
    await refused(name);
    w.live.binding[name] = value;
  }
  const { operationId } = w.live.binding;
  w.live.binding.operationId = 'other';
  await refused('operationId');
  w.live.binding.operationId = operationId;
  const { mutual } = w.live.decision;
  w.live.decision.mutual = null;
  await refused('mutual');
  w.live.decision.mutual = mutual;
  assert.deepEqual(await w.admit(), ok(true));
});

test('a stop on either side of the write leaves all of the facts or none', async t => {
  for (const edge of ['before', 'after']) {
    const w = await reservedWorld(t);
    w.cut = edge + ' admit';
    assert.equal((await w.admit()).ok, false);
    w.cut = null;
    await w.restart();
    assert.deepEqual(w.row.binding, edge === 'after' ? w.live.binding : reservedPart(w.live.binding));
    assert.equal(w.row.admission !== undefined, edge === 'after');
    assert.deepEqual(await w.admit(), ok(true));
    assert.equal(w.row.revision, 1);
  }
});

test('the store takes the later facts only whole and with the admission, and then keeps both', async t => {
  const w = await reservedWorld(t);
  const { jobId } = w.row;
  const swap = async patch => {
    const { record } = await w.talk.load('seller', jobId);
    return (await w.talk.compareAndSwap('seller', jobId, record.revision, { ...record, ...patch, revision: record.revision + 1 })).status;
  };
  const full = structuredClone(w.live.binding);
  const { decision, facts, sessionAdmission } = structuredClone(w.live);
  const admission = { admission: facts.admission, sessionAdmission, mutual: decision.mutual };
  const { rail, ...partial } = full;
  assert.ok(rail);
  assert.equal(await swap({ binding: full }), 'corrupt');
  assert.equal(await swap({ binding: partial, admission }), 'corrupt');
  assert.equal(await swap({ binding: { ...full, wallet: 'other' }, admission }), 'corrupt');
  assert.equal(await swap({ binding: full, admission }), 'written');
  assert.equal(await swap({ binding: { ...full, item: 'other' } }), 'corrupt');
  assert.equal(await swap({ binding: reservedPart(full) }), 'corrupt');
  assert.equal(await swap({ admission: { ...admission, mutual: { ...admission.mutual, extra: true } } }), 'corrupt');
  assert.equal(await swap({ admission: undefined }), 'corrupt');
  assert.equal(await swap({}), 'written');
});

test('a place with the later facts is still the same place for its buyer after a restart', async t => {
  const w = await reservedWorld(t);
  assert.deepEqual(await w.admit(), ok(true));
  const { buyer, seller, jobId, listingPin, contextScopeHash } = w.live.binding;
  let bound = reservedPart(w.live.binding);
  const { talk } = await createTalkStore({ dataDirectory: w.dataDirectory });
  const places = createTalkReservations(() => null, { now: () => start, talk, settings: w.live.settings, settingsRevision: 'one',
    maxOpenTalks: 1, maxOpenPerBuyer: 1, readBinding: () => ok(bound), cleanup() {},
    inspect: () => ok({ noIssue: true, openAttempt: false, commitmentWork: false, payment: false }) });
  const again = { buyer, seller, jobId, listingPin, contextScopeHash, continuation: true };
  assert.deepEqual(await places.sweep(), ok({ used: 1, limit: 1 }));
  assert.equal(await places.reserveTalk(again), true);
  bound = { ...bound, session: { ...bound.session, id: 'other' } };
  assert.deepEqual(await places.reserve(again), { ok: false, code: 'changed' });
  assert.deepEqual((await talk.load('seller', jobId)).record.binding, w.live.binding);
});
