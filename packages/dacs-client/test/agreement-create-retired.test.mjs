// The release of a wallet whose Agreement request was fetched and never signed: the host's delivery record says `retired`, and the client
// confirms it with its own journal and its own reads of the chain. The purchase store and the wallet journal are real files.
import test from 'node:test';
import assert from 'node:assert/strict';
import { LEFT_BEHIND, scriptedSellerWorld } from './helpers/scripted-agreement-seller.mjs';

const { agreementRequestHash } = await import('../src/index.mjs');

const RETIRED = { retired: true }, NOT_ISSUED = 'protocol_wallet_anchor_not_issued', ENDED = ['cancelled', 'expired', 'agreement_rejected'];
const [, neverSigned] = LEFT_BEHIND.find(([name]) => name === 'handed out, never signed');

// An ended purchase whose request a wallet fetched and never signed. `host.record(answer)` changes what the host answers for it, and the
// wallet has sent two other transactions since: one used the planned nonce, one came after it.
async function fetchedPurchase(t, { left = neverSigned, status = 'cancelled' } = {}) {
  const host = { reads: 0, record: (answer) => answer }, asked = [];
  const readAgreementDelivery = ({ operationId }) => { host.reads += 1; return host.record({ operationId, complete: true, delivery: { state: 'retired', requestHash: agreementRequestHash(asked[0].params[0]) } }); };
  const w = scriptedSellerWorld(t, { readAgreementDelivery });
  w.host.answer = (request) => { asked.push(request); return true; };
  const id = await w.leaveBehind(left), plan = await w.planOf(id);
  assert.equal(plan.stage, 'handoff-issued');
  if (status === 'cancelled') await w.cancel(id); else if (status) w.ops.transition(id, 'agreement_pending', status);
  w.node.nonce = plan.nonce + 1;
  const held = async (code, check = () => {}) => {
    const row = w.row(id), before = w.spent();
    await assert.rejects(w.retire(id), (error) => { assert.equal(error.code, code, String(error)); check(error); return true; });
    assert.deepEqual([w.row(id), await w.planOf(id), w.spent()], [row, plan, before]);
  };
  return { w, id, plan, host, held };
}

for (const status of ENDED) {
  test(`${status}: a fetched request that the host retired frees the wallet once the client's own reads agree`, async (t) => {
    const { w, id, plan, host } = await fetchedPurchase(t, { status }), before = w.spent();
    assert.deepEqual(await w.retire(id), RETIRED);
    assert.deepEqual([host.reads, w.spent()], [2, before], 'the record is read again after the chain was read');
    assert.deepEqual(await w.planOf(id), { ...plan, stage: 'denied-unsigned', retirement: { reason: 'purchase-ended-before-signature' } });
    assert.deepEqual([w.row(id).status, w.row(id).state.protocol.walletAnchor, w.events(id, NOT_ISSUED).map(({ reason }) => reason)], [status, null, ['handoff-never-signed']]);
    const saved = [w.row(id), await w.planOf(id)], reads = w.node.calls.length;
    w.reopen();
    assert.deepEqual(await w.retire(id), RETIRED);
    assert.deepEqual([[w.row(id), await w.planOf(id)], host.reads, w.node.calls.length], [saved, 2, reads], 'a repeat asks and writes nothing');
    const next = w.purchase();
    await w.submit(next);
    assert.equal(w.row(next).state.protocol.stage, 'agreement-anchored');
    assert.deepEqual(await w.reachGuard(next), { offered: 'offered', guard: 'broadcast-accepted', issued: true });
  });
}

test('an open purchase keeps the wallet, also when its approval was withdrawn', async (t) => {
  const { w, id, held, host } = await fetchedPurchase(t, { status: null });
  w.withdraw(id);
  await held('invalid_state');
  assert.equal(host.reads, 0);
  await w.cancel(id);
  assert.deepEqual(await w.retire(id), RETIRED);
});

test('without the host\'s proof the wallet stays held, and the chain is not read', async (t) => {
  const { w, id, held, host } = await fetchedPurchase(t), reads = w.node.calls.length;
  const delivery = (change) => (answer) => ({ ...answer, delivery: { ...answer.delivery, ...change } });
  for (const [code, record] of [
    ['agreement_handoff_issued', delivery({ state: 'claimed' })],
    ...[delivery({ state: 'Retired' }), delivery({ requestHash: 'b'.repeat(64) }), delivery({ leased: false }), (answer) => ({ ...answer, complete: false }),
      (answer) => ({ ...answer, operationId: 'other' }), async (answer) => answer, () => { throw new Error('TEST the delivery store cannot be read'); }].map((record) => ['agreement_delivery_unproven', record]),
  ]) {
    host.record = record;
    await held(code);
  }
  assert.equal(w.node.calls.length, reads);
  // The host's word changes while the chain is read: only what it says in the saving transaction counts.
  let answers = 0;
  host.record = (answer) => ((answers += 1) === 1 ? answer : delivery({ state: 'claimed' })(answer));
  await held('agreement_handoff_issued');
  assert.equal(answers, 2);
  host.record = (answer) => answer;
  assert.deepEqual(await w.retire(id), RETIRED);
});

