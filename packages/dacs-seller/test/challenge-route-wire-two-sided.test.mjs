// P12a: the challenge route on the wire, composed directly (the host mounts nothing yet). Each test name is the
// card's title; nonces are random at run time, so tests compare shapes, codes and counts, never values.
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';

// The issuer and the restarted reader must load the two-sided wire before the SDK.
const privateProfile = new URL('../../../test/wire/privateProfile.mjs', import.meta.url).href;
await import(privateProfile);
await import('../src/kit-operation-guard.mjs');
const { canonicalize, sha256Hex } = await import('@kynesyslabs/dacs');
const { sellerStoreInternals } = await import('../src/dacs/seller-transport-auth.mjs');
const { savedEvaluationFor } = await import('../src/dacs/seller-context-route.mjs');
const { CHALLENGE_LIFETIME_MS, JOB, JOB2, T0, challengeWorld } = await import('./helpers/challenge-route-fixture.mjs');
const { contextWireWorld } = await import('./helpers/context-wire-world.mjs');

const REQUEST_LIFETIME_MS = 20_000;

const summary = (answer) => [answer.status, answer.body.error];

/** A refusal wrote nothing: no ledger row, no write statement, no wire journal file. */

/** The valid signed positive control for a refusal: the same world now issues exactly one challenge. */

test('challenge issue ignores delegation expiry and context requires a live delegation', async t => {
  const w = await challengeWorld(t, { challengeOnly: true });
  const delegation = w.delegationFor({ lifetimeMs: 600_000 });
  for (const options of [{ delegation }, { jobId: JOB2, delegated: false }]) {
    const answer = await w.post(await w.sign(options));
    assert.equal(answer.status, 200, answer.text);
    assert.equal(answer.body.expiresAt, T0 + CHALLENGE_LIFETIME_MS);
  }
  const thirdJob = '01J8N4YV7YVYQ4DB7M8T4C7W0E';
  const shortDelegation = w.delegationFor({ jobId: thirdJob, lifetimeMs: 120_000 });
  const issued = await w.post(await w.sign({ jobId: thirdJob, delegation: shortDelegation, lifetimeMs: REQUEST_LIFETIME_MS }));
  assert.equal(issued.status, 200, issued.text);
  assert.equal(issued.body.expiresAt, T0 + CHALLENGE_LIFETIME_MS);

  const wire = await contextWireWorld(t);
  const initialDelegation = wire.delegationFor({ lifetimeMs: 120_000 });
  const nonce = await wire.issue({ delegation: initialDelegation });
  assert.equal(wire.challengeOf(nonce).expiresAt, T0 + CHALLENGE_LIFETIME_MS);
  wire.advance(120_000);
  const expiredReq = await wire.startContext({ nonce, delegation: initialDelegation, scopeChange: (s) => { s.generatedAt = T0; } });
  const refused = await wire.post(expiredReq);
  assert.deepEqual(summary(refused), [408, 'peer_delegation_expired']);
  assert.equal(wire.rowOf(), null);
  assert.equal(wire.challengeOf(nonce).state, 'issued');
  assert.equal(wire.counts.holds.length, 0);
  const renewedDelegation = wire.delegationFor({ lifetimeMs: 600_000 });
  const renewedReq = await wire.startContext({ nonce, delegation: renewedDelegation, scopeChange: (s) => { s.generatedAt = T0; } });
  const accepted = await wire.post(renewedReq);
  assert.equal(accepted.status, 200, accepted.text);
  assert.equal(wire.rowOf()?.state, 'settled');
  assert.equal(wire.counts.holds.length, 1);
});

const otherRequirement = { requirementVersion: '1', required: [{ scheme: 'lei', verificationRequired: true }] };
const otherProfile = profile => ({ ...profile, chainIdentity: 'c'.repeat(64), pinVersion: 'alternate' });

