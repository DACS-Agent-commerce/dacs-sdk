// Offline-runnable real-wire tests for a lost commitment answer that comes back past its 30s signature life.
import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalize } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { commitmentWireWorld } from './helpers/delegated-commitment-wire-world.mjs';
import { REASK_GAP_MS, savedCommandBody } from '../src/dacs/delegated-commands.mjs';

const { commitments: COMMITMENTS } = DACS_SELLER_HTTP_PATHS;
/** Beyond the 30s wire response signature lifetime, well inside the session and approval. */
const PAST_ANSWER_LIFE_MS = 35_000;
/** Inside the 30s wire response signature lifetime. */
const INSIDE_ANSWER_LIFE_MS = 10_000;

test('a lost commitment answer replayed past its signature life is asked once more under a new ID in the same call and saves the seller receipt', async (t) => {
  const c = await commitmentWireWorld(t);
  c.loseNextAnswer();
  await c.recheck();

  const [[firstId, first]] = c.entries(COMMITMENTS);
  assert.deepEqual([c.get().status, c.protocol().stage, first.stage, c.protocol().sellerReceipt ?? null],
    ['agreement_pending', 'agreement-anchored', 'pending', null]);
  assert.deepEqual([c.counts.agreementWrites, c.counts.commitmentWrites, c.counts.walletSignatures, c.counts.paymentSends], [1, 1, 0, 0]);

  c.advance(PAST_ANSWER_LIFE_MS);
  await c.recheck();

  assert.deepEqual([c.get().status, c.protocol().stage], ['awaiting_approval', 'seller-committed']);
  assert.equal(c.protocol().sellerReceipt?.agreementHash, c.made.agreementHash, 'sellerReceipt is saved');
  const entries = c.entries(COMMITMENTS);
  assert.equal(entries.length, 2, 'one original pending entry and one answered re-ask');
  const [[id1, e1], [id2, e2]] = entries;
  assert.deepEqual([id1, e1.stage, e2.stage, e2.reaskOf], [firstId, 'pending', 'answered', firstId]);
  assert.notEqual(id1, id2);
  assert.equal(canonicalize(savedCommandBody(e2).body.payload), canonicalize(savedCommandBody(e1).body.payload));
  assert.deepEqual(c.commitmentSends().map(({ requestId }) => requestId), [id1, id1, id2], 'same ID tried first, then new ID in the same call');
  assert.deepEqual([c.counts.agreementWrites, c.counts.commitmentWrites, c.counts.walletSignatures, c.counts.paymentSends],
    [1, 1, 0, 0], 'one commitment write in total, no new Agreement write or wallet signature');
});

test('a lost commitment answer replayed inside its signature life still sends the same ID and bytes', async (t) => {
  const c = await commitmentWireWorld(t);
  c.loseNextAnswer();
  await c.recheck();
  const [[firstId, first]] = c.entries(COMMITMENTS);

  c.advance(INSIDE_ANSWER_LIFE_MS);
  await c.recheck();

  assert.deepEqual([c.get().status, c.protocol().stage], ['awaiting_approval', 'seller-committed']);
  assert.equal(c.protocol().sellerReceipt?.agreementHash, c.made.agreementHash);
  const entries = c.entries(COMMITMENTS);
  assert.equal(entries.length, 1, 'no second command entry');
  assert.deepEqual([entries[0][0], entries[0][1].stage], [firstId, 'answered']);
  const sends = c.commitmentSends();
  assert.deepEqual(sends.map(({ requestId }) => requestId), [firstId, firstId]);
  assert.equal(canonicalize(sends[1].body), canonicalize(savedCommandBody(first)), 'exact same command bytes');
  assert.equal(c.counts.commitmentWrites, 1);
});

test('an unusable answer to a commitment that never reached the seller before, or a network failure on a resend, does not start a second ask', async (t) => {
  await t.test('first send gets an unusable unsigned answer', async (t) => {
    const c = await commitmentWireWorld(t);
    c.unsignedNextAnswer(502);
    await c.recheck();
    assert.deepEqual([c.commitmentSends().length, c.entries(COMMITMENTS).length, c.entries(COMMITMENTS)[0][1].stage, c.protocol().stage],
      [1, 1, 'pending', 'agreement-anchored']);
    assert.equal(c.counts.commitmentWrites, 0);
  });

  await t.test('earlier send failed before first byte, then resend gets an unusable unsigned answer', async (t) => {
    const c = await commitmentWireWorld(t);
    c.loseNextUnsent();
    await c.recheck();
    const [[firstId]] = c.entries(COMMITMENTS);
    c.unsignedNextAnswer(502);
    await c.recheck();
    assert.deepEqual([c.commitmentSends().map(({ requestId }) => requestId), c.entries(COMMITMENTS).length, c.protocol().stage],
      [[firstId, firstId], 1, 'agreement-anchored'], 'still never reached seller before this send, so no second ID is admitted');
    assert.equal(c.counts.commitmentWrites, 0);
  });

  await t.test('resend of a command that may have reached the seller hits a network failure', async (t) => {
    const c = await commitmentWireWorld(t);
    c.loseNextAnswer();
    await c.recheck();
    const [[firstId]] = c.entries(COMMITMENTS);
    c.advance(PAST_ANSWER_LIFE_MS);
    c.failNextNetwork();
    await c.recheck();
    assert.deepEqual([c.commitmentSends().map(({ requestId }) => requestId), c.entries(COMMITMENTS).length, c.protocol().stage],
      [[firstId, firstId], 1, 'agreement-anchored'], 'network failure keeps the pending command without admitting a second ID');
    assert.equal(c.counts.commitmentWrites, 1);
  });
});

