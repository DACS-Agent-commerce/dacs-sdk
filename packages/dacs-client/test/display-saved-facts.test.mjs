import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inTransaction } from './helpers/sqlite-engine-floor.mjs';
import { account, orders } from './helpers/display-orders.mjs';

const { UNAVAILABLE_DISPLAY } = await import('../src/dacs/purchase-display.mjs');

test('the public display binds a seller pin and both recorded checks to this saved order', t => {
  const w = orders(t, ':memory:'), start = w.seed('start'), pay = w.seed('pay', true);
  assert.equal(w.show(start).versionMatch.state, 'expected');
  assert.equal(w.show(start).versionMatch.admittedAt, null);
  const d = w.show(pay);
  assert.equal(d.versionMatch.state, 'matched');
  assert.equal(d.versionMatch.admittedAt, new Date(w.get(pay).state.protocol.versionAdmission.admittedAt).toISOString());
  for (const [result, evaluator, subject] of [[d.buyerAboutSeller, d.buyer, d.seller], [d.sellerAboutBuyer, d.seller, d.buyer]]) {
    assert.equal(result.evaluator, evaluator);
    assert.equal(result.subject, subject);
    assert.equal(result.result, 'passed');
    assert.ok(result.receipt);
  }
  for (const code of ['ADMISSION-NOT-LISTED', 'ADMISSION-OTHER-VERSION', 'ADMISSION-LISTED-TWICE', 'ADMISSION-LIST-UNREADABLE']) {
    const status = code === 'ADMISSION-LIST-UNREADABLE' ? 'unknown' : 'ended';
    w.checks.admission = row => row.id === pay ? { status, code } : { status: 'ok' };
    const held = w.show(pay);
    assert.equal(held.versionMatch.state, status);
    assert.equal(held.versionMatch.why, code);
    assert.deepEqual(held.actions, ['check status']);
    assert.equal(w.prompt(pay), null);
    assert.equal(w.prompt(start).step, 'Start');
  }
  w.checks.admission = () => ({ status: 'ok' });
  assert.equal(w.prompt(pay).step, 'Pay');
  w.db.prepare("UPDATE operations SET state=json_set(state,'$.protocol.versionAdmission.jobId',?) WHERE id=?")
    .run(w.get(start).terms.protocol.jobId, pay);
  assert.equal(w.show(pay).versionMatch.why, 'ADMISSION-MISSING');
  assert.equal(w.prompt(pay), null);
});

test('one committed display revision survives a concurrent event, nested read and restart', t => {
  const dir = mkdtempSync(join(tmpdir(), 'display-snapshot-')), file = join(dir, 'orders.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = orders(t, file), id = r.seed('read'), other = r.seed('other'), writer = orders(t, file);
  const before = r.show(id), token = r.ops.handoffTokenFor(id);
  const read = value => r.service.status(account, id, value, 'display');
  assert.deepEqual(read(token), before);
  assert.throws(() => read(r.ops.handoffTokenFor(other)), { code: 'not_found' });
  assert.throws(() => r.service.status('foreign', id, token, 'display'), { code: 'not_found' });
  assert.throws(() => r.service.status(account, id, token, 'raw'), { code: 'not_found' });
  r.db.exec('BEGIN');
  assert.equal(read(token), UNAVAILABLE_DISPLAY);
  assert.equal(r.prompt(id), null);
  assert.equal(inTransaction(r.db), true);
  r.db.exec('ROLLBACK');
  const current = r.checks.admission;
  r.checks.admission = row => {
    r.checks.admission = current;
    writer.ops.appendEvent(id, 'progress', {});
    return current(row);
  };
  assert.deepEqual(read(token), before);
  const after = read(token);
  assert.equal(after.revision, before.revision + 1);
  assert.deepEqual(after.review, before.review);
  assert.deepEqual(orders(t, file).show(id), after);
  r.db.prepare("UPDATE operations SET state=json_set(state,'$.protocol.notSaved',1) WHERE id=?").run(id);
  assert.equal(read(token), UNAVAILABLE_DISPLAY);
  assert.equal(r.prompt(id), null);
});

test('saved seller answers keep the date and limit used at the check and cannot replace a missing requirement', t => {
  const w = orders(t, ':memory:'), id = w.seed('pay', true);
  const day = 86400000, judgedAt = Date.parse('2026-12-24T00:00:00.000Z');
  const domain = days => ({
    claim: 'domain:example.org', standing: 'checked', controlled: true, reason: 'authenticated', decision: 'pass',
    verifiedAt: judgedAt - days * day, validUntil: judgedAt + 300 * day, limitSec: 90 * 86400,
    countsUntil: judgedAt + (90 - days) * day, fetchedAt: judgedAt - day, readFor: 'earlier',
    rules: { source: 'in-code', signedBy: null, version: 1 },
  });
  const credentials = [domain(90), domain(91), ...['error', 'indeterminate', 'fail'].map(decision =>
    ({ ...domain(1), decision, reason: 'claim-malformed' })),
  ...['listed', 'not-listed', 'not-read'].map(note => ({ standing: 'claimed', claim: 'social:example', note }))];
  w.checks.credentialsOf = () => ({ credentials, notGiven: [], judgedAt });
  const d = w.show(id);
  assert.deepEqual(d.credentials.items.map(item => item.result), ['pass', 'fail', 'error', 'indeterminate', 'fail', null, null, null]);
  assert.equal(d.credentials.items[1].reason, 'older-than-limit');
  assert.equal(d.credentials.items[1].validUntil, new Date(judgedAt - day).toISOString());
  assert.deepEqual(d.credentials.items.slice(-3).map(item => item.note), ['listed', 'not-listed', 'not-read']);
  assert.deepEqual(d.required, []);
  assert.equal(w.prompt(id).step, 'Pay');
  w.db.prepare("UPDATE operations SET terms=json_set(terms,'$.protocol.requirementHash',?) WHERE id=?").run('0'.repeat(64), id);
  assert.equal(w.show(id).required, null);
  assert.equal(w.prompt(id), null);
});
