// Purchase-store faults during cancel over a host that closes payments report purchase_store_failed
// with the original cause, free nothing and leave status unchanged; payment doubts and host stops keep
// their existing answers.
import { BOUND_PIN_VERSION, openPaymentRelay, sendPayment, signPayment } from './helpers/native-payment-relay.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { StatementSync } from 'node:sqlite';
import './helpers/wire-client-fixture.mjs';
import { beginPayment, closePayment, signedLane } from './helpers/closing-relay.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld, transferContent } = await import('./helpers/retained-native-lane-world.mjs');
const { nativeWalletLaneKey } = await import('../src/wallet/devnet-native-transport.mjs');
const { DurableWalletJournalError } = await import('../src/wallet/durable-journal.mjs');
const { OperationError } = await import('../src/client-errors.mjs');
const { PURCHASE_STORE_FAILED_CODE, isPurchaseStoreFailure } = await import('../src/dacs/purchase-store-failure.mjs');
const { readPaymentForCancel } = await import('../src/dacs/payment-failure-read.mjs');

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

test('a normal buyer payment keeps its read, signature and send counts', async t => {
  const w = await retainedLaneWorld(t, standIns, { pinVersion: BOUND_PIN_VERSION, ownRpc: false });
  const signatures = t.mock.method(w.wallet, 'signHex');
  const reads = ['get', 'all'].map(name => t.mock.method(StatementSync.prototype, name));
  const p = await w.issue('TEST-store-normal'), request = await signPayment(w, p);
  const relay = openPaymentRelay(w.durable, { nonce: () => w.chainNonce });
  try { await sendPayment(relay, request); } finally { await relay.transport.close(); }
  w.node.set(p, { hash: request.hash, content: request.tx.content, signature: request.tx.signature });
  w.chainNonce = p.expectedNonce;
  assert.equal((await w.reportPortal(p, request.hash)).operation.status, 'settled_verified');
  // Include all SQLite reads from approval through settlement, including the wallet journal and the link check before a report is saved.
  assert.deepEqual(reads.map(read => read.mock.callCount()), [1816, 616]);
  const { identityReads, sellerLookups, journalGets, entries } = w.counters;
  assert.deepEqual({ identityReads, sellerLookups, journalGets, entries, node: w.native.calls.length },
    { identityReads: 4, sellerLookups: 2, journalGets: 3, entries: 5, node: 11 });
  assert.equal(signatures.mock.callCount(), 8);
  assert.deepEqual([relay.confirms, relay.broadcasts, w.sends()], [[request.hash], [request.hash], 0]);
});

async function begun(t, { change, ...options } = {}) {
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
  const { transfer, tx } = await signPayment(w, p, { change });
  for (const name of Object.keys(LISTS)) await putList(w, name, []);
  return { w, p, relay, asked, transfer, tx };
}

async function endedOnce(w, p) {
  assert.equal(w.operation(p).status, 'cancelled');
  assert.equal((await cancellations(w)).filter((entry) => entry.operationId === p.operationId).length, 1);
  assert.deepEqual([eventsOf(w, p, 'payment_close_checked').length, eventsOf(w, p, 'cancelled').length], [1, 1]);
}

async function retainedPayment(t, stage = 'observed', options) {
  const world = await begun(t, options), { w, p, relay, transfer } = world;
  relay.read = () => 'unsigned';
  w.chainNonce = p.expectedNonce;
  await putList(w, 'cancelled', [{ ...transfer, operationId: 'TEST-earlier', cancelledAt: new Date(w.clock).toISOString() }]);
  const hash = 'b2'.repeat(32), key = `devnet/native-transfer/${hash}`;
  const content = transferContent({ ...w.coordinates.get(p.operationId), amountOs: '1000000000' });
  await w.durable.put(key, { stage, hash, nonce: p.expectedNonce, networkBinding: await w.native.source.observeBinding(),
    signedTransaction: { hash, content, signature: { type: 'ed25519', data: 'TEST' } } });
  return { ...world, key };
}

