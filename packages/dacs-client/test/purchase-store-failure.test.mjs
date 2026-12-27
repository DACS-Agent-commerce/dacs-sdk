// Purchase-store faults during cancel over a host that closes payments report purchase_store_failed
// with the original cause, free nothing and leave status unchanged; payment doubts and host stops keep
// their existing answers.
import { BOUND_PIN_VERSION, signPayment } from './helpers/native-payment-relay.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/wire-client-fixture.mjs';
import { beginPayment, closePayment, signedLane } from './helpers/closing-relay.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld } = await import('./helpers/retained-native-lane-world.mjs');
const { OperationError } = await import('../src/client-errors.mjs');
const { PURCHASE_STORE_FAILED_CODE, isPurchaseStoreFailure } = await import('../src/dacs/purchase-store-failure.mjs');

const HELD = 'This payment is still unresolved. The wallet remains held.';
const LISTS = {
  claims: ['transfer-claims', 'transferClaims', 'native-transfer-claims/v1', 'claims'],
  refusals: ['refused-transfers', 'refusedTransfers', 'refused-native-transfers/v1', 'refusals'],
  cancelled: ['cancelled-payments', 'cancelledPayments', 'cancelled-native-payments/v2', 'transfers'],
};
const listKey = (w, name) => `devnet/${LISTS[name][0]}/${JSON.stringify([w.native.source.pins.network, w.native.source.pins.chainIdentity, w.wallet.address])}`;
const listOf = (name, rows) => ({ [LISTS[name][1]]: `dacs-chatgpt-plugin/${LISTS[name][2]}`, [LISTS[name][3]]: rows });
const putList = (w, name, rows) => w.durable.put(listKey(w, name), listOf(name, rows));
const cancellations = async (w) => (await w.durable.get(listKey(w, 'cancelled'))).transfers;
const cancel = (w, p) => w.service.cancel({ accountId: w.accountId, operationId: p.operationId });
const eventsOf = (w, p, type) => w.history(p).filter((event) => event.type === type);
const blocked = (w, why) => assert.rejects(w.handOff(`TEST-blocked-${why}`, { createNonce: w.chainNonce }), (error) => error?.code === 'unresolved_payment', why);

function isStoreFault(error, causePattern) {
  return error instanceof OperationError
    && error.code === PURCHASE_STORE_FAILED_CODE
    && isPurchaseStoreFailure(error)
    && /saving/i.test(error.message)
    && /held/i.test(error.message)
    && (!causePattern || causePattern.test(String(error.cause?.message ?? error.cause)));
}

async function begun(t, options = {}) {
  const relay = { read: null, close: null }, asked = [];
  const w = await retainedLaneWorld(t, standIns, {
    fileBacked: true,
    pinVersion: BOUND_PIN_VERSION,
    ownRpc: false,
    signedLane: (question) => (relay.read ?? signedLane)(w.db, question),
    closePayment: (question) => { asked.push(question); return (relay.close ?? closePayment)(w.db, question); },
    ...options,
  });
  const p = await w.issue('TEST-store-fault');
  beginPayment(w.db, p.operationId);
  const { transfer } = await signPayment(w, p);
  for (const name of Object.keys(LISTS)) await putList(w, name, []);
  return { w, p, relay, asked, transfer };
}

async function endedOnce(w, p) {
  assert.equal(w.operation(p).status, 'cancelled');
  assert.equal((await cancellations(w)).filter((entry) => entry.operationId === p.operationId).length, 1);
  assert.deepEqual([eventsOf(w, p, 'payment_close_checked').length, eventsOf(w, p, 'cancelled').length], [1, 1]);
}

test('a store failure in endClosed after the source cancels reports purchase_store_failed, keeps the wallet held, and a repeat ends it once', async (t) => {
  const { w, p } = await begun(t), rows = w.rows();
  w.db.exec("CREATE TRIGGER TEST_refuse_end BEFORE INSERT ON operation_events WHEN NEW.type = 'payment_close_checked' BEGIN SELECT RAISE(ABORT, 'TEST-end-failed'); END");
  await assert.rejects(cancel(w, p), (error) => isStoreFault(error, /TEST-end-failed/));
  assert.equal(w.rows(), rows);
  assert.equal(w.operation(p).status, 'payment_handoff');
  assert.equal((await cancellations(w)).filter((entry) => entry.operationId === p.operationId).length, 1);
  await blocked(w, 'after-end-failure');
  w.db.exec('DROP TRIGGER TEST_refuse_end');
  assert.equal((await cancel(w, p)).cancelled, true);
  await endedOnce(w, p);
});

