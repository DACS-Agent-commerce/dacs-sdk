import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mock } from 'node:test';
import { deserialize, serialize } from 'node:v8';
import { lateSellerCreatePass } from '../../src/devnet-demo/create-pass.mjs';
import { priorPaymentCheckpoint } from './prior-payment-checkpoint.mjs';
import { testRunCreate } from './agent-signing.mjs';
import { paidDelegatedHostWorld } from './delegated-host.mjs';
import { assertInProgress, attempts, effectsOf, expiryWorld, ONE_OF_EACH, PAYMENT_ANSWER_WAIT_MS, workEnded } from './payment-expiry-world.mjs';

const [root, phase] = process.argv.slice(2);
const file = join(root, 'node'), directories = { data: join(root, 'data'), wallet: join(root, 'wallet') };
const cleanup = [], t = { mock, after: fn => cleanup.push(fn) };
const deliveredOnly = { ...ONE_OF_EACH, evidenceSigned: 0, evidenceSent: 0, evidence: 0, deliveryEvidence: 0 };
let runCreate;
const nativeOptions = { directories, runCreate: lateSellerCreatePass(() => runCreate) };
const bind = boundary => { ({ runCreate } = testRunCreate({ effectBoundary: boundary })); };

async function submit() {
  const settled = Promise.withResolvers();
  let prior, savePriorPayment;
  const w = await expiryWorld(t, { nativeOptions, capabilities(built) {
    prior = priorPaymentCheckpoint(built.signer.integritySigner);
    return { ...built, signer: { ...built.signer, integritySigner: prior.integritySigner } };
  }, async beforePurchase({ native }) {
    savePriorPayment = await prior.open(native.dataDirectory, native.listing);
  }, onAgent(agent, boundary) {
    bind(boundary);
    const submitPayment = agent.submitDelegatedPayment;
    agent.submitDelegatedPayment = (...args) => submitPayment(...args).finally(settled.resolve);
  } });
  await savePriorPayment(w.native, w.agent(), w.body);
  const held = w.native.hold('deliverableBlock'), first = w.pay('first');
  await held.reached;
  w.advance(PAYMENT_ANSWER_WAIT_MS);
  await assertInProgress(w, await first);
  w.advance(60_001);
  held.release();
  await settled.promise;
  const { jobId } = w.s, lease = w.native.leaseUntil();
  assert.deepEqual(attempts(w), [null]);
  assert.ok(lease > w.native.clock());
  assert.equal(w.agent().durableSessionOf(jobId).deliveryHold.result.code, 'delivery-submission-ambiguous');
  assert.deepEqual(w.effects(), deliveredOnly);
  assert.deepEqual([w.counts.evidenceSignatures, w.native.counts.resends], [1, 0]);
  writeFileSync(file, serialize({ jobId, lease, retained: w.native.retain() }));
  process.kill(process.pid, 'SIGKILL');
}

async function reopen() {
  const { jobId, lease, retained } = deserialize(readFileSync(file)), s = { jobId };
  const checked = Promise.withResolvers();
  let reads = 0;
  const w = await paidDelegatedHostWorld(t, { nativeOptions: { ...nativeOptions, retained }, onAgent(agent, boundary) {
    bind(boundary);
    const check = agent.openDeliveryProblem;
    agent.openDeliveryProblem = async id => { reads++; const result = await check(id); checked.resolve(result); return result; };
  } });
  const { native } = w, early = phase === 'before';
  const delivery = native.node.applied.find(entry => entry.logicalAddress === `dacs4:deliverable:${jobId}`);
  let blocked = false;
  native.node.script.transferRead = (hash, record) => {
    if (hash === delivery.hash) { blocked = true; throw new Error('delivery unavailable'); }
    return record;
  };
  native.setClock(early ? lease - 1 : lease + 1);
  await w.restart();
  if (early) assert.equal(reads, 0);
  else assert.notEqual(await checked.promise, null);
  assert.equal(blocked, !early);
  assert.deepEqual(attempts({ ...w, s }), [null]);
  assert.deepEqual(effectsOf(w, s), deliveredOnly);
  assert.deepEqual([w.counts.evidenceSignatures, native.counts.resends], [0, 0]);
  if (early) process.kill(process.pid, 'SIGKILL');
  delete native.node.script.transferRead;
  w.advance(60_000);
  await w.restart();
  await workEnded({ ...w, s });
  assert.deepEqual(attempts({ ...w, s }), [{ status: null }, { status: 200 }]);
  assert.deepEqual(effectsOf(w, s), ONE_OF_EACH);
  assert.deepEqual([native.grantedReceipts(), w.counts.evidenceSignatures, native.counts.resends], [1, 1, 0]);
  assert.equal(w.agent().durableSessionOf(jobId).stage, 'delivered');
}

try {
  if (phase === 'submit') await submit();
  else await reopen();
} finally {
  for (const fn of cleanup.reverse()) await fn();
}
