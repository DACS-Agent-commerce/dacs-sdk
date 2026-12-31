import { approved, digestOf, policy } from './helpers/approved-policy.mjs';
import { restartLater } from './helpers/used-number-start.mjs';
import '../../dacs-seller/test/helpers/kit-guard-fixture.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';

const { NO_PAYMENT_REQUEST } = await import('../src/dacs/unpaid-closing.mjs');
const { committedPurchase, loseReport } = await import('./helpers/paid-access-world.mjs');
const { assertPaidAndOpen, checkProgressRequests, checkUnansweredReports } = await import('./helpers/late-payment-restart.mjs');

approved.push(digestOf(policy));

async function lostCheckedReport(t, hold = false) {
  const w = await committedPurchase(t, { hold, world: { checked: policy, connectionWaitFactor: 6, paidHost: { ticking: hold } } });
  const { b, p } = w;
  await b.savedAsChecked(p);
  const { terms, state } = b.stored(p.id);
  assert.equal(terms.protocol.partyCheck, 'two-sided');
  assert.ok(state.protocol.versionAdmission);
  assert.deepEqual(state.protocol.paymentRequest, NO_PAYMENT_REQUEST);
  await loseReport(w, p, { approved: 8, paid: 9 });
  return w;
}

async function assertHeldOnRestart(b, p) {
  const saved = b.stored(p.id), sent = b.commandSends().length;
  assert.equal(saved.status, 'settled_verified');
  assert.equal(saved.terms.protocol.partyCheck, 'two-sided');
  // The current buyer can continue. A second buyer that no longer keeps this revision must refuse to start.
  await assert.rejects(restartLater({ restart: b.openAnother }),
    (error) => error.code === 'previous_purchase_open' && error.message.includes(p.id));
  const reopened = b.readAfterReopen(p.id);
  assert.deepEqual(reopened, saved, 'the refused start changed no part of the purchase');
  assert.equal(b.commandSends().length, sent, 'a refused start sent no command');
  assertPaidAndOpen({ now: b.now, stored: () => reopened }, p, 'paid and still open on disk');
}

test('a two-sided order stays open while a late report is in progress', async (t) => {
  await checkProgressRequests(t, await lostCheckedReport(t, true), assertHeldOnRestart);
});

test('a two-sided order stays open after unanswered late reports', async (t) => {
  await checkUnansweredReports(await lostCheckedReport(t), assertHeldOnRestart);
});