async function checkRetained({ w, p, asked }) {
  assert.deepEqual([w.operation(p).status, asked, w.sends(), eventsOf(w, p, 'cancelled')], ['payment_handoff', [], 0, []]);
  assert.deepEqual(eventsOf(w, p, 'cancel_deferred').map(({ data }) => data.usedNonce), [p.expectedNonce]);
  assert.deepEqual((await cancellations(w)).map(({ operationId }) => operationId), ['TEST-earlier']);
}

async function closingPayment(t) {
  const world = await retainedPayment(t, 'observed', { change: { reference_block: 100 } }), { w, p, tx } = world;
  const intent = `devnet/native-transfer/${tx.hash}`, lane = nativeWalletLaneKey(w.native.source.pins, w.wallet.address);
  const row = { stage: 'failed', failure: { unsent: true }, hash: tx.hash, nonce: p.expectedNonce,
    signedTransaction: tx, networkBinding: await w.native.source.observeBinding() };
  await w.durable.put(intent, row);
  await w.durable.put(lane, row);
  w.node.set(p, { ...tx, mode: 'not-found' });
  w.head = 1_000_000;
  w.native.block.number = w.head;
  w.native.block.content.ordered_transactions = [];
  return { ...world, intent, lane };
}

async function interruptJournal(world, member, matches, cause) {
  const { w, p } = world, { journal } = w.native, original = journal[member];
  let reached = false;
  journal[member] = async (...args) => {
    if (!reached && await matches(...args)) {
      reached = true;
      throw cause;
    }
    return original(...args);
  };
  try {
    await assert.rejects(cancel(w, p), error => cause instanceof OperationError ? error === cause : isStoreFault(error) && error.cause === cause);
  } finally { journal[member] = original; }
  assert.equal(reached, true);
  await checkRetained(world);
}

for (const code of ['writes_stopped', 'profile_not_admitted']) {
  test(`cancellation preserves ${code} while reading kept rows and signed history`, async (t) => {
    const world = await retainedPayment(t), { w, tx } = world;
    await w.recordPasses(tx, [['p1', 'signed']]);
    // The consumer reads first, followed by kept rows, dispatch history and the source's signed copy.
    for (const at of [2, 3, 4]) {
      let reads = 0;
      await interruptJournal(world, 'entries', () => ++reads === at, new OperationError(code, 'TEST-history'));
    }
    await blocked(w, code);
  });

  test(`cancellation preserves ${code} during nonce consumer readback`, async (t) => {
    const world = await retainedPayment(t, 'broadcast-accepted');
    await interruptJournal(world, 'get', key => key === world.key, new OperationError(code, 'TEST-consumer'));
    await blocked(world.w, code);
  });

  test(`cancellation preserves ${code} while checking history and saving a closing mark`, async (t) => {
    const world = await closingPayment(t), { w, intent } = world;
    const start = w.native.calls.length;
    await interruptJournal(world, 'entries', () => w.native.calls.includes('getTransactionStatus', start), new OperationError(code, 'TEST-reference'));
    await interruptJournal(world, 'put', (key, row) => key === intent && row.closing?.block === null, new OperationError(code, 'TEST-mark'));
    await blocked(w, code);
  });
}

test('an unknown payment status keeps cancellation waiting for closing history and both saved marks', async (t) => {
  for (const [at, name] of [[1, 'reference block'], [2, 'signed copy']]) {
    await t.test(`history for the ${name}`, async (t) => {
      const world = await closingPayment(t), { w } = world, start = w.native.calls.length;
      let reads = 0;
      await interruptJournal(world, 'entries', () => w.native.calls.includes('getTransactionStatus', start) && ++reads === at,
        new Error(`TEST-${name}`));
      await blocked(w, name);
    });
  }
  for (const mark of ['initial', 'confirmed']) {
    for (const row of ['intent', 'lane']) {
      for (const member of ['put', 'get']) {
        await t.test(`${mark} mark on the ${row} row during ${member}`, async (t) => {
          const world = await closingPayment(t), { w } = world;
          await interruptJournal(world, member, async (key, value) => {
            if (key !== world[row]) return false;
            const saved = value ?? await w.durable.get(key);
            return mark === 'initial' ? saved?.closing?.block === null : saved?.closing?.block?.number === w.head;
          }, new Error(`TEST-${mark}-${row}-${member}`));
          await blocked(w, `${mark}-${row}-${member}`);
        });
      }
    }
  }
});

