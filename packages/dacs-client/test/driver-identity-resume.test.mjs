import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openWorld } from './helpers/completed-purchase-world.mjs';

const { driveCompletedPublicPurchase: drive } = await import('../src/index.mjs');

// The third wallet request is the identity prompt: begin proof, delegation, identity.
function decliningIdentity(w, answer) {
  let asked = 0;
  return { ...w.inputs, wallet: { ...w.inputs.wallet, async request(request, options) {
    if (request.method === 'sign' && ++asked === 3) return answer();
    return w.inputs.wallet.request(request, options);
  } } };
}

const unanswered = {
  'declined': async w => {
    await assert.rejects(drive(decliningIdentity(w, () => ({ success: false, error: 'declined' }))), { code: 'bad_signature' });
  },
  'wallet closed': async w => {
    await assert.rejects(drive(decliningIdentity(w, () => { throw new Error('TEST wallet closed'); })), /TEST wallet closed/);
  },
  'stopped before the prompt': async w => {
    w.pause('agreementDelegation');
    await assert.rejects(drive(w.inputs), { code: 'interrupted' });
  },
};

for (const [name, leaveOpen] of Object.entries(unanswered)) {
  test(`an ordinary purchase asks again for an unanswered identity signature and pays once: ${name}`, async t => {
    const w = await openWorld(t);
    await leaveOpen(w);
    const saved = w.snapshot();
    assert.ok(saved.protocol.identity && saved.protocol.challenge);
    assert.equal(saved.protocol.buyerBundle, undefined);
    assert.equal(w.events.signatures.length, 2);
    await w.reopen();
    const result = await drive(w.inputs);
    w.checkResume(saved);
    assert.equal(result.jobId, w.operation().terms.protocol.jobId);
    assert.equal(w.operation().status, 'settled_verified');
    assert.equal(w.events.signatures.length, 5);
    assert.equal(w.counts().payments, 1);
  });
}

test('an ordinary purchase whose seller challenge has ended is not signed again', async t => {
  const w = await openWorld(t);
  await unanswered.declined(w);
  const { expiresAt } = w.operation().state.protocol.challenge;
  // The world holds Date.now() at its starting time.
  w.advanceTime(expiresAt - Date.now() + 1);
  const before = w.counts();
  await assert.rejects(drive(w.inputs), { code: 'context_challenge_expired' });
  assert.deepEqual(w.counts(), before);
});

test('a two-sided order still refuses an unanswered identity signature and asks nobody', async t => {
  const w = await openWorld(t);
  await unanswered.declined(w);
  await w.reopen();
  // Only the driver's view of the order is two-sided; the refusal comes before any other service step.
  const service = w.inputs.purchaseService;
  const asTwoSided = operation => {
    const view = structuredClone(operation);
    view.terms.protocol.partyCheck = 'two-sided';
    return view;
  };
  const purchaseService = { ...service,
    prepare: async (...args) => {
      const answer = await service.prepare(...args);
      return { ...answer, operation: asTwoSided(answer.operation) };
    },
    portalOperation: async (...args) => asTwoSided(await service.portalOperation(...args)) };
  const before = w.counts(), sent = w.events.sent.length, calls = w.events.calls.length;
  await assert.rejects(drive({ ...w.inputs, purchaseService }), { code: 'identity_signature_unknown' });
  assert.deepEqual(w.counts(), before);
  assert.equal(w.events.sent.length, sent);
  assert.deepEqual(w.events.calls.slice(calls), ['prepare', 'portalOperation']);
});
