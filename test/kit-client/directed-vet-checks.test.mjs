import test from 'node:test';
import assert from 'node:assert/strict';
import { world } from './directed-vet-world.mjs';

async function setup(t, journal) {
  const w = await world(':memory:', null, journal);
  t.after(() => w.db.close());
  return w;
}

async function refused(w) {
  await assert.rejects(w.context(), { code: 'credential_state_unknown' });
  for (const table of ['credential_reads', 'credential_passes', 'directed_vet_rows']) {
    assert.equal(w.db.prepare('SELECT count(*) n FROM ' + table).get().n, 0);
  }
  assert.equal(w.db.prepare('SELECT vet_operation_id FROM operations').get().vet_operation_id, null);
  assert.equal(w.get().status, 'agreement_pending');
  assert.equal(w.state.writes, 0);
}

test('only an explicit true proves control of a kept credential', async t => {
  for (const control of [{ controlled: false }, {}, { controlled: null }, { controlled: 1 }]) {
    const w = await setup(t);
    w.state.control = control;
    await refused(w);
  }
});

test('the credential reader identifies the method of a reused domain pass', async () => {
  const { readCredentials, inCodeDomainRecipe } = await import('@kynesyslabs/dacs');
  const account = 'a'.repeat(64), checkedBy = 'did:demos:agent:' + 'b'.repeat(64), at = 2000000000000;
  const presentedBy = 'did:demos:agent:' + account, claim = 'domain:example.org';
  const data = { context: 'web2.domain', hostname: 'example.org', account, recordedAt: at,
    proofUrl: 'https://example.org/.well-known/demos-cci.txt', sourceTransaction: { txHash: '1'.repeat(64), blockNumber: 1 } };
  const pass = { checkedBy, claim, method: 'demos-gcr-domain', recipeVersion: 1, recipeSource: 'in-code', account, data,
    verifiedAt: at, validUntil: at + 10000, fetchedAt: at, readFor: 'earlier', result: null };
  const bundle = { bundleVersion: '1', presentedBy, presentedAt: at, sessionNonce: ['test', 'read'].join('-'),
    claims: [{ ref: presentedBy }, { ref: claim, metadata: { demosGcrDomain: data } }] };
  const answer = await readCredentials({ jobId: 'current', checkedBy, bundle, signedBy: account,
    requiredDomainMethod: null, limits: { domain: 10, lei: 10 }, earlier: null, evaluatedAt: at + 1, acceptInCode: false },
  { listedLinks: () => [], provenLink: () => assert.fail(), savedPass: () => pass, domainRecipe: inCodeDomainRecipe(null) });
  assert.deepEqual(answer.reused, [pass]);
  assert.equal(answer.read.credentials[0].method, pass.method);
});

test('a kept credential needs a named method', async t => {
  for (const method of ['', null, undefined]) {
    const w = await setup(t);
    w.state.pass = { method };
    await refused(w);
  }
});

test('a kept credential needs a safe integer end time', async t => {
  for (const validUntil of [null, 2000000000000.5, '2000000010000', undefined, Number.MAX_SAFE_INTEGER + 1]) {
    const w = await setup(t);
    w.state.pass = { validUntil };
    await refused(w);
  }
});

async function decided(t, journal) {
  const w = await setup(t, journal);
  await assert.rejects(w.context(), { code: 'vet_signature_required' });
  return w;
}

test('job reads return null for absent and ordinary purchases', async t => {
  const w = await decided(t);
  const { jobId } = w.get().terms.protocol;
  assert.ok(w.state.presentation.accepted(jobId));
  assert.equal(w.state.presentation.accepted('f'.repeat(64)), null);
  const terms = w.get().terms;
  w.db.prepare('UPDATE operations SET terms = ?').run(JSON.stringify({ ...terms, protocol: { ...terms.protocol, partyCheck: 'ordinary' } }));
  assert.equal(w.state.presentation.accepted(jobId), null);
  await assert.rejects(w.joined.signature(w.get()), { code: 'purchase_not_open' });
});