test('after the approval or session has ended, no new commitment command goes out for a lost answer', async (t) => {
  for (const limit of ['approval-ended', 'scope-ended', 'capability-ended']) {
    await t.test(limit, async (t) => {
      const c = await commitmentWireWorld(t);
      c.loseNextAnswer();
      await c.recheck();
      const [[firstId]] = c.entries(COMMITMENTS), savedEntries = canonicalize(c.entries(COMMITMENTS)), proto = c.protocol();

      if (limit === 'approval-ended') {
        c.advance(Date.parse(c.get().expiresAt) - c.now() + 1);
      } else if (limit === 'scope-ended') {
        c.advance(proto.sessionBegin.scope.expiresAt - c.now());
      } else {
        assert.ok(proto.sessionCommandCapability.expiresAt < proto.sessionBegin.scope.expiresAt);
        c.advance(proto.sessionCommandCapability.expiresAt - c.now());
      }
      await c.recheck();

      assert.deepEqual([canonicalize(c.entries(COMMITMENTS)), c.protocol().stage, c.counts.commitmentWrites],
        [savedEntries, 'agreement-anchored', 1], `${limit}: no new command ID is admitted`);
      assert.ok(c.commitmentSends().every(({ requestId }) => requestId === firstId), `${limit}: no new command ID went out`);
    });
  }
});

test('a process restart between the two commitment asks leaves one readable state and no extra commitment write', async (t) => {
  await t.test('restart after the lost answer before the recheck past signature life', async (t) => {
    const c = await commitmentWireWorld(t);
    c.loseNextAnswer();
    await c.recheck();
    const [[firstId]] = c.entries(COMMITMENTS);

    c.advance(PAST_ANSWER_LIFE_MS);
    c.reopen();
    assert.deepEqual([c.get().status, c.protocol().stage, c.entries(COMMITMENTS).length], ['agreement_pending', 'agreement-anchored', 1]);

    await c.recheck();
    assert.deepEqual([c.get().status, c.protocol().stage], ['awaiting_approval', 'seller-committed']);
    assert.equal(c.protocol().sellerReceipt?.agreementHash, c.made.agreementHash);
    assert.deepEqual([c.entries(COMMITMENTS).length, c.entries(COMMITMENTS)[1][1].reaskOf, c.counts.commitmentWrites], [2, firstId, 1]);
  });

  await t.test('restart after the second command is saved unanswered leaves one readable state and finishes with one commitment write', async (t) => {
    const c = await commitmentWireWorld(t);
    c.loseNextAnswer();
    await c.recheck();
    c.advance(PAST_ANSWER_LIFE_MS);
    // The resend of firstId gets the expired stored answer, then the new ID's answer is lost before it can be saved.
    c.scriptNext(async ({ cmdBody, completedRows }) => completedRows.get(cmdBody.requestId));
    c.loseNextAnswer();
    await c.recheck();
    assert.deepEqual([c.get().status, c.protocol().stage, c.entries(COMMITMENTS).length, c.counts.commitmentWrites],
      ['agreement_pending', 'agreement-anchored', 2, 1]);

    c.reopen();
    assert.deepEqual([c.get().status, c.protocol().stage, c.entries(COMMITMENTS).length], ['agreement_pending', 'agreement-anchored', 2]);
    await c.recheck();
    assert.deepEqual([c.get().status, c.protocol().stage, c.counts.commitmentWrites], ['awaiting_approval', 'seller-committed', 1]);
    assert.equal(c.protocol().sellerReceipt?.agreementHash, c.made.agreementHash);
  });
});

for (const step of [-1, REASK_GAP_MS - 1]) {
  test(`a late commitment uses a fresh nonce after a replay refusal and a clock step of ${step} ms`, async (t) => {
    const c = await commitmentWireWorld(t);
    c.loseNextAnswer();
    await c.recheck();
    const [[firstId]] = c.entries();
    c.advance(PAST_ANSWER_LIFE_MS);
    c.scriptNext(() => undefined); // Return the stored answer to the original request.
    c.scriptRefusal(409, 'peer_request_replayed');
    await c.recheck();
    const [, [secondId, refused]] = c.entries();
    assert.deepEqual([refused.refusal.status, refused.refusal.error], [409, 'peer_request_replayed']);
    assert.deepEqual(c.commitmentSends().map(({ requestId }) => requestId), [firstId, firstId, secondId]);

    c.advance(step);
    await c.recheck();
    assert.deepEqual(c.commitmentSends().map(({ requestId }) => requestId), [firstId, firstId, secondId]);
    assert.deepEqual(c.entries().map(([id]) => id), [firstId, secondId]);
    // A clock correction starts the full gap again at the time of this check.
    c.advance(step < 0 ? REASK_GAP_MS : 1);
    await c.recheck();
    const [, , [thirdId, answered]] = c.entries();
    assert.deepEqual(c.commitmentSends().map(({ requestId }) => requestId), [firstId, firstId, secondId, thirdId]);
    assert.equal(new Set([firstId, secondId, thirdId]).size, 3);
    const nonces = [firstId, secondId, thirdId].map(id => JSON.parse(c.completedRows.get(id).body.toString()).request.nonce);
    assert.ok(nonces.every(nonce => typeof nonce === 'string' && nonce.length > 0));
    assert.equal(new Set(nonces).size, 3);
    assert.deepEqual([answered.reaskOf, c.protocol().stage], [firstId, 'seller-committed']);
    assert.deepEqual([c.counts.agreementWrites, c.counts.commitmentWrites, c.counts.walletSignatures, c.counts.paymentSends], [1, 1, 0, 0]);
  });
}
