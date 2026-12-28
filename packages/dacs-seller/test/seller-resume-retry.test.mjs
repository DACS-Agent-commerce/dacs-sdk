import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createPaymentCreateMarkers } from '../src/dacs/payment-create-markers.mjs';
import { retainedCreate as prepareCreate } from './helpers/payment-retained-create.mjs';
import { delivered, paymentStore, pending, suspended } from './helpers/payment-command-store.mjs';

const refused = { code: 'session_scope_refused', status: 403 };
const retainedCreate = host => prepareCreate(host, undefined, 'delegated');
async function unanswered(t, file) {
  const host = paymentStore(file);
  t.after(() => host.db.close());
  host.controls.dispatch = () => pending;
  await host.ask('payment', false);
  host.controls.dispatch = () => delivered;
  return host;
}

test('two processes keep both answers when a retry reads the delivery of a resume', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'TEST-commands-')), file = join(dir, 'commands.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { ask, calls, controls, db, row } = await unanswered(t, file);
  db.exec('CREATE TABLE delivery (status INTEGER, text TEXT)');
  let child, exit, opened;
  const message = () => Promise.race([once(child, 'message').then(([payload]) => payload), exit.then(() => null)]);
  try {
    controls.retained = async (pointer) => {
      child = fork(new URL('./helpers/payment-command-retry.mjs', import.meta.url), [file], { timeout: 15000 });
      exit = once(child, 'exit');
      opened = await message();
      return pointer;
    };
    controls.dispatch = () => {
      db.prepare('INSERT INTO delivery VALUES (?, ?)').run(delivered.status, delivered.text);
      return delivered;
    };
    const resume = await ask('resume');
    assert.equal(opened, 'opened');
    const reply = message();
    child.send('read');
    const result = await reply;
    assert.deepEqual(await exit, [0, null]);
    assert.deepEqual(result, { status: 200, text: row('payment').text, calls: ['payment'], envelopes: [] });
    assert.deepEqual([row('payment').state, row('resume').state], ['completed', 'completed']);
    assert.equal(JSON.parse(result.text).result.answer.delivery.status, 'delivery-ready');
    assert.deepEqual(JSON.parse(result.text).result, JSON.parse(resume.text).result);
    assert.equal((await ask('payment', false)).text, result.text);
    assert.equal(db.prepare('SELECT count(*) AS n FROM delivery').get().n, 1);
    assert.deepEqual(calls, ['payment', 'resume']);
  } finally {
    if (child?.exitCode === null && child.signalCode === null) child.kill();
    await exit;
  }
});

test('a local retry that starts during the record read keeps its payment', async (t) => {
  const { ask, calls, controls, row } = await unanswered(t);
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  let retry;
  controls.dispatch = (id) => {
    if (id !== 'payment') return delivered;
    started.resolve();
    return release.promise;
  };
  controls.retained = async (pointer) => {
    retry = ask('payment', false);
    await started.promise;
    return pointer;
  };
  try { await assert.rejects(ask('resume'), refused); }
  finally { release.resolve(delivered); await retry; }
  assert.equal(row('resume'), undefined);
  assert.equal(row('payment').state, 'completed');
  assert.deepEqual(calls, ['payment', 'payment']);
});

test('a resume checks the wire again while binding the unanswered request', async (t) => {
  const { ask, controls, envelopes, row } = await unanswered(t);
  let reads = 0;
  controls.inspect = () => ++reads === 1 ? { state: 'ended' } : { state: 'pending', leaseUntil: 10000 };
  await assert.rejects(ask('resume'), refused);
  assert.equal(row('resume'), undefined);
  assert.equal(row('payment').resumedBy, null);
  assert.equal(envelopes.length, 1);
});

test('a resume holds only the unanswered requests whose records it checked', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'TEST-commands-')), file = join(dir, 'commands.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { ask, calls, controls, envelopes, row } = await unanswered(t, file);
  const other = paymentStore(file), started = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(() => other.db.close());
  let winner;
  other.controls.dispatch = () => { started.resolve(); return release.promise; };
  controls.retained = async (pointer) => {
    winner = other.ask('winner');
    await started.promise;
    return pointer;
  };
  try { await assert.rejects(ask('next'), refused); }
  finally { release.resolve(delivered); await winner; }
  assert.equal(row('next'), undefined);
  assert.deepEqual([row('payment').resumedBy, row('winner').state, row('winner').resumedBy], ['winner', 'completed', null]);
  assert.deepEqual([calls, other.calls], [['payment'], ['winner']]);
  assert.deepEqual([envelopes.length, other.envelopes.length], [1, 1]);
});

test('a pending payment waits for its live owner to finish preparing', async t => {
  const { ask, calls, controls, row } = await unanswered(t);
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  controls.prepare = () => { started.resolve(); return release.promise; };
  const first = ask('first');
  await started.promise;
  controls.prepare = () => {};
  try {
    await assert.rejects(ask('next'), refused);
    assert.equal(row('next'), undefined);
    assert.equal(row('payment').resumedBy, 'first');
  } finally { release.resolve(); await first; }
  assert.deepEqual(calls, ['payment', 'first']);
});

test('a pending payment can pass from a prepared owner only at its initial revision', async t => {
  const { ask, calls, controls, db, row } = await unanswered(t);
  controls.prepare = () => { throw new Error('TEST awaiting envelope'); };
  await assert.rejects(ask('first'), /awaiting envelope/);
  controls.prepare = () => {};
  db.exec("UPDATE delegated_command_requests SET revision = 2 WHERE requestId = 'first'");
  const held = row('payment');
  await assert.rejects(ask('next'), refused);
  assert.deepEqual(row('payment'), held);
  assert.equal(row('next'), undefined);
  assert.deepEqual(calls, ['payment']);
});