test('a wallet nonce that is not above the planned one keeps the wallet held', async (t) => {
  const { w, id, plan, held } = await fetchedPurchase(t);
  for (const [nonce, code] of [[plan.nonce - 1, 'agreement_handoff_issued'], [plan.nonce, 'agreement_handoff_issued'], [String(plan.nonce + 1), 'agreement_delivery_unproven'], [null, 'agreement_delivery_unproven']]) {
    w.node.nonce = nonce;
    await held(code);
  }
  w.node.nonce = plan.nonce + 1;
  assert.deepEqual(await w.retire(id), RETIRED);
});

test('a program of this CREATE on the chain keeps the wallet held, whichever read shows it', async (t) => {
  const { w, plan, held } = await fetchedPurchase(t);
  // The wallet signed and sent the request in another way: no record of it is in this journal.
  const elsewhere = w.signCreate(plan.payload.content);
  w.node.created.push(elsewhere);
  await held('agreement_handoff_issued');
  w.node.indexed = false;
  await held('agreement_handoff_issued');
  // The same owner has a program of this name at another address, and the planned address is empty.
  w.node.indexed = true;
  w.node.created[0] = { ...elsewhere, content: { ...elsewhere.content, to: `stor-${'1'.repeat(40)}` } };
  await held('agreement_handoff_issued');
});

test('a CREATE that is included while the chain is read is not missed: the nonce is read before the program', async (t) => {
  const { w, plan, held } = await fetchedPurchase(t);
  w.node.nonce = plan.nonce - 1;
  let programRead = false;
  w.node.before = (asked) => {
    if (asked === 'storage-program') programRead = true;
    if (asked === 'getAddressNonce' && programRead) { w.node.created.push(w.signCreate(plan.payload.content)); w.node.nonce = plan.nonce + 1; }
  };
  await held('agreement_handoff_issued');
});

test('a program of the same name that belongs to somebody else does not hold the wallet', async (t) => {
  const { w, id, plan } = await fetchedPurchase(t), { hash, content } = w.signCreate(plan.payload.content);
  w.node.created.push({ hash, content: { ...content, to: `stor-${'1'.repeat(40)}`, from: w.w.seller.address } });
  assert.deepEqual(await w.retire(id), RETIRED);
});

test('a chain that cannot be read keeps the wallet held, and a repeat finishes', async (t) => {
  const { w, id, held } = await fetchedPurchase(t), failure = new Error('TEST the node cannot be read');
  for (const name of ['getAddressNonce', 'storage-program', 'searchStoragePrograms', 'getBlockByNumber']) {
    w.node.before = (asked) => { if (asked === name) throw failure; };
    w.reopen();
    await held('agreement_delivery_unproven', (error) => assert.ok(error.cause, name));
  }
  w.node.before = undefined;
  w.node.hidden = true;
  await held('agreement_delivery_unproven');
  w.node.hidden = false;
  assert.deepEqual(await w.retire(id), RETIRED);
});

for (const name of ['signed, its lane record never saved', 'signed and saved, never sent']) {
  test(`${name}: the client's own record of the signed CREATE keeps the wallet held, whatever the host says`, async (t) => {
    const [, left] = LEFT_BEHIND.find(([label]) => label === name), { w, held } = await fetchedPurchase(t, { left }), reads = w.node.calls.length;
    await held('agreement_signed_record_present');
    assert.equal(w.node.calls.length, reads);
  });
}

test('a journal whose dispatch history cannot be read keeps the wallet held', async (t) => {
  const [, left] = LEFT_BEHIND.find(([label]) => label === 'signed, its lane record never saved'), { w, held } = await fetchedPurchase(t, { left });
  w.w.rows = (entries) => entries.map(([key, record]) => [key, record?.state === 'signed' ? { ...record, artifactHash: undefined } : record]);
  await held('agreement_delivery_unproven', (error) => assert.ok(error.cause));
});

test('a stop between the saved record and the plan is finished by a repeat that proves everything again', async (t) => {
  const { w, id, plan, host } = await fetchedPurchase(t);
  w.w.onPut = (_key, record) => { if (record.stage === 'denied-unsigned') throw new Error('TEST the process stops before the plan is saved'); };
  await assert.rejects(w.retire(id), /the process stops/);
  assert.deepEqual([(await w.planOf(id)).stage, w.events(id, NOT_ISSUED).length], ['handoff-issued', 1]);
  w.w.onPut = undefined;
  w.reopen();
  w.node.nonce = plan.nonce;
  await assert.rejects(w.retire(id), { code: 'agreement_handoff_issued' });
  w.node.nonce = plan.nonce + 1;
  assert.deepEqual(await w.retire(id), RETIRED);
  assert.deepEqual([(await w.planOf(id)).stage, w.events(id, NOT_ISSUED).length, host.reads], ['denied-unsigned', 1, 5]);
});
