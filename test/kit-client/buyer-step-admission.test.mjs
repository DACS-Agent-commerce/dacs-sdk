import test from 'node:test';
import assert from 'node:assert/strict';
import { world } from './buyer-step-world.mjs';

const { classifyAdmission } = await import('../../packages/dacs-client/src/dacs/two-sided-vet.mjs');
const codes = ['NOT-LISTED', 'OTHER-VERSION', 'MISSING', 'OTHER-SESSION', 'OTHER-PARTY'];

test('the shipped classifier distinguishes all five terminal admissions from unreadable evidence', () => {
  for (const reason of codes) {
    const code = 'ADMISSION-' + reason;
    assert.deepEqual(classifyAdmission(() => ({ ok: false, error: { code } })), { status: 'ended', code });
  }
  for (const ask of [() => null, () => { throw Error('unreadable'); }, () => ({ ok: false, error: { code: 'ADMISSION-LIST-UNREADABLE' } })]) {
    assert.equal(classifyAdmission(ask).status, 'unknown');
  }
});

test('the active purchase alone has both checks, a payment clock and refresh, and only proven withdrawal closes', async t => {
  const w = await world(t);
  const passive = w.passive();
  assert.deepEqual(w.get().state.protocol.sellerProfile, w.get().terms.protocol.wireProfile);
  for (const name of ['twoSidedStep', 'refreshCredentials', 'vetStep', 'usePaymentClock']) {
    assert.equal(typeof w.protocol[name], 'function');
    assert.equal(passive[name], undefined);
  }
  assert.equal(await w.protocol.refreshCredentials(w.get()), true);
  await assert.rejects(passive.planRequest(w.get()), { code: 'two_sided_check_off' });
  assert.equal(w.get().status, 'agreement_pending');
  w.list.remove(w.seller.claim);
  w.unknown = true;
  await assert.rejects(w.step(assert.fail), { code: 'payment_state_unknown' });
  assert.equal(w.get().status, 'agreement_pending');
  w.unknown = false;
  await assert.rejects(w.step(assert.fail), { code: 'admission_ended' });
  assert.equal(w.get().status, 'cancelled');
  assert.equal(w.get().state.protocol.session, 'aborted-by-self');
  assert.deepEqual([w.signatures, w.exchanges, w.writes], [0, 0, 0]);
});