test('a resume binds the pending payment at the revision it read', async t => {
  const { ask, calls, controls, db, row } = await unanswered(t);
  const original = row('payment');
  controls.retained = pointer => {
    db.exec("UPDATE delegated_command_requests SET revision = revision + 1 WHERE requestId = 'payment'");
    return pointer;
  };
  await assert.rejects(ask('next'), refused);
  assert.equal(row('payment').revision, original.revision + 1);
  assert.equal(row('payment').resumedBy, null);
  assert.equal(row('next'), undefined);
  assert.deepEqual(calls, ['payment']);
});

for (const stage of ['binding the payment', 'saving its envelope']) {
  test(`a resume checks the pending payment's owner when ${stage}`, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'TEST-commands-')), file = join(dir, 'commands.sqlite');
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const { ask, calls, controls, envelopes, row } = await unanswered(t, file);
    const other = paymentStore(file);
    t.after(() => other.db.close());
    const revision = row('payment').revision;
    const binding = stage === 'binding the payment';
    // The second handle binds the same pending row. Only the owner changes in the snapshot used for dispatch.
    other.controls.prepare = () => { throw new Error('TEST waiting to sign'); };
    const bind = async () => {
      await assert.rejects(other.ask('other'), /waiting to sign/);
      assert.equal(row('payment').revision, revision);
      assert.equal(row('payment').resumedBy, 'other');
    };
    if (binding) controls.retained = async pointer => { await bind(); return pointer; };
    else controls.prepare = bind;
    await assert.rejects(ask('next'), refused);
    assert.equal(row('payment').resumedBy, 'other');
    assert.equal(row('other').state, 'prepared');
    if (binding) assert.equal(row('next'), undefined);
    else assert.deepEqual([row('next').state, row('next').envelope], ['prepared', null]);
    assert.deepEqual([calls, other.calls, envelopes.length], [['payment'], [], binding ? 1 : 2]);
  });
}

const progress = { status: 200, text: '{"reason":"payment_in_progress","status":"held"}' };
async function progressOwner(t) {
  const host = paymentStore();
  t.after(() => host.db.close());
  host.controls.dispatch = () => progress;
  await host.ask('payment', false);
  assert.equal(host.row('payment').state, 'completed');
  return host;
}

for (const ending of ['expired', 'progress', 'refused']) {
  test(`one resume keeps the original progress answer after the ${ending} owner`, async t => {
    const { ask, calls, controls, db, row, reservation, envelopes } = await progressOwner(t);
    if (ending === 'expired') controls.dispatch = () => pending;
    if (ending === 'refused') controls.dispatch = () => ({ status: 409, text: '{"error":"refused"}' });
    await ask('second');
    const original = row('payment');
    assert.equal(original.resumedBy, 'second');
    if (ending !== 'expired') {
      const { requestHash } = reservation(JSON.parse(row('second').envelope).payload);
      controls.inspect = () => ({ state: 'ended', requestHash });
    }
    controls.dispatch = () => delivered;
    await assert.rejects(ask('early'));
    db.prepare("UPDATE delegated_command_requests SET expiresAt = 999 WHERE requestId = 'second'").run();
    const inspect = controls.inspect;
    controls.inspect = () => ({ ...inspect(), state: 'pending', leaseUntil: 2000 });
    await assert.rejects(ask('leased'));
    controls.inspect = inspect;
    const saved = row('second');
    for (const [field, other] of [['wireBody', '{}'], ['generation', 2], ['wireBodyHash', 'other'], ['pointer', 'other']]) {
      const change = db.prepare(`UPDATE delegated_command_requests SET ${field} = ? WHERE requestId = 'second'`);
      change.run(other);
      await assert.rejects(ask('other'), refused);
      change.run(saved[field]);
    }
    const results = await Promise.allSettled([ask('third'), ask('fourth')]);
    const accepted = results.filter(r => r.status === 'fulfilled');
    assert.equal(accepted.length, 1);
    assert.equal(accepted[0].value.status, 200);
    const winner = results[0].status === 'fulfilled' ? 'third' : 'fourth';
    assert.deepEqual({ ...row('payment') }, { ...original, resumedBy: winner });
    assert.deepEqual(calls, ['payment', 'second', winner]);
    assert.equal(envelopes.length, 3);
    await assert.rejects(ask('again'));
  });
}

test('a local call keeps its progress row while dispatch is in flight', async t => {
  const { ask, calls, controls, db, row } = await progressOwner(t);
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  controls.dispatch = () => { started.resolve(); return release.promise; };
  const second = ask('second');
  await started.promise;
  try {
    db.prepare("UPDATE delegated_command_requests SET expiresAt = 999 WHERE requestId = 'second'").run();
    await assert.rejects(ask('third'));
    assert.equal(row('payment').resumedBy, 'second');
  } finally { release.resolve(progress); await second; }
  assert.deepEqual(calls, ['payment', 'second']);
});

