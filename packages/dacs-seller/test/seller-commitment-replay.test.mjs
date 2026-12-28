import assert from 'node:assert/strict';
import test from 'node:test';
import { commitmentStore, replay } from './helpers/commitment-command-store.mjs';

const uncertain = { code: 'operation_uncertain', status: 503 };

async function pending(t) {
  const host = commitmentStore();
  t.after(() => host.db.close());
  host.controls.dispatch = (payload) => { host.reserve(payload); throw new Error('TEST reserved'); };
  await assert.rejects(host.ask(), /TEST reserved/);
  host.controls.dispatch = () => replay;
  return host;
}

test('the first commitment request keeps its signed replay refusal while the next request completes', async (t) => {
  const { ask, askReplay, calls, controls, db, effects, envelopes, finish, row } = await pending(t);
  const first = row('first'), held = () => db.prepare('SELECT * FROM kit_reservations').all(), before = held();
  const answer = await askReplay();
  const saved = row('first');
  assert.deepEqual(saved, Object.assign(Object.create(null), first, { state: 'completed', ...answer, revision: first.revision + 1 }));
  assert.deepEqual(held(), before);
  assert.deepEqual(effects(), []);
  controls.dispatch = finish;
  assert.deepEqual(await ask(), answer);
  const next = await ask('next');
  assert.equal(next.status, 200);
  assert.deepEqual(await ask('next'), next);
  assert.deepEqual(await ask(), answer);
  assert.equal(row('next').wireBody, first.wireBody);
  assert.notEqual(row('next').nonce, first.nonce);
  assert.deepEqual(row('first'), saved);
  assert.deepEqual(calls, ['first', 'first', 'next']);
  assert.equal(envelopes.length, 2);
  assert.deepEqual(effects(), ['signature', 'send']);
});

test('a commitment replay waits for the same verified proposal, reservation and wire attempt', async (t) => {
  const { agent, ask, controls, db, effects, proposal, row } = await pending(t);
  const first = row('first'), view = controls.inspect();
  const unavailable = () => { throw new Error('TEST read unavailable'); };
  const held = async (label) => {
    await assert.rejects(ask(), uncertain, label);
    assert.deepEqual(row('first'), first, label);
    assert.deepEqual(effects(), []);
  };
  for (const change of [null, { stage: 'committed' }, { jobId: 'other' }, { agreementHash: 'other' },
    { transportIdentity: null }, ...['buyer', 'seller', 'jobId', 'agreementHash'].map((field) => ({
      transportIdentity: { ...proposal().transportIdentity, [field]: 'other' },
    })), { sellerContribution: null }, { sellerContribution: { signature: {} } }, { signatureCommitmentHeld: true },
    { agreementSignedProjection: {} }, { settlementBound: true }]) {
    agent.durableSessionOf = () => change && { ...proposal(), ...change };
    await held(JSON.stringify(change));
  }
  agent.durableSessionOf = unavailable;
  await held('order read');
  agent.durableSessionOf = proposal;
  for (const name of ['retainsCommitmentWork', 'holdsRecordedPayment']) {
    const read = agent[name];
    for (const testRead of [() => true, () => undefined, unavailable]) {
      agent[name] = testRead;
      await held(name);
    }
    agent[name] = read;
  }
  for (const change of [{ state: 'none' }, { state: 'completed' }, { requestHash: 'other' }, { binding: 'other' }, { attempt: 1 }]) {
    controls.inspect = () => ({ ...view, ...change });
    await held(JSON.stringify(change));
  }
  controls.inspect = unavailable;
  await held('wire read');
  controls.inspect = () => view;
  const reservation = db.prepare('SELECT * FROM kit_reservations').get();
  for (const [field, value] of [['requestHash', 'other'], ['state', 'recover'], ['rev', 1], ['operationId', 'other'],
    ['key', 'other'], ['buyer', 'other'], ['jobId', 'other'], ['route', 'other']]) {
    const set = db.prepare(`UPDATE kit_reservations SET ${field} = ?`);
    set.run(value);
    await held(field);
    set.run(reservation[field]);
  }
  db.exec('DELETE FROM kit_reservations');
  await held('reservation required');
});

test('the command preserves the wire refusal and the answer role checks', async (t) => {
  const { ask, controls, row } = await pending(t);
  const first = row('first'), role = controls.answer;
  controls.answer = () => { throw new Error('TEST signing unavailable'); };
  await assert.rejects(ask(), /TEST signing unavailable/);
  controls.answer = role;
  for (const response of [{ ...replay, status: 503 }, { status: 409, text: '{"error":"peer_operation_mismatch"}' },
    { status: 503, text: '{"error":"operation_uncertain"}' }]) {
    controls.dispatch = () => response;
    await assert.rejects(ask(), { code: 'seller_key_role_refused' });
    assert.deepEqual(row('first'), first);
  }
  controls.dispatch = () => replay;
  controls.answer = () => 'TEST-signed-refusal';
  const signed = await ask();
  assert.equal(signed.peerHeader, 'TEST-signed-refusal');
  assert.deepEqual(await ask(), signed);
});

test('the first dispatch leaves a replay pending until a repeat proves the same request', async (t) => {
  const host = commitmentStore();
  t.after(() => host.db.close());
  let signs = 0;
  const role = host.controls.answer;
  host.controls.answer = (input) => { signs++; return role(input); };
  host.controls.dispatch = (payload) => { host.reserve(payload); return replay; };
  await assert.rejects(host.ask(), uncertain);
  assert.deepEqual([host.row('first').state, signs], ['pending', 0]);
  host.controls.dispatch = () => replay;
  await host.askReplay();
  assert.deepEqual([signs, host.envelopes.length, host.effects()], [1, 1, []]);
});

