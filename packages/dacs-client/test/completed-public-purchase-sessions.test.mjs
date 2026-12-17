import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openWorld } from './helpers/completed-purchase-world.mjs';

const { driveCompletedPublicPurchase: drive } = await import('../src/index.mjs');

test("a refused or mismatched seller session never advances the purchase", async t => {
  for (const step of ['begin', 'bootstrap', 'identity']) {
    const w = await openWorld(t);
    w.refuse(step);
    const code = step === 'identity' ? 'seller_session_request_conflict' : 'context_generated_at';
    const refused = { code, details: { status: 409 } };
    await assert.rejects(drive(w.inputs), refused);
    const effects = w.counts(), requests = w.events.sent.length;
    await assert.rejects(drive(w.inputs), refused);
    await w.reopen();
    await assert.rejects(drive(w.inputs), refused);
    assert.deepEqual(w.counts(), effects);
    assert.equal(w.events.sent.length, requests, step);
    assert.equal(w.operation().status, 'agreement_pending');
    assert.equal(w.node.applied.size, 0);
  }
  for (const fault of ['binding', 'signature']) {
    const w = await openWorld(t, { fault });
    await assert.rejects(drive(w.inputs), undefined, fault);
    assert.ok(!w.operation()?.state.protocol.sessionBegin?.claim);
    assert.equal(w.node.applied.size, 0);
  }
  for (const fault of ['nonce', 'expiry', 'listing', 'presentation', 'retire']) {
    const w = await openWorld(t);
    w.pause('agreementContextAccept');
    await assert.rejects(drive(w.inputs), undefined, fault);
    const before = w.counts();
    await w.invalidate(fault);
    await assert.rejects(drive(w.inputs), undefined, fault);
    assert.deepEqual(w.counts(), before, fault);
  }
});

test("a paid buyer restart keeps the seller scope and never pays again", async t => {
  for (const mode of ['active', 'retired', 'pointer']) {
    const w = await openWorld(t);
    if (mode === 'pointer') await drive(w.inputs);
    else {
      w.holdDelivery(true);
      await assert.rejects(drive(w.inputs), { code: 'deliverable_unverified' });
      w.holdDelivery(false);
    }
    assert.equal(w.operation().status, 'settled_verified');
    const before = w.snapshot();
    await w.reopen();
    if (mode !== 'active') await w.invalidate('retire');
    if (mode === 'retired') await assert.rejects(drive(w.inputs), { code: 'deliverable_unverified' });
    else assert.equal((await drive(w.inputs)).jobId, w.operation().terms.protocol.jobId);
    w.checkResume(before, mode === 'retired' ? before.writes.length : 8);
    assert.equal(w.counts().payments, 1);
    assert.equal(w.events.signatures.length, 5);
  }
});