const uncertain = { code: 'operation_uncertain', status: 503 };
async function interrupted(t, file) {
  const host = await unanswered(t, file);
  const { ask, controls, db, row } = host;
  const expire = id => db.prepare('UPDATE delegated_command_requests SET expiresAt = 999 WHERE requestId = ?').run(id);
  controls.dispatch = () => { throw new Error('TEST before wire reservation'); };
  await assert.rejects(ask('saved'), /before wire reservation/);
  assert.equal(row('saved').state, 'pending');
  assert.equal(row('payment').state, 'resuming');
  expire('saved');
  const prepare = async id => {
    controls.prepare = () => { throw new Error('TEST before envelope'); };
    await assert.rejects(ask(id), /before envelope/);
    controls.prepare = () => {};
    assert.deepEqual([row(id).state, row(id).envelope, row('payment').resumedBy], ['prepared', null, id]);
  };
  controls.dispatch = () => delivered;
  return { ...host, expire, prepare };
}

for (const count of [1, 2]) {
  test(`an unanswered payment continues after ${count} expired preparation(s)`, async t => {
    const { ask, calls, controls, envelopes, row, expire, prepare } = await interrupted(t);
    const original = row('payment'), attempt = controls.inspect();
    for (let i = 0; i < count; i++) {
      await prepare('owner' + i);
      expire('owner' + i);
      await assert.rejects(ask('owner' + i), { code: 'peer_expired', status: 408 });
      assert.deepEqual({ ...row('payment') }, { ...original, resumedBy: 'owner' + i });
      assert.deepEqual(controls.inspect(), attempt);
    }
    assert.equal((await ask('next')).status, 200);
    assert.deepEqual({ ...row('payment') }, { ...original, resumedBy: 'next', state: 'pending' });
    assert.deepEqual(calls, ['payment', 'saved', 'next']);
    assert.equal(envelopes.length, 3);
  });
}

test('a current prepared request keeps the resuming payment', async t => {
  const { ask, prepare, row } = await interrupted(t);
  await prepare('owner');
  await assert.rejects(ask('next'), uncertain);
  assert.equal(row('next'), undefined);
  assert.equal(row('payment').resumedBy, 'owner');
});

test('a pending request with its own attempt keeps the resuming payment', async t => {
  const { ask, calls, controls, db, envelopes, expire, reservation, row } = await interrupted(t);
  db.exec("UPDATE delegated_command_requests SET expiresAt = 31000 WHERE requestId = 'saved'");
  const { requestHash } = reservation(JSON.parse(row('saved').envelope).payload);
  controls.inspect = () => ({ state: 'ended', requestHash });
  const held = [row('payment'), row('saved')];
  await assert.rejects(ask('next'), uncertain);
  assert.deepEqual([row('payment'), row('saved'), row('next')], [...held, undefined]);
  assert.deepEqual([calls, envelopes.length], [['payment', 'saved'], 2]);
  expire('saved');
  const saved = row('saved');
  assert.equal((await ask('next')).status, 200);
  assert.deepEqual({ ...row('payment') }, { ...held[0], state: 'pending', resumedBy: 'next' });
  assert.deepEqual(row('saved'), saved);
  assert.equal(row('next').state, 'completed');
  assert.deepEqual([calls, envelopes.length], [['payment', 'saved', 'next'], 3]);
});

test('two handles select one successor to an expired preparation', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'TEST-commands-')), file = join(dir, 'commands.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { ask, calls, controls, row, expire, prepare } = await interrupted(t, file);
  await prepare('owner');
  expire('owner');
  const other = paymentStore(file);
  t.after(() => other.db.close());
  const ready = Promise.withResolvers();
  let reads = 0;
  controls.retained = other.controls.retained = async pointer => {
    if (++reads === 2) ready.resolve();
    await ready.promise;
    return pointer;
  };
  const results = await Promise.allSettled([ask('one'), other.ask('two')]);
  const winner = results.findIndex(r => r.status === 'fulfilled');
  assert.notEqual(winner, -1);
  assert.equal(results[winner].value.status, 200);
  assert.equal(results[1 - winner].reason.code, refused.code);
  const names = ['one', 'two'];
  assert.equal(row('payment').resumedBy, names[winner]);
  assert.equal(row(names[1 - winner]), undefined);
  assert.deepEqual([...calls, ...other.calls], ['payment', 'saved', names[winner]]);
});

test('a resuming payment requires an intact preparation and an ended original attempt', async t => {
  const { ask, controls, db, expire, prepare, row } = await interrupted(t);
  await prepare('owner');
  expire('owner');
  const held = row('payment'), owner = row('owner'), attempt = controls.inspect();
  for (const [field, value] of [['revision', 2], ['envelope', '{}'], ['generation', 2], ['expiresAt', 'unknown'],
    ['status', 503], ['wireBodyHash', 'other'], ['pointer', 'other'], ['requestId', 'missing']]) {
    const change = db.prepare(`UPDATE delegated_command_requests SET ${field} = ? WHERE requestId = ?`);
    change.run(value, 'owner');
    await assert.rejects(ask('next'));
    assert.equal(row('next'), undefined);
    assert.deepEqual(row('payment'), held);
    change.run(owner[field], field === 'requestId' ? value : 'owner');
  }
  for (const view of [{ state: 'none' }, { ...attempt, requestHash: 'other' }, { ...attempt, state: 'pending', leaseUntil: 2000 }]) {
    controls.inspect = () => view;
    await assert.rejects(ask('next'));
    assert.equal(row('next'), undefined);
    assert.deepEqual(row('payment'), held);
  }
});

test('payment replay and readback hold an unreadable stored answer', async t => {
  const { ask, calls, controls, db, envelopes, row } = paymentStore();
  t.after(() => db.close());
  let signatures = 0;
  controls.signAnswer = () => { signatures++; return 'TEST-answer'; };
  assert.equal((await ask('payment', false)).status, 200);
  assert.equal(row('payment').state, 'completed');
  for (const text of ['{', '{"result":{"answer":[]}}']) {
    db.prepare("UPDATE delegated_command_requests SET text = ? WHERE requestId = 'payment'").run(text);
    const saved = row('payment');
    for (const replayOnly of [false, true]) {
      await assert.rejects(ask('payment', false, { replayOnly }), uncertain);
      assert.deepEqual(row('payment'), saved);
    }
  }
  assert.deepEqual([calls, envelopes.length, signatures], [['payment'], 1, 1]);
});