test('job standing uses the payment clock at the time of the read', async t => {
  let at = 2000000000100;
  const w = await decided(t, { clear: true, payClock: () => at });
  at++;
  const { standingOf, walletFactsSync } = await import('../../packages/dacs-client/src/dacs/unpaid-closing.mjs');
  const op = w.get();
  assert.ok(w.state.presentation.accepted(op.terms.protocol.jobId));
  const facts = walletFactsSync(w.journal, { wallet: op.terms.buyer.wallet, claimsKey: 'claims', now: w.journal.readAt });
  assert.equal(standingOf(w.db, op.id, facts), 'unpaid');
  assert.equal(w.journal.readAt, at);
});

test('a damaged stored credential gives a plain refusal', async t => {
  const w = await setup(t);
  w.db.prepare('INSERT INTO credential_passes VALUES (?, ?, ?, ?, ?)').run('did:demos:agent:' + 'a'.repeat(64),
    'domain:example.org', 'demos-gcr-domain', w.now() + 1, '{');
  await assert.rejects(w.context(), { code: 'credential_state_unknown' });
  assert.equal(w.db.prepare('SELECT pass FROM credential_passes').get().pass, '{');
  assert.equal(w.db.prepare('SELECT vet_operation_id FROM operations').get().vet_operation_id, null);
});

async function held(w) {
  await assert.rejects(w.joined.signature(w.get(), new Uint8Array(64).fill(1)), { code: 'purchase_deadline_passed' });
  const row = JSON.parse(w.db.prepare('SELECT value FROM directed_vet_rows').get().value);
  assert.equal(row.signature, null);
  assert.equal(row.writing, false);
  assert.equal(w.state.writes, 0);
  assert.equal(w.get().status, 'agreement_pending');
}

test('a damaged challenge gives a plain refusal', async t => {
  const w = await decided(t);
  w.db.prepare('UPDATE identity_challenges SET challenge = ?').run('{');
  await held(w);
});

test('only an accepted challenge supports a signature', async t => {
  const w = await decided(t);
  w.db.prepare('UPDATE identity_challenges SET state = ?, why = ?, answer = NULL').run('failed', 'late');
  await held(w);
});

test('the latest possible time must precede the challenge deadline', async t => {
  const w = await decided(t);
  w.db.prepare('UPDATE identity_challenges SET challenge = ?').run(JSON.stringify({ until: w.now() + 10 }));
  w.state.uncertainty = 9;
  assert.match((await w.joined.signature(w.get())).message, /^dacs-composite:v1:[0-9a-f]{64}$/);
  for (const uncertainty of [10, 11]) {
    w.state.uncertainty = uncertainty;
    await held(w);
  }
});

test('the buyer expires an elapsed check only with fresh proof of no payment', async t => {
  const w = await setup(t);
  w.db.prepare('UPDATE operations SET expires_at = ?').run(new Date(w.now() - 1000).toISOString());
  w.journal.clear = false;
  await assert.rejects(w.context(), { code: 'payment_state_unknown' });
  assert.equal(w.get().status, 'agreement_pending');
  w.journal.clear = true;
  await assert.rejects(w.context(), { code: 'purchase_not_open' });
  assert.equal(w.get().status, 'expired');
  assert.equal(w.state.writes, 0);
});

