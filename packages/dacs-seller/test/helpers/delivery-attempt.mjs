import assert from 'node:assert/strict';
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { completeWireEffect, inspectWireOperation, openWireRequestJournal } from '@kynesyslabs/dacs/wire';
import { journalStore, reserveEffect } from '../../../../dist/wire/journal.js';
import { SELLER_EFFECT_ROUTES } from '../../src/dacs/seller-effect-routes.mjs';
import { NATIVE_PAYMENT_EVIDENCE } from '../../src/dacs/native-payment-evidence-consumer.mjs';
import { createSellerDurableState } from '../../src/dacs/seller-durable-state.mjs';
import { JOB, buyer } from './protocol-fixture.mjs';

function interruptStore(root, phase) {
  const dir = join(root, 'data', 'seller', 'sdk-fulfilment');
  if (phase === 'busy') {
    const lock = join(dir, 'locks', encodeURIComponent(JOB) + '.lock');
    writeFileSync(lock, JSON.stringify({ pid: process.pid }), { flag: 'wx' });
    return () => unlinkSync(lock);
  }
  if (phase === 'unreadable') {
    const file = join(dir, 'sessions', encodeURIComponent(JOB) + '.json');
    renameSync(file, file + '.saved');
    writeFileSync(file, '{');
    return () => renameSync(file + '.saved', file);
  }
  return () => {};
}

async function saveCheckpoint(root, world, edit) {
  const { agent, integritySigner } = world.host();
  const store = await createSellerDurableState({ dir: join(root, 'data', 'seller'), integritySigner, listingPin: agent.listingPin });
  try { await store.withJob(JOB, session => { edit(session); store.saveSession(session); }); }
  finally { store.close(); }
}