test('a pending proposal keeps its refusal until the exact answer can be signed', async t => {
  const { ask, calls, controls, db, envelopes, row } = paymentStore();
  t.after(() => db.close());
  const repeat = () => ask('proposal', false, { route: '/proposals' });
  controls.dispatch = () => ({ status: 422, text: '{"error":"peer_proposal_invalid"}' });
  controls.signAnswer = () => { throw new Error('TEST waiting for signature'); };
  await assert.rejects(repeat(), /waiting for signature/);
  const kept = row('proposal');
  assert.deepEqual([kept.state, kept.status, kept.peerHeader], ['pending', 422, null]);
  const update = db.prepare("UPDATE delegated_command_requests SET text = ? WHERE requestId = 'proposal'");
  const signed = [];
  controls.signAnswer = ({ text }) => { signed.push(text); return 'TEST-answer'; };
  for (const text of ['{', '{"result":{}}']) {
    update.run(text);
    await assert.rejects(repeat(), uncertain);
    assert.deepEqual({ ...row('proposal') }, { ...kept, text });
    assert.deepEqual(signed, []);
  }
  update.run(kept.text);
  assert.equal((await repeat()).text, kept.text);
  assert.equal(row('proposal').state, 'completed');
  assert.deepEqual([calls, envelopes.length, signed], [['proposal'], 1, [kept.text]]);
});

function trackedStore(t, file) {
  const host = paymentStore(file);
  t.after(() => host.db.close());
  const { controls, db, row, reservation, calls, envelopes } = host;
  const answers = [];
  controls.signAnswer = ({ status }) => { answers.push(status); return 'TEST-answer'; };
  const expire = id => db.prepare('UPDATE delegated_command_requests SET expiresAt = 999 WHERE requestId = ?').run(id);
  const reserve = (id, leaseUntil) => {
    const { requestHash } = reservation(JSON.parse(row(id).envelope).payload);
    controls.inspect = () => leaseUntil === undefined ? { state: 'ended', requestHash } : { state: 'pending', requestHash, leaseUntil };
  };
  const check = (ids, statuses) => {
    assert.deepEqual(calls, ids);
    assert.deepEqual(envelopes, ids.map(id => row(id).nonce));
    assert.deepEqual(answers, statuses);
  };
  const unchanged = async (id, error) => {
    const rows = () => db.prepare('SELECT * FROM delegated_command_requests ORDER BY requestId').all();
    const before = rows();
    await assert.rejects(host.ask(id), error);
    assert.deepEqual(rows(), before);
  };
  return { ...host, answers, check, expire, reserve, unchanged };
}

const stopAtDispatch = () => { throw new Error('TEST stopped at dispatch'); };
for (const [label, first, stop] of [
  ['unanswered', pending, 'wire'], ['progress', progress, 'wire'],
  ['unanswered', pending, 'progress'], ['suspension', suspended, 'before wire'],
]) {
  for (const count of [1, 2]) {
    test(`${label} payment continues after ${count} resume(s) ending at ${stop}`, async t => {
      const { ask, controls, check, expire, reserve, row, unchanged } = trackedStore(t);
      controls.dispatch = () => first;
      await ask('payment', false);
      const original = row('payment'), ids = ['payment'], statuses = [first.status];
      reserve('payment');
      const owners = [];
      for (let i = 0; i < count; i++) {
        const id = 'owner' + i;
        controls.dispatch = () => {
          if (stop === 'before wire') stopAtDispatch();
          reserve(id, stop === 'wire' ? 2000 : undefined);
          if (stop === 'wire') stopAtDispatch();
          return progress;
        };
        if (stop === 'progress') {
          assert.equal((await ask(id)).status, 200);
          statuses.push(200);
        } else await assert.rejects(ask(id), /stopped at dispatch/);
        ids.push(id);
        const held = row('payment');
        assert.equal(held.state, first === progress ? 'completed' : 'resuming');
        assert.equal(held.resumedBy, id);
        assert.equal(held.text, original.text);
        assert.equal(row(id).state, stop === 'progress' ? 'completed' : 'pending');
        assert.ok(row(id).envelope);
        assert.equal(row(id).pointer, held.scope);
        if (stop === 'progress') assert.ok(row(id).peerHeader && row(id).derivedHeader);
        else assert.equal(row(id).text, null);
        await unchanged('early', uncertain);
        expire(id);
        if (stop === 'wire') {
          await unchanged('leased', uncertain);
          reserve(id, 999);
        }
        owners.push(row(id));
        check(ids, statuses);
      }
      controls.dispatch = () => delivered;
      const result = await ask('next');
      assert.deepEqual(JSON.parse(result.text).result.answer, JSON.parse(delivered.text));
      assert.equal(row('next').state, 'completed');
      assert.equal(row('payment').resumedBy, 'next');
      assert.equal(row('payment').state, first === progress ? 'completed' : first === suspended ? 'resumed' : 'pending');
      assert.equal(row('payment').text, original.text);
      for (const owner of owners) assert.deepEqual(row(owner.requestId), owner);
      check([...ids, 'next'], [...statuses, 200]);
    });
  }
}

