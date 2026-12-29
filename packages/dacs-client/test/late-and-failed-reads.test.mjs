// A read of the chain that fails, comes late or answers something else, in one paid purchase: nothing is paid on it, nothing saved
// meanwhile is overwritten, and a verified delivery is kept.
import test from 'node:test';
import assert from 'node:assert/strict';
import { finalityCommitmentAddress, fixedPriceAgreementLogicalAddress, paymentEvidenceAddress } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS as PATHS } from '@kynesyslabs/dacs/wire';
import { FAILED_READS, gate, readsWorld } from './helpers/late-and-failed-reads-world.mjs';
import { armCommitmentReadback } from './helpers/delegated-commitment-readback.mjs';
import { resignedAnswer } from './helpers/resigned-answer.mjs';

// Client source loads after the world's own doubles.
const { deliverableAddress, deliveryEvidenceAddress } = await import('../src/dacs/purchase-protocol.mjs');
const { protocolView } = await import('../src/dacs/protocol-purchases.mjs');

const FAILS = FAILED_READS['cannot be asked for'];
const protocolOf = (x) => x.stored().state.protocol;
const agreementOf = (x) => fixedPriceAgreementLogicalAddress(x.p.jobId);
const paymentEvidenceOf = (x) => paymentEvidenceAddress(x.p.jobId, 'demos-native:DEM', 2);

test('an Agreement the chain does not show stops the approval and the handoff, and is paid once after it is back', async (t) => {
  let journal;
  const configure = (composed) => {
    journal = composed.walletAgreement.journal;
    return composed;
  };
  const { w, reads, next, payments } = await readsWorld(t, { configure });
  const x = await next();
  await x.submit();
  const written = await journal.entries();
  assert.ok(protocolOf(x).commitment, 'the seller\'s commitment itself was read back');
  for (const [name, failure] of Object.entries(FAILED_READS)) {
    reads.answer(agreementOf(x), failure);
    await assert.rejects(x.challenge(), { code: 'agreement_unverified' }, `the Agreement ${name}`);
    assert.equal(x.stored().status, 'awaiting_approval');
  }
  reads.heal();
  const question = await x.challenge();
  let handOver = () => x.approve(question);
  for (const [name, failure] of Object.entries(FAILED_READS)) {
    reads.answer(agreementOf(x), failure);
    const { payload, refused } = await handOver();
    assert.deepEqual([payload, refused, x.stored().status], [null, 'agreement_unverified', 'approved'], `the Agreement ${name}`);
    assert.equal(w.coordinates(x.p.id), null, 'no transaction number is reserved');
    handOver = () => x.p.call('prepareHandoff');
  }
  assert.deepEqual([payments(), await journal.entries()], [0, written], 'nothing is paid, and no write is planned');
  reads.heal();
  assert.ok((await handOver()).payload, 'the same approval is handed over once the Agreement reads back');
  await x.report();
  assert.deepEqual([x.stored().status, payments()], ['settled_verified', 1]);
});

/** Ends the paused `late` check with `how`; the purchase saved meanwhile must stay as it is. Returns its result and the events it added. */
async function endsLate(x, hold, late, how) {
  const row = x.stored();
  const history = x.events();
  hold.release(how);
  const result = await late.then((value) => value, (error) => ({ error: error.code }));
  assert.deepEqual(x.stored(), row, 'the saved purchase stays as it was');
  assert.deepEqual(x.events().slice(0, history.length), history, 'the saved history stays as it was');
  return { result, added: x.events().slice(history.length).map(({ type }) => type) };
}

