import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalize } from '@kynesyslabs/dacs';
import { PHASE1_PROFILE_REVISION } from '@kynesyslabs/dacs/ingress/v1';
import { createProfileGate } from '../../../dist/ingress/v1/profile/gate.js';
import { JOB, NOW, buyer, seller } from './helpers/protocol-fixture.mjs';
import { loadRecoveryStart, RECOVERY_PROFILE } from './helpers/seller-recovery-profile.mjs';

// The seller goes on with this order after a restart, so its start check must know the order's revision.
await loadRecoveryStart();
const { SELLER_STATE_SIGNING_DOMAIN } = await import('../src/dacs/seller-durable-state.mjs');
const { sellerStoreInternals } = await import('../src/dacs/seller-transport-auth.mjs');
const { savedRequestFor } = await import('../src/dacs/seller-saved-request.mjs');
const { bindSellerProvider, wireTwoSidedHost } = await import('../src/dacs/two-sided-host.mjs');
const { twoSidedParts } = await import('../src/dacs/two-sided-parts.mjs');
const { proposalAdmissionFixture } = await import('./helpers/proposal-admission-fixture.mjs');
const { commitmentFixture } = await import('./helpers/commitment-fixture.mjs');

const otherJob = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const mode = 'counterparty';

async function restarted(t) {
  const f = await proposalAdmissionFixture(t, { assembled: true, vetMode: mode, realStoreLayout: true });
  // Supply the existing test policy and Vet capabilities, without either in-memory reader.
  const { local, ...ports } = f.config.sessionAdmission;
  for (const name of ['readSavedRequest', 'ownList']) delete ports[name];
  const profile = { ...local.profile, revision: PHASE1_PROFILE_REVISION };
  const { id, base, revision, modules, recordWrites } = profile;
  assert.equal(recordWrites, RECOVERY_PROFILE.recordWrites);
  const profileGate = createProfileGate({ active: { id, base, revision, modules, recordWrites }, declared: [profile],
    kept: [], earlierRevisions: [], refusedChainIdentities: [] });
  // The agent reads the host's two real stores through its admission. A host that also reads the Vet pair itself holds an
  // order without its opening instead (seller-start-opening.test.mjs).
  let wired;
  const sessionAdmission = Object.freeze({ ...ports, local: { ...local, profile }, profileGate,
    readSavedRequest: id => wired.agent.readSavedRequest(id), ownList: { read: () => wired.agent.ownList.read() } });
  const payload = { jobId: JOB, buyer: buyer.claim, seller: seller.claim, profile };
  const header = Buffer.from(canonicalize({ signature: 'A'.repeat(86) })).toString('base64url');
  const opening = jobId => savedRequestFor(local.policyDigest, { payload: { ...payload, jobId } }, header);

  async function open() {
    const { store } = f, { db, transaction, keepPurchaseProfileWithin } = sellerStoreInternals(store);
    const context = f.capability(mode);
    bindSellerProvider(context, { policyDigest: local.policyDigest, chosen: [], chain: { genesisHash: 'd'.repeat(64) },
      nodeSource: { fetch: assert.fail }, recordProof: { finalResultFrom: 'not-active' } });
    // Match host startup order. The checks do not exist until the agent has opened.
    const agent = await f.open({ demDeliveryContext: context, sessionAdmission, twoSided: () => {
      const host = { ...wired.agent };
      for (const name of ['readSavedRequest', 'ownList', 'readVetPair']) delete host[name];
      return host;
    } });
    const checks = wired = wireTwoSidedHost({
      context, db, store, dataDirectory: f.dir, seller: seller.claim, listing: f.listing, profile, agent,
      admission: () => ({ admissionRecord: store.challenges.jobBinding }), now: f.config.now, signal: t.signal,
    }, { ...twoSidedParts, stored: assert.fail, signing: { shardSize: 4, commitLock: true, widePoolFrom: null } });
    return { agent, checks, db, transaction, keepPurchaseProfileWithin };
  }

  const first = await open();
  first.checks.agent.ownList.add(buyer.claim, NOW);
  const admission = first.checks.buyerAdmission.admitted(JOB, buyer.claim, NOW);
  // The disabled wire keeps its transport tuple. The saved opening carries the
  // profile checked by the gate, as in seller-saved-request.test.mjs.
  first.transaction(() => first.keepPurchaseProfileWithin(JOB, RECOVERY_PROFILE, NOW, opening(JOB), admission));
  const request = await f.proposal(first.agent);
  first.agent.close();
  f.reopenStore();
  const { agent, db, checks } = await open();
  const ask = () => agent.receiveProposal(request);
  const before = f.signed.length;
  async function refuses(code, status) {
    await assert.rejects(ask(), { code, status });
    assert.equal(f.signed.length, before);
    assert.equal(agent.retainsCommitmentWork(JOB), false);
  }
  async function retry() {
    const result = await ask();
    assert.equal(result.disposition, 'complete');
    assert.ok(result.contribution);
    const contributions = () => f.signed.slice(before).filter(text => !text.startsWith(SELLER_STATE_SIGNING_DOMAIN));
    assert.equal(contributions().length, 1);
    assert.deepEqual((await ask()).contribution, result.contribution);
    assert.equal(contributions().length, 1);
  }
  return { db, list: checks.agent.ownList, opening, refuses, retry };
}

