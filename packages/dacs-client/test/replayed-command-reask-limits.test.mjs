// Client rule table, limits, post-session lookup and buyer restart for signed 409 peer_request_replayed on delegated commands.
import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalize, finalityCommitmentAddress, fixedPriceAgreementLogicalAddress } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';

await import('../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
const { SESSION_LIFETIME_MS, delegatedBuyerWorld } = await import('./helpers/delegated-buyer-world.mjs');
const { approvedPaidPurchase, assertReceiptHeld, entriesOn, paymentHeaders, plannedPaidPurchase, protocolOf } = await import('./helpers/paid-receipt-steps.mjs');
const { resignedAnswer } = await import('./helpers/resigned-answer.mjs');
const { REASK_GAP_MS, refusedWithoutResult, runOrAskAgain, savedCommandBody } = await import('../src/dacs/delegated-commands.mjs');
const { DEM_DELIVERY_CONTEXT_SOURCE } = await import('../src/dacs/dem-delivery-context-consumer.mjs');
const { sessionRequestKey } = await import('../src/dacs/seller-session-records.mjs');

const {
  proposals: PROPOSALS,
  context: CONTEXT,
  commitments: COMMITMENTS,
  commitmentSignature: COMMITMENT_SIGNATURE,
  payments: PAYMENTS,
  bundleRequest: BUNDLE_REQUEST,
  bundleCountersignature: BUNDLE_COUNTERSIGNATURE,
} = DACS_SELLER_HTTP_PATHS;

const refusing = (b, status, error) => resignedAnswer(b, () => ({ error, message: `TEST ${error}` }), status);
const unsigned = (status, error) => () => ({ status, headers: { 'content-type': 'application/json' },
  body: Buffer.from(JSON.stringify({ error, message: `TEST unsigned ${error}` })) });

test('refusedWithoutResult accepts signed 409 peer_request_replayed only on commitment and payment routes, keeping every other 4xx code, status and route out of the rule', async () => {
  const asked = (route, status, error, cause) => refusedWithoutResult(route, { status, error, message: 'TEST', ...(cause ? { cause } : {}) });
  assert.equal(asked(COMMITMENTS, 409, 'peer_request_replayed'), true, 'commitment 409 peer_request_replayed is asked again');
  assert.equal(asked(PAYMENTS, 409, 'peer_request_replayed'), true, 'payment 409 peer_request_replayed is asked again');

  const cases = [
    [COMMITMENTS, 409, 'peer_operation_mismatch', 'stays final refusal on commitments'],
    [PAYMENTS, 409, 'peer_operation_mismatch', 'stays final refusal on payments'],
    [PAYMENTS, 409, 'payment_already_recorded', 'stays final refusal on payments'],
    [COMMITMENTS, 409, 'agreement_deadline_passed', 'stays final refusal on commitments'],
    [PROPOSALS, 409, 'peer_request_replayed', 'stays final refusal on proposals'],
    [CONTEXT, 409, 'peer_request_replayed', 'not re-asked via refusedWithoutResult; repeated agreementContextAccept replays the saved refusal'],
    [BUNDLE_REQUEST, 409, 'peer_request_replayed', 'stays final refusal on bundle request'],
    [BUNDLE_COUNTERSIGNATURE, 409, 'peer_request_replayed', 'stays final refusal on bundle countersignature'],
    [COMMITMENT_SIGNATURE, 409, 'peer_request_replayed', 'stays final refusal on signature commitment'],
    ...[400, 403, 404, 422, 429].flatMap((status) => [
      [COMMITMENTS, status, 'peer_request_replayed', `stays final refusal on commitments: status ${status} is not 409`],
      [PAYMENTS, status, 'peer_request_replayed', status === 429 ? 'payment rate limit' : `stays final refusal on payments: status ${status} is not 409`],
    ]),
  ];
  for (const [route, status, error, instead] of cases) {
    assert.equal(asked(route, status, error), route === PAYMENTS && status === 429, `${route} ${status} ${error}: ${instead}`);
  }
  assert.equal(asked(PAYMENTS, 503, 'seller_stopped', 'explicit_resume_required'), false, 'withheld payment waits for explicit resume');
  assert.equal(asked(PAYMENTS, 409, 'peer_request_replayed', 'explicit_resume_required'), false, 'explicit_resume_required waits for explicit resume');

  // On bundle routes, runOrAskAgain rejects 409 peer_request_replayed without admitting a new command ID.
  for (const route of [BUNDLE_REQUEST, BUNDLE_COUNTERSIGNATURE]) {
    const sent = [], admitted = [];
    const refusal = { status: 409, error: 'peer_request_replayed' };
    await assert.rejects(runOrAskAgain({
      requestId: 'first',
      run: async (id) => { sent.push(id); throw Object.assign(new Error(refusal.error), { code: refusal.error }); },
      refusalOf: () => refusal,
      sentBefore: () => false,
      admitAgain: (id) => { admitted.push(id); return `${id}-again`; },
    }), { code: 'peer_request_replayed' }, `${route} rejects 409 peer_request_replayed as final`);
    assert.deepEqual([sent, admitted], [['first'], []], `${route} admits no second command`);
  }
});

test('non-reasked 4xx refusals, other routes and unsigned 409 peer_request_replayed are not asked again as no-result refusals', async (t) => {
  // Final refusals on commitments stay the sole saved command after the gap.
  for (const [status, error] of [
    [409, 'peer_operation_mismatch'],
    [400, 'peer_request_replayed'],
    [403, 'peer_request_replayed'],
    [404, 'peer_request_replayed'],
    [422, 'peer_request_replayed'],
    [429, 'peer_request_replayed'],
  ]) {
    const b = await delegatedBuyerWorld(t, { paid: true }), { p, signature } = await plannedPaidPurchase(b);
    b.changeNext(COMMITMENTS, refusing(b, status, error));
    await p.call('agreementSubmit', signature);
    const saved = canonicalize(entriesOn(b, p, COMMITMENTS));
    b.advanceBoth(REASK_GAP_MS);
    await p.call('protocolRecheck');
    assert.deepEqual([b.commandSends(COMMITMENTS).length, canonicalize(entriesOn(b, p, COMMITMENTS)), protocolOf(b, p).stage],
      [1, saved, 'agreement-anchored'], `commitment ${status} ${error}: stays saved as final refusal`);
  }

  // Final refusals on payments stay the sole saved command after the gap.
  for (const [status, error] of [[409, 'peer_operation_mismatch'], [422, 'peer_request_replayed']]) {
    const b = await delegatedBuyerWorld(t, { paid: true }), p = await approvedPaidPurchase(b);
    b.changeNext(PAYMENTS, refusing(b, status, error));
    await p.call('reportWalletResult', { txHash: b.buyerPays(p) });
    const saved = canonicalize(entriesOn(b, p, PAYMENTS));
    b.advanceBoth(REASK_GAP_MS);
    await p.call('protocolRecheck');
    assert.deepEqual([b.commandSends(PAYMENTS).length, canonicalize(entriesOn(b, p, PAYMENTS)), protocolOf(b, p).stage],
      [1, saved, 'payment-observed'], `payment ${status} ${error}: stays saved as final refusal`);
  }

  // Proposal 409 peer_request_replayed stays final and is not asked again.
  {
    const b = await delegatedBuyerWorld(t, { paid: true }), { p, signature } = await plannedPaidPurchase(b);
    b.changeNext(PROPOSALS, refusing(b, 409, 'peer_request_replayed'));
    await p.call('agreementSubmit', signature);
    const saved = canonicalize(entriesOn(b, p, PROPOSALS));
    b.advanceBoth(REASK_GAP_MS);
    await p.call('protocolRecheck');
    assert.deepEqual([b.commandSends(PROPOSALS).length, canonicalize(entriesOn(b, p, PROPOSALS)), protocolOf(b, p).stage],
      [1, saved, 'agreement-signing'], 'proposal 409 peer_request_replayed stays final');
  }

  // Context 409 peer_request_replayed is saved and replayed by repeated agreementContextAccept without sending again.
  {
    const b = await delegatedBuyerWorld(t, { paid: true });
    const p = b.purchase({ agreementContext: DEM_DELIVERY_CONTEXT_SOURCE });
    const begin = await p.call('agreementBeginRequest', { address: b.address });
    await p.call('agreementBeginAccept', { buyerProofSignature: b.walletSign(begin.message) });
    const identity = await p.call('agreementIdentity', { address: b.address });
    const delegation = await p.call('agreementDelegation', { delegationSignature: b.walletSign(identity.delegation.message) });
    await p.call('agreementIdentityAccept', { presentationSignature: b.walletSign(delegation.message) });
    b.changeNext(CONTEXT, refusing(b, 409, 'peer_request_replayed'));
    await assert.rejects(p.call('agreementContextAccept'), { code: 'peer_request_replayed' });
    const saved = canonicalize(entriesOn(b, p, CONTEXT));
    b.advanceBoth(REASK_GAP_MS);
    await assert.rejects(p.call('agreementContextAccept'), { code: 'peer_request_replayed' });
    assert.deepEqual([b.commandSends(CONTEXT).length, canonicalize(entriesOn(b, p, CONTEXT))],
      [1, saved], 'context 409 peer_request_replayed replays the saved refusal on repeated context accept');
  }

  // Unsigned 409 peer_request_replayed is rejected as unauthenticated and left pending (never saved as a refusal).
  {
    const b = await delegatedBuyerWorld(t, { paid: true }), { p, signature } = await plannedPaidPurchase(b);
    b.changeNext(COMMITMENTS, unsigned(409, 'peer_request_replayed'));
    await p.call('agreementSubmit', signature);
    const entries = entriesOn(b, p, COMMITMENTS);
    assert.deepEqual([b.commandSends(COMMITMENTS).length, entries.length, entries[0][1].stage, entries[0][1].refusal ?? null, protocolOf(b, p).stage],
      [1, 1, 'pending', null, 'agreement-anchored'], 'unsigned 409 on commitments stays pending, never saved as a refusal');
  }
  {
    const b = await delegatedBuyerWorld(t, { paid: true }), p = await approvedPaidPurchase(b);
    b.changeNext(PAYMENTS, unsigned(409, 'peer_request_replayed'));
    await p.call('reportWalletResult', { txHash: b.buyerPays(p) });
    const entries = entriesOn(b, p, PAYMENTS);
    assert.deepEqual([b.commandSends(PAYMENTS).length, entries.length, entries[0][1].stage, entries[0][1].refusal ?? null, protocolOf(b, p).stage],
      [1, 1, 'pending', null, 'payment-observed'], 'unsigned 409 on payments stays pending, never saved as a refusal');
  }
});

test('inside the 5 s gap after signed 409 peer_request_replayed nothing is sent, and once the gap passes one new ask completes', async (t) => {
  for (const route of [COMMITMENTS, PAYMENTS]) {
    await t.test(route, async (t) => {
      const b = await delegatedBuyerWorld(t, { paid: true });
      // The seller's payment work moves the clock past the first ask's gap, so the payment's gap is the one after its second ask.
      const asks = route === COMMITMENTS ? 1 : 2;
      let p;
      if (route === COMMITMENTS) {
        const planned = await plannedPaidPurchase(b);
        p = planned.p;
        b.changeNext(COMMITMENTS, refusing(b, 409, 'peer_request_replayed'));
        await p.call('agreementSubmit', planned.signature);
      } else {
        p = await approvedPaidPurchase(b);
        b.changeNext(PAYMENTS, refusing(b, 409, 'peer_request_replayed'));
        await p.call('reportWalletResult', { txHash: b.buyerPays(p) });
        b.changeNext(PAYMENTS, refusing(b, 409, 'peer_request_replayed'));
        b.advanceBoth(REASK_GAP_MS);
        await p.call('protocolRecheck');
      }
      const signatures = b.signatures(), { requestId } = b.commandSends(route).at(-1);
      assert.equal(b.commandSends(route).length, asks);
      const due = protocolOf(b, p).sellerRequests[sessionRequestKey(requestId)].sentAt + REASK_GAP_MS;

      assert.ok(due - 1 > b.now(), 'the gap after the latest ask is still open');
      await p.call('protocolRecheck');
      b.advanceBoth(due - 1 - b.now());
      await p.call('protocolRecheck');
      assert.deepEqual([b.commandSends(route).length, entriesOn(b, p, route).length, b.signatures()],
        [asks, asks, signatures], 'nothing is saved or sent inside the 5 s gap');

      b.advanceBoth(due - b.now());
      await p.call('protocolRecheck');
      assert.equal(b.commandSends(route).length, asks + 1, 'one new command goes out after the gap');
      assert.equal(b.signatures(), signatures, 'no new wallet signature');
      if (route === COMMITMENTS) assert.equal(protocolOf(b, p).stage, 'seller-committed');
      else assertReceiptHeld(b, p);
    });
  }
});

test('after approval end, capability end, scope end or stop, signed 409 peer_request_replayed saves and sends no new command', async (t) => {
  for (const limit of ['approval-ended', 'capability-ended', 'scope-ended', 'stopped']) {
    await t.test(`commitment ${limit}`, async (t) => {
      const b = await delegatedBuyerWorld(t, { paid: true }), { p, signature } = await plannedPaidPurchase(b);
      b.changeNext(COMMITMENTS, refusing(b, 409, 'peer_request_replayed'));
      await p.call('agreementSubmit', signature);
      const signatures = b.signatures(), savedEntries = canonicalize(entriesOn(b, p, COMMITMENTS));
      const agreementAddress = fixedPriceAgreementLogicalAddress(p.jobId), proto = protocolOf(b, p);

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
        [1, savedEntries, 'agreement-anchored'], `${limit}: no new command is saved or sent`);
      assert.deepEqual([b.native.createsAt(agreementAddress), b.signatures(), b.host.counts.buyerTransfers],
        [1, signatures, 0], `${limit}: no new signature or transfer`);
    });
  }

  await t.test('payment stopped', async (t) => {
    const b = await delegatedBuyerWorld(t, { paid: true }), p = await approvedPaidPurchase(b);
    b.changeNext(PAYMENTS, refusing(b, 409, 'peer_request_replayed'));
    await p.call('reportWalletResult', { txHash: b.buyerPays(p) });
    const savedEntries = canonicalize(entriesOn(b, p, PAYMENTS));
    b.advanceBoth(REASK_GAP_MS);
    b.setStopped(true);
    await assert.rejects(p.call('protocolRecheck'), { code: 'writes_stopped' });
    assert.deepEqual([b.commandSends(PAYMENTS).length, canonicalize(entriesOn(b, p, PAYMENTS)), protocolOf(b, p).stage],
      [1, savedEntries, 'payment-observed'], 'stopped payment saves and sends no new command');
  });
});