test('cancellation waits for the kept payment rows and dispatch history', async (t) => {
  const world = await retainedPayment(t), { w, p } = world;
  const { journal } = w.native, { entries } = journal;
  for (const at of [2, 3]) {
    const cause = new Error('TEST-kept-payment');
    let reads = 0;
    journal.entries = async () => {
      if (++reads === at) throw cause;
      return entries();
    };
    try { await assert.rejects(cancel(w, p), error => isStoreFault(error) && error.cause === cause); }
    finally { journal.entries = entries; }
    await checkRetained(world);
  }
  assert.equal((await cancel(w, p)).cancelled, false);
  await checkRetained(world);
  await blocked(w, 'kept-payment');
});

test('cancellation waits for the signed history during source readback', async (t) => {
  const world = await retainedPayment(t), { w, p, tx } = world;
  await w.recordPasses(tx, [['p1', 'signed']]);
  const { journal } = w.native, { entries } = journal, cause = new Error('TEST-signed-history');
  let reads = 0;
  journal.entries = async () => {
    if (++reads === 4) throw cause; // consumer, kept rows, dispatch history, then the source checks the signed copy
    return entries();
  };
  try { await assert.rejects(cancel(w, p), error => isStoreFault(error) && error.cause === cause); }
  finally { journal.entries = entries; }
  await checkRetained(world);
  await blocked(w, 'signed-history');
});

test('cancellation waits for the latest wallet row during nonce consumer readback', async (t) => {
  const world = await retainedPayment(t, 'broadcast-accepted'), { w } = world;
  const lane = nativeWalletLaneKey(w.native.source.pins, w.wallet.address), before = w.counters.entries;
  // The consumer lists the retained transfers after the initial claim check.
  await interruptJournal(world, 'get', key => key === lane && w.counters.entries > before, new Error('TEST-latest-row'));
  assert.equal((await w.durable.get(world.key)).stage, 'broadcast-accepted');
  await blocked(w, 'latest-row');
});

test('cancellation waits for the retained transfer and its wallet locks', async (t) => {
  const world = await retainedPayment(t, 'broadcast-accepted'), { w, p, key } = world;
  const { journal } = w.native, cause = new Error('TEST-retained-readback');
  for (const member of ['withOwnedOrAcquiredLane', 'withWalletLock', 'get']) {
    const original = journal[member];
    journal[member] = async (row, ...args) => {
      if (member !== 'get' || row === key) throw cause;
      return original(row, ...args);
    };
    try { await assert.rejects(cancel(w, p), error => isStoreFault(error) && error.cause === cause); }
    finally { journal[member] = original; }
    await checkRetained(world);
  }
  let asked = false;
  w.readNode = (message) => {
    if (message === 'getTransactionStatus') { asked = true; throw cause; }
  };
  const result = await cancel(w, p);
  w.readNode = null;
  assert.equal(asked, true);
  assert.equal(result.cancelled, false);
  assert.match(result.message, /^Not cancelled yet:/);
  assert.equal((await w.durable.get(key)).stage, 'broadcast-accepted');
  assert.deepEqual([w.operation(p).status, world.asked, w.sends()], ['payment_handoff', [], 0]);
  await blocked(w, 'retained-readback');
});