for (const count of [1, 2]) {
  test(`an elapsed original lease permits ${count} replacement preparation(s)`, async t => {
    const { ask, controls, check, expire, reserve, row, unchanged } = trackedStore(t);
    controls.dispatch = () => pending;
    await ask('payment', false);
    reserve('payment', 999);
    const attempt = controls.inspect();
    controls.dispatch = stopAtDispatch;
    await assert.rejects(ask('saved'), /stopped at dispatch/);
    await unchanged('early', uncertain);
    expire('saved');
    const held = row('payment'), saved = row('saved');
    assert.equal(held.state, 'resuming');
    assert.equal(saved.state, 'pending');
    controls.prepare = () => { throw new Error('TEST stopped at preparation'); };
    for (let i = 0; i < count; i++) {
      const id = 'prepared' + i;
      await assert.rejects(ask(id), /stopped at preparation/);
      assert.deepEqual([row(id).state, row(id).envelope], ['prepared', null]);
      assert.deepEqual({ ...row('payment') }, { ...held, resumedBy: id });
      expire(id);
    }
    assert.deepEqual(controls.inspect(), attempt);
    check(['payment', 'saved'], [503]);
    controls.prepare = () => {};
    controls.dispatch = () => delivered;
    assert.equal((await ask('next')).status, 200);
    assert.deepEqual({ ...row('payment') }, { ...held, resumedBy: 'next', state: 'pending' });
    assert.deepEqual(row('saved'), saved);
    assert.equal(row('next').state, 'completed');
    check(['payment', 'saved', 'next'], [503, 200]);
  });
}

test('two file handles take one turn after a pending owner', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'TEST-commands-')), file = join(dir, 'commands.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const first = trackedStore(t, file), second = trackedStore(t, file);
  const { ask, controls, expire, row } = first;
  controls.dispatch = () => pending;
  await ask('payment', false);
  controls.dispatch = stopAtDispatch;
  await assert.rejects(ask('owner'), /stopped at dispatch/);
  expire('owner');
  const held = row('payment'), owner = row('owner');
  const ready = Promise.withResolvers(), deliveries = [];
  let reads = 0;
  for (const host of [first, second]) {
    host.reserve('owner');
    host.controls.retained = async pointer => {
      if (++reads === 2) ready.resolve();
      await ready.promise;
      return pointer;
    };
    host.controls.dispatch = id => { deliveries.push(id); return delivered; };
  }
  const results = await Promise.allSettled([ask('one'), second.ask('two')]);
  const winner = row('payment').resumedBy, index = ['one', 'two'].indexOf(winner);
  assert.equal(results[index].value.status, 200);
  assert.equal(results[1 - index].reason.code, refused.code);
  assert.deepEqual(deliveries, [winner]);
  assert.deepEqual({ ...row('payment') }, { ...held, state: 'pending', resumedBy: winner });
  assert.deepEqual(row('owner'), owner);
  assert.equal(row(winner).state, 'completed');
  assert.equal(row(['two', 'one'][index]), undefined);
  first.check(index === 0 ? ['payment', 'owner', 'one'] : ['payment', 'owner'], index === 0 ? [503, 200] : [503]);
  second.check(index === 1 ? ['two'] : [], index === 1 ? [200] : []);
});

test('two processes resume the same pending order with one signature and one send', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'TEST-commands-')), file = join(dir, 'commands.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const host = trackedStore(t, file), { ask, controls, expire, row } = host;
  controls.dispatch = () => pending;
  await ask('payment', false);
  controls.dispatch = stopAtDispatch;
  await assert.rejects(ask('owner'), /stopped at dispatch/);
  expire('owner');
  const held = row('payment'), owner = row('owner'), scope = controls.retained();
  retainedCreate(host);

  // Both readers have the same withheld CREATE before either can take the order.
  // This process answers every broadcast, including any duplicate.
  const ready = [], sends = [], results = new Map();
  const children = ['one', 'two'].map(id => {
    const child = fork(new URL('./helpers/payment-command-resume.mjs', import.meta.url), [file, id], { timeout: 15000 });
    child.on('message', message => {
      if (message.ready) {
        ready.push(child);
        if (ready.length === 2) for (const reader of ready) reader.send('resume');
      } else if (message.send) {
        sends.push([id, message.send]);
        child.send(delivered);
      } else results.set(id, message);
    });
    return once(child, 'exit');
  });
  assert.deepEqual(await Promise.all(children), [[0, null], [0, null]]);
  assert.equal(ready.length, 2);
  const winner = row('payment').resumedBy, loser = winner === 'one' ? 'two' : 'one';
  assert.deepEqual(sends, [[winner, { signedTransaction: 'TEST-retained', txHash: scope.hash }]]);
  assert.deepEqual(results.get(winner), { status: 200, calls: [winner], envelopes: [row(winner).nonce], answers: [200] });
  assert.deepEqual(results.get(loser), { ...refused, calls: [], envelopes: [], answers: [] });
  assert.deepEqual({ ...row('payment') }, { ...held, state: 'pending', resumedBy: winner });
  assert.deepEqual(row('owner'), owner);
  assert.equal(row(winner).state, 'completed');
  assert.equal(row(loser), undefined);
});


