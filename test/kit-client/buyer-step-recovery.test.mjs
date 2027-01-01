import test from 'node:test';
import assert from 'node:assert/strict';
import { world } from './buyer-step-world.mjs';

const { stillAdmitted } = await import('@kynesyslabs/dacs/ingress/v1');
const { planAgreement } = await import('../../packages/dacs-client/src/dacs/purchase-protocol.mjs');
const state = w => w.get().state.protocol;
const count = (w, type) => w.ops.history(w.id).filter(e => e.type === type).length;

test('an unsigned decision stays pending across restart, with one event and no text', async t => {
  const w = await world(t, { pending: true });
  for (let i = 0; i < 2; i++) {
    if (i) await w.reopen();
    await assert.rejects(w.plan(), { code: 'vet_not_passed' });
    assert.equal(count(w, 'vet_records_pending'), 1);
    for (const side of Object.values(state(w).vet)) assert.equal(side.result, 'not known yet');
    assert.equal(state(w).planned, undefined);
    assert.deepEqual([w.signatures, w.claims, w.writes], [0, 0, 0]);
  }
});

test('the ordinary synchronous signing text never asks for a directed record', async t => {
  const w = await world(t);
  const { listing, buyerBundle } = state(w);
  const jobId = '01J8N4YV7YVYQ4DB7M8T4C7W0B';
  const planned = planAgreement({ jobId, listing, buyerBundle, generatedAt: w.at });
  const { accountId, terms } = w.get();
  const ordinary = { accountId, id: 'plain', status: 'agreement_pending',
    terms: { ...terms, protocol: { profile: terms.protocol.profile, transportBinding: terms.protocol.transportBinding, jobId } }, state: { protocol: { planned } } };
  const passive = w.passive();
  for (const name of ['twoSidedStep', 'refreshCredentials', 'vetStep', 'usePaymentClock']) {
    assert.equal(typeof w.protocol[name], 'function');
    assert.equal(passive[name], undefined);
  }
  await assert.rejects(passive.planRequest(w.get()), { code: 'two_sided_check_off' });
  assert.equal(await w.protocol.refreshCredentials(w.get()), true);
  const reads = w.reads;
  w.unreadable = true;
  const text = w.protocol.signRequest(ordinary);
  assert.equal(text.agreementMessage, planned.agreementMessage);
  assert.equal(text.agreementHash, planned.plan.agreementHash);
  assert.equal(text.summary.jobId, jobId);
  assert.deepEqual(text, passive.signRequest(ordinary));
  assert.equal(w.reads, reads);
});

test('the saved plan, record rows and clock are checked again before returning text', async t => {
  const w = await world(t);
  const { request } = await w.plan();
  const before = w.get();
  const { planned } = state(w);
  for (const change of [
    op => { op.accountId = 'other'; }, op => { op.id = 'other'; },
    op => { op.terms.protocol.jobId = '01J8N4YV7YVYQ4DB7M8T4C7W0B'; },
    op => { op.terms.buyer.wallet = w.seller.address; }, op => { op.terms.seller.claim = w.buyer.claim; },
    op => { op.terms.price.amountOs = '1'; }, op => { op.terms.protocol.wireProfile.revision = 'other'; },
  ]) {
    const changed = structuredClone(before);
    change(changed);
    await assert.rejects(w.protocol.signRequest(changed), { code: 'purchase_not_open' });
  }
  const hold = async code => {
    await assert.rejects(w.text(), { code });
    assert.equal(w.get().status, 'agreement_pending');
    assert.deepEqual([w.signatures, w.exchanges, w.writes], [0, 0, 0]);
  };
  w.patch({ planned: { ...planned, agreementMessage: 'different text' } });
  await hold('vet_not_passed');
  w.patch({ planned, revision: state(w).revision + 1 });
  await assert.rejects(w.protocol.signRequest(before), { code: 'purchase_not_open' });
  w.uncertainty = Date.parse(before.expiresAt) - w.at;
  await hold('purchase_deadline_passed');
  w.uncertainty = 0;
  w.patch({ paymentRequest: null });
  await hold('payment_state_unknown');
  w.patch({ paymentRequest: before.state.protocol.paymentRequest });
  w.unreadable = true;
  await hold('vet_not_passed');
  w.unreadable = false;
  const sellerKey = w.db.prepare("SELECT key, value FROM directed_vet_rows WHERE key LIKE '%/copies/%' AND json_extract(value,'$.evaluatedParty') = ?").get(w.buyer.claim);
  assert.ok(sellerKey);
  w.onReceipt = () => w.db.prepare('DELETE FROM directed_vet_rows WHERE key=?').run(sellerKey.key);
  await hold('vet_not_passed');
  w.onReceipt = undefined;
  await hold('vet_not_passed');
  w.db.prepare('INSERT INTO directed_vet_rows VALUES (?,?)').run(sellerKey.key, sellerKey.value);
  const abort = new AbortController();
  w.onReceipt = () => abort.abort();
  await assert.rejects(w.step(assert.fail, { signal: abort.signal }), { code: 'payment_state_unknown' });
  w.onReceipt = undefined;
  assert.deepEqual(await w.text(), request);
});

