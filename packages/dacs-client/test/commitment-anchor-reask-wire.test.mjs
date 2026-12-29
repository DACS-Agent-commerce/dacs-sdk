// Offline-runnable real-wire tests for delegated commitment 422 agreement_not_anchored re-asks and limits.
import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalize } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { commitmentWireWorld } from './helpers/delegated-commitment-wire-world.mjs';
import { REASK_GAP_MS, refusedWithoutResult, savedCommandBody } from '../src/dacs/delegated-commands.mjs';
import { sessionRequestKey } from '../src/dacs/seller-session-records.mjs';

const { bundleRequest: BUNDLE, commitments: COMMITMENTS, commitmentSignature: COMMITMENT_SIGNATURE, payments: PAYMENTS } = DACS_SELLER_HTTP_PATHS;

test('commitment 422 agreement_not_anchored is asked again after the gap and reaches seller-committed with one write of each', async (t) => {
  const c = await commitmentWireWorld(t);
  c.scriptRefusal(422, 'agreement_not_anchored');
  await c.recheck();

  assert.deepEqual([c.get().status, c.protocol().stage], ['agreement_pending', 'agreement-anchored']);
  assert.deepEqual([c.counts.agreementWrites, c.counts.commitmentWrites, c.counts.walletSignatures, c.counts.paymentSends], [1, 0, 0, 0]);
  const [[firstId, first]] = c.entries(COMMITMENTS);
  assert.deepEqual([first.stage, first.refusal.status, first.refusal.error], ['answered', 422, 'agreement_not_anchored']);

  const due = c.protocol().sellerRequests[sessionRequestKey(firstId)].sentAt + REASK_GAP_MS;
  c.advance(Math.max(0, due - c.now()));
  await c.recheck();

  assert.deepEqual([c.get().status, c.protocol().stage], ['awaiting_approval', 'seller-committed']);
  assert.equal(c.protocol().sellerReceipt?.agreementHash, c.made.agreementHash);
  const entries = c.entries(COMMITMENTS);
  assert.equal(entries.length, 2, 'two commitment command entries');
  const [[id1, e1], [id2, e2]] = entries;
  assert.notEqual(id1, id2, 'two distinct command IDs');
  assert.equal(e2.reaskOf, id1, 'reaskOf names the first command');
  assert.equal(canonicalize(savedCommandBody(e2).body.payload), canonicalize(savedCommandBody(e1).body.payload), 'canonically equal payloads');
  assert.deepEqual(c.commitmentSends().map(({ requestId }) => requestId), [id1, id2]);
  assert.deepEqual([c.counts.agreementWrites, c.counts.commitmentWrites, c.counts.walletSignatures, c.counts.paymentSends], [1, 1, 0, 0]);
});

test('a second commitment ask inside the re-ask gap after 422 agreement_not_anchored sends nothing', async (t) => {
  const c = await commitmentWireWorld(t);
  c.scriptRefusal(422, 'agreement_not_anchored');
  await c.recheck();
  const [[firstId]] = c.entries(COMMITMENTS);
  const due = c.protocol().sellerRequests[sessionRequestKey(firstId)].sentAt + REASK_GAP_MS;

  await c.recheck();
  c.advance(due - 1 - c.now());
  await c.recheck();
  assert.deepEqual([c.commitmentSends().length, c.entries(COMMITMENTS).length, c.protocol().stage], [1, 1, 'agreement-anchored'], 'nothing admitted or sent inside the gap');

  c.advance(1);
  await c.recheck();
  assert.deepEqual([c.commitmentSends().length, c.entries(COMMITMENTS).length, c.protocol().stage], [2, 2, 'seller-committed']);
});

test('after approval end, session end, or purchase stop, a commitment 422 agreement_not_anchored admits and sends nothing', async (t) => {
  for (const limit of ['approval-ended', 'capability-ended', 'scope-ended', 'stopped']) {
    await t.test(limit, async (t) => {
      const c = await commitmentWireWorld(t);
      c.scriptRefusal(422, 'agreement_not_anchored');
      await c.recheck();
      const savedEntries = canonicalize(c.entries(COMMITMENTS)), proto = c.protocol();

      if (limit === 'approval-ended') {
        c.advance(Date.parse(c.get().expiresAt) - c.now() + REASK_GAP_MS);
        await c.recheck();
      } else if (limit === 'capability-ended') {
        assert.ok(proto.sessionCommandCapability.expiresAt < proto.sessionBegin.scope.expiresAt);
        c.advance(proto.sessionCommandCapability.expiresAt - c.now());
        await c.recheck();
      } else if (limit === 'scope-ended') {
        c.advance(proto.sessionBegin.scope.expiresAt - c.now());
        await c.recheck();
      } else {
        c.advance(REASK_GAP_MS);
        c.setStopped(true);
        await assert.rejects(c.recheck(), { code: 'writes_stopped' });
      }

      assert.deepEqual([c.commitmentSends().length, canonicalize(c.entries(COMMITMENTS)), c.protocol().stage],
        [1, savedEntries, 'agreement-anchored'], `${limit}: no new command is admitted or sent`);
      assert.deepEqual([c.counts.agreementWrites, c.counts.commitmentWrites, c.counts.walletSignatures, c.counts.paymentSends], [1, 0, 0, 0]);
    });
  }
});

test('refusedWithoutResult accepts only 422 agreement_not_anchored on the commitment route and keeps other 4xx codes and routes final', async (t) => {
  const asked = (route, status, error) => refusedWithoutResult(route, { status, error, message: 'TEST' });
  assert.equal(asked(COMMITMENTS, 422, 'agreement_not_anchored'), true);
  for (const [route, status, error] of [
    [COMMITMENTS, 422, 'agreement_anchor_invalid'],
    [COMMITMENTS, 422, 'not_agreed'],
    [COMMITMENTS, 422, 'agreement_substituted'],
    [COMMITMENTS, 404, 'agreement_not_anchored'],
    [COMMITMENTS, 409, 'agreement_not_anchored'],
    [COMMITMENTS, 400, 'agreement_not_anchored'],
    [COMMITMENTS, 403, 'agreement_not_anchored'],
    [COMMITMENTS, 408, 'agreement_not_anchored'],
    [PAYMENTS, 422, 'agreement_not_anchored'],
    [COMMITMENT_SIGNATURE, 422, 'agreement_not_anchored'],
    [BUNDLE, 422, 'agreement_not_anchored'],
  ]) {
    assert.equal(asked(route, status, error), false, `${route} ${status} ${error}`);
  }

  for (const [status, error] of [[422, 'agreement_anchor_invalid'], [404, 'agreement_not_anchored'], [409, 'agreement_not_anchored']]) {
    const c = await commitmentWireWorld(t);
    c.scriptRefusal(status, error);
    await c.recheck();
    const saved = canonicalize(c.entries(COMMITMENTS));
    c.advance(REASK_GAP_MS);
    await c.recheck();
    assert.deepEqual([c.commitmentSends().length, canonicalize(c.entries(COMMITMENTS)), c.counts.commitmentWrites], [1, saved, 0], `${status} ${error} stays final`);
  }
});