test('a running owner keeps its row after expiry until dispatch returns', async t => {
  const { ask, controls, check, expire, reserve, row, unchanged } = trackedStore(t);
  controls.dispatch = () => pending;
  await ask('payment', false);
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  controls.dispatch = () => { started.resolve(); return release.promise; };
  const owner = ask('owner');
  await started.promise;
  try {
    expire('owner');
    reserve('owner', 999);
    await unchanged('busy', uncertain);
    assert.equal(row('payment').resumedBy, 'owner');
    check(['payment', 'owner'], [503]);
  } finally { release.resolve(pending); await owner; }
  controls.dispatch = () => delivered;
  assert.equal((await ask('next')).status, 200);
  assert.deepEqual([row('owner').state, row('payment').resumedBy, row('next').state], ['pending', 'next', 'completed']);
  check(['payment', 'owner', 'next'], [503, 503, 200]);
});

test('a held suspension requires the matching signed request and readable answer', async t => {
  const host = trackedStore(t);
  const { ask, controls, db, check, expire, reserve, row, unchanged } = host;
  controls.dispatch = () => suspended;
  await ask('payment', false);
  controls.dispatch = () => progress;
  await ask('owner');
  expire('owner');
  reserve('owner');
  const saved = row('owner');
  for (const [field, value] of [['text', '{'], ['peerHeader', null], ['derivedHeader', null], ['envelope', '{'],
    ['wireBody', '{}'], ['generation', 2], ['pointer', 'other'], ['jobId', 'other'], ['route', 'other'], ['expiresAt', 'unknown']]) {
    const set = db.prepare(`UPDATE delegated_command_requests SET ${field} = ? WHERE requestId = 'owner'`);
    set.run(value);
    await unchanged('next', refused);
    set.run(saved[field]);
  }
  check(['payment', 'owner'], [503, 200]);
  db.exec("DELETE FROM delegated_command_requests WHERE requestId = 'owner'");
  await unchanged('next', refused);
  assert.deepEqual([row('payment').state, row('payment').resumedBy], ['resuming', 'owner']);
  assert.equal(row('owner'), undefined);
  assert.deepEqual([host.calls, host.envelopes.length, host.answers], [['payment', 'owner'], 2, [503, 200]]);
});

test('the next resume reads the retained CREATE after one send', async t => {
  const { ask, controls, db, check, expire, reserve, row, unchanged } = trackedStore(t);
  controls.dispatch = () => pending;
  await ask('payment', false);
  const scope = controls.retained(), input = { jobId: row('payment').jobId, logicalAddress: scope.lane };
  const query = { ...input, expectedJournalId: scope.operationId };
  const retained = { signedTransaction: 'TEST-retained', txHash: scope.hash };
  db.exec('CREATE TABLE journal_meta (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE creates (logical_address TEXT, tx_hash TEXT, superseded_at INTEGER)');
  const markers = createPaymentCreateMarkers({ db, table: 'creates', journalId: scope.operationId });
  markers.keepPrepared(input, retained.txHash, 'delegated');
  db.prepare('INSERT INTO creates VALUES (?, ?, NULL)').run(scope.lane, retained.txHash);
  const broadcasts = [], reads = [];
  controls.retained = async () => {
    const current = await markers.readWithheldCreateScope(query);
    reads.push(current);
    return current;
  };
  const signal = new AbortController().signal;
  const send = markers.markedSend({
    activeRig: () => false, network: { assertWrite() {} }, locked: run => run(), approvalWait: signal,
    assertLiveRow: ({ txHash }) => assert.equal(txHash, retained.txHash), readTimeoutMs: 10000,
    withDeadline: run => run(signal), broadcast: value => broadcasts.push(value),
  });
  const held = { live: retained, applied: false };
  controls.dispatch = async id => {
    reserve(id);
    const { marker } = markers.sendDecision(input, held, scope, 'delegated');
    await send(retained, () => {}, input, undefined, marker);
    throw new Error('TEST stopped after send');
  };
  await assert.rejects(ask('owner'), /stopped after send/);
  expire('owner');
  await unchanged('next', refused);
  assert.deepEqual(reads, [scope, null]);
  assert.deepEqual(broadcasts, [retained]);
  assert.deepEqual(markers.sendDecision(input, held, null, 'delegated'), { readback: true });
  const marker = db.prepare('SELECT value FROM journal_meta WHERE key = ?').get('payment-create:' + scope.lane);
  assert.equal(JSON.parse(marker.value).disposition, 'sending');
  assert.equal(db.prepare('SELECT count(*) AS n FROM creates').get().n, 1);
  assert.deepEqual([row('payment').resumedBy, row('payment').state, row('owner').state], ['owner', 'resuming', 'pending']);
  check(['payment', 'owner'], [503]);
});

for (const answer of [pending, progress]) {
  test(`a replacement stops before reserving the wire after a ${answer.status} response`, async t => {
    const { ask, controls, check, expire, reserve, row, unchanged } = trackedStore(t);
    controls.dispatch = () => pending;
    await ask('payment', false);
    controls.dispatch = () => answer;
    await ask('first');
    reserve('first');
    expire('first');
    controls.dispatch = stopAtDispatch;
    await assert.rejects(ask('second'), /stopped at dispatch/);
    const held = row('payment'), first = row('first');
    assert.equal(held.resumedBy, 'second');
    await unchanged('early', uncertain);
    expire('second');
    const second = row('second');
    controls.dispatch = () => delivered;
    assert.equal((await ask('next')).status, 200);
    assert.deepEqual({ ...row('payment') }, { ...held, state: 'pending', resumedBy: 'next' });
    assert.deepEqual([row('first'), row('second')], [first, second]);
    assert.equal(row('next').state, 'completed');
    check(['payment', 'first', 'second', 'next'], [503, answer.status, 200]);
  });
}

