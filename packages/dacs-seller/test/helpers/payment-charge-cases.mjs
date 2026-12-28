// Saved seller payments at the boundary between the SQLite commit and the wire reservation.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { renameSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { completeWireEffect, inspectWireOperation, resumeAcceptedRequest, wireOperationBinding, wireOperationId, wireRequestHash } from '@kynesyslabs/dacs/wire';
import { sellerStateHolderState } from '../../src/devnet-demo/seller-state-lock.mjs';
import { createAccountingReconciler } from '../../src/dacs/accounting-reconciliation.mjs';
import { leaseFile } from '../../src/dacs/process-lease.mjs';
import { createLiveAttemptGate, createReservationCoordinator, requestNonceKey } from '../../src/dacs/seller-reservation-accounting.mjs';
import { sellerStoreInternals, SellerTransportError } from '../../src/dacs/seller-transport-auth.mjs';

export async function stopAfterCharge({ store, journal, body, child, directory }, { request, recoverPending }) {
  const accounting = store.reservationAccounting, { db } = sellerStoreInternals(store);
  const coordinator = createReservationCoordinator({ accounting, capacity: store.boundCapacity,
    inspectOperation: target => inspectWireOperation(journal, target) });
  coordinator.addPreAccountingGate(createLiveAttemptGate({ accounting, now: journal.now }));
  const checked = { body, reserve: () => assert.fail('publication waits for the next process'), recoverPending: current => {
    assert.equal(typeof recoverPending(current), 'function');
    return () => {
      assert.equal(db.inTransaction, false);
      assert.equal(accounting.reservedRequest(request), true);
      child(directory, 'contend');
      process.exit(0);
    };
  } };
  await coordinator.reserveCoordinated({ payload: request, checked, route: request.path, operationId: wireOperationId(request),
    keepProfile: request.profile, paymentTx: body.txHash, retainedWork: false });
}

const reservation = (w, key) => w.db.prepare('SELECT * FROM kit_reservations WHERE key = ?').get(key);
const diagnostics = w => {
  const reasons = [];
  w.agent.firstDiagnostic = (_, reason) => { reasons.push(JSON.parse(reason)); return false; };
  return reasons;
};

async function finishOnce(w, key, ms, attempt, paymentState) {
  const before = paymentState(w), charged = reservation(w, key), deliveries = [];
  w.agent.deliver = effect => {
    deliveries.push(effect.attempt);
    completeWireEffect(w.wire.journal, effect, { status: 200, text: '{"delivery":"delivered"}' });
  };
  for (const at of [ms, ms + 1]) { w.restart(); await w.sweep(at); }
  assert.deepEqual(deliveries, [attempt]);
  const after = paymentState(w);
  assert.equal(after.view.state, 'completed');
  assert.deepEqual(reservation(w, key), { ...charged, state: 'recover', code: null, rev: 2 });
  assert.equal(after.reservations.length, before.reservations.length);
  assert.equal(after.capacity.used, before.capacity.used);
  assert.deepEqual(after.transactions, before.transactions);
  assert.deepEqual(after.holds, before.holds);
  assert.equal(after.attempts.filter(row => row.key === key).length, 1);
}

// Change just one observation after accounting commits and before the publisher runs.
function atPublication(t, w, change, reserve) {
  const accounting = w.wire.store.reservationAccounting, original = accounting.reserveAccounted;
  t.mock.method(accounting, 'reserveAccounted', input => {
    const { checked } = input;
    return original({ ...input, checked: { ...checked, reserve: reserve ?? checked.reserve, recoverPending: () => {
      const publish = checked.recoverPending();
      return () => {
        assert.equal(w.db.inTransaction, false);
        const restore = change();
        try { return publish(); } finally { restore(); }
      };
    } } });
  }, { times: 1 });
}