test('a claimed CREATE with a lost answer is never requested again on two successive restarts', async t => {
  const w = await world(t);
  const { request } = await w.plan();
  const signature = w.sign(await w.text());
  await w.submit(signature);
  const kept = state(w).walletAnchor;
  assert.equal(kept.receiptContentHash, request.agreementHash);
  assert.equal(state(w).signatures.agreement, signature);
  for (const [i, answer] of [signature, undefined].entries()) {
    await w.reopen();
    const reads = w.reads;
    w.unreadable = true;
    await w.submit(answer);
    assert.equal(w.reads, reads);
    assert.deepEqual(state(w).walletAnchor, kept);
    for (const event of ['agreement_planned', 'agreement_signed', 'wallet_anchor_intent', 'wallet_anchor_claimed']) {
      assert.equal(count(w, 'protocol_' + event), 1);
    }
    assert.deepEqual([w.signatures, w.claims, w.writes, w.resumes], [1, 1, 1, i + 1]);
  }
});

for (const reason of ['NOT-LISTED', 'OTHER-VERSION', 'MISSING', 'OTHER-SESSION', 'OTHER-PARTY']) {
  test('ADMISSION-' + reason + ' closes only after the wallet is known unpaid', async t => {
    const w = await world(t);
    const { accountId, terms: { protocol: { jobId } } } = w.get();
    assert.equal(await w.protocol.refreshCredentials(w.get()), true);
    const original = state(w).versionAdmission;
    const pin = structuredClone(original.pin);
    const changed = structuredClone(original);
    if (reason === 'NOT-LISTED') w.list.remove(w.seller.claim);
    if (reason === 'OTHER-VERSION') changed.pin.base = 'f'.repeat(40);
    if (reason === 'OTHER-SESSION') changed.jobId = '01J8N4YV7YVYQ4DB7M8T4C7W0B';
    if (reason === 'OTHER-PARTY') changed.party = w.buyer.claim;
    const versionAdmission = reason === 'MISSING' ? null : changed;
    assert.equal(stillAdmitted(versionAdmission, w.list.read(accountId), pin, { jobId, party: w.seller.claim, role: 'seller' }).error.code, 'ADMISSION-' + reason);
    w.patch({ versionAdmission });
    w.unknown = true;
    await assert.rejects(w.step(assert.fail), { code: 'payment_state_unknown' });
    assert.equal(w.get().status, 'agreement_pending');
    w.unknown = false;
    await assert.rejects(w.step(assert.fail), { code: 'admission_ended' });
    assert.equal(w.get().status, 'cancelled');
    assert.equal(count(w, 'closed_unpaid'), 1);
    assert.deepEqual([w.signatures, w.exchanges, w.writes], [0, 0, 0]);
  });
}

for (const path of ['included', 'closed on restart', 'closed on step']) test('a buyer check stopped after its key call is ' + path, async t => {
  const w = await world(t, { lostRecord: true });
  const row = () => JSON.parse(w.db.prepare("SELECT value FROM directed_vet_rows WHERE json_extract(value, '$.evaluator') = ?").get(w.buyer.claim).value);
  for (let i = 0; i < 2; i++) {
    w.recovering = undefined;
    await w.restartVet();
    assert.deepEqual(w.recovering, w.local);
    assert.deepEqual([row().writing, row().receipt, w.localWrites, w.get().status], [true, null, 1, 'agreement_pending']);
  }
  if (path === 'included') {
    w.included = true;
    await w.restartVet();
    assert.ok(row().receipt);
    assert.ok((await w.plan()).request.agreementHash);
  } else {
    w.ended = { record: w.remote, hash: 'b'.repeat(64) };
    await w.restartVet();
    assert.equal(w.get().status, 'agreement_pending');
    w.ended.record = w.local;
    if (path === 'closed on step') {
      w.onRead = () => { w.unknown = true; };
      await assert.rejects(w.step(assert.fail));
      assert.equal(w.get().status, 'agreement_pending');
      assert.equal(row().writing, true);
      w.onRead = undefined;
      w.unknown = false;
      await assert.rejects(w.step(assert.fail));
    } else await w.restartVet();
    assert.equal(w.get().status, 'cancelled');
    await w.restartVet();
    assert.equal(row().writing, false);
    assert.equal(state(w).session, 'aborted-by-self');
    assert.equal(count(w, 'closed_unpaid'), 1);
  }
  assert.deepEqual([w.localWrites, w.signatures, w.claims, w.writes], [1, 0, 0, 0]);
});

test('only the exact unsigned buyer request ends an unpaid check once across restart', async t => {
  const w = await world(t, { lostRecord: true });
  const requestHash = 'c'.repeat(64);
  for (const ended of [{ record: w.remote, requestHash }, { record: w.local, requestHash: '' }]) {
    w.ended = ended;
    await w.restartVet();
    assert.equal(w.get().status, 'agreement_pending');
  }
  w.ended = { record: w.local, requestHash };
  await w.restartVet();
  assert.equal(w.get().status, 'cancelled');
  await w.restartVet();
  assert.equal(count(w, 'closed_unpaid'), 1);
  assert.deepEqual([w.localWrites, w.signatures, w.claims, w.writes], [1, 0, 0, 0]);
});
