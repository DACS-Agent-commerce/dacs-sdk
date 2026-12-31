import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

// Only this fixture admits a two-sided wire request. Use the actual journal and reservation store.
const hook = registerHooks({ load(url, context, next) {
  if (url === new URL('../../../dist/wire/revision.js', import.meta.url).href)
    return { format: 'module', source: 'export const phaseOneWire = true;', shortCircuit: true };
  return next(url, context);
} });
const { accountingFixture, JOB, JOB2, SELLER, T0 } = await import('./helpers/reservation-accounting-fixture.mjs');
const { sellerStoreInternals } = await import('../src/dacs/seller-transport-auth.mjs');
const { createOpenPaymentPass } = await import('../src/dacs/seller-open-payments.mjs');
const { completeWireEffect } = await import('@kynesyslabs/dacs/wire');
hook.deregister();

test('a sweep recovers only the accepted direct payment and later the next delivery owing a receipt', async t => {
  const f = await accountingFixture(t);
  const input = await f.payment();
  const wireBody = JSON.stringify({ payerPayingKey: input.payload.buyer, txHash: input.paymentTx });
  const keep = job => {
    const store = sellerStoreInternals(f.store());
    store.transaction(() => store.keepPurchaseProfileWithin(job, input.keepProfile));
  };
  keep(JOB);
  await f.reserve({ ...input, checked: { body: input.checked.body, wireBody, reserve: () => input.checked.reserve() } });
  const work = { jobId: JOB, twoSidedProfile: true, nativeEvidenceWork: { deliveryFirst: true } };
  const next = { ...work, jobId: JOB2, deliveryReady: {}, nativeEvidenceWork: { deliveryFirst: true } };
  let blocked = true;
  const seen = [];
  const agent = {
    durableSessionOf: id => id === JOB ? work : next,
    openDeliveryProblem: async () => blocked ? 'readback required' : null,
    resume: async ({ jobId }, { transport }) => {
      transport.check();
      seen.push([jobId, transport.ownRun]);
      next.nativeEvidenceWork.nativeReceipt = {};
    },
  };
  const restart = () => {
    f.reopen();
    return createOpenPaymentPass({
      wire: { journal: f.journal, store: f.store(), stopped: () => false, signer: SELLER, now: f.now, ready: () => true },
      agent, commands: { jobs: () => [] }, trackWork: start => start(),
      finishAccepted: async (accepted, raw, body) => {
        seen.push([accepted.request.jobId, raw.toString(), body.txHash]);
        completeWireEffect(f.journal, await accepted.reserve(), { status: 200, text: '{}' });
      },
    });
  };
  let sweep = restart();
  await sweep();
  f.setTime(T0 + 300001);
  await sweep();
  assert.deepEqual(seen, []);
  blocked = false;
  sweep = restart();
  await sweep();
  await sweep();
  assert.deepEqual(seen, [[JOB, wireBody, input.paymentTx]]);
  keep(JOB2);
  const { modules, ...ordinary } = input.keepProfile, lines = t.mock.method(process.stderr, 'write', () => true);
  assert.ok(modules);
  for (const profile of ['{', 'null', JSON.stringify(ordinary)]) {
    f.db.prepare('UPDATE kit_purchase_profiles SET profile = ? WHERE job = ?').run(profile, JOB2);
    sweep = restart();
    await sweep();
    assert.equal(seen.length, 1, 'a damaged or ordinary tuple grants nothing');
    assert.equal(lines.mock.calls.some(({ arguments: [text] }) => String(text).includes('open payment was not finished')), false);
  }
  lines.mock.restore();
  f.db.prepare('DELETE FROM kit_purchase_profiles WHERE job = ?').run(JOB2);
  keep(JOB2);
  await sweep();
  await restart()();
  assert.deepEqual(seen, [[JOB, wireBody, input.paymentTx], [JOB2, true]]);
});
