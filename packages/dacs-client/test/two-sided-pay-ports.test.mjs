await import('../../../test/wire/privateProfile.mjs');
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
const { OperationError } = await import('../src/client-errors.mjs');
const { api, world } = await import('./helpers/two-sided-service.mjs');

const held = ['payment_state_unknown', api.PURCHASE_HELD];
const admission = 'this seller is no longer on your own list for this version; nothing was signed or sent';
const credential = 'the time limit of a check that you require ran out; nothing was signed or sent';
const refusals = [
  ['two_sided_check_off', api.TWO_SIDED_CHECK_OFF],
  ['purchase_not_open', 'this purchase has ended; nothing was signed or sent'],
  ['purchase_deadline_passed', "the purchase's deadline has passed or cannot be told; nothing was signed or sent"],
  ['admission_unknown', api.OWN_LIST_UNREADABLE],
  ['admission_ended', admission],
  ['admission-ended', admission],
  ['credential_state_unknown', api.CREDENTIAL_TIME_UNKNOWN],
  ['credential_out_of_date', credential],
  ['credential-ended', credential],
  ['vet_not_passed', 'both checks have not passed; nothing was signed or sent'],
];

for (const port of ['refreshCredentials', 'twoSidedStep']) {
  test(`Pay returns only public refusals for ${port}`, async t => {
    const w = world(t), logs = [];
    w.seed('awaiting_approval');
    const service = api.createPurchaseService({ ...w.options, logger: { warn: (...args) => logs.push(args) } });
    const events = () => w.db.prepare('SELECT * FROM operation_events').all();
    const before = events();
    const marker = ['made', 'up', 'session'].join('-');
    const failure = code => new OperationError(code, marker, { note: marker }, { cause: new Error(marker) });
    const plain = Object.assign(new Error(marker), { code: 'vet_not_passed' });
    const unreadable = Object.defineProperty(failure('test_failure'), 'code', { get() { throw new Error(marker); } });
    const cases = [failure('test_failure'), plain, unreadable, failure('profile_not_admitted'),
      failure('writes_stopped'), failure('constructor'), failure(held[0])].map(error => [error, held]);
    for (const pair of refusals) cases.push([failure(pair[0]), port === 'twoSidedStep' ? pair : held]);
    for (const [thrown, expected] of cases) {
      w.protocol[port] = async () => { throw thrown; };
      await assert.rejects(service.issueApprovalChallenge(w.request), error => {
        assert.ok(error instanceof OperationError);
        assert.deepEqual([error.code, error.message], expected);
        assert.notEqual(error, thrown);
        assert.equal(error.details, undefined);
        assert.equal(Object.hasOwn(error, 'cause'), false);
        assert.ok(!error.stack.includes(marker));
        return true;
      });
    }
    assert.deepEqual(logs, []);
    assert.deepEqual(events(), before);
    assert.equal(w.get().status, 'awaiting_approval');
    assert.equal(w.db.prepare('SELECT count(*) AS n FROM challenges').get().n, 0);
    assert.equal(w.coordinates.get(w.request.operationId), null);
  });
}

test('Pay needs exactly true even for an empty refresh', async t => {
  const w = world(t);
  w.seed('awaiting_approval');
  for (const value of [undefined, null, 1]) {
    w.protocol.refreshCredentials = () => Promise.resolve(value);
    await assert.rejects(w.issue(), { code: held[0], message: held[1] });
    assert.ok(!w.calls.some(([name]) => name === 'step'));
  }
  w.protocol.refreshCredentials = async () => true;
  assert.equal(await w.issue(), 'challenge-1');
  assert.equal(w.calls.filter(([name]) => name === 'step').length, 1);
});

test('Pay holds when the end cannot be read in the issue transaction', async t => {
  const w = world(t);
  const row = w.seed('awaiting_approval');
  w.beforeIssue = () => w.db.prepare("UPDATE operations SET expires_at = 'unknown' WHERE id = ?").run(row.id);
  await assert.rejects(w.issue(), { code: held[0], message: held[1] });
  assert.equal(w.challenges.length, 0);
});

test('one Pay step attempts to save only once even if issue throws', async t => {
  const w = world(t);
  w.seed('awaiting_approval');
  let calls = 0;
  w.options.challenges.issue = () => { calls++; throw new Error('test failure'); };
  w.protocol.twoSidedStep = (_, save) => w.store.transaction(w.db, () => {
    try { return save(); }
    catch { return save(); }
  });
  await assert.rejects(w.issue(), { code: held[0], message: held[1] });
  assert.equal(calls, 1);
});

test('each handout check keeps the approval unused across process death', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'TEST-checks-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [gate, refusal] of Object.entries({
    admission: 'admission_unknown', credentials: 'credential_state_unknown', time: 'payment_time_too_short',
    proof: 'payment_state_unknown', lane: 'payment_state_unknown', block: 'proof_start_unknown', ready: null,
  })) {
    const file = join(dir, gate);
    const child = fork(new URL('./helpers/handout-checks-child.mjs', import.meta.url), [file, gate], { execArgv: [] });
    let saved;
    child.on('message', data => { saved = data; });
    assert.deepEqual(await once(child, 'exit'), [null, 'SIGKILL']);
    const { id, issued, refused } = saved;
    assert.equal(issued, !refusal, gate);
    assert.equal(refused ?? null, refusal, gate);
    const w = world(t, file, { reopen: true });
    w.request = w.requestFor(id);
    assert.equal(w.get().status, refusal ? 'approved' : 'payment_handoff', gate);
    assert.equal(w.db.prepare('SELECT count(*) n FROM approvals WHERE operation_id=?').get(id).n, 1);
    assert.equal(Boolean(w.coordinates.get(id)), !refusal, gate);
    if (!refusal) assert.equal((await w.handout()).payload, null);
    assert.equal(w.ops.history(id).filter(e => e.type === 'payment_handoff').length, Number(!refusal), gate);
  }
});