test('after the session ends, a payment answered signed 409 peer_request_replayed only looks up the saved command', async (t) => {
  const b = await delegatedBuyerWorld(t, { paid: true }), p = await approvedPaidPurchase(b);
  b.changeNext(PAYMENTS, refusing(b, 409, 'peer_request_replayed'));
  await p.call('reportWalletResult', { txHash: b.buyerPays(p) });
  const saved = canonicalize(entriesOn(b, p, PAYMENTS)), sent = b.commandSends(PAYMENTS).length;
  const [[firstId]] = entriesOn(b, p, PAYMENTS);
  assert.deepEqual([sent, protocolOf(b, p).stage], [1, 'payment-observed']);

  b.advanceBoth(SESSION_LIFETIME_MS + 1);
  assert.ok(protocolOf(b, p).sessionCommandCapability.expiresAt < b.now(), 'the session has ended');
  await p.call('protocolRecheck');

  assertReceiptHeld(b, p);
  const laterHeaders = paymentHeaders(b).slice(sent);
  assert.ok(laterHeaders.length > 0 && laterHeaders.every((headers) => headers['x-dacs-replay-only'] === '1'),
    'after the session the buyer only sends lookup requests');
  assert.ok(b.commandSends(PAYMENTS).slice(sent).every(({ requestId }) => requestId === firstId),
    'only the saved command ID is looked up');
  assert.equal(canonicalize(entriesOn(b, p, PAYMENTS)), saved, 'no new payment command is saved');
});

