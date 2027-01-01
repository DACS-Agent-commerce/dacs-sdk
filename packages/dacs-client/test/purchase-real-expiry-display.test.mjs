import assert from 'node:assert/strict';
import test from 'node:test';
import { createBuyerWorld, closedReason, expiredChallengeHelp, moneyFacts, moneyInput,
  CHALLENGE_EXPIRED, START_AGAIN, releasedUnmarked } from './helpers/real-expiry-display.mjs';

test('real ordinary delegated local expiry yields clear words across repeat, restart and next purchase', async t => {
  const w = await createBuyerWorld(t);
  for (let i = 0; i < 2; i++) {
    const { id, row, history } = await w.runExpiredPurchase(i);
    assert.equal(row.terms.protocol.wireProfile.revision, 'TP-1');
    assert.equal(releasedUnmarked(row.terms, row.state.protocol), true);
    assert.ok(history.some(e => e.type === 'protocol_seller_session_requested'));
    assert.ok(Number.isSafeInteger(row.state.protocol.revision));
    assert.ok(Number.isSafeInteger(row.state.protocol.progressGeneration));
    assert.equal(expiredChallengeHelp(row), START_AGAIN);
    assert.equal(closedReason(row, history), CHALLENGE_EXPIRED);
    assert.deepEqual(moneyFacts(moneyInput(row, history)), { money: 'clear', ownHash: null, closed: CHALLENGE_EXPIRED });

    for (const badType of ['protocol_unknown_event', 'protocol_identity_presented', 'approved']) {
      const badHistory = [history[0], { seq: 2, type: badType, data: {} }, ...history.slice(1).map(e => ({ ...e, seq: e.seq + 1 }))];
      assert.equal(closedReason(row, badHistory), null);
      assert.equal(moneyFacts(moneyInput(row, badHistory)).money, 'unknown');
    }
    assert.equal(moneyFacts(moneyInput(row, history, { approval: undefined })).money, 'unknown');
    assert.equal(moneyFacts(moneyInput(row, history, { nonceConsumption: undefined })).money, 'unknown');

    await w.reopen();
    const reopened = w.read(id);
    assert.equal(releasedUnmarked(reopened.row.terms, reopened.row.state.protocol), true);
    assert.equal(expiredChallengeHelp(reopened.row), START_AGAIN);
    assert.equal(closedReason(reopened.row, reopened.history), CHALLENGE_EXPIRED);
    assert.deepEqual(moneyFacts(moneyInput(reopened.row, reopened.history)), { money: 'clear', ownHash: null, closed: CHALLENGE_EXPIRED });
  }
});
