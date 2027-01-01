import test from 'node:test';
import assert from 'node:assert/strict';
import { connect, START } from './helpers/payment-time-world.mjs';
import { OperationError } from '../src/client-errors.mjs';

function approval(t, paired, options) {
  const w = connect(':memory:', START, paired);
  t.after(() => w.db.close());
  w.db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)')
    .run(w.accountId, 'TEST', w.accountId, new Date(START).toISOString());
  if (options) w.service = w.serviceFor({ paymentInclusionMarginMs: 180_000, ...options });
  w.request = w.open('awaiting_approval', START + 3_600_000);
  return w;
}

test('a rejected Listing changes ordinary terms immediately but a two-sided order waits for confirmation', async t => {
  for (const paired of [false, true]) {
    let reads = 0;
    const w = approval(t, paired, { verifier: { verify: async () => {
      reads++;
      return { chainAnswered: true, checks: [], contentHash: w.row().terms.listing.contentHash,
        transactable: false, disposition: 'rejected', standardReaderReason: 'listing-signature-invalid' };
    } } });
    await assert.rejects(w.service.issueApprovalChallenge({ ...w.request, address: w.wallet }),
      { code: paired ? 'listing_recheck_unavailable' : 'terms_changed' });
    assert.equal(reads, paired ? 3 : 1);
    assert.equal(w.row().status, paired ? 'awaiting_approval' : 'terms_changed');
  }
});

test('only two-sided approvals need the missing unpaid mark for a link and challenge', async t => {
  for (const paired of [false, true]) {
    const w = approval(t, paired);
    w.db.prepare(`UPDATE operations SET state = json_set(json_remove(state, '$.protocol.paymentRequest'),
      '$.protocol.nativePaymentLaneIssued', json('true')) WHERE id = ?`).run(w.request.operationId);
    const view = w.service.status(w.accountId, w.request.operationId);
    assert.equal(Boolean(view.approvalUrl), !paired);
    const challenge = w.service.issueApprovalChallenge({ ...w.request, address: w.wallet });
    if (paired) await assert.rejects(challenge, { code: 'payment_state_unknown' });
    else assert.equal((await challenge).challengeId, 'TEST-id');
  }
});

test('only two-sided commitment refusals save a payment clock reading', async t => {
  for (const paired of [false, true]) {
    const reason = 'payment_time_too_short';
    const protocol = { available: true, ...(paired ? { vetStep() {}, usePaymentClock() {} } : {}),
      recheckCommitment() { throw new OperationError(reason, 'test refusal'); } };
    const w = approval(t, paired, { protocol });
    await assert.rejects(w.service.issueApprovalChallenge({ ...w.request, address: w.wallet }), { code: reason });
    const event = w.events().find(e => e.type === 'commitment_recheck_refused');
    if (paired) assert.ok(Number.isSafeInteger(event.data.paymentTime) && event.data.paymentTime >= START);
    assert.deepEqual(event.data, { stage: 'pre-approval', reason, ...(paired ? { paymentTime: event.data.paymentTime } : {}) });
  }
});
