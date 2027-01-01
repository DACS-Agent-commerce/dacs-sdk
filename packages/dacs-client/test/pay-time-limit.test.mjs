import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// These orders are written by the private build, so it is chosen before the SDK is loaded.
const privateBuild = new URL('../../../test/wire/privateProfile.mjs', import.meta.url).href;
await import(privateBuild);
const { payOrder } = await import('./helpers/pay-order.mjs');
const { connect, START, WINDOW, world: fixture } = await import('./helpers/payment-time-world.mjs');
const { purchaseNext } = await import('../src/purchases.mjs');
const { paymentPossibleUntil } = await import('../src/dacs/protocol-purchases.mjs');
const END = START + WINDOW, MARGIN = 180_000; // the fixture's measured time into a block
const expired = { code: 'invalid_state', message: 'purchase is expired' };
const refusal = 'The time to pay for this approval is over, so no payment was handed to your wallet by this request. Check the purchase status before trying again.';
const worker = fileURLToPath(new URL('./helpers/payment-time-worker.mjs', import.meta.url));

const world = (t, status, until) => fixture(t, status, until, true);

function interrupt(w, action, at = w.time) {
  const result = spawnSync(process.execPath, ['--import', privateBuild, worker, w.file, w.request.operationId, String(at), action], { encoding: 'utf8' });
  assert.equal(result.signal, 'SIGKILL', result.stderr);
}
function reopen(t, w, time) {
  const other = connect(w.file, time, true);
  t.after(() => other.db.close());
  other.request = other.auth(w.request.operationId);
  return other;
}
function steady(t) {
  let tick = 0;
  t.mock.method(performance, 'now', () => tick);
  return value => { tick = value; };
}
test.beforeEach(t => { steady(t); });

function signed(w) {
  return { ...w.request, challengeId: 'TEST-id', signature: 'TEST-signature' };
}
const challenge = w => w.service.issueApprovalChallenge({ ...w.request, address: w.wallet });

test('hands out a one-time payment until 15 minutes after the approval and not later', async t => {
  const last = world(t);
  last.time = END - 1;
  const result = await last.offer();
  assert.ok(result.payload);
  assert.equal(result.payLeftMs, 1);
  assert.equal(last.count(), 1);
  const w = world(t);
  w.time = END;
  assert.equal(w.status(), 'expired');
  assert.equal(w.row().status, 'approved');
  await assert.rejects(w.offer(), expired);
  assert.equal(w.row().status, 'expired');
  assert.equal(w.events().at(-1).data.reason, 'payment time over');
  assert.equal(w.count(), 0);
});

test('checks the time again where a one-time payment is handed out, after the slower checks', async t => {
  const w = world(t);
  w.beforeSave = () => { w.time = END; };
  const result = await w.offer();
  assert.deepEqual([result.payload, result.refused, result.operation.status], [null, 'pay_time_over', 'expired']);
  assert.equal(w.row().status, 'expired');
  assert.equal(w.count(), 0);
});

test("ends the approval at the purchase's own deadline when that comes first", async t => {
  const until = START + 600_000, w = world(t, 'approved', until);
  w.time = until - 1;
  assert.equal(w.status(), 'approved');
  w.time++;
  assert.equal(w.status(), 'expired');
  await assert.rejects(w.service.cancel({ accountId: w.accountId, operationId: w.request.operationId }), { code: 'invalid_state' });
  assert.equal(w.row().status, 'expired');
});

test('a clock set back while the service runs gives an approval no more time', async t => {
  const tick = steady(t), w = world(t);
  assert.equal(w.status(), 'approved');
  w.time -= WINDOW;
  tick(WINDOW - 1);
  assert.equal(w.status(), 'approved');
  tick(WINDOW);
  await assert.rejects(w.offer(), expired);
});