export async function recoverAttempt({ agent, world, root, phase, check, signed, writes, txHash, format, nextHold }) {
  const directory = join(root, 'wire');
  if (txHash) mkdirSync(directory);
  const path = '/dacs/v1/payments', target = { jobId: JOB, seller: agent.claim, path };
  const body = { jobId: JOB, txHash: txHash ?? check.state.txHash, payerPayingKey: buyer.claim, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE };
  const rawBody = Buffer.from(JSON.stringify(body));
  const request = { ...target, method: 'POST', listingPin: agent.listingPin, buyer: buyer.claim,
    agreementHash: agent.durableSessionOf(JOB).agreementHash, bodyHash: sha256Hex(rawBody) };
  let now = 0;
  const wire = openWireRequestJournal(directory, { leaseMs: 300_000, clock: () => now });
  const view = () => inspectWireOperation(wire, target);
  const reserve = () => reserveEffect(journalStore(wire), { ...target, binding: sha256Hex(canonicalize(target)),
    key: sha256Hex('request-' + phase + (view().attempt ?? '')), requestHash: sha256Hex(canonicalize(request)) });
  if (phase === 'prepare') {
    // Let the seller record payment evidence while the runner is busy, before any submission.
    const release = interruptStore(root, 'busy');
    try { await agent.submitPayment(body); } finally { release(); }
    check.state.txHash = txHash;
    await saveCheckpoint(root, world, session => {
      const work = session.nativeEvidenceWork;
      assert.ok(work.nativeReceipt);
      assert.equal(session.deliverySubmitted, undefined);
      delete session.deliveryHold;
      if (format === 'unmarked') {
        assert.deepEqual(session.phaseResults.pop().result.anchorReceipt, work.nativeReceipt);
        for (const field of ['deliveryFirst', 'deliveryEvidenceRequired', 'evidenceDue', 'auditSource']) delete work[field];
      }
    });
    return;
  }
  if (txHash || ['kept', 'held', 'before signing'].includes(phase)) {
    check.state.signed = phase !== 'before signing';
    assert.equal(reserve().state, 'new');
    await check.claim(agent, txHash);
    assert.fail('expected a stop at the delivery checkpoint');
  }
  const prior = view();
  if (prior.state === 'pending') now = prior.leaseUntil + 1;
  const ownRun = phase === 'own' || phase === 'finish';
  if (ownRun) assert.equal(await agent.openDeliveryProblem(JOB), null);
  if (phase === 'commitment') world.node.script.programRead = () => { throw new Error('program unavailable'); };
  const restore = interruptStore(root, phase);
  const projection = await check.wallet.readSignedProjection({ logicalAddress: `dacs4:deliverable:${JOB}` });
  if (check.state.signed) assert.equal(sha256Hex(JSON.stringify(projection)), signed[format ? 1 : 0]);
  else assert.equal(projection, null);
  const unreadable = format && phase.startsWith('unreadable ');
  let checked = 0;
  if (format) {
    const session = agent.durableSessionOf(JOB);
    assert.equal(session.nativeEvidenceWork.deliveryFirst, format === 'marked' ? true : undefined);
    assert.ok(session.nativeEvidenceWork.nativeReceipt);
    assert.equal(session.deliverySubmitted.length, 1);
    assert.equal(session.deliveryReady, undefined);
    assert.equal(world.grantedReceipts(), 1);
    assert.deepEqual(writes, ['payment']);
    assert.equal(signed.length, projection ? 2 : 1);
    assert.equal(check.state.sends, 0);
    if (phase === 'inspect') return;
    if (prior.attempt === 0 && phase !== 'resume') assert.equal(session.deliveryHold, undefined);
    if (phase === 'resume') assert.equal(session.deliveryHold.result.code, 'delivery-submission-ambiguous');
    if (check.state.hold) {
      assert.equal(session.deliveryHold.result?.code, check.state.hold === 'no result' ? undefined : check.state.hold);
    }
    if (unreadable) {
      check.wallet.close();
      await assert.rejects(check.wallet.readSignedProjection({ logicalAddress: `dacs4:deliverable:${JOB}` }));
    }
    world.node.script.transferRead = (hash, record) => {
      if (hash !== body.txHash) return record;
      if (['reconcile', 'resume'].includes(phase) && !check.state.readingDelivery) return record;
      checked++;
      if (phase.endsWith('good')) return record;
      if (phase.endsWith('throws') || check.state.readingDelivery) throw new Error('transfer unavailable');
      return null;
    };
  }
  const before = { sends: check.state.sends, signed: signed.length, writes: writes.length };
  let effect;
  const transport = {
    claim() {
      effect = reserve();
      assert.equal(effect.state, 'recover');
      return { check: () => assert.equal(view().attempt, effect.attempt) };
    },
    settle(outcome) {
      const decision = SELLER_EFFECT_ROUTES[path].endAfter({ ...outcome, text: JSON.stringify(outcome.value) },
        { retained: 'work', final: outcome.status === 200 && !outcome.retry && !outcome.noEffect });
      if (decision.kind !== 'open') completeWireEffect(wire, effect, decision.outcome ?? null);
    },
  };
  let answer;
  try { answer = (await agent.reconcileTransport({ request, body, rawBody, transport, ownRun })).value; }
  finally { restore(); }
  const session = agent.durableSessionOf(JOB);
  if (phase === 'finish') {
    assert.equal(session.stage, 'delivered', answer.reason ?? answer.delivery?.reason);
    assert.equal(world.createsAt(`dacs4:deliverable:${JOB}`), 1);
    assert.equal(world.createsAt(session.nativeEvidenceWork.address), 1);
    assert.equal(world.grantedReceipts(), 1);
    return;
  }
  assert.ok(session.deliverySubmitted.length);
  assert.equal(session.deliveryReady, undefined);
  if (format) {
    assert.ok(checked > 0, 'payment read');
    if (phase === 'reconcile' || phase === 'resume') {
      assert.equal(answer.reason, 'payment_readback_required');
      if (phase === 'reconcile') assert.equal(session.deliveryHold.result.code, 'delivery-reconciliation-pending');
    } else if (phase.endsWith('good')) {
      assert.match(session.deliveryHold.reason, /lease-held/);
    } else {
      assert.equal(answer.status, 'held');
      assert.equal(answer.readback, 'indeterminate');
    }
    if (nextHold) {
      check.state.hold = nextHold;
      await saveCheckpoint(root, world, job => {
        job.deliveryHold = { reason: nextHold };
        if (nextHold !== 'no result') job.deliveryHold.result = { decision: 'indeterminate', code: nextHold };
      });
    }
  } else if (ownRun && projection) assert.equal(answer.reason, 'the Deliverable is not read back');
  // The wallet proves that nothing was signed: the payment is recorded, and the delivery waits for a reader that agrees.
  else if (ownRun) assert.deepEqual([answer.status, answer.delivery.status, session.deliveryHold.result.code], ['payment-evidenced', 'held', 'delivery-reconciliation-pending']);
  else if (phase === 'ask') assert.match(answer.reason, /CREATE was answered applied; its readback is awaited/);
  else if (phase === 'commitment') assert.match(answer.reason, /^seller-commitment-readback-unavailable/);
  else {
    assert.equal(session.deliveryHold.result.code, 'durable-permit-inspection-failed');
    assert.match(session.deliveryHold.reason, { lease: /lease-held/, busy: /contended/, unreadable: /corrupt/ }[phase]);
    assert.equal(session.deliveryHold.result.recovery, undefined);
  }
  assert.equal(world.grantedReceipts(), 1);
  assert.equal(check.state.sends, before.sends);
  if (!unreadable) assert.deepEqual(await check.wallet.readSignedProjection({ logicalAddress: `dacs4:deliverable:${JOB}` }), projection);
  if (format || projection || phase === 'commitment') {
    assert.equal(signed.length, before.signed);
    assert.equal(writes.length, before.writes);
  } else {
    assert.deepEqual(writes, ['payment']);
    assert.equal(signed.length, 1);
  }
}