function stopAtChallenge(code, { twoSided = true, resume = null } = {}) {
  const fixture = new URL('./helpers/challenge-route-fixture.mjs', import.meta.url);
  const child = spawnSync(process.execPath, ['--import', new URL('./helpers/kit-guard-fixture.mjs', import.meta.url).href,
    ...twoSided ? ['--import', privateProfile] : [], '--input-type=module', '-e', `
    import { writeSync } from 'node:fs';
    import { challengeWorld, CHALLENGE_PATH, JOB, JOB2 } from '${fixture.href}';
    import { savedEvaluationFor } from '${new URL('../src/dacs/seller-context-route.mjs', import.meta.url).href}';
    import { sellerStoreInternals } from '${new URL('../src/dacs/seller-transport-auth.mjs', import.meta.url).href}';
    const w = await challengeWorld({ after() {} }, { challengeOnly: true, resume: ${JSON.stringify(resume)} });
    // A restarted seller only reads what the stopped one saved.
    const answer = ${resume === null} ? await w.post(await w.sign()) : { status: 200, body: { sessionNonce: null } };
    if (answer.status !== 200) throw new Error(String(answer.status));
    function stop(job) {
      const read = savedEvaluationFor({ store: w.store, listing: w.listing, profile: w.wire.binding.profile });
      writeSync(1, JSON.stringify({ directory: w.directory, generation: w.state.generation, nonce: answer.body.sessionNonce, evaluation: read(job),
        rows: w.rows().map(row => [row.nonce, row.evaluationInputs]) }));
      process.kill(process.pid, 'SIGKILL');
    }
    ${code}
  `], { encoding: 'utf8' });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  return JSON.parse(child.stdout);
}

test('an ordinary challenge keeps its nonce without a saved evaluation after a restart', async () => {
  // This test runs the two-sided build, so an ordinary seller is stopped and started again in processes of its own.
  const { directory, generation, ...saved } = stopAtChallenge('stop(JOB);', { twoSided: false });
  assert.deepEqual([saved.evaluation, saved.rows], [null, [[saved.nonce, null]]]);
  const restarted = stopAtChallenge('stop(JOB);', { twoSided: false, resume: { directory, generation } });
  assert.deepEqual([restarted.evaluation, restarted.rows], [null, saved.rows]);
});

test('the saved evaluation reads the same challenge after a stop and refuses unavailable evidence', async t => {
  const saved = stopAtChallenge('stop(JOB);'), w = await challengeWorld(t, { resume: saved, challengeOnly: true });
  const { listing, store } = w, { profile } = w.wire.binding;
  const read = savedEvaluationFor({ store, listing, profile });
  const seller = w.seller.claim, buyer = w.buyer.claim;
  const expected = { session: { job: JOB, profile: sha256Hex(canonicalize(profile)), chain: profile.chainIdentity,
    parties: { seller, buyer, orchestrator: seller } }, evaluator: seller, subject: buyer,
    requirement: sha256Hex(canonicalize(listing.buyerRequirement)) };
  assert.deepEqual(saved.evaluation, expected);
  assert.deepEqual(read(JOB), expected);
  assert.equal(read(JOB2), null);
  const changed = { ...listing, buyerRequirement: otherRequirement };
  for (const settings of [{ listing: changed, profile }, { listing, profile: otherProfile(profile) }, { listing: changed, profile: otherProfile(profile) }]) {
    assert.deepEqual(savedEvaluationFor({ store, ...settings })(JOB), expected);
  }
  assert.deepEqual(savedEvaluationFor({ store })(JOB), expected);
  assert.equal((await w.post(await w.sign())).body.sessionNonce, saved.nonce);
  const { db } = sellerStoreInternals(store);
  const before = w.rows();
  assert.equal(before.length, 1);
  const inputs = JSON.parse(before[0].evaluationInputs);
  const replace = db.prepare('UPDATE kit_challenges SET evaluationInputs=? WHERE jobId=?');
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(`INSERT INTO kit_challenges(nonce,jobId,buyer,challengeScopeHash,issuedAt,expiresAt,state)
      SELECT ?,?,buyer,challengeScopeHash,issuedAt,expiresAt,state FROM kit_challenges WHERE nonce=?`).run('b'.repeat(64), JOB2, saved.nonce);
    assert.deepEqual(read(JOB), expected);
    assert.equal(read(JOB2), null);
    replace.run(canonicalize(inputs), JOB2);
    assert.equal(read(JOB2), null);
    replace.run(canonicalize({ ...inputs, jobId: JOB2 }), JOB2);
    assert.equal(read(JOB2).session.job, JOB2);
    replace.run(canonicalize({ ...inputs, buyerRequirement: null }), JOB);
    assert.equal(savedEvaluationFor({ store, listing: { ...listing, buyerRequirement: undefined }, profile })(JOB), null);
    assert.equal(read(JOB), null);
    replace.run(canonicalize({ ...inputs, profile: {} }), JOB);
    assert.equal(savedEvaluationFor({ store, listing, profile: {} })(JOB), null);
    assert.equal(read(JOB), null);
    for (const text of ['{', ' ' + canonicalize(inputs), canonicalize({ ...inputs, buyer: w.other.claim })]) {
      replace.run(text, JOB);
      assert.equal(read(JOB), null);
    }
    replace.run(canonicalize(inputs), JOB);
    db.prepare("UPDATE kit_challenges SET state='attempted', owner='{}' WHERE nonce=?").run(saved.nonce);
    assert.deepEqual(read(JOB), expected);
    db.prepare('UPDATE kit_challenges SET buyer=? WHERE nonce=?').run(seller, saved.nonce);
    assert.equal(read(JOB), null);
    db.prepare('UPDATE kit_challenges SET buyer=?, challengeScopeHash=NULL WHERE nonce=?').run(buyer, saved.nonce);
    assert.equal(read(JOB), null);
    db.exec('DELETE FROM kit_challenges');
    assert.equal(read(JOB), null);
    db.exec('DROP TABLE kit_challenges');
    assert.equal(read(JOB), null);
  } finally { db.exec('ROLLBACK'); }
  assert.deepEqual(w.rows(), before);
  assert.deepEqual(read(JOB), expected);
});