test('an approval given after the clock was set back still counts 15 minutes', async t => {
  const tick = steady(t), w = world(t);
  assert.equal(w.status(), 'approved');
  await w.close();
  w.request = w.open('awaiting_approval', END + WINDOW, 'TEST-again');
  await challenge(w);
  w.time -= WINDOW;
  tick(5000);
  w.beforeSave = () => { throw new Error('TEST pause'); };
  const paused = await w.service.approve(signed(w));
  assert.deepEqual([paused.payload, paused.refused, w.row().status], [null, 'payment_state_unknown', 'approved']);
  assert.equal(w.db.prepare('SELECT count(*) n FROM write_coordinates WHERE operation_id=?').get(w.request.operationId).n, 0);
  assert.equal(Date.parse(w.db.prepare('SELECT approved_at FROM approvals WHERE operation_id=?').get(w.request.operationId).approved_at), START + 5000);
  tick(WINDOW + 4999);
  assert.equal(w.status(), 'approved');
  tick(WINDOW + 5000);
  assert.equal(w.status(), 'expired');
});

test('an approval once seen as over stays over after a restart with the clock set back', async t => {
  const w = world(t);
  interrupt(w, 'expire', END);
  const again = reopen(t, w, START + 1);
  await assert.rejects(again.offer(), expired);
  assert.equal(again.count(), 0);
});

test('after a restart a clock behind the approval holds it instead of ending it', async t => {
  const w = world(t);
  const restarted = reopen(t, w, START - 1);
  assert.equal(restarted.status(), 'approved');
  assert.equal(restarted.row().status, 'approved');
  const result = await restarted.offer();
  assert.deepEqual([result.payload, result.refused], [null, 'payment_state_unknown']);
  assert.equal(restarted.row().status, 'approved');
  assert.equal(restarted.count(), 0);
  restarted.time = START;
  const later = await restarted.offer();
  assert.ok(later.payload);
  assert.equal(later.payLeftMs, WINDOW);
  assert.equal(restarted.count(), 1);
});

test('an absent or unreadable approval holds the purchase without handing out a payment', async t => {
  for (const value of [null, 'unknown', '2030-02-31T12:00:00.000Z']) {
    const w = world(t);
    if (value === null) {
      w.db.exec('DELETE FROM approvals');
    } else w.db.prepare('UPDATE approvals SET approved_at=?').run(value);
    const result = await w.offer();
    assert.deepEqual([result.payload, result.refused], [null, 'payment_state_unknown']);
    assert.equal(w.row().status, 'approved');
    assert.equal(w.count(), 0);
  }
});

test('a missing approval row with an approved event carrying no challengeId holds as unknown without TypeError', async t => {
  const w = world(t);
  w.db.exec('DELETE FROM approvals');
  const nextSeq = (w.db.prepare('SELECT MAX(seq) AS s FROM operation_events WHERE operation_id = ?').get(w.request.operationId).s ?? 0) + 1;
  w.db.prepare("INSERT INTO operation_events (operation_id, seq, at, type, data) VALUES (?, ?, ?, 'approved', '{}')")
    .run(w.request.operationId, nextSeq, new Date(START).toISOString());
  const event = w.events().find(e => e.type === 'approved');
  assert.ok(event && !Object.hasOwn(event.data, 'challengeId'));
  const result = await w.offer();
  assert.deepEqual([result.payload, result.refused], [null, 'payment_state_unknown']);
  assert.equal(w.row().status, 'approved');
  assert.equal(w.count(), 0);
});

test('closes a purchase only when no payment was handed out, and then none can be', async t => {
  for (const state of ['approved', 'awaiting_approval']) {
    const w = world(t, state);
    assert.deepEqual(await w.close(), { closed: true });
    assert.equal(w.events().at(-1).data.reason, 'closed by the buyer before any payment was handed out');
    await assert.rejects(w.offer(), { code: 'invalid_state', message: 'purchase is cancelled' });
    assert.equal(w.count(), 0);
  }
  for (const status of ['agreement_pending', 'payment_handoff', 'payment_uncertain', 'settled_verified']) {
    const w = world(t, status);
    await assert.rejects(w.close(), { code: 'invalid_state' });
    assert.equal(w.row().status, status);
  }
});

test('closing while a payment is being prepared stops that payment', async t => {
  const w = world(t);
  w.beforeSave = () => interrupt(w, 'close');
  await assert.rejects(w.offer(), { code: 'invalid_state', message: 'purchase is cancelled' });
  assert.equal(w.row().status, 'cancelled');
  assert.equal(w.count(), 0);
});