test('cancellation distinguishes source read locks from nonce and status answers', async (t) => {
  const { w, p, relay, asked, tx } = await begun(t);
  relay.read = () => 'unsigned';
  await w.recordPasses(tx, [['p1', 'signed']]);
  const { journal } = w.native, { withWalletLock } = journal;
  for (const [at, target] of [[1, 'getAddressNonce'], [2, 'getTransactionStatus']]) {
    const cause = new Error(`TEST-${target}`);
    let locks = 0, reached = false;
    journal.withWalletLock = async (key, work) => {
      if (key.startsWith('devnet/source-read/') && ++locks === at) throw cause;
      return withWalletLock(key, work);
    };
    try { await assert.rejects(cancel(w, p), error => isStoreFault(error) && error.cause === cause); }
    finally { journal.withWalletLock = withWalletLock; }
    w.readNode = (message) => {
      if (message === target) { reached = true; throw cause; }
      if (message === 'getAddressNonce') return Response.json({ result: 200, response: w.chainNonce });
    };
    const { cancelled, message } = await cancel(w, p);
    w.readNode = null;
    assert.deepEqual([reached, cancelled, message], [true, false, HELD]);
    assert.deepEqual([w.operation(p).status, asked, await cancellations(w), w.sends()], ['payment_handoff', [], [], 0]);
  }
  await blocked(w, 'source-reads');
  w.node.set(p, { hash: tx.hash, signature: tx.signature, mode: 'not-found' });
  assert.equal((await cancel(w, p)).cancelled, true);
  assert.deepEqual([eventsOf(w, p, 'cancelled').length, (await cancellations(w)).length, asked, w.sends()], [1, 1, [], 0]);
});

test('cancellation waits for the source list of retained transfers', async (t) => {
  const world = await retainedPayment(t), { w, p } = world;
  const { journal } = w.native, { entries } = journal, cause = new Error('TEST-retained-list');
  journal.entries = async () => { throw cause; };
  try { await assert.rejects(cancel(w, p), error => isStoreFault(error) && error.cause === cause); }
  finally { journal.entries = entries; }
  await checkRetained(world);
  await blocked(w, 'retained-list');
});

for (const [name, prefix] of [['workflow', 'plugin/native-payment/'], ['payment lane', 'sr2/wallet/']]) {
  test(`cancellation waits for the wallet agreement ${name} lock`, async (t) => {
    const { w, p, asked } = await begun(t);
    const { withWalletLock } = w.journal;
    const cause = new Error('TEST-agreement-lock');
    w.journal.withWalletLock = async (key, work) => {
      if (key.startsWith(prefix)) throw cause;
      return withWalletLock(key, work);
    };
    try { await assert.rejects(cancel(w, p), error => isStoreFault(error) && error.cause === cause); }
    finally { w.journal.withWalletLock = withWalletLock; }
    assert.deepEqual([w.operation(p).status, asked, await cancellations(w), w.sends()], ['payment_handoff', [], [], 0]);
    await blocked(w, name);
    assert.equal((await cancel(w, p)).cancelled, true);
    await endedOnce(w, p);
  });
}

test('cancellation reports a busy wallet journal during a row read or save as a store failure', async (t) => {
  const world = await closingPayment(t);
  for (const member of ['get', 'put']) {
    const cause = new DurableWalletJournalError('journal-busy', 'TEST-busy-row');
    await interruptJournal(world, member, key => key === world.intent, cause);
  }
  await blocked(world.w, 'busy-row');
});

test('a busy or reentrant wallet lock keeps the payment unresolved', async (t) => {
  const { w, p, asked } = await begun(t);
  const { withWalletLock } = w.journal;
  for (const code of ['journal-busy', 'journal-reentrant']) {
    w.journal.withWalletLock = async () => { throw new OperationError(code, 'TEST-lock'); };
    try {
      const { cancelled, message } = await cancel(w, p);
      assert.deepEqual([cancelled, message], [false, HELD], code);
    } finally { w.journal.withWalletLock = withWalletLock; }
    assert.deepEqual([w.operation(p).status, asked, await cancellations(w), w.sends()], ['payment_handoff', [], [], 0]);
  }
  await blocked(w, 'busy');
});

