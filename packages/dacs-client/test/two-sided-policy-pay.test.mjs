// A saved two-sided purchase is asked for its approved policy again at its approval and when its payment is handed out.
// The purchase store, the wallet journal, the protocol, the challenges and the service are the real ones; the node, the seller and the keys are stand-ins.
import test from 'node:test';
import assert from 'node:assert/strict';
import { approved, digestOf, policy } from './helpers/approved-policy.mjs';

// Only this process reads the Phase 1 wire form. The shipped switch stays off.
await import('../../../test/wire/privateProfile.mjs');
const { contentHash, DACS_STANDARD_PIN } = await import('@kynesyslabs/dacs');
const { PHASE1_MODULE_VERSIONS, PHASE1_PROFILE_REVISION } = await import('@kynesyslabs/dacs/ingress/v1');
const { agreementCreateWorld } = await import('./helpers/agreement-create-world.mjs');
const { createTwoSidedVet, keepPolicyRecord } = await import('../src/dacs/two-sided-vet.mjs');
const unused = () => assert.fail('the policy question may not check, sign or write a record');
const settled = () => new Promise(resolve => setTimeout(resolve, 20));
const MISSING = 'POLICY-MISSING', NOT_APPROVED = 'POLICY-NOT-APPROVED';

// A purchase saved by a program whose policy was approved, opened by one with this record.
async function saved(t, record, { partyCheck = 'two-sided' } = {}) {
  t.after(async () => { approved.length = 0; await settled(); });
  const w = agreementCreateWorld(t, { twoSidedStore: true });
  await settled();
  const twoSidedVet = createTwoSidedVet({ accountId: w.accountId, ownList: { read: unused }, registry: unused, credentials: { read: unused },
    requirementFor: unused, write: unused, signatures: { verify: unused, resolvePublicKey: unused }, replies: unused, records: { fetch: unused },
    clock: () => ({ now: Date.now(), uncertainty: 0 }), currentProfile: { base: DACS_STANDARD_PIN, revision: PHASE1_PROFILE_REVISION, modules: PHASE1_MODULE_VERSIONS } });
  if (record) keepPolicyRecord(twoSidedVet, record);
  const purchaseChecks = Object.fromEntries(['admission', 'requiredCredentials', 'walletFactsSync', 'closeUnpaid', 'closingText', 'proofStart', 'provePayment'].map(name => [name, unused]));
  w.reopen(undefined, { connection: 'TEST-policy', twoSidedVet, purchaseChecks });
  const id = w.purchase(), { terms } = structuredClone(w.row(id));
  if (partyCheck) terms.protocol.partyCheck = partyCheck;
  w.db.prepare('UPDATE operations SET terms = ?, terms_hash = ? WHERE id = ?').run(JSON.stringify(terms), contentHash(terms), id);
  w.ops.transition(id, 'agreement_pending', 'awaiting_approval');
  const request = { operationId: id, token: w.ops.handoffTokenFor(id) }, count = table => w.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
  return { w, id,
    ask: address => w.service.issueApprovalChallenge({ ...request, address: address ?? w.buyer.address }),
    approve: () => w.service.approve({ ...request, challengeId: 'TEST-none', signature: '0'.repeat(128) }),
    handOut: () => w.service.prepareHandoff(request),
    unpaid: status => assert.deepEqual([w.row(id).status, count('approvals'), count('challenges'), w.coordinates.get(id), w.wallet.requests, w.node.broadcasts], [status, 0, 0, null, 0, 0]) };
}
const codeOf = run => run().then(() => null, error => error?.code);
const refused = code => ({ name: 'OperationError', code, message: /can't be approved or paid here\. No payment was started\./ });

for (const [name, code, record] of [['without a policy record', MISSING, null], ['whose policy record is no longer on the approved list', NOT_APPROVED, policy]]) {
  test(`a saved two-sided purchase ${name} is not approved and no payment is handed out, twice`, async t => {
    const { w, id, ask, approve, handOut, unpaid } = await saved(t, record);
    for (let i = 0; i < 2; i++) {
      await assert.rejects(ask(), refused(code));
      await assert.rejects(approve(), refused(code));
    }
    unpaid('awaiting_approval');
    w.ops.transition(id, 'awaiting_approval', 'approved');
    for (let i = 0; i < 2; i++) await assert.rejects(handOut(), refused(code));
    unpaid('approved');
  });
}

test('with the approved policy each of the three steps goes on to its next question, and taking it off the list stops them again', async t => {
  const { w, id, ask, approve, handOut, unpaid } = await saved(t, policy);
  approved.push(digestOf(policy));
  await assert.rejects(ask(w.seller.address), { code: 'wrong_wallet' });
  const next = await codeOf(approve);
  assert.ok(next && !next.startsWith('POLICY-'), next);
  approved.length = 0;
  await assert.rejects(approve(), refused(NOT_APPROVED));
  w.ops.transition(id, 'awaiting_approval', 'approved');
  await assert.rejects(handOut(), refused(NOT_APPROVED));
  approved.push(digestOf(policy));
  assert.ok(!(await codeOf(handOut))?.startsWith('POLICY-'));
  unpaid('approved');
});

test('a payment that was handed out already is only read back, without the policy question', async t => {
  const { w, id, handOut } = await saved(t, null);
  w.ops.transition(id, 'awaiting_approval', 'payment_handoff');
  assert.equal((await handOut()).payload, null);
  assert.equal(w.row(id).status, 'payment_handoff');
});

test('an ordinary purchase is not asked for a policy record at any of the three steps', async t => {
  const { w, id, ask, approve, handOut } = await saved(t, null, { partyCheck: null });
  await assert.rejects(ask(w.seller.address), { code: 'wrong_wallet' });
  assert.ok(!(await codeOf(approve))?.startsWith('POLICY-'));
  w.ops.transition(id, 'awaiting_approval', 'approved');
  assert.ok(!(await codeOf(handOut))?.startsWith('POLICY-'));
});
