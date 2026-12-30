// Through the real seller host (HTTP, default readPaymentState wiring in host.mjs):
// an abandoned unpaid purchase gives its allocation back after restart, and a paid purchase never does.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { ABANDONED_PURCHASE_MS } from '../src/dacs/abandoned-purchase.mjs';
import { paidDelegatedHostWorld } from './helpers/delegated-host.mjs';
import { transportPath } from './helpers/delegated-custody-fixture.mjs';
import { receiptAnswer } from './helpers/payment-expiry-world.mjs';
import { contextHostFixture, hostBuyer } from './helpers/host-context-client.mjs';
import { JOB, NOW } from './helpers/protocol-fixture.mjs';

const { proposals: PROPOSALS, commitments: COMMITMENTS, payments: PAYMENTS } = DACS_SELLER_HTTP_PATHS;
// One purchase allocation holds 68 units; after context 52 remain held, so 100 fits at most one purchase.
const ONE_PURCHASE_BUDGET = 100;
const OTHER_JOB = '01J8N4YV7YVYQ4DB7M8T4C7W9B';

function allocationState(dataDirectory, jobId) {
  const db = new Database(join(dataDirectory, 'transport', 'transport.sqlite'), { readonly: true });
  try { return db.prepare('SELECT state FROM kit_allocations WHERE jobId = ?').get(jobId)?.state ?? null; }
  finally { db.close(); }
}

test('default host readPaymentState releases an abandoned purchase after restart and admits a second buyer', async (t) => {
  const f = await contextHostFixture(t);
  let elapsed = 0;
  const clock = () => NOW + elapsed;
  const host = await f.start({ maxReservationUnits: ONE_PURCHASE_BUDGET, now: clock });
  const first = await hostBuyer(host, f.config.listing, { jobId: JOB, clock });
  assert.equal((await first.requestContext()).status, 200);
  assert.equal(allocationState(f.dataDirectory, JOB), 'live');
  const blocked = await (await hostBuyer(host, f.config.listing, { jobId: OTHER_JOB, clock })).challenge();
  assert.deepEqual([blocked.status, blocked.body.error], [503, 'seller_not_ready']);
  await host.close();

  elapsed = ABANDONED_PURCHASE_MS;
  const restarted = await f.start({ maxReservationUnits: ONE_PURCHASE_BUDGET, now: clock });
  assert.equal(allocationState(f.dataDirectory, JOB), 'released');
  const next = await (await hostBuyer(restarted, f.config.listing, { jobId: OTHER_JOB, clock })).requestContext();
  assert.equal(next.status, 200, next.text);
});

// 68 units for one purchase allocation plus 2 general units for admission/state checks; after payment, 20 stay held (50 < 68 free).
const PAID_PURCHASE_BUDGET = 70;
test('default host readPaymentState keeps a paid purchase live after restart and refuses a second buyer', async (t) => {
  const w = await paidDelegatedHostWorld(t, { maxReservationUnits: PAID_PURCHASE_BUDGET });
  const s = await w.session();
  for (const route of [PROPOSALS, COMMITMENTS]) {
    const answer = await w.command(s, { route, requestId: `TEST-${route.split('/').pop()}-${s.jobId}`, payload: await w.payload(s, route) });
    assert.equal(answer.status, 200, answer.text);
  }
  w.paymentTransfer(s);
  const body = await w.payload(s, PAYMENTS);
  const pay = (name) => w.command(s, { route: PAYMENTS, requestId: `TEST-payment-${name}`, payload: body });
  const paid = await receiptAnswer({ ...w, s, pay }, 'first');
  assert.equal(paid.status, 200, paid.text);
  assert.equal(paid.json.result.answer.delivery?.status, 'delivered', paid.text);
  assert.equal(allocationState(w.native.dataDirectory, s.jobId), 'live');

  w.advance(2 * ABANDONED_PURCHASE_MS);
  await w.restart();
  assert.equal(allocationState(w.native.dataDirectory, s.jobId), 'live');
  const db = new Database(transportPath(w.native.dataDirectory), { readonly: true });
  try {
    assert.equal(db.prepare('SELECT state FROM kit_terminal_closures WHERE jobId = ?').get(s.jobId), undefined);
    const alloc = db.prepare('SELECT state, record FROM kit_allocations WHERE jobId = ?').get(s.jobId);
    assert.equal(alloc.state, 'live');
    assert.ok(JSON.parse(alloc.record).slots, 'paid allocation remains recorded');
  } finally { db.close(); }
  await assert.rejects(() => w.session(), (error) => {
    assert.match(String(error?.message ?? error), /bootstrap step was refused.*"seller_session_unavailable"/);
    return true;
  });
});
