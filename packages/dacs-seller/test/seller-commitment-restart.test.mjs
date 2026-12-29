import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { commitmentStore } from './helpers/commitment-command-store.mjs';

const uncertain = { code: 'operation_uncertain', status: 503 };
const stop = () => { throw new Error('TEST stop'); };
function store(t) {
  const dir = mkdtempSync(join(tmpdir(), 'TEST-commit-')), file = join(dir, 'commands.sqlite');
  let host = commitmentStore(file);
  t.after(() => { host.db.close(); rmSync(dir, { recursive: true, force: true }); });
  const reopen = () => { host.db.close(); host = commitmentStore(file); return host; };
  return { file, host, reopen };
}

test('each commitment save retains the request and its answer across a stop', async (t) => {
  const { host, reopen } = store(t);
  host.controls.prepare = stop;
  await assert.rejects(host.ask(), /TEST stop/);
  const prepared = host.row('first');
  assert.deepEqual([prepared.state, prepared.envelope, host.calls, host.envelopes], ['prepared', null, [], []]);

  const ready = reopen();
  ready.controls.dispatch = stop;
  await assert.rejects(ready.ask(), /TEST stop/);
  const pending = ready.row('first');
  assert.deepEqual([pending.state, pending.nonce, ready.envelopes], ['pending', prepared.nonce, [prepared.nonce]]);
  const started = reopen();
  started.controls.dispatch = (payload) => { started.reserve(payload); stop(); };
  await assert.rejects(started.ask(), /TEST stop/);
  assert.deepEqual(started.row('first'), pending);
  assert.deepEqual(started.envelopes, []);

  const original = reopen();
  original.db.exec(`CREATE TEMP TRIGGER stop_completion BEFORE UPDATE ON delegated_command_requests
    WHEN NEW.state = 'completed' BEGIN SELECT RAISE(ABORT, 'TEST save'); END`);
  await assert.rejects(original.ask(), { code: 'seller_command_store_unavailable' });
  assert.deepEqual(original.row('first'), pending);
  assert.deepEqual(original.effects(), []);

  const reopened = reopen();
  const answer = await reopened.askReplay();
  const saved = reopened.row('first');
  assert.deepEqual([saved.state, saved.status, saved.text, saved.peerHeader, saved.derivedHeader, saved.envelope],
    ['completed', 409, answer.text, answer.peerHeader, answer.derivedHeader, pending.envelope]);
  const next = reopen();
  next.controls.dispatch = next.finish;
  assert.deepEqual(await next.ask(), answer);
  assert.deepEqual([next.calls, next.envelopes, next.effects()], [[], [], []]);
  const done = await next.ask('next');
  assert.equal(done.status, 200);
  assert.equal(next.row('next').wireBody, pending.wireBody);
  const last = reopen();
  assert.deepEqual(await last.ask(), answer);
  assert.deepEqual(await last.ask('next'), done);
  assert.deepEqual(last.row('first'), saved);
  assert.deepEqual([last.calls, last.envelopes, last.effects()], [[], [], ['signature', 'send']]);
});

test('the first reservation waits for its saved reconciliation at each publication step', async (t) => {
  for (const result of [{ kind: 'not-published' }, { kind: 'published', attempt: null, effectState: 'no-attempt' },
    { kind: 'published', attempt: 0, effectState: 'new' }]) {
    const { host, reopen } = store(t);
    host.controls.dispatch = (payload) => { host.reserve(payload, result); stop(); };
    await assert.rejects(host.ask(), /TEST stop/);
    const restarted = reopen(), { db } = restarted;
    db.exec('UPDATE kit_reservations SET rev = 1');
    await assert.rejects(restarted.ask(), uncertain);
    db.exec('UPDATE kit_reservations SET rev = 2');
    await restarted.askReplay();
    assert.deepEqual(restarted.effects(), []);
    assert.deepEqual(JSON.parse(db.prepare('SELECT result FROM kit_reservation_results').get().result), result);
    assert.equal(db.prepare('SELECT state FROM kit_reservations').get().state, 'reserving');
  }
});

test('two processes preserve one commitment while the earlier request waits for its answer', async (t) => {
  for (const order of ['replay', 'commit']) {
    const { file, host, reopen } = store(t);
    host.controls.dispatch = (payload) => { host.reserve(payload); stop(); };
    await assert.rejects(host.ask(), /TEST stop/);
    const first = host.row('first');
    const parent = reopen(), refuse = parent.controls.answer;
    parent.controls.answer = (input) => {
      const child = fileURLToPath(new URL('./helpers/commitment-replay-process.mjs', import.meta.url));
      const result = spawnSync(process.execPath, ['--experimental-vm-modules', child, file, order], { encoding: 'utf8', timeout: 15000 });
      assert.equal(result.status, 0, result.stderr);
      return refuse(input);
    };
    if (order === 'replay') await parent.askReplay();
    else await assert.rejects(parent.ask(), ({ code, details, cause }) => {
      assert.deepEqual([code, details], ['seller_key_role_refused', 'not-live']);
      assert.deepEqual({ code: cause.code, status: cause.status }, uncertain);
      return true;
    });
    if (order === 'commit') assert.deepEqual(parent.row('first'), first);
    else assert.equal(parent.row('first').revision, first.revision + 1);
    parent.controls.dispatch = parent.finish;
    assert.equal((await parent.ask('next')).status, 200);
    assert.deepEqual(parent.envelopes, []);
    assert.deepEqual(parent.calls, ['first']);
    assert.deepEqual(parent.effects(), ['signature', 'send']);
  }
});

test('overlapping first calls share the pending commitment envelope and one saved answer', async (t) => {
  const { host, file } = store(t), other = commitmentStore(file);
  t.after(() => other.db.close());
  other.controls.dispatch = (payload) => { other.reserve(payload); stop(); };
  host.controls.current = async () => {
    assert.equal(host.row('first'), undefined);
    await assert.rejects(other.ask(), /TEST stop/);
    assert.equal(host.row('first').state, 'pending');
  };
  const [answer, joined] = await Promise.all([host.askReplay(), host.ask()]);
  assert.deepEqual(joined, answer);
  assert.deepEqual(await other.ask(), answer);
  const saved = host.row('first');
  assert.deepEqual([saved.state, saved.revision, saved.peerHeader], ['completed', 3, answer.peerHeader]);
  assert.deepEqual([host.envelopes, other.envelopes], [[], [saved.nonce]]);
  assert.deepEqual([host.calls, other.calls, host.effects()], [['first'], ['first'], []]);
});
