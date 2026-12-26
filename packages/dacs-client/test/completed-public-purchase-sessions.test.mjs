import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openWorld } from './helpers/completed-purchase-world.mjs';
import { observeCompletedPurchase } from './helpers/completed-purchase-observer.mjs';
import { bindTp1Profile, DACS_SELLER_HTTP_PATHS, TP1_APPROVED_IDENTITY_RECORD as record } from '@kynesyslabs/dacs/wire';
import { TEST_CONNECTION } from '../../dacs-seller/test/helpers/wire-authority-fixture.mjs';

const { createAuthorityReader, driveCompletedPublicPurchase: drive } = await import('../src/index.mjs');
const { buyer, seller } = await import('../../dacs-seller/test/helpers/protocol-fixture.mjs');
const { enrollment } = await import('../../dacs-seller/test/helpers/kit-wallet-session.mjs');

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
    // Without its session the buyer reports the payment late, and the seller does the rest once.
    assert.equal((await drive(w.inputs)).jobId, w.operation().terms.protocol.jobId);
    w.checkResume(before);
    assert.equal(w.counts().payments, 1);
    assert.equal(w.events.signatures.length, 5);
  }
});

test('a buyer restarting after enrollment withdrawal reports the settled payment and receives one delivery', async t => {
  const w = await openWorld(t);
  const source = enrollment([seller.claim]), local = { ...TEST_CONNECTION };
  let purchaseReads = 0;
  const sources = {
    identityRecord: record, claim: () => buyer.claim,
    authority: {
      context: () => ({ ...local, network: record.network }), connectionGeneration: () => local.connectionId,
      authorityRpc: async body => (await w.node.fetch(local.endpoint, { body: JSON.stringify(body) })).json(),
    },
    listings: { isRegistered: claim => claim === seller.claim },
    purchases: { findByJobId(id) {
      purchaseReads++;
      const row = w.operation();
      return row?.terms.protocol.jobId === id ? row : null;
    } },
    participantImplementations: source,
  };
  const reopen = async () => w.reopen(await bindTp1Profile({ record, local, readAuthority: createAuthorityReader(sources) }));
  await reopen();
  w.holdDelivery(true);
  await assert.rejects(drive(w.inputs), { code: 'deliverable_unverified' });
  const { status, terms } = w.operation(), jobId = terms.protocol.jobId;
  assert.equal(status, 'settled_verified');
  assert.ok(source.reads > 0);
  const reads = source.reads;
  source.entries.clear();
  purchaseReads = 0;
  await reopen();
  w.holdDelivery(false);
  const result = await drive(w.inputs);
  assert.equal(result.jobId, jobId);
  assert.ok(purchaseReads > 0);
  const effects = w.counts();
  assert.deepEqual(await drive(w.inputs), result);
  assert.deepEqual(w.counts(), effects);
  const { delegatedCommandHandoffs } = w.operation().state.protocol;
  assert.equal(w.events.sent.filter(({ id }) => delegatedCommandHandoffs[id]?.route === DACS_SELLER_HTTP_PATHS.payments).length, 1);
  assert.equal(observeCompletedPurchase({ seller: w.seller, node: w.node, jobId }).deliverable.status, 'delivered');
  assert.equal(source.reads, reads);
});