test('a store failure in noteUsed reports purchase_store_failed, frees nothing, and a repeat records the used nonce before anything can be freed', async (t) => {
  const { w, p, relay } = await begun(t), rows = w.rows();
  relay.read = () => 'unsigned';
  w.chainNonce = p.expectedNonce;
  w.db.exec("CREATE TRIGGER TEST_refuse_note BEFORE INSERT ON operation_events WHEN NEW.type = 'cancel_deferred' BEGIN SELECT RAISE(ABORT, 'TEST-note-failed'); END");
  await assert.rejects(cancel(w, p), (error) => isStoreFault(error, /TEST-note-failed/));
  assert.equal(w.rows(), rows);
  assert.equal(w.operation(p).status, 'payment_handoff');
  await blocked(w, 'after-note-failure');
  w.db.exec('DROP TRIGGER TEST_refuse_note');
  const repeated = await cancel(w, p);
  assert.deepEqual([repeated.cancelled, repeated.message, repeated.operation.status], [false, HELD, 'payment_handoff']);
  assert.deepEqual(eventsOf(w, p, 'cancel_deferred').map((event) => event.data.usedNonce), [p.expectedNonce]);
  await blocked(w, 'after-note-repeat');
});

test('a COMMIT failure in endClosed reports purchase_store_failed, rolls back, and a repeat ends the purchase once', async (t) => {
  const { w, p } = await begun(t), rows = w.rows();
  const originalExec = w.db.exec.bind(w.db);
  let failed = false;
  w.db.exec = (sql) => {
    if (!failed && sql === 'COMMIT') {
      failed = true;
      throw Object.assign(new Error('TEST-commit-failed'), { code: 'ERR_SQLITE_ERROR', errcode: 10 });
    }
    return originalExec(sql);
  };
  try {
    await assert.rejects(cancel(w, p), (error) => isStoreFault(error, /TEST-commit-failed/));
  } finally {
    w.db.exec = originalExec;
  }
  assert.equal(failed, true);
  assert.equal(w.rows(), rows);
  assert.equal(w.operation(p).status, 'payment_handoff');
  assert.equal((await cancellations(w)).filter((entry) => entry.operationId === p.operationId).length, 1);
  assert.equal((await cancel(w, p)).cancelled, true);
  await endedOnce(w, p);
});

test('a failing approvals read inside finishPaymentClose reports purchase_store_failed regardless of error code', async (t) => {
  const { w, p, asked } = await begun(t), rows = w.rows();
  const originalPrepare = w.db.prepare.bind(w.db);
  let failed = false;
  w.db.prepare = (sql) => {
    const stmt = originalPrepare(sql);
    if (!failed && sql.includes('FROM approvals WHERE operation_id = ?')) {
      const originalGet = stmt.get.bind(stmt);
      stmt.get = (...args) => {
        if (!failed && asked.length > 0) {
          failed = true;
          throw new OperationError('payment_recovery_uncertain', 'TEST-approval-read-failed');
        }
        return originalGet(...args);
      };
    }
    return stmt;
  };
  try {
    await assert.rejects(cancel(w, p), (error) => isStoreFault(error, /TEST-approval-read-failed/));
  } finally {
    w.db.prepare = originalPrepare;
  }
  assert.equal(failed, true);
  assert.equal(w.rows(), rows);
  assert.equal((await cancel(w, p)).cancelled, true);
  await endedOnce(w, p);
});

test('a failing coordinates read in assertBoundDomain reports purchase_store_failed', async (t) => {
  const { w, p } = await begun(t), rows = w.rows();
  const originalGet = w.coordinates.get;
  let calls = 0;
  w.coordinates.get = (id) => {
    calls += 1;
    if (calls === 2) throw Object.assign(new Error('TEST-paidsofar-read'), { code: 'ERR_SQLITE_ERROR', errcode: 5 });
    return originalGet(id);
  };
  try {
    await assert.rejects(cancel(w, p), (error) => isStoreFault(error, /TEST-paidsofar-read/));
  } finally {
    w.coordinates.get = originalGet;
  }
  assert.equal(w.rows(), rows);
});

