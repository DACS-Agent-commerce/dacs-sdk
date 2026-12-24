// A delegated commitment refused 422 agreement_not_anchored is asked again after the re-ask gap under a new command ID.
import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalize, finalityCommitmentAddress, fixedPriceAgreementLogicalAddress } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';

await import('../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
const { delegatedBuyerWorld } = await import('./helpers/delegated-buyer-world.mjs');
const { approvedPaidPurchase, entriesOn, plannedPaidPurchase, protocolOf } = await import('./helpers/paid-receipt-steps.mjs');
const { resignedAnswer } = await import('./helpers/resigned-answer.mjs');
const { REASK_GAP_MS, refusedWithoutResult, savedCommandBody } = await import('../src/dacs/delegated-commands.mjs');
const { sessionRequestKey } = await import('../src/dacs/seller-session-records.mjs');

const { bundleRequest: BUNDLE, commitments: COMMITMENTS, commitmentSignature: COMMITMENT_SIGNATURE, payments: PAYMENTS } = DACS_SELLER_HTTP_PATHS;

const sellerAnswers = (b, route) => b.relayed(route).map(({ host }) => {
  const { answer } = JSON.parse(host.body.toString('utf8')).result;
  return `${host.status} ${answer.error ?? answer.status}`;
});

/** Makes the seller's first storage read of `p`'s Agreement return absent while the first commitment command runs. */
function hideAgreementOnce(b, p) {
  const { script } = b.native.node, target = fixedPriceAgreementLogicalAddress(p.jobId);
  let hidden = false;
  script.programRead = (record) => {
    if (!hidden && b.commandSends(COMMITMENTS).length > 0 && b.relayed(COMMITMENTS).length === 0
        && record?.metadata?.logicalAddress === target) {
      hidden = true;
      return null;
    }
    return record;
  };
  return () => { script.programRead = null; return hidden; };
}

test('commitment 422 agreement_not_anchored is asked again after the gap and reaches seller-committed with one write of each', async (t) => {
  const b = await delegatedBuyerWorld(t, { paid: true }), { p, signature } = await plannedPaidPurchase(b);
  const restore = hideAgreementOnce(b, p);
  await p.call('agreementSubmit', signature);
  assert.equal(restore(), true, 'the seller Agreement read returned absent once');
  assert.deepEqual(sellerAnswers(b, COMMITMENTS), ['422 agreement_not_anchored']);
  assert.deepEqual([b.stored(p.id).status, protocolOf(b, p).stage], ['agreement_pending', 'agreement-anchored']);
  const signatures = b.signatures(), agreementAddress = fixedPriceAgreementLogicalAddress(p.jobId), commitmentAddress = finalityCommitmentAddress(p.jobId);
  assert.deepEqual([b.native.createsAt(agreementAddress), b.native.createsAt(commitmentAddress), b.host.counts.buyerTransfers, b.commandSends(PAYMENTS).length], [1, 0, 0, 0]);

  const [[firstId]] = entriesOn(b, p, COMMITMENTS);
  const due = protocolOf(b, p).sellerRequests[sessionRequestKey(firstId)].sentAt + REASK_GAP_MS;
  b.advanceBoth(Math.max(0, due - b.now()));
  await p.call('protocolRecheck');

  assert.deepEqual([b.stored(p.id).status, protocolOf(b, p).stage], ['awaiting_approval', 'seller-committed']);
  assert.ok(protocolOf(b, p).sellerReceipt, 'the committed answer saved its seller receipt');
  const entries = entriesOn(b, p, COMMITMENTS);
  assert.equal(entries.length, 2, 'two commitment command entries');
  const [[id1, first], [id2, second]] = entries;
  assert.notEqual(id1, id2, 'two distinct command IDs');
  assert.equal(second.reaskOf, id1, 'the second command names the first');
  assert.equal(canonicalize(savedCommandBody(second).body.payload), canonicalize(savedCommandBody(first).body.payload), 'canonically equal payloads');
  assert.deepEqual(b.commandSends(COMMITMENTS).map(({ requestId }) => requestId), [id1, id2]);
  assert.deepEqual([b.native.createsAt(agreementAddress), b.native.createsAt(commitmentAddress), b.signatures(), b.host.counts.buyerTransfers, b.commandSends(PAYMENTS).length],
    [1, 1, signatures, 0, 0], 'one Agreement write, one commitment write, and no new signature or payment');
});

test('a second commitment ask inside the re-ask gap after 422 agreement_not_anchored sends nothing', async (t) => {
  const b = await delegatedBuyerWorld(t, { paid: true }), { p, signature } = await plannedPaidPurchase(b);
  const restore = hideAgreementOnce(b, p);
  await p.call('agreementSubmit', signature);
  assert.equal(restore(), true);
  assert.deepEqual(sellerAnswers(b, COMMITMENTS), ['422 agreement_not_anchored']);
  const [[firstId]] = entriesOn(b, p, COMMITMENTS);
  const due = protocolOf(b, p).sellerRequests[sessionRequestKey(firstId)].sentAt + REASK_GAP_MS;
  const signatures = b.signatures();

  await p.call('protocolRecheck');
  if (due - 1 > b.now()) {
    b.advanceBoth(due - 1 - b.now());
    await p.call('protocolRecheck');
  }
  assert.deepEqual([b.commandSends(COMMITMENTS).length, entriesOn(b, p, COMMITMENTS).length, protocolOf(b, p).stage, b.signatures()],
    [1, 1, 'agreement-anchored', signatures], 'nothing is sent or admitted inside the gap');

  b.advanceBoth(Math.max(0, due - b.now()));
  await p.call('protocolRecheck');
  assert.deepEqual([b.commandSends(COMMITMENTS).length, protocolOf(b, p).stage, b.signatures()], [2, 'seller-committed', signatures]);
});

test('after the approval or session has ended or the purchase is stopped, a commitment 422 agreement_not_anchored admits and sends nothing', async (t) => {
  for (const limit of ['approval-ended', 'capability-ended', 'scope-ended', 'stopped']) {
    await t.test(limit, async (t) => {
      const b = await delegatedBuyerWorld(t, { paid: true }), { p, signature } = await plannedPaidPurchase(b);
      const restore = hideAgreementOnce(b, p);
      await p.call('agreementSubmit', signature);
      assert.equal(restore(), true);
      assert.deepEqual(sellerAnswers(b, COMMITMENTS), ['422 agreement_not_anchored']);
      const signatures = b.signatures(), savedEntries = canonicalize(entriesOn(b, p, COMMITMENTS)), agreementAddress = fixedPriceAgreementLogicalAddress(p.jobId);
      const proto = protocolOf(b, p);

      if (limit === 'approval-ended') {
        b.advanceBoth(Date.parse(b.stored(p.id).expiresAt) - b.now() + REASK_GAP_MS);
        await p.call('protocolRecheck');
      } else if (limit === 'capability-ended') {
        assert.ok(proto.sessionCommandCapability.expiresAt < proto.sessionBegin.scope.expiresAt);
        b.advanceBoth(proto.sessionCommandCapability.expiresAt - b.now());
        await p.call('protocolRecheck');
      } else if (limit === 'scope-ended') {
        b.advanceBoth(proto.sessionBegin.scope.expiresAt - b.now());
        await p.call('protocolRecheck');
      } else {
        b.advanceBoth(REASK_GAP_MS);
        b.setStopped(true);
        await assert.rejects(p.call('protocolRecheck'), { code: 'writes_stopped' });
      }

      assert.deepEqual([b.commandSends(COMMITMENTS).length, canonicalize(entriesOn(b, p, COMMITMENTS)), protocolOf(b, p).stage],
        [1, savedEntries, 'agreement-anchored'], `${limit}: no new command is admitted or sent`);
      assert.deepEqual([b.native.createsAt(agreementAddress), b.native.createsAt(finalityCommitmentAddress(p.jobId)), b.signatures(), b.host.counts.buyerTransfers],
        [1, 0, signatures, 0], `${limit}: nothing written or signed`);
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

  // Real delegated purchase checks: each final 4xx refusal stays the sole saved command after the gap.
  for (const [status, error] of [[422, 'agreement_anchor_invalid'], [404, 'agreement_not_anchored'], [409, 'agreement_not_anchored']]) {
    const b = await delegatedBuyerWorld(t, { paid: true }), { p, signature } = await plannedPaidPurchase(b);
    b.changeNext(COMMITMENTS, resignedAnswer(b, () => ({ error, message: `TEST ${error}` }), status));
    await p.call('agreementSubmit', signature);
    const saved = canonicalize(entriesOn(b, p, COMMITMENTS));
    b.advanceBoth(REASK_GAP_MS);
    await p.call('protocolRecheck');
    assert.deepEqual([b.commandSends(COMMITMENTS).length, canonicalize(entriesOn(b, p, COMMITMENTS))], [1, saved], `commitment ${status} ${error} stays final`);
  }

  const b = await delegatedBuyerWorld(t, { paid: true }), p = await approvedPaidPurchase(b);
  b.changeNext(PAYMENTS, resignedAnswer(b, () => ({ error: 'agreement_not_anchored', message: 'TEST agreement_not_anchored' }), 422));
  await p.call('reportWalletResult', { txHash: b.buyerPays(p) });
  const saved = canonicalize(entriesOn(b, p, PAYMENTS));
  b.advanceBoth(REASK_GAP_MS);
  await p.call('protocolRecheck');
  assert.deepEqual([b.commandSends(PAYMENTS).length, canonicalize(entriesOn(b, p, PAYMENTS))], [1, saved], 'payment 422 agreement_not_anchored stays final');
});
