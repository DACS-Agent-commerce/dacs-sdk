// Select the paired profile before loading the SDK. The ordinary file keeps TP-1.
import assert from 'node:assert/strict';
import test from 'node:test';

await import('../../../test/wire/privateProfile.mjs');
const { createBuyerWorld, closedReason, expiredChallengeHelp, moneyFacts, moneyInput,
  CHALLENGE_EXPIRED, START_AGAIN, CHECK_FIRST, NO_PAYMENT_REQUEST } = await import('./helpers/real-expiry-display.mjs');

test('real two-sided saved fields from joinTwoSidedVet + real delegated expiry yield clear words and fail closed on unknown fields/events', async t => {
  const w = await createBuyerWorld(t, { twoSided: true });
  for (let i = 0; i < 2; i++) {
    const { id, row, history } = await w.runExpiredPurchase(i);
    assert.equal(row.state.protocol.paymentRequest, NO_PAYMENT_REQUEST);
    assert.equal(row.terms.protocol.partyCheck, 'two-sided');
    assert.ok(history.some(e => e.type === 'protocol_seller_session_requested'));
    assert.ok(Number.isSafeInteger(row.state.protocol.revision));
    assert.ok(Number.isSafeInteger(row.state.protocol.progressGeneration));
    assert.equal(expiredChallengeHelp(row), START_AGAIN);
    assert.equal(closedReason(row, history), CHALLENGE_EXPIRED);
    assert.deepEqual(moneyFacts(moneyInput(row, history)), { money: 'clear', ownHash: null, closed: CHALLENGE_EXPIRED });

    // Repeat read on the same snapshot.
    assert.equal(expiredChallengeHelp(row), START_AGAIN);
    assert.equal(closedReason(row, history), CHALLENGE_EXPIRED);
    assert.deepEqual(moneyFacts(moneyInput(row, history)), { money: 'clear', ownHash: null, closed: CHALLENGE_EXPIRED });

    // Unknown field, corrupted revision/progressGeneration/sellerSessionFinalAt, or unknown event must still fail closed.
    for (const badPatch of [{ unexpectedField: true }, { recipeSnapshotHash: 'b'.repeat(64) }, { paymentEvidence: {} },
      { revision: -1 }, { revision: '1' }, { progressGeneration: -1 }, { progressGeneration: null },
      { sellerSessionFinalAt: -1 }, { sellerSessionFinalAt: 'bad' }]) {
      const bad = structuredClone(row);
      Object.assign(bad.state.protocol, badPatch);
      assert.equal(expiredChallengeHelp(bad), CHECK_FIRST);
      assert.equal(closedReason(bad, history), null);
      assert.equal(moneyFacts(moneyInput(bad, history)).money, 'unknown');
    }
    for (const badType of ['protocol_unknown_event', 'protocol_identity_presented', 'approved']) {
      const badHistory = [history[0], { seq: 2, type: badType, data: {} }, ...history.slice(1).map(e => ({ ...e, seq: e.seq + 1 }))];
      assert.equal(closedReason(row, badHistory), null);
      assert.equal(moneyFacts(moneyInput(row, badHistory)).money, 'unknown');
    }
    assert.equal(moneyFacts(moneyInput(row, history, { approval: undefined })).money, 'unknown');
    assert.equal(moneyFacts(moneyInput(row, history, { nonceConsumption: undefined })).money, 'unknown');

    await w.reopen();
    const reopened = w.read(id);
    assert.deepEqual(reopened.row, row);
    assert.deepEqual(reopened.history, history);
    assert.equal(expiredChallengeHelp(reopened.row), START_AGAIN);
    assert.equal(closedReason(reopened.row, reopened.history), CHALLENGE_EXPIRED);
    assert.deepEqual(moneyFacts(moneyInput(reopened.row, reopened.history)), { money: 'clear', ownHash: null, closed: CHALLENGE_EXPIRED });
  }
});

test('the plan of a two-sided order without a saved check answers vet_not_passed after the expiry and leaves the order open', async t => {
  const w = await createBuyerWorld(t, { twoSided: true }), { id, ask } = await w.expiredOrder(0), before = w.traces();
  assert.deepEqual(before.rows.find(([name]) => name === 'directed_vet_rows')[1], []);
  assert.ok(before.signatures > 0 && before.requests > 0);
  await assert.rejects(ask(), { code: 'vet_not_passed', message: 'The purchase cannot continue with this check.' });
  // Nothing was signed or sent, and no saved row changed, so nothing was ended or freed.
  assert.deepEqual(w.traces(), before);
  const { row, history } = w.read(id);
  assert.equal(row.status, 'agreement_pending');
  assert.equal(row.state.protocol.stage, 'identity');
  assert.equal(expiredChallengeHelp(row), null);
  assert.equal(closedReason(row, history), null);
});