function changeProof(w, condition, before) {
  const { holder, binding } = before.attempts.at(-1);
  if (condition === 'payment claim') {
    const claim = w.agent.retainsPaymentClaim;
    w.agent.retainsPaymentClaim = () => false;
    return () => { w.agent.retainsPaymentClaim = claim; };
  }
  if (condition === 'saved holder') {
    const saved = JSON.parse(holder), record = JSON.parse(saved.text);
    const text = JSON.stringify({ ...record, acquiredAt: record.acquiredAt + 1 });
    assert.equal(sellerStateHolderState(w.directory, text).state, 'exited');
    const update = w.db.prepare('UPDATE kit_payment_attempts SET holder = ? WHERE attempt = 0');
    update.run(canonicalize({ ...saved, text }));
    return () => update.run(holder);
  }
  if (condition === 'owner row') {
    const update = w.db.prepare('UPDATE kit_payment_attempts SET binding = ? WHERE attempt = 0');
    update.run(sha256Hex('another binding'));
    return () => update.run(binding);
  }
  if (condition === 'earlier lease') {
    const update = w.db.prepare('UPDATE kit_payment_attempts SET leaseUntil = ? WHERE attempt = 0');
    update.run(w.wire.now() + 1);
    return () => update.run(before.attempts[0].leaseUntil);
  }
  if (condition === 'exit proof' || condition === 'seller lock') {
    const file = condition === 'seller lock' ? w.lock.path : leaseFile(w.directory, JSON.parse(JSON.parse(holder).text).process);
    renameSync(file, file + '.held');
    return () => renameSync(file + '.held', file);
  }
  if (condition === 'concurrent end') {
    const { linkSync } = fs;
    fs.linkSync = (file, end) => { linkSync(file, end); linkSync(file, end); };
    syncBuiltinESMExports();
    return () => { fs.linkSync = linkSync; syncBuiltinESMExports(); };
  }
  assert.equal(condition, 'wire refusal');
  return () => {};
}