test('a signed refusal of an unanswered payment allows the next resume', async t => {
  const { ask, controls, check, reserve, row } = trackedStore(t);
  controls.dispatch = () => pending;
  await ask('payment', false);
  controls.dispatch = () => ({ status: 409, text: '{"error":"refused"}' });
  await ask('owner');
  reserve('owner');
  const held = row('payment'), owner = row('owner');
  assert.equal(held.resumedBy, 'owner');
  assert.ok(owner.peerHeader && owner.derivedHeader);
  controls.dispatch = () => delivered;
  assert.equal((await ask('next')).status, 200);
  assert.deepEqual({ ...row('payment') }, { ...held, state: 'pending', resumedBy: 'next' });
  assert.deepEqual(row('owner'), owner);
  assert.equal(row('next').state, 'completed');
  check(['payment', 'owner', 'next'], [503, 409, 200]);
});

// The retained CREATE under the real send marks. `deliver` answers a resume by sending it.
for (const later of [[], ['suspended'], ['stopped'], ['suspended', 'stopped']]) {
  test(`a resume takes a progress answer and the signed suspension of its owner${later.length ? ` after further resumes ended ${later.join(' and ')}` : ''}`, async t => {
    const host = trackedStore(t), { ask, controls, check, expire, reserve, row, unchanged } = host;
    controls.dispatch = () => progress;
    await ask('payment', false);
    const original = row('payment'), { broadcasts, deliver } = retainedCreate(host);
    controls.dispatch = id => { reserve(id); return suspended; };
    assert.equal((await ask('owner')).status, 503);
    const ids = ['payment', 'owner'], statuses = [200, 503];
    assert.deepEqual([row('owner').state, row('owner').scope], ['suspended', row('payment').scope]);
    assert.deepEqual([row('payment').state, row('payment').resumedBy], ['completed', 'owner']);
    reserve('owner', 2000);
    await unchanged('leased', uncertain);
    reserve('owner');
    for (const end of later) {
      controls.dispatch = end === 'stopped' ? stopAtDispatch : () => suspended;
      if (end === 'stopped') await assert.rejects(ask(end), /stopped at dispatch/);
      else {
        assert.equal((await ask(end)).status, 503);
        statuses.push(503);
      }
      ids.push(end);
      assert.equal(row('payment').resumedBy, end);
      assert.deepEqual([row('owner').state, row('owner').resumedBy], end === 'stopped' ? ['resuming', end] : ['suspended', null]);
      if (end === 'stopped') {
        await unchanged('early', uncertain);
        expire(end);
      }
      assert.deepEqual(broadcasts, []);
    }
    controls.dispatch = deliver;
    assert.equal((await ask('next')).status, 200);
    assert.deepEqual({ ...row('payment') }, { ...original, scope: row('owner').scope, resumedBy: 'next' });
    assert.deepEqual([row('owner').state, row('owner').resumedBy, row('next').state], ['resumed', 'next', 'completed']);
    await unchanged('again', refused);
    check([...ids, 'next'], [...statuses, 200]);
    assert.equal(broadcasts.length, 1);
  });
}

for (const stop of ['preparation', 'dispatch']) {
  test(`a resume stays undecided until the time of an earlier refused one is over after a stop at ${stop}`, async t => {
    const host = trackedStore(t), { ask, controls, check, expire, reserve, row, unchanged } = host;
    controls.dispatch = () => pending;
    await ask('payment', false);
    const { broadcasts, deliver } = retainedCreate(host);
    controls.dispatch = id => { reserve(id); return { status: 409, text: '{"error":"refused"}' }; };
    await ask('owner');
    const ids = ['payment', 'owner'], statuses = [503, 409];
    if (stop === 'preparation') {
      controls.prepare = () => { throw new Error('TEST stopped at preparation'); };
      await assert.rejects(ask('first'), /stopped at preparation/);
      controls.prepare = () => {};
    } else {
      controls.dispatch = stopAtDispatch;
      await assert.rejects(ask('first'), /stopped at dispatch/);
      ids.push('first');
    }
    const held = row('payment');
    assert.deepEqual([held.state, held.resumedBy, row('owner').state], ['resuming', 'first', 'completed']);
    await unchanged('early', uncertain);
    expire('first');
    await unchanged('early', uncertain);
    const attempt = controls.inspect();
    controls.inspect = () => ({ ...attempt, requestHash: 'other' });
    await unchanged('unknown', refused);
    controls.inspect = () => attempt;
    expire('owner');
    check(ids, statuses);
    assert.deepEqual(broadcasts, []);
    const [owner, first] = [row('owner'), row('first')];
    controls.dispatch = deliver;
    assert.equal((await ask('next')).status, 200);
    assert.deepEqual({ ...row('payment') }, { ...held, state: 'pending', resumedBy: 'next' });
    assert.deepEqual([row('owner'), row('first'), row('next').state], [owner, first, 'completed']);
    await unchanged('again', refused);
    check([...ids, 'next'], [...statuses, 200]);
    assert.equal(broadcasts.length, 1);
  });
}

