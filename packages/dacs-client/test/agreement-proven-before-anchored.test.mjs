// A two-sided Agreement counts as anchored only after the storage proof. The purchase store, the wallet journal and the
// Agreement step are the real ones. Only the answer of the storage proof is scripted here; the proof itself is tested in
// agreement-stored.test.mjs and agreement-stored-walk.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { contentHash, DACS_STANDARD_PIN } from '@kynesyslabs/dacs';
import { PHASE1_MODULE_VERSIONS, PHASE1_PROFILE_REVISION } from '@kynesyslabs/dacs/ingress/v1';
import { agreementCreateWorld } from './helpers/agreement-create-world.mjs';

const { createTwoSidedVet } = await import('../src/dacs/two-sided-vet.mjs');
const unused = () => assert.fail('reading the Agreement back may not check, sign or write a record');
// The service asks for every payment check beside a two-sided check. This test ends before a payment, so none may run.
const purchaseChecks = Object.fromEntries(['admission', 'requiredCredentials', 'walletFactsSync', 'closeUnpaid', 'closingText', 'proofStart', 'provePayment'].map(name => [name, unused]));

function vetWith(accountId, agreementStored) {
  return createTwoSidedVet({ accountId, ownList: { read: unused }, registry: unused, credentials: { read: unused },
    requirementFor: unused, write: unused, signatures: { verify: unused, resolvePublicKey: unused }, replies: unused, records: { fetch: unused, agreementStored },
    clock: () => ({ now: Date.now(), uncertainty: 0 }),
    currentProfile: { base: DACS_STANDARD_PIN, revision: PHASE1_PROFILE_REVISION, modules: PHASE1_MODULE_VERSIONS } });
}

// Each read-back has its own observation time. The write it names is the same.
const written = receipt => Object.fromEntries(Object.entries(receipt).filter(([name]) => !['observedAt', 'evidence'].includes(name)));

// The saved order as it is after its CREATE was sent and before the Agreement was read back.
function asSentTwoSided(w, id) {
  const { terms, state } = structuredClone(w.row(id));
  terms.protocol.partyCheck = 'two-sided';
  state.protocol.stage = 'agreement-signing';
  delete state.protocol.agreement;
  w.db.prepare('UPDATE operations SET terms = ?, terms_hash = ?, state = ? WHERE id = ?')
    .run(JSON.stringify(terms), contentHash(terms), JSON.stringify(state), id);
}

test('a two-sided Agreement stays open without its storage proof, sends nothing again, and is anchored once it is proven', async t => {
  const w = agreementCreateWorld(t, { twoSidedStore: true }), id = w.purchase(), asked = [];
  await w.submit(id);
  const { agreement } = w.row(id).state.protocol;
  assert.equal(agreement.anchorReceipt.transactionRef.value, w.node.created[0].hash);
  asSentTwoSided(w, id);

  let answer = () => false;
  const twoSidedVet = vetWith(w.accountId, async request => { asked.push(request); return answer(); });
  const sent = [w.wallet.requests, w.node.broadcasts, w.host.questions];
  for (const held of [() => false, () => undefined, () => 'true']) {
    answer = held;
    w.reopen(undefined, { twoSidedVet, purchaseChecks });
    await w.submit(id);
    const { status, state: { protocol } } = w.row(id);
    assert.deepEqual([status, protocol.stage, protocol.agreement, protocol.paymentRequest], ['agreement_pending', 'agreement-signing', undefined, 'no payment request yet']);
    assert.match(JSON.stringify(protocol), /waiting for a verified storage receipt/);
  }
  answer = () => true;
  w.reopen(undefined, { twoSidedVet, purchaseChecks });
  await w.submit(id);
  assert.deepEqual(written(w.row(id).state.protocol.agreement.anchorReceipt), written(agreement.anchorReceipt));
  assert.equal(asked.length, 4);
  for (const { jobId, artifact, receipt } of asked) {
    assert.equal(jobId, w.row(id).terms.protocol.jobId);
    assert.deepEqual([artifact, written(receipt)], [agreement.artifact, written(agreement.anchorReceipt)]);
  }
  assert.deepEqual([w.wallet.requests, w.node.broadcasts, w.host.questions], sent);
});

test('an ordinary one-sided Agreement is anchored without asking for that proof', async t => {
  const w = agreementCreateWorld(t, { twoSidedStore: true });
  w.reopen(undefined, { twoSidedVet: vetWith(w.accountId, unused), purchaseChecks });
  const id = w.purchase();
  await w.submit(id);
  assert.equal(w.row(id).state.protocol.agreement.anchorReceipt.transactionRef.value, w.node.created[0].hash);
});