test('says closed again when the first answer was lost, and never for a payment that was handed out', async t => {
  for (const status of ['cancelled', 'expired', 'terms_changed', 'agreement_rejected']) {
    const w = world(t, status), events = w.events();
    assert.deepEqual(await w.close(), { closed: true });
    assert.deepEqual(w.events(), events);
  }
  const w = world(t);
  await w.offer();
  for (const status of ['payment_handoff', 'payment_uncertain', 'broadcast_reported', 'settled_verified', 'cancelled']) {
    w.db.prepare('UPDATE operations SET status=?').run(status);
    const events = w.events();
    assert.deepEqual(await w.close(), { closed: false });
    assert.equal(w.row().status, status);
    assert.deepEqual(w.events(), events);
  }
});

test("closing needs the purchase's own link", async t => {
  const w = world(t);
  const other = w.open('awaiting_approval', END, 'TEST-other');
  await assert.rejects(w.service.closeBeforePayment({ ...w.request, token: other.token }), { code: 'not_found' });
  assert.equal(w.row().status, 'approved');
});

test('two processes reaching the handout on opposite sides of the end return one payment in all', async t => {
  for (const during of [false, true]) {
    const w = world(t);
    if (during) w.beforeSave = () => { interrupt(w, 'offer', END - 1); w.time = END; };
    else { interrupt(w, 'offer', END - 1); w.time = END; }
    assert.equal((await w.offer()).payload, null);
    assert.equal(w.row().status, 'payment_handoff');
    assert.equal(w.count(), 1);
    assert.equal(w.events().filter(e => e.type === 'payment_handoff').length, 1);
    assert.equal((await w.offer()).refused, 'native_payment_already_issued');
    assert.deepEqual(await w.close(), { closed: false });
  }
});

test('the 15 minutes start when the signed approval arrives, and the same approval sent again starts no new count', async t => {
  const w = world(t, 'awaiting_approval');
  await challenge(w);
  w.time += 300_000;
  interrupt(w, 'approve');
  const again = reopen(t, w, w.time + 600_000);
  await assert.rejects(again.service.approve(signed(again)), { code: 'invalid_state' });
  assert.equal(again.consumed, 0);
  again.time = w.time + WINDOW - 1;
  assert.equal(again.status(), 'approved');
  again.time++;
  assert.equal(again.status(), 'expired');
});

test('a refusal for the time tells the buyer to check the status first, and never that nothing was paid', async t => {
  const w = world(t);
  w.beforeSave = () => { w.time = END; };
  assert.equal((await w.offer()).refusal, refusal);
  assert.equal(purchaseNext(w.row()), 'The time to approve or to pay ran out before a payment was handed to your wallet. Prepare a new purchase if you still want it.');
});

test('closing frees the unpaid places and the wallet in the same step, also when the process stops right after or right before it', async t => {
  for (const point of ['before', 'after']) {
    const w = world(t);
    interrupt(w, point);
    const again = reopen(t, w, START);
    if (point === 'before') {
      assert.equal(again.row().status, 'approved');
      await assert.rejects(again.next(), { code: 'unpaid_purchase_account_limit' });
    } else assert.equal(again.row().status, 'cancelled');
    assert.deepEqual(await again.close(), { closed: true });
    assert.equal(again.events().filter(e => e.type === 'cancelled').length, 1);
    assert.equal((await again.next()).created, true);
    assert.equal(again.count(), 0);
  }
});

test('a payment starts only with 7 minutes left', async t => {
  for (const left of [419_999, 420_000]) {
    const w = world(t, 'approved', START + left), result = await w.offer();
    if (left === 420_000) assert.equal(result.payLeftMs, left - MARGIN);
    else assert.equal(result.refused, 'payment_time_too_short');
    assert.equal(w.count(), Number(left === 420_000));
  }
});

const sevenMinutes = 420_000, lastStart = END - sevenMinutes;
const short = 'payment_time_too_short';

async function noPayment(w, status) {
  assert.deepEqual([w.row().status, w.count(), w.row().state.protocol.nativePaymentLaneIssued], [status, 0, undefined]);
  await assert.rejects(w.service.nativePaymentLane({ ...w.request, key: 'TEST' }), { code: 'native_payment_lane_held' });
  assert.equal(w.reads, 0);
}