test('a failing payment_nonce_used insert in askSource or refusedHandoff reports purchase_store_failed', async (t) => {
  await t.test('askSource', async (t) => {
    const { w, p } = await begun(t), rows = w.rows();
    w.chainNonce = p.expectedNonce;
    w.db.exec("CREATE TRIGGER TEST_refuse_used BEFORE INSERT ON operation_events WHEN NEW.type = 'payment_nonce_used' BEGIN SELECT RAISE(ABORT, 'TEST-asksource-used'); END");
    await assert.rejects(cancel(w, p), (error) => isStoreFault(error, /TEST-asksource-used/));
    w.db.exec('DROP TRIGGER TEST_refuse_used');
    assert.equal(w.rows(), rows);
  });

  await t.test('refusedHandoff', async (t) => {
    const { w, p, relay } = await begun(t);
    relay.read = () => 'unsigned';
    w.chainNonce = p.expectedNonce;
    w.db.exec("CREATE TRIGGER TEST_refuse_used BEFORE INSERT ON operation_events WHEN NEW.type = 'payment_nonce_used' BEGIN SELECT RAISE(ABORT, 'TEST-refused-used'); END");
    await assert.rejects(cancel(w, p), (error) => isStoreFault(error, /TEST-refused-used/));
    w.db.exec('DROP TRIGGER TEST_refuse_used');
    assert.equal(w.operation(p).status, 'payment_handoff');
    assert.deepEqual(eventsOf(w, p, 'payment_nonce_used'), []);
    assert.deepEqual(eventsOf(w, p, 'cancelled'), []);
    assert.deepEqual(eventsOf(w, p, 'cancel_deferred').map((event) => event.data.usedNonce), [p.expectedNonce]);
  });
});

test('an ordinary payment doubt keeps its exact answer even when its text mentions store failure terms', async (t) => {
  const { w, p, relay } = await begun(t);
  for (const message of ['TEST-close-doubt', 'COMMIT failed purchase_store_failed sqlite']) {
    relay.close = () => { throw new Error(message); };
    const { cancelled, message: reply, operation, ...extra } = await cancel(w, p);
    assert.deepEqual([cancelled, reply, extra, operation], [false, HELD, {}, w.operation(p)]);
  }
});

test('a host stop and an admission refusal pass through unchanged', async (t) => {
  const { w, p } = await begun(t);
  for (const errorCode of ['writes_stopped', 'profile_not_admitted']) {
    const refusal = new OperationError(errorCode, 'TEST-stopped');
    const original = w.chain.getAddressNonce;
    w.chain.getAddressNonce = async () => { throw refusal; };
    try {
      await assert.rejects(cancel(w, p), (error) => error === refusal);
    } finally {
      w.chain.getAddressNonce = original;
    }
  }
  assert.equal(w.operation(p).status, 'payment_handoff');
});

test('a check refusal inside endClosed keeps the existing held or not_found answer', async (t) => {
  const { w, p, relay } = await begun(t);
  const originalRow = w.db.prepare('SELECT observation FROM write_coordinates WHERE operation_id = ?').get(p.operationId);
  relay.close = (db, question) => {
    const answer = closePayment(db, question);
    if (question.step === 'close') {
      db.prepare('UPDATE write_coordinates SET observation = ? WHERE operation_id = ?').run('{"status":"pending"}', p.operationId);
    }
    return answer;
  };
  const { cancelled, message, operation } = await cancel(w, p);
  assert.deepEqual([cancelled, message, operation.status], [false, HELD, 'payment_handoff']);
  w.db.prepare('UPDATE write_coordinates SET observation = ? WHERE operation_id = ?').run(originalRow.observation, p.operationId);
  relay.close = null;
  w.db.prepare('INSERT INTO accounts SELECT ?, auth_issuer, ?, display_name, created_at FROM accounts').run('TEST-other-account', 'TEST-other');
  relay.close = (db, question) => {
    const answer = closePayment(db, question);
    if (question.step === 'close') {
      db.prepare('UPDATE operations SET account_id = ? WHERE id = ?').run('TEST-other-account', p.operationId);
    }
    return answer;
  };
  await assert.rejects(cancel(w, p), (error) => error?.code === 'not_found');
  w.db.prepare('UPDATE operations SET account_id = ? WHERE id = ?').run(w.accountId, p.operationId);
  relay.close = null;
  assert.equal(w.operation(p).status, 'payment_handoff');
});