test('the saved reconciliation must agree with the first journal attempt or its absence', async (t) => {
  const { ask, askReplay, controls, db, row } = await pending(t);
  const first = row('first'), view = controls.inspect();
  db.exec("UPDATE kit_reservations SET state = 'reserving'");
  const save = db.prepare('INSERT OR REPLACE INTO kit_reservation_results SELECT key, ? FROM kit_reservations');
  const absent = { state: 'none' }, unpublished = { kind: 'not-published' };
  const published = { kind: 'published', effectState: 'new', attempt: 0 };
  const noAttempt = { kind: 'published', effectState: 'no-attempt', attempt: null };
  await assert.rejects(ask(), uncertain);
  for (const [result, observed] of [[unpublished, view], [noAttempt, view], [published, absent],
    [{ ...published, kind: 'other' }, view], [{ ...published, attempt: 1 }, view], [{ ...published, effectState: 'recover' }, view],
    [{ ...noAttempt, attempt: 0 }, absent], [{ ...noAttempt, effectState: 'attempt-unresolved' }, absent],
    [{ ...noAttempt, kind: 'other' }, absent], [null, absent]]) {
    save.run(JSON.stringify(result));
    controls.inspect = () => observed;
    await assert.rejects(ask(), uncertain);
    assert.deepEqual(row('first'), first);
  }
  save.run('{');
  await assert.rejects(ask(), uncertain);
  save.run(JSON.stringify(published));
  controls.inspect = () => ({ ...view, state: 'ended' });
  await askReplay();
});

test('the replay check binds the opened request and the current leased command row', async (t) => {
  const { ask, askReplay, controls, db, row } = await pending(t);
  const first = row('first');
  for (const field of ['path', 'buyer', 'seller', 'nonce', 'bodyHash', 'jobId', 'agreementHash', 'expiresAt']) {
    controls.dispatch = (payload) => ({ ...replay, openedRequest: { ...payload, [field]: 'other' } });
    await assert.rejects(ask(), uncertain, field);
    assert.deepEqual(row('first'), first);
  }
  for (const [field, value] of [['route', 'other'], ['nonce', 'other'], ['jobId', 'other'], ['wireBodyHash', 'other'],
    ['envelope', '{}'], ['state', 'prepared'], ['revision', 3]]) {
    const set = db.prepare(`UPDATE delegated_command_requests SET ${field} = ?`);
    controls.dispatch = () => { set.run(value); return replay; };
    await assert.rejects(ask(), uncertain, field);
    set.run(first[field]);
    assert.deepEqual(row('first'), first);
  }
  controls.dispatch = () => replay;
  controls.lease = () => { throw new Error('TEST lease unavailable'); };
  await assert.rejects(ask(), { code: 'seller_command_store_unavailable' });
  assert.deepEqual(row('first'), first);
  controls.lease = undefined;
  await askReplay();
});

test('a command keeps its pending row through refusal checks and signing failures', async (t) => {
  const { ask, askReplay, controls, row } = await pending(t);
  const first = row('first'), role = controls.answer;
  for (const details of ['refusal-body-invalid', 'not-live']) {
    const error = Object.assign(new Error('TEST refusal'), { code: 'seller_key_role_refused', details });
    controls.answer = () => { throw error; };
    await assert.rejects(ask(), (caught) => caught === error);
    assert.deepEqual(row('first'), first);
  }
  controls.answer = role;
  for (const text of ['{"error":"peer_request_replayed"}', '{"error":"peer_request_replayed","message":"other"}']) {
    controls.dispatch = () => ({ status: 409, text });
    await assert.rejects(ask(), uncertain);
    assert.deepEqual(row('first'), first);
  }
  controls.dispatch = () => replay;
  await askReplay();
});

test('the stored commitment refusal requires its matching headers and body', async (t) => {
  const { ask, askReplay, calls, db, row } = await pending(t);
  const answer = await askReplay(), saved = row('first');
  const update = db.prepare('UPDATE delegated_command_requests SET peerHeader = NULL, derivedHeader = ?, text = ?');
  for (const [header, text] of [[answer.derivedHeader, answer.text], [null, answer.text], [null, '{}'], [answer.derivedHeader, replay.text]]) {
    update.run(header, text);
    await assert.rejects(ask(), uncertain);
    assert.equal(row('first').revision, saved.revision);
  }
  update.run(null, replay.text);
  await assert.rejects(ask(), { code: 'peer_request_replayed', status: 409 });
  assert.deepEqual({ ...row('first') }, { ...saved, text: replay.text, peerHeader: null, derivedHeader: null });
  assert.deepEqual(calls, ['first', 'first']);
});

test('the seller reads the proposal and journal outside the command write transaction', async (t) => {
  const { agent, askReplay, controls, db, proposal } = await pending(t);
  const reads = [], inspect = controls.inspect;
  agent.durableSessionOf = () => { reads.push(['proposal', db.isTransaction]); return proposal(); };
  controls.inspect = () => { reads.push(['journal', db.isTransaction]); return inspect(); };
  await askReplay();
  assert.deepEqual(reads, [['proposal', false], ['journal', false], ['proposal', false], ['journal', false]]);
});