test('24 — after restart only the intact opening for this job and policy allows signing', async t => {
  const { db, opening, refuses, retry } = await restarted(t);
  const row = db.prepare('DELETE FROM kit_saved_requests WHERE job = ? RETURNING *').get(JOB);
  await refuses('PROFILE-JOB-MISSING', 409);
  db.prepare(`INSERT INTO kit_saved_requests (job, bytes, hash, policy_digest, admission, kept_at)
    VALUES (@job, @bytes, @hash, @policy_digest, @admission, @kept_at)`).run(row);
  const update = db.prepare('UPDATE kit_saved_requests SET bytes = ?, hash = ?, policy_digest = ? WHERE job = ?');
  const saved = opening(JOB), other = opening(otherJob);
  update.run(saved.bytes, other.hash, saved.policyDigest, JOB);
  await refuses('PROFILE-JOB-HELD', 503);
  update.run(other.bytes, other.hash, saved.policyDigest, JOB);
  await refuses('PROFILE-JOB-CONTRADICTORY', 409);
  update.run(saved.bytes, saved.hash, 'b'.repeat(64), JOB);
  await refuses('PROFILE-JOB-POLICY-CHANGED', 409);
  update.run(saved.bytes, saved.hash, saved.policyDigest, JOB);
  await retry();
});

test('25 — after restart the saved admission still needs the buyer on the current readable list', async t => {
  const { db, list, refuses, retry } = await restarted(t);
  list.remove(buyer.claim);
  await refuses('buyer_access_closed', 403);
  list.add(buyer.claim, NOW);
  const { pin } = list.read()[0];
  const changePin = db.prepare('UPDATE own_list SET pin = ? WHERE party = ?');
  changePin.run(canonicalize({ ...pin, revision: 'TP-1' }), buyer.claim);
  await refuses('buyer_access_closed', 403);
  changePin.run('{', buyer.claim);
  await refuses('PROFILE-JOB-HELD', 503);
  list.add(buyer.claim, NOW);
  const { admission } = db.prepare('SELECT admission FROM kit_saved_requests WHERE job = ?').get(JOB);
  const changeJob = db.prepare('UPDATE kit_saved_requests SET admission = ? WHERE job = ?');
  changeJob.run(canonicalize({ ...JSON.parse(admission), jobId: otherJob }), JOB);
  await refuses('buyer_access_closed', 403);
  changeJob.run(admission, JOB);
  await retry();
});

test('ordinary seller signs and commits once without consulting either two-sided store', async t => {
  const f = await commitmentFixture(t, { vetMode: 'tp1-g3-orchestrator' });
  let reads = 0;
  f.config.sessionAdmission.readSavedRequest = f.config.sessionAdmission.ownList.read = () => { reads++; assert.fail(); };
  const { agent } = await f.prepare();
  assert.equal((await agent.commit({ jobId: JOB })).status, 'committed');
  assert.equal((await agent.commit({ jobId: JOB })).status, 'committed');
  assert.equal(f.local.writes.length, 1);
  assert.equal(reads, 0);
});
