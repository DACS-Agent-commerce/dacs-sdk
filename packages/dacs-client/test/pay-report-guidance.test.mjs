await import('../../../test/wire/privateProfile.mjs');
import assert from 'node:assert/strict';
import test from 'node:test';
import { dirname } from 'node:path';
const { settlement } = await import('./helpers/settlement-readback.mjs');
const { world } = await import('./helpers/payment-proof-world.mjs');

const { purchaseHelp, purchaseNext } = await import('../src/purchases.mjs');
function check(next) {
  assert.match(next, /Do not pay again/);
  assert.match(next, /[Cc]heck|look for/);
  assert.doesNotMatch(next, /no payment was sent|nothing was paid|nothing was sent|did not make|provide the transaction hash/i);
}

test('a later tab cannot be told no payment was sent on the strength of an earlier wallet error', async t => {
  const { w, id, service, own } = settlement(t, { proof: true });
  w.checks.finalResultFrom = 0;
  const auth = { operationId: id, token: w.ops.handoffTokenFor(id) };
  const issued = w.protocol.readIssuedPaymentForHandoff;
  w.protocol.nativePaymentRefused = () => false;
  w.protocol.readIssuedPaymentForHandoff = () => ({ status: 'none' });
  await service.reportWalletResult({ ...auth, walletError: 'page stopped', walletErrorCode: 'pay_time_over' });
  assert.equal(w.event(id, 'handoff_not_issued').length, 1);
  w.protocol.readIssuedPaymentForHandoff = issued;
  check(service.status('account', id).next);
  check(service.portalEvidence(id, auth.token).next);
  const reopened = world(t, dirname(w.db.prepare('PRAGMA database_list').get().file));
  check(reopened.service().status('account', id).next);
  const again = () => service.protocolRecheck(auth);
  await assert.rejects(service.protocolRecheck({ ...auth, token: 'wrong' }), { code: 'not_found' });
  assert.equal((await again()).operation.status, 'settled_verified');
  assert.equal((await again()).operation.status, 'settled_verified');
  assert.equal(w.event(id, 'settled_verified').length, 1);
  assert.equal(w.coordinates.get(id).reportedTxHash, own.hash);
  assert.equal(w.stats.nonce, 0);
  const next = w.approved('next', own.content.from);
  assert.equal(w.coordinates.get(next), null);
  assert.equal(w.event(next, 'handoff_not_issued').length, 0);
});

test('one-time handoff and uncertain payment point to readback only for a saved two-sided purchase', t => {
  for (const two of [true, false]) {
    const { w, id, service } = settlement(t, { two });
    for (const status of ['payment_handoff', 'payment_uncertain']) {
      if (status === 'payment_uncertain') w.ops.transition(id, 'payment_handoff', status);
      const guidance = [purchaseNext(w.get(id)), service.status('account', id).next, service.portalEvidence(id, w.ops.handoffTokenFor(id)).next];
      for (const next of guidance) {
        if (two) check(next);
        else assert.equal(next, purchaseHelp(status));
      }
    }
  }
});