test('the challenge uses elapsed time before asking for approval', async t => {
  const w = world(t, 'awaiting_approval', END);
  w.time = lastStart + 1;
  assert.equal(w.status(), 'awaiting_approval');
  w.time = START;
  await assert.rejects(challenge(w), { code: short });
  assert.equal(w.asks, 0);
  assert.equal(w.db.prepare('SELECT count(*) n FROM challenges').get().n, 0);
  await noPayment(w, 'awaiting_approval');
});

test('approval needs seven minutes even when the clock moves back after the challenge', async t => {
  const tick = steady(t), w = world(t, 'awaiting_approval', END);
  w.time = lastStart;
  await challenge(w);
  w.time = START;
  tick(1);
  const result = await w.service.approve(signed(w));
  assert.deepEqual([result.refused, result.payload], [short, null]);
  assert.equal(w.db.prepare('SELECT consumed_at FROM challenges').get().consumed_at, null);
  assert.equal(w.db.prepare('SELECT count(*) n FROM approvals').get().n, 0);
  await noPayment(w, 'awaiting_approval');
});

for (const direction of ['back', 'forward', 'forward and back']) {
  test('the last handoff check counts seven minutes when the clock moves ' + direction, async t => {
    const tick = steady(t);
    for (const left of [419_999, 420_000, 420_001]) {
      tick(0);
      const w = world(t, 'awaiting_approval', END);
      await challenge(w);
      let reached = false;
      w.beforeSave = () => {
        reached = true;
        assert.equal(w.row().status, 'approved');
        if (direction === 'back') tick(WINDOW - left);
        else {
          w.time = END - left;
          assert.equal(w.status(), 'approved');
        }
        if (direction !== 'forward') w.time = START - 1;
      };
      const result = await w.service.approve(signed(w));
      assert.ok(reached);
      if (left < sevenMinutes) {
        assert.deepEqual([result.refused, result.payload], [short, null]);
        await noPayment(w, 'approved');
      } else {
        assert.ok(result.payload);
        assert.equal(result.payLeftMs, left - MARGIN);
        assert.equal((await w.offer()).refused, 'native_payment_already_issued');
        assert.equal(w.count(), 1);
      }
    }
  });
}

for (const minutes of [10, 20]) {
  test('a fresh approval follows an event ' + minutes + ' minutes ahead across restarts', async t => {
    const w = world(t, 'awaiting_approval', START + (minutes === 10 ? 60 : 27) * 60_000);
    interrupt(w, 'challenge');
    interrupt(w, 'ahead', START + minutes * 60_000);
    interrupt(w, minutes === 10 ? 'fresh' : 'limited');
    const again = reopen(t, w, START + 1);
    assert.deepEqual(again.db.prepare('SELECT approved_at FROM approvals').all().map(row => Date.parse(row.approved_at)), [START]);
    assert.equal(again.row().status, 'payment_handoff');
    assert.equal((await again.offer()).payload, null);
    assert.equal(again.count(), 1);
    assert.deepEqual(again.events().map(e => e.type).filter(type => ['approved', 'payment_handoff', 'expired'].includes(type)), ['approved', 'payment_handoff']);
  });
}

test('a saved event fifteen minutes after a fresh approval ends it across a clock setback', async t => {
  const w = world(t, 'awaiting_approval');
  interrupt(w, 'challenge');
  interrupt(w, 'ahead', START + 20 * 60_000);
  interrupt(w, 'approve');
  interrupt(w, 'record', END);
  interrupt(w, 'elapsed', START + 1);
  const again = reopen(t, w, START + 2);
  await assert.rejects(again.offer(), expired);
  assert.equal(again.count(), 0);
});

