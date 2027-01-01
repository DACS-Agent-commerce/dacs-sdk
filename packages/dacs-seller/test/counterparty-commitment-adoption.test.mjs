import test from 'node:test';
import assert from 'node:assert/strict';
import { contentHash, sha256Hex } from '@kynesyslabs/dacs';
import { loadRecoveryStart } from './helpers/seller-recovery-profile.mjs';

await loadRecoveryStart();
const { listingPin } = await import('../src/dacs/purchase-protocol.mjs');
const { createSellerDurableState, SELLER_STATE_SIGNING_DOMAIN } = await import('../src/dacs/seller-durable-state.mjs');
const { commitmentFixture } = await import('./helpers/commitment-fixture.mjs');
const { JOB, buyer, seller } = await import('./helpers/protocol-fixture.mjs');
const { FIXTURE_PROFILE } = await import('./helpers/wire-authority-fixture.mjs');

test('a saved proposal without any attempt adopts only the verified chain commitment', async t => {
  const f = await commitmentFixture(t, { vetMode: 'counterparty', recoveryProfile: FIXTURE_PROFILE });
  const { agent, agreement } = await f.prepare();
  const open = () => createSellerDurableState({ dir: f.dir, integritySigner: f.config.signer, listingPin: listingPin(f.listing) });
  const before = await open(), proposal = before.loadSession(JOB);
  before.close();
  assert.equal(proposal.commitCreatedAt, undefined);
  assert.equal((await agent.commit({ jobId: JOB })).status, 'committed');
  const anchored = agent.durableSessionOf(JOB).commitment;
  agent.close();

  // The chain has finalized, but the only saved seller row predates the first attempt.
  const store = await open();
  try { await store.withJob(JOB, () => store.saveSession(proposal)); } finally { store.close(); }
  const next = await f.open(), body = { jobId: JOB }, rawBody = Buffer.from(JSON.stringify(body));
  const request = { method: 'POST', path: '/dacs/v1/commitments', jobId: JOB, seller: seller.claim, buyer: buyer.claim,
    listingPin: next.listingPin, agreementHash: contentHash(agreement), bodyHash: sha256Hex(rawBody) };
  const recover = () => next.reconcileTransport({ request, body, rawBody });
  f.signed.length = 0;
  const read = f.native.readRetained;
  f.native.readRetained = async () => ({ status: 'indeterminate', reason: 'reader unavailable' });
  assert.equal((await recover()).disposition, 'indeterminate');
  assert.equal(next.retainsCommitmentWork(JOB), false);
  assert.equal(f.signed.some(text => text.includes('"kind":"session"')), false);

  f.native.readRetained = read;
  f.advance(agreement.terms.deadline - f.config.now() - 30_000);
  const answer = await recover();
  assert.equal(answer.disposition, 'present', answer.reason);
  const saved = next.durableSessionOf(JOB);
  assert.deepEqual(saved.commitment, { ...anchored, resumed: true });
  assert.equal(saved.commitCreatedAt, anchored.record.createdAt);
  assert.equal(saved.stage, 'committed');
  assert.equal(f.signed.filter(text => text.includes('"kind":"session"')).length, 1);
  assert.ok(f.signed.every(text => text.startsWith(SELLER_STATE_SIGNING_DOMAIN)));
  assert.equal(f.local.writes.length, 1);
});

test('a lost publication reply keeps the request through restart until one verified adoption', async t => {
  const f = await commitmentFixture(t, { vetMode: 'counterparty', recoveryProfile: FIXTURE_PROFILE });
  let sends = 0;
  const publish = f.native.publish;
  f.native.publish = async input => {
    sends++;
    await publish(input);
    throw new Error('reply lost');
  };
  const { agent, agreement } = await f.prepare();
  await assert.rejects(agent.commit({ jobId: JOB }), { code: 'commitment_failed' });
  agent.close();
  const next = await f.open(), body = { jobId: JOB }, rawBody = Buffer.from(JSON.stringify(body));
  const request = { method: 'POST', path: '/dacs/v1/commitments', jobId: JOB, seller: seller.claim, buyer: buyer.claim,
    listingPin: next.listingPin, agreementHash: contentHash(agreement), bodyHash: sha256Hex(rawBody) };
  const recover = (readOnly = false) => next.reconcileTransport({ request, body, rawBody, readOnly });
  const saved = next.durableSessionOf(JOB);
  assert.equal(saved.commitmentPublishAsked, true);
  assert.equal(saved.commitCreatedAt, f.config.now());
  assert.equal(saved.commitment, undefined);
  const read = f.native.readRetained;
  f.native.readRetained = async () => ({ status: 'indeterminate', reason: 'offline' });
  f.signed.length = 0;
  assert.equal((await recover()).disposition, 'indeterminate');
  assert.deepEqual(next.durableSessionOf(JOB), saved);
  const saves = () => f.signed.filter(text => text.includes('"kind":"session"')).length;
  assert.equal(saves(), 0);
  f.native.readRetained = read;
  assert.equal((await recover()).disposition, 'present');
  assert.equal(saves(), 1);
  assert.equal(next.durableSessionOf(JOB).stage, 'committed');
  assert.equal((await recover(true)).disposition, 'present');
  assert.equal(saves(), 1);
  assert.equal(sends, 1);
  assert.equal(f.local.writes.length, 1);
});