test('the first decision requires the exact recipe checkpoint saved for this job', async t => {
  for (const change of ['absent', 'damaged', 'another job', 'new list', 'missing reference']) {
    const w = await setup(t);
    w.state.control = { controlled: false };
    await refused(w);
    const pin = w.get().state.protocol.recipeSnapshotHash;
    const claim = JSON.parse(w.db.prepare('SELECT claim FROM test_registry').get().claim);
    assert.equal(pin, claim.data.snapshotHash);
    if (change === 'absent') w.db.exec('DELETE FROM test_registry');
    if (change === 'damaged') w.db.exec("UPDATE test_registry SET claim = '{'");
    if (change === 'another job') {
      const { canonicalize, sha256Hex } = await import('@kynesyslabs/dacs');
      const snapshot = canonicalize({ ...JSON.parse(claim.data.snapshot), jobId: '2'.repeat(64) });
      claim.data = { snapshot, snapshotHash: sha256Hex(snapshot) };
      w.db.prepare('UPDATE test_registry SET claim = ?').run(JSON.stringify(claim));
    }
    if (change === 'new list') w.state.revision = 2;
    if (change === 'missing reference') w.db.exec("UPDATE operations SET state = json_remove(state, '$.protocol.recipeSnapshotHash')");
    delete w.state.control;
    await assert.rejects(w.context(), { code: 'registry_unknown' }, change);
    assert.equal(w.db.prepare('SELECT count(*) n FROM directed_vet_rows').get().n, 0);
    assert.equal(w.state.reads, 1);
    assert.equal(w.state.writes, 0);
    assert.equal(w.get().status, 'agreement_pending');
  }
});

test('the saved decision needs its own registry before a signature', async t => {
  const w = await decided(t);
  const row = () => JSON.parse(w.db.prepare('SELECT value FROM directed_vet_rows').get().value);
  assert.equal(row().registryHash, w.get().state.protocol.recipeSnapshotHash);
  w.db.exec('DELETE FROM test_registry');
  await assert.rejects(w.joined.signature(w.get(), new Uint8Array(64).fill(1)), { code: 'registry_unknown' });
  assert.equal(row().signature, null);
  assert.equal(w.state.writes, 0);
  assert.equal(w.get().status, 'agreement_pending');
});

test('a refused seller admission keeps the failed check and its reply together', async t => {
  const w = await setup(t);
  w.state.beforeAnswer = () => { w.state.list = []; };
  await assert.rejects(w.context(), { code: 'control-failed' });
  assert.deepEqual(w.state.answer, { refusal: 'control-failed', reply: { status: 409, code: 'context_challenge_failed' } });
  assert.deepEqual(await w.state.repeat(), w.state.answer);
  const challenge = w.db.prepare('SELECT state, why, answer FROM identity_challenges').get();
  assert.deepEqual({ ...challenge }, { state: 'failed', why: 'control-failed', answer: null });
  assert.equal(w.get().state.protocol.versionAdmission.admittedAt, undefined);
  assert.equal(w.get().status, 'cancelled');
  assert.equal(w.state.reads + w.state.writes, 0);
});

test('acceptance and seller admission roll back as one change', async t => {
  const w = await setup(t);
  w.db.exec(`CREATE TRIGGER stop_acceptance BEFORE UPDATE ON identity_challenges WHEN NEW.state = 'accepted'
    BEGIN SELECT RAISE(ABORT, 'acceptance interrupted'); END`);
  await assert.rejects(w.context(), /acceptance interrupted/);
  assert.equal(w.get().state.protocol.versionAdmission.admittedAt, undefined);
  assert.equal(w.db.prepare('SELECT state FROM identity_challenges').get().state, 'attempted');
  assert.equal(w.get().status, 'agreement_pending');
  assert.equal(w.state.reads + w.state.writes, 0);
});

test('uncertain payment at admission keeps the job open without accepting the answer', async t => {
  const w = await setup(t);
  w.state.beforeAnswer = () => { w.journal.clear = false; };
  await assert.rejects(w.context(), { code: 'payment_state_unknown' });
  assert.equal(w.get().status, 'agreement_pending');
  assert.equal(w.state.presentation.accepted(w.get().terms.protocol.jobId), null);
  assert.equal(w.get().state.protocol.versionAdmission.admittedAt, undefined);
  assert.equal(w.state.reads + w.state.writes, 0);
});