test('a real approval written while the clock is behind its saved time stays approved across a restart and ends at its exact limit', async t => {
  const { contentHash, generateCanonicalJobId } = await import('@kynesyslabs/dacs');
  const { TESTNET_PROFILE_TP1, TP1_BASE_REVISION, TP1_PROFILE_ID, TP1_PROFILE_REVISION, TP1_APPROVED_IDENTITY_RECORD } = await import('@kynesyslabs/dacs/wire');
  const w = world(t, 'awaiting_approval');
  const opRow = w.db.prepare('SELECT terms, state FROM operations WHERE id=?').get(w.request.operationId);
  const terms = JSON.parse(opRow.terms), state = JSON.parse(opRow.state), jobId = generateCanonicalJobId();
  terms.protocol.jobId = jobId;
  terms.protocol.wireProfile = { modules: TESTNET_PROFILE_TP1.tuple, recordWrites: 'before-agreement/v1', id: TP1_PROFILE_ID, revision: TP1_PROFILE_REVISION, base: TP1_BASE_REVISION,
    chainIdentity: terms.domain.chainIdentity, pinVersion: TP1_APPROVED_IDENTITY_RECORD.pinVersion };
  state.protocol.stage = 'seller-committed';
  payOrder(w.db, w.accountId).seed(terms, state, START);
  w.db.prepare('UPDATE operations SET job_id=?, terms=?, state=?, terms_hash=? WHERE id=?').run(jobId, JSON.stringify(terms), JSON.stringify(state), contentHash(terms), w.request.operationId);
  interrupt(w, 'challenge');
  interrupt(w, 'approve-stepback', START);
  const restarted = reopen(t, w, START + 60_000);
  const approval = restarted.db.prepare('SELECT approved_at FROM approvals WHERE operation_id=?').get(w.request.operationId);
  const approvedEvent = restarted.events().find(e => e.type === 'approved');
  assert.equal(Date.parse(approval.approved_at), START + 600_000);
  assert.equal(Date.parse(approvedEvent.at), START);
  assert.equal(restarted.status(), 'approved');
  assert.equal(restarted.row().status, 'approved');
  restarted.time = START + 600_000 + WINDOW - 1;
  assert.equal(restarted.status(), 'approved');
  restarted.time = START + 600_000 + WINDOW;
  assert.equal(restarted.status(), 'expired');
});

for (const left of [420_000, 419_999]) {
  test('a saved event leaves ' + left + ' ms after a restart with the clock set back', async t => {
    const w = world(t, 'awaiting_approval', END);
    interrupt(w, 'challenge');
    interrupt(w, 'approve');
    interrupt(w, 'record', END - left);
    interrupt(w, 'record', START + 1);
    interrupt(w, left === sevenMinutes ? 'boundary' : 'short', START + 2);
    const again = reopen(t, w, START + 3), result = await again.offer();
    assert.equal(result.payload, null);
    assert.equal(again.db.prepare('SELECT count(*) n FROM approvals').get().n, 1);
    assert.equal(again.events().filter(e => e.type === 'payment_handoff').length, Number(left === sevenMinutes));
    if (left === sevenMinutes) {
      assert.equal(result.refused, 'native_payment_already_issued');
      assert.equal(again.count(), 1);
      assert.equal(again.row().status, 'payment_handoff');
    } else {
      assert.equal(result.refused, short);
      await noPayment(again, 'approved');
    }
  });
}

test('a payment uses its own events through the handoff transaction', async t => {
  const w = world(t, 'approved', END);
  const other = w.open('awaiting_approval', END, ['TEST', 'other'].join('-'));
  w.time = END;
  w.ops.record(other.operationId, 'commitment_recheck_refused');
  w.time = START;
  w.beforeSave = () => {
    w.time = lastStart + 1;
    w.ops.record(w.request.operationId, 'handoff_refused');
    w.time = START;
  };
  assert.equal((await w.offer()).refused, short);
  await noPayment(w, 'approved');
});

test('a purchase uses its own challenges when another account has an unreadable binding', async t => {
  const w = world(t, 'awaiting_approval');
  interrupt(w, 'unrelated');
  interrupt(w, 'challenge');
  interrupt(w, 'fresh');
  const again = reopen(t, w, START + 1);
  assert.equal(again.row().status, 'payment_handoff');
  assert.equal((await again.offer()).payload, null);
  assert.equal(again.count(), 1);
});

test('creation, challenge, session and refusal times each bound a new approval request', async t => {
  const late = lastStart + 1, at = new Date(late).toISOString();
  for (const save of [
    w => w.db.prepare('UPDATE operations SET created_at=?').run(at),
    w => w.db.prepare('UPDATE operations SET updated_at=?').run(at),
    w => w.db.prepare('INSERT INTO challenges (id,nonce,purpose,account_id,binding,message,issued_at,expires_at) VALUES (?,?,?,?,?,?,?,?)')
      .run('TEST-id', 'TEST-id', 'approve-purchase', w.accountId, JSON.stringify({ operation: w.request.operationId }), 'TEST', at, new Date(END).toISOString()),
    w => w.ops.transition(w.request.operationId, 'awaiting_approval', 'awaiting_approval', {
      state: { protocol: { ...w.row().state.protocol, sessionBegin: { challengeScope: { generatedAt: late } } } },
    }),
    w => w.ops.record(w.request.operationId, 'commitment_recheck_refused', { paymentTime: late }),
  ]) {
    const w = world(t, 'awaiting_approval', END);
    save(w);
    await assert.rejects(challenge(w), { code: short });
    assert.equal(w.asks, 0);
    await noPayment(w, 'awaiting_approval');
  }
});