export function paymentChargeCases({ order, child, paymentState, payload, body, charge }) {
  test('a prepared payment waits for a newer live attempt recorded during delivery checks', async t => {
    const w = await order(t), before = w.view(), { store, journal } = w.wire;
    const reasons = diagnostics(w);
    let current;
    w.agent.openDeliveryProblem = async () => {
      const { request, reserve } = resumeAcceptedRequest(journal, payload, before.leaseUntil);
      const operationId = wireOperationId(request);
      writeFileSync(join(journal.directory, `o-${operationId}-0.end`),
        canonicalize({ operationId, attempt: 0, superseded: false, outcome: null }), { flag: 'wx', mode: 0o600 });
      await charge(store, request, reserve, body);
      current = paymentState(w);
      return null;
    };
    await w.sweep(5000);
    assert.deepEqual([current.view.state, current.view.attempt, current.view.requestHash !== before.requestHash], ['pending', 1, true]);
    assert.deepEqual(paymentState(w), current);
    assert.deepEqual(w.calls, []);
    assert.deepEqual(reasons.map(reason => reason.code), ['seller_effect_pending']);
  });

  // Vary just the coordinator's fresh observation. The journal and exit proof remain valid.
  for (const field of ['attempt', 'requestHash', 'binding', 'leaseUntil']) {
    test(`a prepared payment waits for the same live ${field} under the mutex`, async t => {
      const w = await order(t), before = paymentState(w), reasons = diagnostics(w);
      const original = w.reservations.reserveCoordinated;
      let compared = false;
      t.mock.method(w.reservations, 'reserveCoordinated', input => {
        const { checked } = input;
        return original({ ...input, checked: { ...checked, recoverPending: current => {
          assert.deepEqual(current, before.view);
          assert.equal(w.db.inTransaction, true);
          compared = true;
          const value = typeof current[field] === 'number' ? current[field] + 1 : sha256Hex(field);
          return checked.recoverPending({ ...current, [field]: value });
        } } });
      }, { times: 1 });
      await w.sweep(5000);
      assert.equal(compared, true);
      assert.deepEqual(paymentState(w), before);
      assert.deepEqual(reasons.map(reason => reason.code), ['seller_effect_pending']);
    });
  }

  for (const startup of ['directly', 'after reconciliation']) {
    test(`a new process continues a committed payment ${startup}`, async t => {
      const w = await order(t, 'committed'), { journal, store } = w.wire;
      const before = w.view(), key = requestNonceKey(resumeAcceptedRequest(journal, payload, before.leaseUntil).request);
      const saved = reservation(w, key);
      assert.deepEqual([before.attempt, before.state, saved.state, saved.rev], [0, 'pending', 'reserving', 1]);
      if (startup === 'after reconciliation') {
        const reconciler = createAccountingReconciler({ store, journal, capacity: store.boundCapacity, inspectOperation: w.view });
        assert.equal((await reconciler.reconcileStartup()).ready, true);
        assert.equal(reservation(w, key).rev, 2);
        assert.equal(w.db.prepare('SELECT result FROM kit_reservation_results WHERE key = ?').get(key).result, '{"kind":"not-published"}');
      }
      child(w.directory, 'contend');
      await finishOnce(w, key, 5000, 1, paymentState);
      assert.equal(w.db.prepare('SELECT result FROM kit_reservation_results WHERE key = ?').get(key), undefined);
    });
  }

  for (const condition of ['payment claim', 'owner row', 'saved holder', 'exit proof', 'seller lock', 'earlier lease', 'concurrent end', 'wire refusal']) {
    test(`the seller continues its charge after checking the ${condition} at publication`, async t => {
      // Keep all three charges inside the same accounting window.
      const w = await order(t, condition === 'earlier lease' ? 'short lease' : 'result');
      let ms = 5000;
      if (condition === 'earlier lease') {
        const untilEnd = w.view().leaseUntil - w.wire.now();
        await w.sweep(ms);
        w.db.exec('UPDATE kit_payment_attempts SET holder = (SELECT holder FROM kit_payment_attempts WHERE attempt = 0) WHERE attempt = 1');
        w.restart();
        ms += untilEnd;
      }
      const before = paymentState(w), reasons = diagnostics(w);
      const key = requestNonceKey(resumeAcceptedRequest(w.wire.journal, payload, before.view.leaseUntil).request);
      const refuse = () => { throw new SellerTransportError('seller_effect_pending', 503); };
      atPublication(t, w, () => changeProof(w, condition, before), condition === 'wire refusal' ? refuse : undefined);
      await w.sweep(ms);
      const after = paymentState(w);
      assert.deepEqual([after.view.state, after.view.attempt], [
        ['concurrent end', 'wire refusal'].includes(condition) ? 'ended' : 'pending', before.view.attempt]);
      assert.deepEqual(after.attempts, before.attempts);
      assert.equal(after.reservations.length, before.reservations.length + 1);
      assert.equal(reservation(w, key).state, 'refused');
      assert.equal(reasons.length, 1);
      assert.equal(reasons[0].code, 'seller_effect_pending');
      await finishOnce(w, key, ms + 1, before.view.attempt + 1, paymentState);
      assert.equal(reasons.length, 1);
    });
  }

  for (const state of ['refused', 'reserving']) {
    test(`the seller retains a published key with a ${state} charge`, async t => {
      const w = await order(t), { journal } = w.wire;
      const { request } = resumeAcceptedRequest(journal, payload, w.view().leaseUntil);
      const key = requestNonceKey(request), reasons = diagnostics(w);
      atPublication(t, w, () => () => {}, () => {
        writeFileSync(join(journal.directory, `k-${key}`), canonicalize({ key, operationId: wireOperationId(request),
          binding: wireOperationBinding(request), requestHash: wireRequestHash(request) }), { flag: 'wx', mode: 0o600 });
        throw state === 'refused' ? new SellerTransportError('seller_effect_pending', 503) : new Error('pause');
      });
      await w.sweep(5000);
      assert.equal(reservation(w, key).state, state);
      const saved = paymentState(w);
      w.restart();
      await w.sweep(5001);
      assert.deepEqual(paymentState(w), saved);
      assert.equal(reasons.length, 2);
      assert.deepEqual(w.calls, []);
    });
  }

  test('the seller waits for a readable nonce and the preceding attempt in the charge transaction', async t => {
    const w = await order(t, 'committed'), { journal } = w.wire;
    const before = paymentState(w), reasons = diagnostics(w);
    const key = requestNonceKey(resumeAcceptedRequest(journal, payload, before.view.leaseUntil).request);
    const { lstatSync } = fs;
    let read = false;
    try {
      fs.lstatSync = (file, options) => {
        if (file === join(journal.directory, `k-${key}`) && w.db.inTransaction) {
          read = true;
          throw Object.assign(new Error('read pending'), { code: 'EIO' });
        }
        return lstatSync(file, options);
      };
      syncBuiltinESMExports();
      await w.sweep(5000);
    } finally { fs.lstatSync = lstatSync; syncBuiltinESMExports(); }
    assert.equal(read, true);
    assert.deepEqual(paymentState(w), before);
    assert.equal(reasons.length, 1);
    await finishOnce(w, key, 5001, 1, paymentState);
  });

  test('a refused buyer payment keeps its nonce across another reservation', async t => {
    const w = await order(t), { store } = w.wire;
    const request = { ...payload, nonce: Buffer.alloc(24, 37).toString('base64url') };
    await assert.rejects(charge(store, request, () => { throw new SellerTransportError('seller_effect_pending', 503); }, body),
      { code: 'seller_effect_pending' });
    assert.equal(reservation(w, requestNonceKey(request)).state, 'refused');
    const before = paymentState(w);
    await assert.rejects(charge(store, request, () => assert.fail('the buyer nonce remains held'), body), { code: 'peer_request_replayed' });
    assert.deepEqual(paymentState(w), before);
  });
}
