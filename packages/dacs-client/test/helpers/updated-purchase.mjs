// A separate program for each start. The chain fixture and the test's counters outlive the seller.
import { twoSidedHostSource as hostSource } from '../../../dacs-seller/test/helpers/two-sided-own-run.mjs';
import assert from 'node:assert/strict';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { sourceText, useNextProfile } from './next-profile.mjs';
import { join } from 'node:path';
import { mock } from 'node:test';
import { deserialize, serialize } from 'node:v8';

const directory = process.argv[2];
const file = (name) => join(directory, name);
const { earlier, policyDigest, railAuthority, buyerUpdated, buyerMissing, stops, now, purchase, request, sourceBinding } = deserialize(readFileSync(file('start')));
const retained = deserialize(readFileSync(file('chain')));
const record = (event) => appendFileSync(file('events'), JSON.stringify(event) + '\n');
let native;
function saved(point) {
  if (!native || !stops || stops.includes(point)) return;
  stop(point);
}
function stop(point) {
  writeFileSync(file('chain'), serialize(native.retain()));
  record({ stop: point });
  process.kill(process.pid, 'SIGKILL');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}

// Observe completed writes. A restart can save the same state again when it reads back a receipt.
globalThis.purchaseSaved = (session) => {
  const work = session.nativeEvidenceWork;
  if (!work) return;
  if (session.deliveryEvidenceWork?.receipt) saved('delivered');
  else if (session.deliveryEvidenceWork) saved('delivery evidence');
  else if (session.deliveryReady) saved('delivery ready');
  else if (session.deliveryEvidenceSigning) saved('delivery signature intent');
  if (work.nativeReceipt) saved('payment receipt');
  else if (work.anchorAnswer) saved('payment publication');
  else if (work.anchorAttempts) saved('payment publication intent');
  else saved('payment taken');
};
globalThis.savedStep = saved;
globalThis.watchFulfilment = (store) => {
  const watched = { ...store };
  for (const method of ['create', 'claimCheckpoint', 'transition']) {
    watched[method] = async (input) => {
      const result = await store[method](input);
      if (method === 'create') saved('fulfilment created');
      else if (result.ok) saved([method, input.key ?? input.checkpoint?.key ?? input.phase].join(' '));
      return result;
    };
  }
  return watched;
};

useNextProfile(earlier);
registerHooks({ load(url, context, next) {
  const loaded = next(url, context);
  if (url.endsWith('/seller-agent.mjs')) {
    const source = sourceText(loaded.source)
      .replace('durable?.saveSession(session, releaseSignaturePlace);', '$& globalThis.purchaseSaved(session);')
      .replace('if (keptByAnother(id, jobId))', "if (candidate && retained) globalThis.savedStep('settlement bound'); if (keptByAnother(id, jobId))")
      .replace("step = 'evidence-signing';", "globalThis.savedStep('receipt granted'); step = 'evidence-signing';")
      .replace('rawReceiptStore.consumePermit(permitId, handoff)', "Promise.resolve(rawReceiptStore.consumePermit(permitId, handoff)).then(result => { globalThis.savedStep('permit consumed'); return result; })")
      .replace('store: fulfilmentStore,', 'store: globalThis.watchFulfilment(fulfilmentStore),');
    return { ...loaded, source };
  }
  if (url.endsWith('/seller-key.mjs')) {
    // Use the fixture's byte signer at the primitive boundary of the production roles.
    return { ...loaded, source: sourceText(loaded.source).replace('signEd25519(null, bytes, key)', 'key(bytes)') + '\nexport { createSigningRoles };' };
  }
  return loaded;
} });