for (const [source, held] of [['a resume that stopped before the wire', 'owner'], ['the first report', 'payment']]) {
  for (const stop of ['preparation', 'dispatch']) {
    test(`a suspension of ${source} and an unanswered payment pass on together after a stop at ${stop}`, async t => {
      const host = trackedStore(t), { ask, controls, db, check, expire, reserve, row, unchanged } = host;
      const open = held === 'owner' ? 'payment' : 'second', ids = [], statuses = [503, 503];
      controls.dispatch = () => held === 'owner' ? pending : suspended;
      await ask('payment', false);
      const { broadcasts, deliver } = retainedCreate(host);
      controls.dispatch = () => held === 'owner' ? suspended : pending;
      await ask(held === 'owner' ? 'owner' : 'second', held === 'owner');
      ids.push('payment', held === 'owner' ? 'owner' : 'second');
      // The unanswered payment made the last attempt.
      reserve(open);
      assert.deepEqual([row(held).state, row(open).state, row(open).resumedBy], ['suspended', 'pending', null]);
      if (stop === 'preparation') {
        controls.prepare = () => { throw new Error('TEST stopped at preparation'); };
        await assert.rejects(ask('first'), /stopped at preparation/);
        controls.prepare = () => {};
      } else {
        controls.dispatch = stopAtDispatch;
        await assert.rejects(ask('first'), /stopped at dispatch/);
        ids.push('first');
      }
      const first = row('first');
      assert.deepEqual([row(held).state, row(held).resumedBy, row(open).resumedBy], ['resuming', 'first', 'first']);
      reserve(open, 2000);
      await unchanged('leased', uncertain);
      reserve(open);
      if (stop === 'dispatch') {
        await unchanged('early', uncertain);
        expire('first');
        first.expiresAt = 999;
      }
      const attempt = controls.inspect();
      controls.inspect = () => ({ ...attempt, requestHash: 'other' });
      await unchanged('unknown', refused);
      controls.inspect = () => attempt;
      const saved = row(open);
      db.prepare('UPDATE delegated_command_requests SET scope = NULL WHERE requestId = ?').run(open);
      await unchanged('unscoped', refused);
      db.prepare('UPDATE delegated_command_requests SET scope = ? WHERE requestId = ?').run(saved.scope, open);
      check(ids, statuses);
      assert.deepEqual(broadcasts, []);
      controls.dispatch = deliver;
      assert.equal((await ask('next')).status, 200);
      assert.deepEqual([row(held).state, row(held).resumedBy, row(open).state, row(open).resumedBy], ['resumed', 'next', 'pending', 'next']);
      assert.deepEqual([row('first'), row('next').state], [first, 'completed']);
      await unchanged('again', refused);
      check([...ids, 'next'], [...statuses, 200]);
      assert.equal(broadcasts.length, 1);
    });
  }
}

for (const answered of [true, false]) {
  test(`a lookup reports progress for a resume ${answered ? 'answered with progress' : 'without an answer'} that holds a signed suspension`, async t => {
    const host = trackedStore(t), { ask, controls, check, expire, reserve, row } = host;
    controls.dispatch = () => suspended;
    await ask('payment', false);
    const { broadcasts, deliver } = retainedCreate(host);
    controls.dispatch = id => { reserve(id); return answered ? progress : pending; };
    assert.equal((await ask('owner')).status, answered ? 200 : 503);
    assert.deepEqual([row('owner').state, row('payment').state, row('payment').resumedBy], [answered ? 'completed' : 'pending', 'resuming', 'owner']);
    controls.withheld = stillEnded => stillEnded();
    const before = [row('payment'), row('owner')];
    for (let i = 0; i < 2; i++) {
      const found = await ask('owner', false, { replayOnly: true });
      assert.equal(found.status, 200);
      assert.deepEqual(JSON.parse(found.text).result.answer, JSON.parse(progress.text));
      // Without a stored proof the mount signs the answer; it renews a stored proof that has run out.
      assert.equal(found.peerHeader, answered ? row('owner').peerHeader : null);
      assert.ok(found.derivedHeader);
    }
    assert.deepEqual([row('payment'), row('owner')], before);
    check(['payment', 'owner'], [503, answered ? 200 : 503]);
    assert.deepEqual(broadcasts, []);
    expire('owner');
    controls.dispatch = deliver;
    assert.equal((await ask('next')).status, 200);
    check(['payment', 'owner', 'next'], [503, answered ? 200 : 503, 200]);
    assert.equal(broadcasts.length, 1);
  });
}

test('a lookup of a resume without a signed suspension still reports the stop', async t => {
  const host = trackedStore(t), { ask, controls, check, reserve, row } = host;
  controls.dispatch = () => pending;
  await ask('payment', false);
  const { broadcasts } = retainedCreate(host);
  controls.dispatch = id => { reserve(id); return progress; };
  await ask('owner');
  controls.withheld = stillEnded => stillEnded();
  const before = [row('payment'), row('owner')];
  await assert.rejects(ask('owner', false, { replayOnly: true }), { code: 'seller_stopped', status: 503 });
  assert.deepEqual([row('payment'), row('owner')], before);
  check(['payment', 'owner'], [503, 200]);
  assert.deepEqual(broadcasts, []);
});

test('a suspended owner counts only with its signed suspension and the scope of the payment', async t => {
  const host = trackedStore(t), { ask, controls, db, check, reserve, row, unchanged } = host;
  controls.dispatch = () => progress;
  await ask('payment', false);
  const { broadcasts } = retainedCreate(host);
  controls.dispatch = id => { reserve(id); return suspended; };
  await ask('owner');
  const saved = row('owner');
  for (const [field, value, error] of [['scope', 'other', refused], ['scope', null, refused], ['peerHeader', null, refused], ['derivedHeader', null, refused],
    ['status', 200, refused], ['text', '{', uncertain], ['text', '{"result":{"answer":{}}}', refused], ['resumedBy', 'other', refused], ['generation', 2, refused]]) {
    const set = db.prepare(`UPDATE delegated_command_requests SET ${field} = ? WHERE requestId = 'owner'`);
    set.run(value);
    await unchanged('next', error);
    set.run(saved[field]);
  }
  check(['payment', 'owner'], [200, 503]);
  assert.deepEqual(broadcasts, []);
});