test('a buyer restart between signed 409 peer_request_replayed and the next ask sends one new ID with the same payload', async (t) => {
  for (const route of [COMMITMENTS, PAYMENTS]) {
    await t.test(route, async (t) => {
      const b = await delegatedBuyerWorld(t, { paid: true });
      let p;
      if (route === COMMITMENTS) {
        const planned = await plannedPaidPurchase(b);
        p = planned.p;
        b.changeNext(COMMITMENTS, refusing(b, 409, 'peer_request_replayed'));
        await p.call('agreementSubmit', planned.signature);
      } else {
        p = await approvedPaidPurchase(b);
        b.changeNext(PAYMENTS, refusing(b, 409, 'peer_request_replayed'));
        await p.call('reportWalletResult', { txHash: b.buyerPays(p) });
      }
      const [[firstId, first]] = entriesOn(b, p, route), signatures = b.signatures();
      assert.deepEqual([first.stage, first.refusal?.status, first.refusal?.error], ['answered', 409, 'peer_request_replayed']);
      const due = protocolOf(b, p).sellerRequests[sessionRequestKey(firstId)].sentAt + REASK_GAP_MS;
      b.advanceBoth(Math.max(0, due - b.now()));

      b.restart();
      assert.equal(entriesOn(b, p, route).length, 1, 'the saved 409 entry survives buyer restart');
      await p.call('protocolRecheck');

      const entries = entriesOn(b, p, route);
      assert.equal(entries.length, 2, 'exactly one new command after restart');
      const [[id1, e1], [id2, e2]] = entries;
      assert.notEqual(id1, id2);
      assert.deepEqual([id1, e2.stage, e2.reaskOf, canonicalize(savedCommandBody(e2).body.payload)],
        [firstId, 'answered', firstId, canonicalize(savedCommandBody(e1).body.payload)]);
      assert.deepEqual(b.commandSends(route).map(({ requestId }) => requestId), [id1, id2]);
      assert.equal(b.signatures(), signatures, 'no new wallet signature');
      if (route === COMMITMENTS) {
        assert.deepEqual([b.stored(p.id).status, protocolOf(b, p).stage], ['awaiting_approval', 'seller-committed']);
        assert.equal(b.native.createsAt(finalityCommitmentAddress(p.jobId)), 1);
      } else {
        assertReceiptHeld(b, p);
      }
    });
  }
});