test('the wallet journal passes through host and admission refusals during cancellation', async (t) => {
  const { w, p, asked } = await begun(t);
  const { journal } = w.native, { get } = journal;
  for (const code of ['writes_stopped', 'profile_not_admitted']) {
    const refusal = new OperationError(code, 'TEST-journal-refusal');
    journal.get = async () => { throw refusal; };
    try { await assert.rejects(cancel(w, p), error => error === refusal); }
    finally { journal.get = get; }
    assert.deepEqual([w.operation(p).status, asked, await cancellations(w), w.sends()], ['payment_handoff', [], [], 0]);
  }
  await blocked(w, 'refusal');
});

test('cancellation waits for wallet history and the payer lane before closing', async (t) => {
  const { w, p, asked } = await begun(t);
  const { journal } = w.native;
  for (const [member, at] of [['entries', 2], ['withWalletLock', 1]]) {
    const original = journal[member], cause = new Error('TEST-wallet-journal');
    let calls = 0;
    journal[member] = (...args) => {
      if (++calls === at) throw cause;
      return original(...args);
    };
    try { await assert.rejects(cancel(w, p), error => isStoreFault(error) && error.cause === cause); }
    finally { journal[member] = original; }
    assert.deepEqual([w.operation(p).status, asked, await cancellations(w), w.sends()], ['payment_handoff', [], [], 0]);
  }
  assert.equal((await cancel(w, p)).cancelled, true);
  await endedOnce(w, p);
});

test('cancellation waits for readback of its saved wallet entry and finishes once', async (t) => {
  const { w, p } = await begun(t);
  const { journal } = w.native, { put, get } = journal;
  const cause = new Error('TEST-wallet-readback');
  journal.put = async (key, value) => {
    await put(key, value);
    if (key === listKey(w, 'cancelled')) journal.get = async () => { throw cause; };
  };
  await assert.rejects(cancel(w, p), error => isStoreFault(error) && error.cause === cause);
  Object.assign(journal, { put, get });
  assert.equal((await cancellations(w)).length, 1);
  assert.deepEqual([w.operation(p).status, eventsOf(w, p, 'payment_close_checked'), w.sends()], ['payment_handoff', [], 0]);
  await blocked(w, 'readback');
  assert.equal((await cancel(w, p)).cancelled, true);
  await endedOnce(w, p);
});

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

