import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { journalHolders } from '../src/wallet/journal-identity.mjs';
import { inTransaction } from './helpers/sqlite-engine-floor.mjs';
import { openIntent, prepare } from './helpers/restart-intent.mjs';

const intent = 'protocol_wallet_anchor_intent', claimed = 'protocol_wallet_anchor_claimed', cleared = 'protocol_wallet_anchor_not_issued';
const idle = { reads: 0, commitment: 0, signs: 0, sends: 0, handoffs: 0 };
const events = (w, request) => w.ops.history(request.operationId).map(e => e.type);
const plans = async w => (await w.journal.entries()).filter(([name]) => name.startsWith('sr2/adapter/')).map(([, plan]) => plan.stage);
function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'TEST-restart-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function program(t, dir, step) {
  const child = fork(new URL('./helpers/restart-intent-program.mjs', import.meta.url), [dir, step], { execArgv: [] });
  const done = once(child, 'exit');
  t.after(async () => { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); await done; });
  return {
    async next(value) {
      const answer = once(child, 'message');
      if (value) child.send(value);
      const [message] = await Promise.race([answer, done.then(([code]) => { throw new Error('program exited ' + code); })]);
      return message;
    },
    async kill(value) { child.send(value); assert.deepEqual(await done, [null, 'SIGKILL']); },
    done,
  };
}
function view(w, request, action) {
  assert.equal(w.status(request).stoppedAfterRestart, action);
  assert.equal(w.service.portalEvidence(request.operationId, request.token).stoppedAfterRestart, action);
}
async function held(w, request) {
  const before = events(w, request);
  view(w, request, 'lookAgain');
  const result = await w.service.cancel(request);
  assert.equal(result.cancelled, false);
  assert.equal(result.stoppedAfterRestart, 'lookAgain');
  assert.equal(result.operation.status, 'agreement_pending');
  view(w, request, 'lookAgain');
  assert.deepEqual(events(w, request), before);
}
async function close(w, request) {
  view(w, request, 'cancel');
  const result = await w.service.cancel(request);
  assert.equal(result.cancelled, true);
  assert.equal(result.operation.state.protocol.walletAnchor, null);
  view(w, request, 'start');
  assert.deepEqual(events(w, request).slice(-3), [intent, cleared, 'cancelled']);
  assert.deepEqual(w.counted, idle);
}

for (const step of ['intent', 'prepared', 'claimed', 'issued']) {
  test('owner review after process death at ' + step, async t => {
    const dir = directory(t), first = program(t, dir, step);
    const { request, action } = await first.next();
    assert.equal(action, 'lookAgain');
    const beforeClaim = step === 'intent' || step === 'prepared';
    const live = openIntent(dir);
    await held(live, request);
    live.close();
    await first.kill(beforeClaim ? 'stop' : 'issue');
    const w = openIntent(dir);
    assert.deepEqual(await plans(w), step === 'intent' ? [] : [step === 'issued' ? 'handoff-issued' : 'prepared']);
    assert.equal(events(w, request).at(-1), beforeClaim ? intent : claimed);
    if (beforeClaim) {
      view(w, request, 'cancel');
      await w.service.protocolRecheck(request);
      assert.equal(events(w, request).at(-1), intent);
      await close(w, request);
    } else {
      await held(w, request);
      assert.deepEqual(w.counted, { ...idle, reads: 1 });
    }
    const saved = events(w, request);
    w.close();
    const again = openIntent(dir);
    view(again, request, beforeClaim ? 'start' : 'lookAgain');
    assert.equal((await again.service.cancel(request)).cancelled, beforeClaim);
    assert.deepEqual(events(again, request), saved);
    assert.equal(again.coordinates.get(request.operationId), null);
    again.close();
  });
}