test('an unreadable event or refusal time leaves the payment held', async t => {
  for (const value of ['invalid', null, '123']) {
    const w = world(t, 'approved', END);
    if (value === 'invalid') w.db.prepare('UPDATE operation_events SET at = ?').run(value);
    else w.ops.record(w.request.operationId, 'handoff_refused', { paymentTime: value });
    const result = await w.offer();
    assert.deepEqual([result.payload, result.refused], [null, 'payment_state_unknown']);
    await noPayment(w, 'approved');
  }
});

test('a short payment window stays closed after a stop and a clock change', async t => {
  const w = world(t, 'awaiting_approval', END);
  interrupt(w, 'challenge');
  interrupt(w, 'approve');
  assert.equal(w.row().status, 'approved');
  interrupt(w, 'short', lastStart + 1);
  const again = reopen(t, w, START + 1);
  const result = await again.offer();
  assert.deepEqual([result.refused, result.payload], [short, null]);
  assert.equal(again.db.prepare('SELECT count(*) n FROM approvals').get().n, 1);
  await noPayment(again, 'approved');
});

test('the saved approval and a single handoff survive stops at the seven minute boundary', async t => {
  for (const left of [420_000, 420_001]) {
    const w = world(t, 'awaiting_approval', END);
    interrupt(w, 'challenge', END - left);
    interrupt(w, 'approve', END - left);
    assert.equal(Date.parse(w.db.prepare('SELECT approved_at FROM approvals').get().approved_at), END - left);
    interrupt(w, 'handoff', END - left);
    const again = reopen(t, w, START);
    const result = await again.offer();
    assert.deepEqual([result.refused, result.payload, again.row().status, again.count()], ['native_payment_already_issued', null, 'payment_handoff', 1]);
  }
});

test('a challenge refusal survives a stop and the clock moving back', async t => {
  const w = world(t, 'awaiting_approval', END);
  interrupt(w, 'late-challenge', lastStart + 1);
  const again = reopen(t, w, START);
  await assert.rejects(challenge(again), { code: short });
  assert.equal(again.asks, 0);
  await noPayment(again, 'awaiting_approval');
});

test('an approval refusal survives a stop with the challenge still unused', async t => {
  const w = world(t, 'awaiting_approval', END);
  interrupt(w, 'challenge', lastStart);
  interrupt(w, 'late-approval', lastStart + 1);
  const again = reopen(t, w, START);
  assert.equal((await again.service.approve(signed(again))).refused, short);
  assert.equal(again.db.prepare('SELECT consumed_at FROM challenges').get().consumed_at, null);
  assert.equal(again.db.prepare('SELECT count(*) n FROM approvals').get().n, 0);
  await noPayment(again, 'awaiting_approval');
});

test('signs a payment only while it can still get into a block before the approval ends', async t => {
  const w = world(t, 'approved', START + 420_000);
  await w.offer();
  await w.service.nativePaymentLane(w.request);
  w.time += 239_999;
  assert.equal(w.left(), 1);
  w.time++;
  assert.equal(w.left(), 0);
});

