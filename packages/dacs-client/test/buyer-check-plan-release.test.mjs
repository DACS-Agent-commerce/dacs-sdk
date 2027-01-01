// The unused check plan of an ended order no longer holds the wallet. The purchase store, the journal, the protocol factory and the SR-2
// adapter are the real ones (helpers/agreement-create-world.mjs); the node and the seller are stand-ins.
import test from 'node:test';
import assert from 'node:assert/strict';
import { contentHash, DACS_STANDARD_PIN, partyVetCompositeAddress } from '@kynesyslabs/dacs';
import { PHASE1_MODULE_VERSIONS, PHASE1_PROFILE_REVISION } from '@kynesyslabs/dacs/ingress/v1';
import { agreementCreateWorldWithDomain as agreementCreateWorld } from './helpers/agreement-create-world.mjs';

const { createDemosSr2Adapter } = await import('../src/dacs/demos-sr2-adapter.mjs');
const { createTwoSidedVet } = await import('../src/dacs/two-sided-vet.mjs');
const { planLane } = await import('../src/dacs/demos-sr2-lane.mjs');
const { keyCallLane, walletLaneKey } = await import('../src/wallet/wallet-lane.mjs');

const artifactKind = 'CompositeVerificationRecord', network = 'testnet';
const planner = w => createDemosSr2Adapter({ rpcUrl: w.source.pins.endpoint, sourceCapability: w.source,
  journal: planLane({ network, journal: w.journal, sourceCapability: w.source }).adapterJournal });
const checks = async w => (await w.journal.entries()).map(([, row]) => row).filter(row => row?.artifactKind === artifactKind);
const spent = w => [w.host.questions, w.wallet.requests, w.node.broadcasts];

// The check record of the order `id`, planned as its writer plans it. The order is two-sided from here.
async function planCheck(w, id, overallDecision = 'pass') {
  w.db.prepare("UPDATE operations SET terms = json_set(terms, '$.protocol.partyCheck', 'two-sided') WHERE id = ?").run(id);
  const { jobId } = w.row(id).terms.protocol;
  const body = { recordVersion: '1', jobId, evaluatedParty: w.seller.claim, generatedAt: 1000, bundleHash: 'a'.repeat(64),
    requirementHash: 'b'.repeat(64), overallDecision, freshness: [], supplementary: [], dealSpecific: [] };
  const value = w.buyer.signBytes(Buffer.from('dacs-composite:v1:' + contentHash(body))).toString('base64url');
  return planner(w).planWrite({ writer: w.buyer.claim, logicalAddress: partyVetCompositeAddress(jobId, w.seller.claim), artifactKind,
    artifact: { ...body, signature: { algorithm: 'ed25519', signer: w.buyer.claim, value } } });
}
const handOut = (w, { planId }) => planner(w).takeStorageAnchorHandoff({ planId, walletAddress: w.buyer.address, network });
const end = (w, id, status) => w.ops.transition(id, 'agreement_pending', status, { data: { reason: 'TEST', nonceFence: null } });

async function ordinaryPurchase(w) {
  const id = w.purchase();
  await w.submit(id);
  return { id, protocol: w.row(id).state.protocol };
}

for (const status of ['cancelled', 'expired', 'agreement_rejected']) {
  test('the next start frees the unused check plan of an order that is ' + status + ', and it can never be handed out', async t => {
    const w = agreementCreateWorld(t), id = w.purchase(), plan = await planCheck(w, id);
    assert.deepEqual(await w.protocol.freeEndedPlans(), []);
    assert.equal((await checks(w))[0].stage, 'prepared', 'an open order keeps its plan');
    end(w, id, status);
    w.reopen();
    assert.deepEqual(await w.protocol.freeEndedPlans(), []);
    const [freed] = await checks(w);
    assert.deepEqual([freed.stage, freed.retirement], ['denied-unsigned', { reason: 'purchase-ended-before-handoff' }]);
    await assert.rejects(handOut(w, plan), { code: 'handoff-already-issued' });
    assert.deepEqual(await w.protocol.freeEndedPlans(), []);
    const { protocol } = await ordinaryPurchase(w);
    assert.equal(protocol.stage, 'agreement-anchored', JSON.stringify(protocol.attempts));
    assert.deepEqual([(await checks(w)).length, ...spent(w)], [1, 1, 1, 1]);
  });
}

for (const [name, close] of [['a cancel', (w, id) => end(w, id, 'cancelled')], ['a passed window that nothing saved', (w, id) => w.passWindow(id)]]) {
  test('after ' + name + ' an ordinary purchase leaves the unused check plan alone', async t => {
    const w = agreementCreateWorld(t), id = w.purchase();
    await planCheck(w, id);
    const open = await ordinaryPurchase(w);
    assert.match(open.protocol.attempts.at(-1).reason, /wallet-fenced/, 'the plan of an open order is kept');
    close(w, id);
    const saved = w.row(id), plans = await checks(w);
    await w.submit(open.id);
    assert.deepEqual(w.row(id), saved);
    assert.deepEqual(await checks(w), plans);
    assert.deepEqual(spent(w), [0, 0, 0]);
    assert.equal(w.row(open.id).state.protocol.attempts.at(-1).reason, open.protocol.attempts.at(-1).reason);
  });
}