test('a prepared handoff and an owner close serialize in either order across programs', async t => {
  for (const closeFirst of [true, false]) {
    const dir = directory(t), original = program(t, dir, 'prepared');
    const { request } = await original.next();
    await original.kill('stop');
    const writer = program(t, dir, 'race'), w = openIntent(dir);
    assert.equal((await writer.next(request)).action, 'cancel');
    if (closeFirst) await close(w, request);
    const answer = await writer.next(closeFirst ? 'late' : 'issue');
    assert.deepEqual(answer, { result: closeFirst ? 'create-not-claimed' : 'issued', counted: idle });
    assert.deepEqual(await writer.done, [0, null]);
    if (closeFirst) view(w, request, 'start');
    else await held(w, request);
    assert.deepEqual(await plans(w), [closeFirst ? 'prepared' : 'handoff-issued']);
    assert.equal(events(w, request).filter(type => type === claimed).length, closeFirst ? 0 : 1);
    w.close();
  }
});

test('the intent and owner close commit together across process death', async t => {
  const dir = directory(t), first = program(t, dir, 'intent');
  const { request } = await first.next();
  await first.kill('stop');
  for (const event of [cleared, 'cancelled', 'committed']) {
    await program(t, dir, 'close-' + event).kill(request);
    const w = openIntent(dir);
    if (event === 'committed') {
      view(w, request, 'start');
      assert.deepEqual(events(w, request).slice(-3), [intent, cleared, 'cancelled']);
      assert.equal((await w.service.cancel(request)).cancelled, true);
      assert.equal(events(w, request).filter(type => type === cleared).length, 1);
    } else {
      assert.equal(events(w, request).at(-1), intent);
      assert.ok(w.row(request).state.protocol.walletAnchor);
      view(w, request, 'cancel');
    }
    w.close();
  }
});

test('only an ended holder with continuous matching intent history permits closing', async t => {
  const dir = directory(t), first = openIntent(dir, 'create'), request = first.save();
  await held(first, request);
  first.close();
  const w = openIntent(dir);
  const proof = journalHolders.get(w.journal), original = proof.holderState;
  proof.holderState = () => 'unproven';
  await held(w, request);
  proof.holderState = original;
  view(w, request, 'cancel');
  const alter = w.db.prepare('UPDATE operation_events SET data = ? WHERE type = ?');
  const saved = w.ops.history(request.operationId).at(-1).data;
  alter.run(JSON.stringify({ ...saved, logicalAddress: 'other' }), intent);
  await held(w, request);
  alter.run(JSON.stringify(saved), intent);
  const change = w.db.prepare('UPDATE operation_events SET type = ? WHERE seq = 2');
  change.run(claimed);
  await held(w, request);
  change.run('protocol_agreement_planned');
  w.db.exec('DELETE FROM operation_events WHERE seq = 2');
  await held(w, request);
  w.close();
});

test('a retained write or an unreadable journal keeps the intent open', async t => {
  const dir = directory(t), first = openIntent(dir, 'create'), request = first.save();
  await prepare(first, first.row(request));
  first.close();
  const w = openIntent(dir);
  view(w, request, 'cancel');
  const [[name, plan]] = await w.journal.entries();
  await w.journal.put(name, { ...plan, stage: 'handoff-issued' });
  await held(w, request);
  await w.journal.put(name, plan);
  const lane = 'sr2/wallet/' + JSON.stringify(['testnet', 'TEST-chain', plan.owner]);
  await w.journal.put(lane, { approved: { logicalAddress: plan.logicalAddress } });
  await held(w, request);
  await w.journal.put(lane, { signedTransaction: { content: { to: plan.nativeAddress } } });
  await held(w, request);
  await w.journal.put(lane, { signedTransaction: { content: { data: [null, { metadata: { logicalAddress: plan.logicalAddress } }] } } });
  await held(w, request);
  await w.journal.put(lane, { approved: { logicalAddress: 'other' } });
  view(w, request, 'cancel');
  const call = 'sr2/wallet/' + JSON.stringify(['testnet', 'TEST-chain', plan.owner, plan.nativeAddress]);
  await w.journal.put(call, { stage: 'key-called' });
  await held(w, request);
  w.close();
  const next = directory(t), blank = openIntent(next, 'create'), other = blank.save();
  blank.close();
  const reopened = openIntent(next);
  view(reopened, other, 'cancel');
  reopened.journal.close();
  await held(reopened, other);
  reopened.close();
});