const cancelled = async ({ w }, x) => {
  await w.service.cancel({ accountId: x.stored().accountId, operationId: x.p.id });
  return 'cancelled';
};
const termsChanged = async ({ w }, x) => {
  const { offering } = w.native.listing;
  const { title } = offering;
  offering.title = 'TEST changed terms';
  await assert.rejects(x.challenge(), { code: 'terms_changed' });
  offering.title = title;
  return 'terms_changed';
};
const REFUSED = ['commitment_recheck_refused'];
const LATE_COMMITMENT_READS = {
  'the approval question': [['fails', 'was cancelled', cancelled, FAILS, REFUSED], ['is good', 'was cancelled', cancelled, undefined, []],
    ['fails', 'ended on changed terms', termsChanged, FAILS, REFUSED], ['is good', 'ended on changed terms', termsChanged, undefined, []]],
  'the handoff': [['fails', 'was cancelled', cancelled, FAILS, [...REFUSED, 'handoff_refused']], ['is good', 'was cancelled', cancelled, undefined, []]],
};
for (const [asker, cases] of Object.entries(LATE_COMMITMENT_READS)) {
  test(`a commitment read for ${asker} that comes after the purchase ended changes nothing and pays nothing`, async (t) => {
    // One wallet runs every case, so each next purchase also shows that the ended one does not block it.
    const world = await readsWorld(t);
    const { w, reads, next, payments } = world;
    const handoff = asker === 'the handoff';
    for (const [ending, reason, end, how, refusals] of cases) {
      await t.test(`the read ${ending} after the purchase ${reason}`, async () => {
        const x = await next();
        await x.submit();
        const approval = handoff ? await x.challenge() : null;
        if (!handoff) w.restart(); // a verified commitment is reused for a short while; after a restart it is read again
        const hold = reads.hold(finalityCommitmentAddress(x.p.jobId));
        const late = handoff ? x.approve(approval) : x.challenge();
        await hold.reached;
        const status = await end(world, x);
        const { result, added } = await endsLate(x, hold, late, how);
        assert.deepEqual([x.stored().status, added], [status, refusals], 'only the late read\'s own refusal is noted');
        if (handoff) assert.equal(result.payload ?? null, null, 'no payment is handed over');
        if (result.challengeId) await assert.rejects(x.approve(result), { code: 'invalid_state' });
        assert.deepEqual([w.coordinates(x.p.id), payments()], [null, 0], 'no transaction number is reserved and nothing is paid');
      });
    }
  });
}

test('a seller commitment accepted after the payment window stays unpaid until the buyer cancels', async (t) => {
  const { w, reads, next, payments } = await readsWorld(t, { sessionLifetimeMs: 660_000 });
  const x = await next();
  const hold = reads.hold(finalityCommitmentAddress(x.p.jobId));
  const submitting = x.submit();
  await hold.reached;
  const signatures = w.signatures();
  const end = protocolOf(x).sessionBegin.scope.expiresAt;
  w.advanceBoth(end - 419_999 - w.now());
  hold.release();
  await submitting;
  assert.equal(protocolOf(x).stage, 'seller-committed');
  w.restart();
  await assert.rejects(w.handOff(x.p), { code: 'payment_time_too_short' });
  assert.equal(x.stored().status, 'awaiting_approval');
  assert.deepEqual([w.coordinates(x.p.id), w.approvalSignatures(), w.signatures()], [null, 0, signatures]);
  const ended = await w.service.cancel({ accountId: x.stored().accountId, operationId: x.p.id });
  assert.deepEqual([ended.cancelled, x.stored().status, payments(), w.commandSends(PATHS.payments).length], [true, 'cancelled', 0, 0]);
});

test('a failed commitment read that ends after a newer read saved the commitment leaves it saved', async (t) => {
  // The wallet journal's lock keeps two such reads of one process apart; here it does not hold, so only the saved row decides.
  const configure = (composed) => {
    const { journal } = composed.walletAgreement;
    return { ...composed, walletAgreement: { ...composed.walletAgreement, journal: { ...journal, withWalletLock: (_key, work) => work() } } };
  };
  const { w, next, payments } = await readsWorld(t, { configure });
  const x = await next();
  const hold = gate();
  armCommitmentReadback(t, () => {
    armCommitmentReadback(t, null);
    return hold.wait();
  });
  const late = x.submit();
  await hold.reached;
  await x.recheck();
  assert.deepEqual([x.stored().status, protocolOf(x).stage], ['awaiting_approval', 'seller-committed']);
  const { result, added } = await endsLate(x, hold, late, { status: 'indeterminate', reason: 'TEST the node did not answer' });
  assert.deepEqual([result, added], [{ error: 'invalid_state' }, ['protocol_commitment']], 'the late read is only noted');
  await w.handOff(x.p);
  await x.report();
  assert.deepEqual([protocolOf(x).stage, payments()], ['delivered', 1], 'the purchase goes on and is paid once');
});