await import('../../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
const { delegatedBuyerWorld } = await import('./delegated-buyer-world.mjs');
const { paidDelegatedHostWorld } = await import('../../../dacs-seller/test/helpers/delegated-host.mjs');
const { createSigningRoles } = await import('../../../dacs-seller/src/seller-key.mjs');
const { FIXTURE_PROFILE } = await import('../../../dacs-seller/test/helpers/wire-authority-fixture.mjs');
const { isKnownProfile } = await import('@kynesyslabs/dacs/wire');
const { PAYMENT_ANSWER_WAIT_MS } = await import('../../../dacs-seller/src/dacs/seller-payment-dispatch.mjs');
// Wait for the final answer even when delivery takes longer than the in-progress reply.
const { setTimeout } = globalThis;
mock.method(globalThis, 'setTimeout', (act, ms, ...rest) =>
  ms === PAYMENT_ANSWER_WAIT_MS ? setTimeout(act, 3_600_000, ...rest).unref() : setTimeout(act, ms, ...rest));
assert.equal(FIXTURE_PROFILE.revision, 'TEST-next');
assert.equal(FIXTURE_PROFILE.modules.CORE, '0.4');
assert.ok(isKnownProfile(earlier, FIXTURE_PROFILE));

function capabilities(built) {
  const { signer, participantImplementations } = built;
  const { modules, ...profile } = earlier;
  const roles = createSigningRoles(signer.sign, signer.claim);
  return { ...built, railAuthority, participantImplementations: buyerUpdated ? participantImplementations : {
    entriesFor(claim) {
      if (buyerMissing && claim === JSON.parse(request).delegation.payload.buyer) {
        record({ missing: claim });
        return [];
      }
      return participantImplementations.entriesFor(claim).map((entry) => ({ ...entry, profile, modules }));
    },
  }, signer: { ...signer, async readOnlyAnswerSigner(input) {
    const role = await roles.readOnlyAnswerSigner(input);
    if (input.purpose !== 'session-answer') return role;
    assert.equal(Buffer.from(input.evidence.requestBytes).toString(), request);
    assert.deepEqual(input.binding.profile, FIXTURE_PROFILE);
    const interim = ['payment_evidence_pending', 'payment_in_progress'].includes(JSON.parse(input.body).result.answer.reason);
    if (interim) {
      record(buyerMissing ? { unsigned: input.body } : { interim: input.body });
      return { claim: role.claim, async sign(bytes) { return role.sign(bytes); } };
    }
    record(buyerMissing ? { unsigned: input.body } : { pending: input.body });
    saved('answer prepared');
    return { claim: role.claim, async sign(bytes) {
      const signature = await role.sign(bytes);
      writeFileSync(file('chain'), serialize(native.retain()));
      record({ signed: Buffer.from(bytes).toString(), receipts: native.grantedReceipts() });
      return signature;
    } };
  } } };
}

function onEvent(name, detail) {
  if (!native) return;
  record({ name, ...detail });
  if (name === 'evidenceSigned') saved('wallet signed');
  if (name === 'write') saved(detail.address.split(':')[1] + ' written');
}
const cleanups = [], t = { mock, after: (fn) => cleanups.push(fn) };
const paidHost = { hostSource, vettedContext: 'seller', deadlineSecAfterCommit: 3600, capabilities, sourceBinding,
  nativeOptions: { retained, policyDigest, vetMode: 'counterparty', onEvent, directories: { data: file('data'), wallet: file('wallet') } } };
try {
  const b = buyerUpdated && await delegatedBuyerWorld(t, { paid: true, paidHost, savedBuyer: file('buyer.sqlite') });
  const host = b ? b.host : await paidDelegatedHostWorld(t, paidHost);
  native = host.native;
  native.setClock(now);
  if (b) {
    const { acceptedReceipt } = await import('./purchase-receipt.mjs');
    const { protocolOf, recheck } = await import('./paid-access-world.mjs');
    const { workEnded } = await import('../../../dacs-seller/test/helpers/payment-expiry-world.mjs');
    const p = { ...purchase, call: (method) => b.service[method]({ operationId: purchase.id, token: purchase.token }) };
    assert.deepEqual(b.admission.binding.profile, FIXTURE_PROFILE);
    await recheck(b, p);
    for (let turn = 0; turn < 10 && ['delivered-evidence-pending', 'native-payment-evidence-held'].includes(protocolOf(b, p).stage); turn++) {
      await workEnded({ native: { dataDirectory: file('data'), listing: b.native.listing }, s: { jobId: p.jobId } });
      await new Promise((resolve) => setTimeout(resolve, 250));
      const retryAt = protocolOf(b, p).deliveredPending?.retryAt;
      if (retryAt) b.advanceBoth(Math.max(0, retryAt - b.now()));
      await recheck(b, p);
    }
    record({ accepted: acceptedReceipt(b, p, request) });
    process.send('accepted');
  } else {
    const submission = buyerMissing && mock.method(host.agent(), 'submitLatePayment');
    process.send(native.host().url);
    await new Promise((resolve) => process.once('message', resolve));
    if (buyerMissing) {
      // The unsigned response can arrive while delivery is still running.
      assert.equal(submission.mock.calls.length, 1);
      assert.equal((await submission.mock.calls[0].result).delivery.status, 'delivered');
      stop('delivered without an answer');
    }
  }
  host.agent().assertSettlementCredit(purchase.jobId);
} finally {
  for (const cleanup of cleanups.reverse()) await cleanup();
  process.disconnect();
}