test('cancellation waits for purchase history when checking the saved nonce after kept payments', async (t) => {
  const world = await retainedPayment(t), { w, p } = world;
  const { journal } = w.native, { entries } = journal;
  let reads = 0;
  journal.entries = async () => {
    const rows = await entries();
    // The consumer, kept rows and dispatch history have been read. The nonce is already on record.
    if (++reads === 3) w.db.exec('CREATE TEMP VIEW operation_events AS SELECT * FROM TEST_unavailable_history');
    return rows;
  };
  try {
    await assert.rejects(cancel(w, p), error => isStoreFault(error, /TEST_unavailable_history/));
  } finally {
    journal.entries = entries;
    w.db.exec('DROP VIEW IF EXISTS temp.operation_events');
  }
  await checkRetained(world);
  assert.equal((await cancel(w, p)).cancelled, false);
  await checkRetained(world);
  await blocked(w, 'saved-nonce');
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

test('cancellation keeps a reported failure held through store read faults and retries its proof once', async (t) => {
  const { w, p, asked } = await begun(t);
  const payment = w.signedTransfer(p), { hash } = payment;
  await w.sendRecorded(p, { hash });
  w.node.set(p, { ...payment, mode: 'failed' });
  assert.equal((await w.reportPortal(p, hash)).verification.outcome, 'execution_failed');

  async function unreadable(name, store, matches) {
    const cause = new Error(name), read = store.get;
    const fault = t.mock.method(store, 'get', function (...args) {
      if (matches(this, ...args)) throw cause;
      return read.apply(this, args);
    });
    try { await assert.rejects(cancel(w, p), error => isStoreFault(error) && error.cause === cause, name); }
    finally { fault.mock.restore(); }
    assert.deepEqual([w.operation(p).status, w.coordinates.get(p.operationId).reportedTxHash, w.sends(), asked],
      ['payment_uncertain', hash, 0, []], name);
    assert.deepEqual([eventsOf(w, p, 'payment_failure_checked'), eventsOf(w, p, 'cancelled'), await cancellations(w)], [[], [], []], name);
  }

  const query = (name, sql) => unreadable(name, StatementSync.prototype, statement => statement.sourceSQL.includes(sql));
  await query('purchase', 'FROM operations WHERE id = ? AND account_id = ?');
  await unreadable('handoff', w.coordinates, () => true);
  await query('verified owner', 'WHERE reported_tx_hash = ? AND verified_at IS NOT NULL');
  // The failure proof rechecks the domain after settlement readback.
  const before = w.counters.identityReads;
  await unreadable('saved failure', w.coordinates, () => w.counters.identityReads >= before + 2);
  const checks = ['initial snapshot', 'settlement', 'failure proof'];
  for (const [index, check] of checks.entries()) {
    let owners = 0;
    await unreadable(`other purchase at ${check}`, StatementSync.prototype,
      statement => statement.sourceSQL.includes('WITH named (id)') && owners++ === index);
  }
  const lane = nativeWalletLaneKey(w.native.source.pins, w.wallet.address);
  await unreadable('wallet lane', w.native.journal, (_, key) => key === lane);
  await unreadable('retained payment', w.native.journal, (_, key) => key === `devnet/native-transfer/${hash}`);
  await blocked(w, 'reported-failure');

  assert.equal((await cancel(w, p)).cancelled, true);
  assert.deepEqual(eventsOf(w, p, 'payment_failure_checked').map(event => event.data.txHash), [hash]);
  assert.deepEqual([eventsOf(w, p, 'cancelled').length, w.sends()], [1, 0]);
  await assert.rejects(cancel(w, p), { code: 'invalid_state' });
  await w.handOff('TEST-next', { createNonce: w.chainNonce });
});

test('cancel marks the first purchase and coordinate read faults before asking the source', async t => {
  const { w, p, asked } = await begun(t), rows = w.rows();
  for (const store of [StatementSync.prototype, w.coordinates]) {
    const cause = new Error('TEST first read');
    const read = t.mock.method(store, 'get', () => { throw cause; });
    try {
      await assert.rejects(cancel(w, p), error => isStoreFault(error) && error.cause === cause);
    } finally { read.mock.restore(); }
    assert.equal(w.rows(), rows);
    assert.equal(w.sends(), 0);
    assert.deepEqual(asked, []);
  }
  await assert.rejects(w.service.cancel({ accountId: 'other', operationId: p.operationId }), { code: 'not_found' });
});

test('a failed payment needs both store reads before cancel can ask for proof', async () => {
  const terms = { buyer: { wallet: 'buyer' }, seller: { payee: 'seller' }, price: { amountOs: '1' }, network: 'testnet' };
  const operation = { id: 'TEST', status: 'payment_uncertain', terms };
  const coords = { from: 'buyer', target: 'seller', amountOs: '1', network: 'testnet', expectedNonce: 1,
    reportedTxHash: 'hash', payloadHash: 'payload', observation: { txHash: 'hash', txStatus: 'failed', txNonce: 1, slotConsumed: false } };
  const cause = new OperationError('payment_recovery_uncertain', 'TEST store read');
  const fail = () => { throw cause; };
  const deps = { coordinates: { get: () => coords }, namedElsewhere: { get: () => undefined },
    assertBoundDomain() {}, verifySettlement: () => ({ operation, verification: { outcome: 'execution_failed' } }),
    protocol: { nativePaymentFailed: () => assert.fail('missing store read') } };
  for (const store of ['coordinates', 'namedElsewhere']) {
    await assert.rejects(readPaymentForCancel(operation, coords, { ...deps, [store]: { get: fail } }),
      error => isStoreFault(error) && error.cause === cause);
  }
  await assert.rejects(readPaymentForCancel(operation, coords, { ...deps, protocol: { nativePaymentFailed: fail } }), error => error === cause);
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