test('a slow recheck that ends after a newer one saved the seller\'s answer and the delivery overwrites neither', async (t) => {
  const { w, reads, next, payments } = await readsWorld(t);
  const cases = [['its payment evidence read fails', FAILS, null], ['its delivery read fails', undefined, FAILS], ['all its reads are good', undefined, null]];
  for (const [index, [name, evidenceRead, deliveryRead]] of cases.entries()) {
    await t.test(name, async () => {
      const x = await next();
      await x.submit();
      await w.handOff(x.p);
      const hold = reads.hold(paymentEvidenceOf(x));
      const late = x.report();
      await hold.reached;
      assert.equal(protocolOf(x).sellerAnswer, undefined, 'the slow recheck starts before any answer is saved');
      await x.recheck();
      const { stage, sellerAnswer, revision } = protocolOf(x);
      assert.deepEqual([stage, sellerAnswer.delivery.status], ['delivered', 'delivered']);
      if (deliveryRead) reads.answer(deliverableAddress(x.p.jobId), deliveryRead);
      const { result, added } = await endsLate(x, hold, late, evidenceRead);
      reads.heal();
      assert.deepEqual(result.operation.state.protocol.notSaved, { savedRevision: revision, savedStage: 'delivered' });
      assert.deepEqual(added, ['protocol_check_not_saved'], 'the slow recheck is only noted');
      assert.deepEqual([payments(), w.commandSends(PATHS.payments).length], [index + 1, index + 1], 'one payment and one request for each purchase');
    });
  }
});

test('a plan step that ends after the purchase was cancelled plans nothing, and a second one is refused at once', async (t) => {
  const { w, next, payments } = await readsWorld(t);
  const { purchase } = w;
  let p;
  // The seller leaves the context step's answer open, so the plan step asks once more; that request waits.
  w.purchase = (input) => {
    p = purchase(input);
    return { ...p, call: (name, body) => p.call(name, body).catch((error) => assert.equal(name, 'agreementContextAccept', error)) };
  };
  const asked = Promise.withResolvers();
  w.changeNext(PATHS.context, (answer) => {
    asked.resolve(w.holdNext(PATHS.context));
    return resignedAnswer(w, () => ({ error: 'seller_effect_pending', message: 'TEST pending' }), 503)(answer);
  });
  const planning = next();
  const held = await asked.promise;
  await held.reached;
  await w.service.cancel({ accountId: w.stored(p.id).accountId, operationId: p.id });
  await assert.rejects(p.call('agreementPlan', { signature: w.walletSign('TEST') }), { code: 'invalid_state', message: 'purchase is cancelled' });
  held.release();
  await assert.rejects(planning, { code: 'invalid_state' });
  assert.deepEqual([w.stored(p.id).status, w.stored(p.id).state.protocol.planned, payments()], ['cancelled', undefined, 0]);
});