test('the saved evaluation keeps the issued settings across 2,000 courses of changes and restarts', async t => {
  const w = await challengeWorld(t, { challengeOnly: true });
  const answer = await w.post(await w.sign({ delegated: false }));
  assert.equal(answer.status, 200);
  const original = w.wire.binding.profile;
  const expected = savedEvaluationFor({ store: w.store })(JOB);
  assert.equal(expected.requirement, sha256Hex(canonicalize(w.listing.buyerRequirement)));
  assert.equal(expected.session.profile, sha256Hex(canonicalize(original)));
  const changed = { ...w.listing, buyerRequirement: otherRequirement }, alternate = otherProfile(original);
  for (let course = 0; course < 2000; course++) {
    let listing = w.listing, profile = original;
    for (let step = 0; step < 6; step++) {
      const change = (course >> (2 * step)) & 3;
      if (change & 1) listing = listing === changed ? w.listing : changed;
      if (change & 2) profile = profile === alternate ? original : alternate;
      if (step === course % 6) w.restart();
      assert.deepEqual(savedEvaluationFor({ store: w.store, listing, profile })(JOB), expected, `course ${course}, step ${step}`);
    }
  }
  assert.deepEqual(w.rows().map(row => row.nonce), [answer.body.sessionNonce]);
});

test('the saved evaluation stays unknown for an older row and rolls back with an interrupted issue', async t => {
  const saved = stopAtChallenge(`
    sellerStoreInternals(w.store).db.exec('ALTER TABLE kit_challenges DROP COLUMN evaluationInputs');
    w.restart();
    const { header, body, text } = await w.sign({ jobId: JOB2 });
    await w.route.challengeOnWire(w.wire, { header, body, method: 'POST', path: CHALLENGE_PATH,
      rawBody: Buffer.from(text), onOpened() {}, onIssueWithin: () => stop(JOB2) });
  `);
  const w = await challengeWorld(t, { resume: saved, challengeOnly: true });
  const read = savedEvaluationFor({ store: w.store, listing: w.listing, profile: w.wire.binding.profile });
  assert.equal(saved.evaluation?.session.job, JOB2);
  assert.equal(read(JOB), null);
  assert.equal(read(JOB2), null);
  assert.deepEqual(w.rows().map(row => row.nonce), [saved.nonce]);
  assert.equal((await w.post(await w.sign())).body.sessionNonce, saved.nonce);
  assert.equal(read(JOB), null);
  assert.equal((await w.post(await w.sign({ jobId: JOB2 }))).status, 200);
  assert.deepEqual(read(JOB2), saved.evaluation);
  assert.equal(w.rows().length, 2);
});
