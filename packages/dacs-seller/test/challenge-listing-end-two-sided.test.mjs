// No two-sided challenge is issued outside the Listing's validity interval. The build that speaks the two-sided profile is chosen
// before the SDK is loaded. challenge-route-wire.test.mjs has the ordinary order, which is refused in the same way.
import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

await import('../../../test/wire/privateProfile.mjs');
const { challengeWorld, watchSql } = await import('./helpers/challenge-route-fixture.mjs');

const NONCE = /^[0-9a-f]{64}$/;
const summary = (answer) => [answer.status, answer.body.error];

/** A refusal wrote nothing: no ledger row, no write statement, no wire journal file. */
function assertNothingWritten(w, sql) {
  assert.equal(w.rows().length, 0, 'no ledger row');
  assert.equal(sql.writes(), 0, 'no write statement');
  assert.equal(w.journalFiles(), 0, 'no wire journal file');
}
/** The valid signed positive control for a refusal: the same world now issues exactly one challenge. */
async function assertControlIssues(w) {
  const answer = await w.post(await w.sign());
  assert.equal(answer.status, 200);
  assert.match(answer.body.sessionNonce, NONCE);
  assert.equal(w.rows().length, 1);
}

test('a challenge outside the Listing validity interval is refused with a signed context_generated_at and no write; both ends issue', async (t) => {
  for (const [label, end, step] of [['before notBefore', 'notBefore', -1], ['after notAfter', 'notAfter', 1]]) await t.test(label, async (t) => {
    const w = await challengeWorld(t);
    const sql = watchSql(t);
    w.advance(w.listing.validity[end] + step - w.state.time);
    const signed = await w.sign(), answer = await w.post(signed);
    assert.deepEqual(summary(answer), [409, 'context_generated_at']);
    await signed.verify(answer);
    assertNothingWritten(w, sql);
    w.advance(-step);
    await assertControlIssues(w);
  });
});

test('a Listing that ends while a callback stalls gets no challenge', async (t) => {
  const w = await challengeWorld(t);
  const sql = watchSql(t);
  w.advance(w.listing.validity.notAfter - w.state.time);
  const signed = await w.sign();
  let asked = 0;
  w.policy.known = async () => { asked++; w.advance(1); return true; };
  assert.deepEqual(summary(await w.post(signed)), [409, 'context_generated_at']);
  assert.equal(asked, 1);
  assertNothingWritten(w, sql);
});

/** The clock moves on by `ms` while the next issue waits for the ledger's transaction lock, after the route's own checks. */
function lockWait(t, w, ms) {
  const exec = Database.prototype.exec;
  let armed = false, waited = 0;
  w.policy.known = async () => { armed = true; return true; };
  t.mock.method(Database.prototype, 'exec', function (sql) {
    const result = exec.call(this, sql);
    if (armed && sql === 'BEGIN IMMEDIATE') { armed = false; waited++; w.advance(ms); }
    return result;
  });
  return () => waited;
}

test('a Listing that ends while the issue waits for the ledger lock gets no challenge, new or reused', async (t) => {
  await t.test('a new challenge', async (t) => {
    const w = await challengeWorld(t);
    w.advance(w.listing.validity.notAfter - w.state.time);
    const signed = await w.sign(), sql = watchSql(t), waited = lockWait(t, w, 1);
    const answer = await w.post(signed);
    assert.deepEqual(summary(answer), [409, 'context_generated_at']);
    assert.equal(answer.body.sessionNonce, undefined, 'no nonce is answered');
    await signed.verify(answer);
    assert.equal(waited(), 1);
    assertNothingWritten(w, sql);
  });
  await t.test('a kept challenge is not answered again', async (t) => {
    const w = await challengeWorld(t);
    w.advance(w.listing.validity.notAfter - w.state.time);
    await assertControlIssues(w);
    const kept = w.rows();
    const signed = await w.sign(), sql = watchSql(t), waited = lockWait(t, w, 1);
    const answer = await w.post(signed);
    assert.deepEqual(summary(answer), [409, 'context_generated_at']);
    assert.equal(answer.body.sessionNonce, undefined, 'no nonce is answered');
    await signed.verify(answer);
    assert.equal(waited(), 1);
    assert.equal(sql.writes(), 0, 'no write statement');
    assert.deepEqual(w.rows(), kept);
  });
  await t.test('a wait that ends at notAfter itself issues', async (t) => {
    const w = await challengeWorld(t);
    w.advance(w.listing.validity.notAfter - 1 - w.state.time);
    const waited = lockWait(t, w, 1);
    await assertControlIssues(w);
    assert.equal(waited(), 1);
  });
});