test('a handed out check holds the wallet without naming its order to an ordinary purchase', async t => {
  const w = agreementCreateWorld(t), id = w.purchase();
  await handOut(w, await planCheck(w, id));
  const [saved] = await checks(w);
  assert.equal(saved.stage, 'handoff-issued');
  end(w, id, 'cancelled');
  w.reopen();
  assert.deepEqual(await w.protocol.freeEndedPlans(), []);
  const { protocol } = await ordinaryPurchase(w);
  assert.equal(protocol.attempts.at(-1).reason,
    'anchor: wallet anchor: wallet-fenced: another unresolved wallet handoff owns the nonce lane; the hash of its transaction is unknown');
  assert.deepEqual(await checks(w), [saved]);
  assert.deepEqual(spent(w), [0, 0, 0]);
});

test('any trace of a request keeps the plan of an ended order', async t => {
  const w = agreementCreateWorld(t), id = w.purchase();
  await planCheck(w, id);
  const [saved] = await checks(w);
  const { chainIdentity } = w.source.pins;
  const key = walletLaneKey(keyCallLane({ network, chainIdentity, address: saved.owner, nativeAddress: saved.nativeAddress }));
  await w.journal.put(key, { stage: 'request-taken', requestHash: 'c'.repeat(64), nonce: saved.nonce, requestId: 'TEST' });
  end(w, id, 'cancelled');
  assert.deepEqual(await w.protocol.freeEndedPlans(), [{ operationId: id, code: 'agreement_handoff_unproven' }]);
  assert.deepEqual(await checks(w), [saved]);
});

test('a failed check also waits for explicit cleanup before an ordinary purchase can use the wallet', async t => {
  const w = agreementCreateWorld(t), id = w.purchase();
  await planCheck(w, id, 'fail');
  end(w, id, 'cancelled');
  const open = await ordinaryPurchase(w);
  assert.deepEqual((await checks(w)).map(plan => plan.stage), ['prepared']);
  assert.deepEqual(spent(w), [0, 0, 0]);
  assert.deepEqual(await w.protocol.freeEndedPlans(), []);
  await w.submit(open.id);
  assert.equal(w.row(open.id).state.protocol.stage, 'agreement-anchored');
  assert.deepEqual((await checks(w)).map(plan => plan.stage), ['denied-unsigned']);
});

test('the host can free the check plan of an order that ended before its Agreement was planned', async t => {
  const w = agreementCreateWorld(t), id = w.purchase();
  await planCheck(w, id);
  w.db.prepare("UPDATE operations SET state = json_remove(state, '$.protocol.planned') WHERE id = ?").run(id);
  await assert.rejects(w.retire(id), { code: 'invalid_state' });
  assert.equal((await checks(w))[0].stage, 'prepared');
  end(w, id, 'cancelled');
  assert.deepEqual(await w.retire(id), { retired: true });
  assert.equal((await checks(w))[0].stage, 'denied-unsigned');
  assert.deepEqual(spent(w), [0, 0, 0]);
});

test('the check step frees the unused plan of another ended order, and its own when the order ends during the step', async t => {
  const w = agreementCreateWorld(t, { twoSidedStore: true }), unused = () => assert.fail('nothing may be checked, signed or written here');
  const purchaseChecks = Object.fromEntries(['admission', 'requiredCredentials', 'walletFactsSync', 'closeUnpaid', 'closingText', 'proofStart', 'provePayment'].map(name => [name, unused]));
  const twoSidedVet = createTwoSidedVet({ accountId: w.accountId, ownList: { read: unused }, registry: unused, credentials: { read: unused }, requirementFor: unused,
    write: unused, resume: unused, signatures: { verify: unused, resolvePublicKey: unused }, replies: unused, records: { fetch: unused, agreementStored: unused },
    clock: () => ({ now: Date.now(), uncertainty: 0 }), currentProfile: { base: DACS_STANDARD_PIN, revision: PHASE1_PROFILE_REVISION, modules: PHASE1_MODULE_VERSIONS } });
  w.reopen(undefined, { twoSidedVet, purchaseChecks });
  // These orders have no saved check record, so the step itself always refuses. Only the plans around it matter here.
  const step = async id => {
    w.db.prepare("UPDATE operations SET terms = json_set(terms, '$.protocol.partyCheck', 'two-sided') WHERE id = ?").run(id);
    await assert.rejects(w.protocol.vetStep(w.row(id)), { code: 'vet_not_passed' });
  };
  const own = w.purchase(), other = w.purchase();
  await step(own);
  await planCheck(w, other);
  end(w, other, 'cancelled');
  await step(own);
  assert.deepEqual((await checks(w)).map(plan => plan.stage), ['denied-unsigned']);
  await planCheck(w, own);
  await step(own);
  assert.deepEqual((await checks(w)).map(plan => plan.stage).toSorted(), ['denied-unsigned', 'prepared'], 'an open order keeps its plan');
  w.passWindow(own);
  await step(own);
  assert.equal(w.row(own).status, 'expired');
  assert.deepEqual((await checks(w)).map(plan => plan.stage), ['denied-unsigned', 'denied-unsigned']);
  assert.deepEqual(spent(w), [0, 0, 0]);
});

test('an ordinary purchase never makes a check plan', async t => {
  const w = agreementCreateWorld(t);
  const { protocol } = await ordinaryPurchase(w);
  assert.equal(protocol.stage, 'agreement-anchored');
  assert.deepEqual(await checks(w), []);
  assert.deepEqual(spent(w), [1, 1, 1]);
});
