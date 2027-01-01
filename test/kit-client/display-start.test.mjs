import { strict as assert } from 'node:assert';
import test from 'node:test';
import { world } from './buyer-step-world.mjs';

const { OperationError } = await import('../../packages/dacs-client/src/client-errors.mjs');
const { bindPublicService } = await import('../../packages/dacs-client/src/purchases.mjs?wallet-flow');

// The shipped purchase checks, protocol and service. The seller has not answered yet.
async function open(t) {
  const w = await world(t, { identityOnly: true });
  w.openService();
  // The first check opens the saved rows. Without a seller answer no credential is known yet.
  await assert.rejects(w.protocol.refreshCredentials(w.get()), { code: 'credential_state_unknown' });
  const { accountId, id } = w.get();
  return Object.assign(w, { accountId, show: () => w.service.status(accountId, id, undefined, 'display'),
    prompt: () => w.service.readApprovalPrompt(accountId, id), claims: () => w.ops.history(id).filter(e => e.type === 'approval_step_claimed') });
}

test('an ordinary two-sided purchase offers Start before the seller has proven who it is', async t => {
  const w = await open(t), shown = w.show();
  assert.equal(Object.hasOwn(w.get().state.protocol.versionAdmission, 'admittedAt'), false);
  assert.equal(shown.versionMatch.state, 'expected');
  assert.equal(shown.versionMatch.words, 'You added this seller for this version. It has not proven yet who it is.');
  assert.deepEqual([shown.actions, shown.next, shown.problem], [['review Start'], 'Review Start on the local page.', null]);
  assert.deepEqual([shown.credentials.state, shown.payment.state, shown.payment.feeCapOs], ['not yet', 'not started', null]);
  assert.deepEqual(w.show(), shown);
  const prompt = w.prompt();
  assert.deepEqual([prompt.step, prompt.hash, prompt.revision], ['Start', shown.review.hash, shown.revision]);
  assert.match(prompt.text, /No payment is sent at Start\./);
});

test('Start is not offered once the seller left the own list, the list is unreadable or the saved expectation changed', async t => {
  const w = await open(t), { versionAdmission } = w.get().state.protocol;
  w.patch({ versionAdmission: { ...versionAdmission, pin: { ...versionAdmission.pin, base: 'f'.repeat(40) } } });
  assert.deepEqual([w.show().versionMatch.why, w.show().review], ['ADMISSION-OTHER-PARTY', null]);
  w.patch({ versionAdmission });
  assert.equal(w.show().review.step, 'Start');
  w.list.remove(w.seller.claim);
  const gone = w.show();
  assert.deepEqual([gone.versionMatch.state, gone.versionMatch.why, gone.review], ['ended', 'ADMISSION-NOT-LISTED', null]);
  assert.equal(gone.reason, 'This seller is not on your own list. Check who it is and read its Listing, and add it only if you want to buy from it.');
  assert.equal(w.prompt(), null);
  w.list.add(w.seller.claim, w.at);
  assert.equal(w.show().review.step, 'Start');
  w.db.exec('DROP TABLE own_list');
  const unread = w.show();
  assert.deepEqual([unread.versionMatch.state, unread.versionMatch.why, unread.review], ['unknown', 'ADMISSION-LIST-UNREADABLE', null]);
});

test('Start is claimed once, a waiting seller leaves the purchase open and a new decision goes on', async t => {
  const w = await open(t), asked = [];
  w.patch({ sessionDelegation: undefined, challenge: undefined });
  bindPublicService(w.service, { ...w.service, async agreementBeginRequest({ operationId }) {
    asked.push(operationId);
    throw new OperationError('seller_waiting', 'The seller asks this purchase to wait.');
  } });
  const wallet = { request: assert.fail };
  const step = () => {
    const { operationId, jobId, step, revision, hash, expiresAt } = w.prompt();
    return { account: w.accountId, operationId, jobId, step, revision, hash, expiresAt };
  };
  const first = step();
  await assert.rejects(w.service.sendApprovedStep(first, { wallet }), { code: 'seller_waiting' });
  assert.equal(w.claims().length, 1);
  assert.equal(w.get().status, 'agreement_pending');
  await assert.rejects(w.service.sendApprovedStep(first, { wallet }), { code: 'challenge_replayed' });
  assert.equal(asked.length, 1);
  const second = step();
  assert.ok(second.revision > first.revision);
  await assert.rejects(w.service.sendApprovedStep(second, { wallet }), { code: 'seller_waiting' });
  assert.deepEqual(asked, [w.id, w.id]);
  assert.equal(w.claims().length, 2);
  assert.equal(w.show().payment.state, 'not started');
});