test("each end of the approval counts, and one that can't be read leaves no time", async t => {
  const w = world(t);
  await w.offer();
  for (const field of ['terms', 'row', 'agreement', 'session', 'delegation']) {
    for (const value of [START + 420_000, undefined, 'text', 1.5]) {
      const row = w.row(), p = row.state.protocol;
      const end = name => field === name ? value : START + 3_600_000;
      const date = name => Number.isSafeInteger(end(name)) ? new Date(end(name)).toISOString() : end(name);
      row.expiresAt = date('row');
      row.terms.approvalExpiresAt = date('terms');
      row.terms.protocol.sellerTransport = { delegation: field !== 'agreement' };
      p.agreement.artifact.terms.deadline = end('agreement');
      p.sessionBegin = { scope: { expiresAt: end('session') } };
      p.sessionDelegation = { payload: { expiresAt: end('delegation') } };
      const get = w.ops.get;
      w.ops.getByHandoff = () => row;
      w.ops.get = () => row;
      const valid = Number.isSafeInteger(value);
      assert.equal(paymentPossibleUntil(row), valid ? START : -Infinity, field);
      await w.service.nativePaymentLane(w.request);
      assert.equal(w.left(), valid ? 240_000 : 0, field);
      w.ops.get = get;
    }
  }
});

test("the end that comes first counts, also when it is the 15 minutes or the purchase's own", async t => {
  for (const [duration, left] of [[3_600_000, WINDOW], [600_000, 420_000]]) {
    const w = world(t, 'approved', START + duration);
    await w.offer();
    await w.service.nativePaymentLane(w.request);
    assert.equal(w.left(), left);
  }
});

test('without a measured margin no payment starts, and nothing is asked, saved or used up', async t => {
  for (const status of ['awaiting_approval', 'approved', 'payment_handoff']) {
    const w = world(t, status === 'payment_handoff' ? 'approved' : status);
    if (status === 'payment_handoff') await w.offer();
    if (status === 'awaiting_approval') await challenge(w);
    const methods = { awaiting_approval: ['issueApprovalChallenge', 'approve'], approved: ['prepareHandoff'], payment_handoff: ['nativePaymentLane'] };
    const again = reopen(t, w, START), events = again.events();
    for (const value of [undefined, null, '1', 0, -1, 1.5, 420_000]) {
      const service = again.serviceFor(value === undefined ? {} : { paymentInclusionMarginMs: value });
      for (const method of methods[status]) {
        await assert.rejects(service[method]({ ...signed(w), address: w.wallet }), { code: 'payment_margin_unmeasured' }, method);
      }
    }
    assert.deepEqual(again.events(), events);
    assert.equal(again.row().status, status);
    assert.deepEqual([again.asks, again.consumed, again.reads], [0, 0, 0]);
    if (status === 'awaiting_approval') assert.equal(again.db.prepare('SELECT consumed_at FROM challenges').get().consumed_at, null);
  }
});

test('payment guidance distinguishes an uncertain wallet from the first handoff', () => {
  for (const protocol of [undefined, { nativePayment: true }]) {
    const next = status => purchaseNext({ status, terms: { protocol } });
    assert.equal(next('payment_uncertain'), 'The payment is unresolved. Retry is blocked; provide the transaction hash from your wallet history to verify_deal.');
    assert.equal(next('payment_handoff'), 'The exact transfer was handed to your wallet once. Confirm it there; the portal reports the result. It is only read back from now on and never handed out again.');
  }
});

test('the driver stops before requesting a permit on expiry before or during handoff', async t => {
  const { driveCompletedPublicPurchase } = await import('../src/drive-completed-public-purchase.mjs');
  for (const during of [true, false]) {
    const w = world(t), { terms } = w.row(), sellerOrigin = 'https://seller.example.org';
    const calls = [];
    const purchaseService = { ...w.service, prepare: async () => ({ operation: w.row() }),
      protocolRecheck: () => assert.fail('asked for a seller check') };
    const input = { sellerOrigin, accountId: w.accountId, handoffTokenFor: () => w.request.token, purchaseService,
      protocolPurchases: { agreementContextCapabilityAvailable: true, observeReportedPayment: assert.fail },
      listing: { ...terms.listing, seller: terms.seller.claim, endpoint: sellerOrigin, provenance: { source: 'TEST' } },
      chain: { network: terms.network, pinnedIdentity: terms.domain.chainIdentity },
      wallet: { getPublicAccount: () => ({ address: w.wallet }), request: () => calls.push('wallet') },
      authorizePaidSend: () => calls.push('permit') };
    if (during) w.beforeSave = () => { w.time = END; };
    else w.time = END;
    await assert.rejects(driveCompletedPublicPurchase(input), during ? { code: 'pay_time_over', message: refusal } : expired);
    assert.deepEqual(calls, []);
    assert.equal(w.row().status, 'expired');
  }
});