test('a damaged saved record or a missing plan holds the order, and the refusal names the record', async t => {
  const dir = directory(t), first = openIntent(dir, 'create'), request = first.save();
  first.close();
  const warnings = [], w = openIntent(dir, 'open', { logger: { warn: (code, info) => warnings.push([code, info]) } });
  t.after(() => w.close());
  view(w, request, 'cancel');
  const name = 'eb/TEST-damaged';
  for (const bytes of ['{"content":', 'null']) {
    await w.journal.put(name, { state: 'signed', kind: 'storage', bytes: Buffer.from(bytes).toString('base64') });
    await held(w, request);
    assert.deepEqual(warnings.splice(0), [['restart_review_held', { operationId: request.operationId, errorCode: 'wallet_store_unreadable', record: name }]]);
  }
  await w.journal.put(name, { state: 'signed', kind: 'native' });
  view(w, request, 'cancel');
  w.db.exec("UPDATE operations SET state = json_remove(state, '$.protocol.planned')");
  await held(w, request);
  assert.deepEqual(warnings, []);
});

test('the journal is checked inside the closing transaction and a refused close rolls back', async t => {
  const dir = directory(t), first = openIntent(dir, 'create'), request = first.save();
  first.close();
  const w = openIntent(dir), proof = journalHolders.get(w.journal), read = proof.usage;
  let checked = false;
  proof.usage = w.journal.usage = describe => {
    if (inTransaction(w.db)) { checked = true; throw new Error('read unavailable'); }
    return read(describe);
  };
  view(w, request, 'cancel');
  assert.equal((await w.service.cancel(request)).cancelled, false);
  assert.ok(checked);
  proof.usage = w.journal.usage = read;
  w.db.exec("CREATE TRIGGER keep_open BEFORE UPDATE OF status ON operations WHEN NEW.status = 'cancelled' BEGIN SELECT RAISE(IGNORE); END");
  assert.equal((await w.service.cancel(request)).cancelled, false);
  assert.equal(events(w, request).at(-1), intent);
  assert.ok(w.row(request).state.protocol.walletAnchor);
  w.db.exec('DROP TRIGGER keep_open');
  await close(w, request);
  w.close();
});

test('the live holder rechecks one unclaimed intent after an unavailable node read', async t => {
  const w = openIntent(directory(t), 'create'), request = w.save();
  t.after(() => w.close());
  let reads = 0, checks = 0;
  await assert.rejects(prepare(w, w.row(request), async () => {
    reads++;
    throw new Error('test node unavailable');
  }));
  assert.equal(reads, 1);
  assert.equal(events(w, request).at(-1), intent);
  assert.equal((await w.service.cancel(request)).cancelled, false);
  w.protocol.recheck = row => { checks++; return row; };
  await w.service.protocolRecheck(request);
  assert.equal(checks, 1);
  assert.deepEqual(w.counted, idle);
});

test('the live holder sees no restart warning while deciding the CREATE permit', async t => {
  const w = openIntent(directory(t), 'create'), request = w.save();
  t.after(() => w.close());
  await prepare(w, w.row(request));
  assert.equal(events(w, request).at(-1), intent);
  for (const result of [w.status(request), w.service.portalEvidence(request.operationId, request.token)]) {
    assert.doesNotMatch(result.next, /earlier program|restart/i);
    if (result.protocol) assert.doesNotMatch(result.protocol.next, /earlier program|restart/i);
  }
  assert.equal((await w.service.cancel(request)).cancelled, false);
  assert.deepEqual(w.counted, idle);
});