test('a paid purchase keeps its delivery while a read or the seller fails, and shows no report after a signed change', async (t) => {
  const { w, reads, next, payments, signAnother, replace } = await readsWorld(t);
  const x = await next();
  await x.submit();
  await w.handOff(x.p);
  const deliverable = deliverableAddress(x.p.jobId);
  const evidence = deliveryEvidenceAddress(x.p.jobId);
  reads.answer(evidence, FAILS);
  await x.report();
  const { delivery: { report } } = protocolOf(x);
  /** The saved purchase, also after a restart: paid once, with this stage, report shown and last attempt. */
  const shows = (label, stage, shown, ...attempt) => {
    for (const restart of [false, true]) {
      if (restart) w.restart();
      const view = protocolView(x.stored());
      const last = [view.lastAttempt.step, view.lastAttempt.outcome];
      assert.deepEqual([x.stored().status, view.stage, view.delivery?.report ?? null, last, payments()], ['settled_verified', stage, shown, attempt, 1], `${label} (${view.lastAttempt.reason})`);
    }
  };
  /** Rechecks a purchase whose read fails: the verified delivery stays exactly as it was, and the attempt says it is unconfirmed. */
  const staysUnconfirmed = async (label) => {
    const { stage, delivery } = protocolOf(x);
    await x.recheck();
    shows(label, stage, report, 'chain-readback', 'indeterminate');
    assert.deepEqual(protocolOf(x).delivery, delivery, label);
  };
  shows('the delivery is verified, its evidence is not there yet', 'delivery-ready', report, 'delivery', 'verified');
  // Until the evidence is there the purchase asks the seller, unless it holds the seller's answer to its payment command.
  const forgetAnswer = () => {
    const commands = Object.entries(protocolOf(x).delegatedCommandHandoffs);
    w.seedProtocol(x.p.id, { delegatedCommandHandoffs: Object.fromEntries(commands.filter(([, { route }]) => route !== PATHS.payments)) });
  };
  forgetAnswer();
  w.changeNext(PATHS.payments, resignedAnswer(w, () => ({ error: 'seller_effect_pending', message: 'TEST the seller is off' }), 503));
  reads.answer(deliverable, FAILS);
  await staysUnconfirmed('the seller answers 503 while the delivery cannot be read');
  assert.match(protocolOf(x).attempts.at(-1).reason, /the seller could not be asked \(paid, delivery not confirmed yet; do not pay again \(the seller answered 503 seller_eff/);
  reads.heal();
  await x.recheck();
  shows('the delivery is readable, the seller is still off', 'delivery-ready', report, 'delivery', 'verified');
  const { sellerAnswer, chainReadback: { [deliverable]: kept } } = protocolOf(x);
  const anotherReport = (artifact) => ({ ...artifact, title: 'TEST another report' });
  const { signed: other } = signAnother(deliverable, w.native.sellerKey, anotherReport);
  reads.answer(evidence, FAILS);
  for (const [label, offered] of [['another delivery it signed', other], ['a delivery it did not sign', { ...kept, signature: other.signature }]]) {
    forgetAnswer();
    w.changeNext(PATHS.payments, resignedAnswer(w, (answer) => ({ ...answer, publicSignedCreates: { ...answer.publicSignedCreates, [deliverable]: JSON.stringify(offered) } })));
    await x.recheck();
    shows(`the seller offers ${label}`, 'delivery-ready', report, 'delivery', 'verified');
    assert.deepEqual(protocolOf(x).sellerAnswer, sellerAnswer, 'the saved answer stays');
  }
  // A record the chain does not have holds the first arrival at delivered back.
  for (const [record, address, ...attempt] of [['delivery', deliverable, 'chain-readback', 'indeterminate'], ['delivery evidence', evidence, 'delivery', 'verified']]) {
    reads.heal();
    reads.answer(address, FAILED_READS['is not found']);
    await x.recheck();
    shows(`the ${record} is not found`, 'delivery-ready', report, ...attempt);
  }
  reads.heal();
  forgetAnswer();
  await x.recheck();
  shows('the seller is back', 'delivered', report, 'delivery', 'verified');
  const asked = w.commandSends(PATHS.payments).length;
  assert.equal(asked, 5, 'one request for the payment and one for each lost answer');
  for (const [record, address] of [['Agreement', agreementOf(x)], ['delivery', deliverable], ['delivery evidence', evidence]]) {
    for (const [name, failure] of Object.entries(FAILED_READS)) {
      reads.answer(address, failure);
      await staysUnconfirmed(`the ${record} ${name}`);
      reads.heal();
      await x.recheck();
      shows(`the ${record} is back`, 'delivered', report, 'delivery', 'verified');
    }
  }
  // Another record of the same writer on the chain counts as a change once the purchase's saved copy is that signed record.
  const { agreement, chainReadback } = protocolOf(x);
  const changes = [
    ['the buyer signed another Agreement', agreementOf(x), w.native.buyerKey, (artifact) => ({ ...artifact, terms: { ...artifact.terms, deadline: artifact.terms.deadline + 1 } }),
      (signed) => ({ agreement: { ...agreement, signedProjection: signed } }), 'payment-evidenced', 'native-evidence', 'held'],
    ['the seller signed another delivery', deliverable, w.native.sellerKey, anotherReport,
      (signed) => ({ chainReadback: { ...chainReadback, [deliverable]: signed } }), 'delivery-rejected', 'delivery', 'rejected'],
  ];
  for (const [label, address, key, change, saved, stage, ...attempt] of changes) {
    const { signed, undo } = replace(address, key, change);
    w.seedProtocol(x.p.id, saved(signed));
    await x.recheck();
    shows(label, stage, null, ...attempt);
    undo();
    w.seedProtocol(x.p.id, { agreement, chainReadback });
    await x.recheck();
    shows(`${label}, and the first one is back`, 'delivered', report, 'delivery', 'verified');
  }
  assert.equal(w.commandSends(PATHS.payments).length, asked, 'the seller is not asked for what the purchase kept');
});

test('a purchase that lost its copy of the seller\'s commitment write gets it back from the saved answer and is paid once', async (t) => {
  const { w, next, payments } = await readsWorld(t);
  const x = await next();
  await x.submit();
  const { chainReadback, revision } = protocolOf(x);
  assert.ok(chainReadback[finalityCommitmentAddress(x.p.jobId)], 'the purchase kept the seller\'s signed commitment write');
  w.seedProtocol(x.p.id, { chainReadback: {} });
  w.restart();
  const sent = w.commandSends().length;
  const question = await x.challenge();
  assert.deepEqual([protocolOf(x).chainReadback, protocolOf(x).revision], [chainReadback, revision], 'it is kept again, and no step counts as new');
  assert.ok((await x.approve(question)).payload);
  assert.equal(w.commandSends().length, sent, 'the seller is not asked again');
  await x.report();
  assert.deepEqual([protocolOf(x).stage, payments()], ['delivered', 1]);
});
