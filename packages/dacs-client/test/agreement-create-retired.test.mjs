// A wallet whose Agreement request was fetched, while the host's delivery record says `retired`: the hash of what a signer may have signed
// for it is not known here, so the wallet stays held. The purchase store and the wallet journal are real files.
import test from 'node:test';
import assert from 'node:assert/strict';
import { contentHash, logicalToStorageProgramName, sha256Hex } from '@kynesyslabs/dacs';
import { nativePaymentContent, signedTransaction } from '../../../test/helpers/node-transaction-answer.mjs';
import { deriveStorageAddress } from '../src/dacs/wallet-transactions.mjs';
import { releaseNetworkInfo } from './helpers/network-info.mjs';
import { LEFT_BEHIND, scriptedSellerWorld } from './helpers/scripted-agreement-seller.mjs';

const { agreementRequestHash } = await import('../src/index.mjs');
const { bindingId } = await import('../src/dacs/network-binding.mjs');
const { createEffectHistory, nativeWalletLaneKey } = await import('../src/wallet/effect-history.mjs');

const NOT_ISSUED = 'protocol_wallet_anchor_not_issued', ENDED = ['cancelled', 'expired', 'agreement_rejected'];
const UNKNOWN_HASH = (error) => assert.match(error.message, /the hash of the transaction signed for the fetched Agreement request is unknown/);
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
  await w.node.otherTransfer(w.source, plan);
  const held = async (code, check = () => {}) => {
    const row = w.row(id), before = w.spent();
    await assert.rejects(w.retire(id), (error) => { assert.equal(error.code, code, String(error)); check(error); return true; });
    assert.deepEqual([w.row(id), await w.planOf(id), w.spent()], [row, plan, before]);
  };
  return { w, id, plan, host, held };
}

for (const status of ENDED) {
  test(`${status}: a fetched request that the host retired keeps the wallet held, also beside another transaction at its number`, async (t) => {
    const { w, id, plan, host, held } = await fetchedPurchase(t, { status }), before = w.spent(), reads = w.node.calls.length;
    for (const reopened of [false, true]) {
      if (reopened) w.reopen();
      await held('agreement_handoff_issued', UNKNOWN_HASH);
    }
    assert.deepEqual([host.reads, w.node.calls.length, w.events(id, NOT_ISSUED)], [2, reads, []], 'the chain is not asked, and nothing is saved');
    const next = w.purchase();
    await w.submit(next);
    assert.deepEqual([w.row(id).status, await w.planOf(id), await w.planOf(next), { ...w.spent(), asked: before.asked }], [status, plan, undefined, before]);
  });
}

test('an open purchase keeps the wallet, also when its approval was withdrawn', async (t) => {
  const { w, id, held, host } = await fetchedPurchase(t, { status: null });
  w.withdraw(id);
  await held('invalid_state');
  assert.equal(host.reads, 0);
  await w.cancel(id);
  await held('agreement_handoff_issued', UNKNOWN_HASH);
});

test('without the host\'s proof the wallet stays held, and the chain is not read', async (t) => {
  const { w, held, host } = await fetchedPurchase(t), reads = w.node.calls.length;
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
  // The host's word alone frees nothing either, whether it stays the same or changes.
  let answers = 0;
  host.record = (answer) => ((answers += 1) === 1 ? answer : delivery({ state: 'claimed' })(answer));
  await held('agreement_handoff_issued', UNKNOWN_HASH);
  await held('agreement_handoff_issued');
  assert.equal(answers, 2);
  host.record = (answer) => answer;
  await held('agreement_handoff_issued', UNKNOWN_HASH);
  assert.equal(w.node.calls.length, reads);
});

test('a fetched handoff without a transaction hash stays held across delivery reads', async t => {
  const { w, id, host, held } = await fetchedPurchase(t);
  for (const second of [
    () => null,
    delivery => ({ ...delivery, state: 'issued' }),
    delivery => ({ ...delivery, requestHash: 'b'.repeat(64) }),
    () => { throw new Error('TEST the confirming read is unavailable'); },
  ]) {
    const before = host.reads;
    host.record = answer => host.reads === before + 1 ? answer : { ...answer, delivery: second(answer.delivery) };
    await held('agreement_handoff_issued', UNKNOWN_HASH);
    assert.equal(host.reads, before + 1);
    assert.deepEqual(w.events(id, NOT_ISSUED), []);
  }
  host.record = answer => answer;
  await held('agreement_handoff_issued', UNKNOWN_HASH);
  assert.deepEqual(w.events(id, NOT_ISSUED), []);
});

test('a closed key row still needs confirmation of a retired request on retry', async t => {
  const { w, id, host, held } = await fetchedPurchase(t);
  host.record = answer => ({ ...answer, delivery: { ...answer.delivery, state: 'issued' } });
  w.w.onPut = (_key, record) => { if (record.stage === 'denied-unsigned') throw new Error('TEST stop before saving the plan'); };
  await assert.rejects(w.retire(id), /stop before saving the plan/);
  w.w.onPut = undefined;
  w.reopen();
  const events = w.events(id, NOT_ISSUED), before = host.reads;
  host.record = answer => host.reads === before + 1 ? answer : { ...answer, delivery: null };
  await held('agreement_handoff_issued', UNKNOWN_HASH);
  assert.equal(host.reads, before + 1);
  assert.deepEqual(w.events(id, NOT_ISSUED), events);
});

test('host delivery checks the key-call fields even while the call is closing', async t => {
  const { w, plan, held, host } = await fetchedPurchase(t);
  const { keyCallLane, walletLaneKey } = await import('../src/wallet/wallet-lane.mjs');
  const key = walletLaneKey(keyCallLane({ ...w.source.pins, address: plan.owner, nativeAddress: plan.nativeAddress }));
  const row = { stage: 'key-called', requestHash: 'b'.repeat(64), requestId: 'TEST-request', hash: 'a'.repeat(64),
    nonce: plan.nonce, referenceBlock: 1, closing: {} };
  for (const change of [{ extra: true }, { requestHash: 'invalid' }]) {
    await w.journal.put(key, { ...row, ...change });
    await held('agreement_handoff_unproven');
  }
  await w.journal.put(key, row);
  await held('agreement_handoff_issued');
  assert.equal(host.reads, 0);
});

test('a fetched request stays held without a confirmed spend at its number', async t => {
  const { w, held } = await fetchedPurchase(t);
  const spend = w.node.readSpend;
  w.node.readSpend = call => call.message === 'getTransactionHistory' ? [] : spend(call);
  await held('agreement_handoff_issued');
});

test('whatever the wallet nonce is, the wallet stays held and the nonce is not read', async (t) => {
  const { w, plan, held } = await fetchedPurchase(t), reads = w.node.calls.length;
  for (const nonce of [plan.nonce - 1, plan.nonce, String(plan.nonce + 1), null, plan.nonce + 1]) {
    w.node.nonce = nonce;
    await held('agreement_handoff_issued', UNKNOWN_HASH);
  }
  assert.equal(w.node.calls.length, reads);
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

test('a program of the same name that belongs to somebody else changes nothing: the wallet stays held', async (t) => {
  const { w, plan, held } = await fetchedPurchase(t), { hash, content } = w.signCreate(plan.payload.content);
  w.node.created.push({ hash, content: { ...content, to: `stor-${'1'.repeat(40)}`, from: w.w.seller.address } });
  await held('agreement_handoff_issued', UNKNOWN_HASH);
});

test('a chain that cannot be read keeps the wallet held, and so does one that answers again', async (t) => {
  const { w, held } = await fetchedPurchase(t), failure = new Error('TEST the node cannot be read');
  for (const name of ['getAddressNonce', 'storage-program', 'searchStoragePrograms', 'getBlockByNumber']) {
    w.node.before = (asked) => { if (asked === name) throw failure; };
    w.reopen();
    await held('agreement_handoff_issued', UNKNOWN_HASH);
  }
  w.node.before = undefined;
  for (const hidden of [true, false]) {
    w.node.hidden = hidden;
    await held('agreement_handoff_issued', UNKNOWN_HASH);
  }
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

for (const [label, delivery] of [['saved and never given to a page', ({ requestHash }) => ({ state: 'issued', requestHash })], ['not in its store', () => null]]) {
  test(`a request that the host calls ${label} stays held while the journal has a signed copy or cannot be read`, async (t) => {
    const { w, id, plan, host, held } = await fetchedPurchase(t);
    host.record = (answer) => ({ ...answer, delivery: delivery(answer.delivery) });
    const signed = w.signCreate(plan.payload.content, { change: () => {} });
    await createEffectHistory({ journal: w.journal }).append({ lane: nativeWalletLaneKey(w.source.pins, plan.owner), artifactHash: 'a'.repeat(64), passId: 'TEST-pass',
      state: 'signed', bytes: Buffer.from(JSON.stringify(signed)).toString('base64') });
    const rows = w.w.rows;
    w.w.rows = (entries) => entries.map(([key, record]) => [key, record?.state === 'signed' ? { ...record, artifactHash: undefined } : record]);
    await held('agreement_delivery_unproven', (error) => assert.ok(error.cause));
    w.w.rows = rows;
    await held('agreement_signed_record_present');
    assert.deepEqual(w.events(id, NOT_ISSUED), []);
  });
}

const other = 'dacs4:deliverable:TEST-other';

function otherCreate(w, plan, { to, logicalAddress = other, nonce = plan.nonce, by, change } = {}) {
  const content = structuredClone(plan.payload.content), create = content.data[1];
  create.metadata.logicalAddress = logicalAddress;
  create.programName = logicalToStorageProgramName(logicalAddress);
  content.nonce = nonce;
  content.to = to ?? deriveStorageAddress(plan.owner, create.programName, nonce, '');
  create.storageAddress = content.to;
  return w.signCreate(content, { by, change });
}

async function saveSigned(w, plan, signed, change = {}) {
  const bytes = Buffer.from(JSON.stringify(signed)), artifactHash = sha256Hex(bytes);
  await createEffectHistory({ journal: w.journal }).append({ lane: nativeWalletLaneKey(w.source.pins, plan.owner), operationId: `TEST-${artifactHash}`,
    kind: 'create', artifactHash, passId: 'TEST-pass', state: 'signed', bytes: bytes.toString('base64'), ...change });
}

test('another CREATE of this wallet at the planned number is no copy of the request and frees nothing, and one for the same program or Agreement is a copy', async (t) => {
  const rows = [
    ['another CREATE at the planned number', () => ({}), 'agreement_handoff_issued'],
    ['another CREATE for the same program', plan => ({ to: plan.nativeAddress, nonce: 90 }), 'agreement_signed_record_present'],
    ['another CREATE for the same Agreement', plan => ({ logicalAddress: plan.logicalAddress, nonce: 90 }), 'agreement_signed_record_present'],
  ];
  for (const [label, target, code] of rows) {
    const { w, plan, held } = await fetchedPurchase(t);
    await saveSigned(w, plan, otherCreate(w, plan, target(plan)));
    await held(code, (error) => assert.equal(/hash of the transaction .* is unknown/.test(error.message), code === 'agreement_handoff_issued', label));
  }
});

test('only a complete signed transaction for another target can clear the journal check', async t => {
  for (const damage of [
    () => ({ artifactHash: 'a'.repeat(64) }),
    () => ({ operationId: '' }),
    () => ({ bytes: 'not base64' }),
    signed => { delete signed.content.to; },
    signed => { signed.content.nonce += 1; },
    signed => { delete signed.signature; },
    (signed, w, plan) => { signed.signature = otherCreate(w, plan, { by: w.w.seller }).signature; },
    (signed, w) => { Object.assign(signed, w.signCreate(signed.content, { change: content => { delete content.timestamp; } })); },
  ]) {
    const { w, plan, held } = await fetchedPurchase(t), signed = otherCreate(w, plan);
    await saveSigned(w, plan, signed, damage(signed, w, plan));
    await held('agreement_signed_record_present');
  }
});

test('each journal pass reads one domain for multiple chain-bound CREATEs', async t => {
  const { w, held, plan } = await fetchedPurchase(t), { readSpend } = w.node;
  const by = { signHex: hash => w.buyer.signHex(`demos-tx:v1:7:${hash}`) };
  for (const nonce of [plan.nonce, plan.nonce + 1]) await saveSigned(w, plan, otherCreate(w, plan, { nonce, by }));
  w.node.readSpend = call => call.message === 'getNetworkInfo' ? releaseNetworkInfo(true, 7) : readSpend(call);
  const start = w.node.calls.length;
  await held('agreement_handoff_issued', UNKNOWN_HASH);
  const calls = w.node.calls.slice(start);
  assert.equal(calls.filter(name => name === 'getNetworkInfo').length, 2);
  assert.equal(calls.includes('getAddressNonce'), false);
});

test('a failed signature domain read leaves delivery unproven and preserves the cause', async t => {
  const { w, plan, held } = await fetchedPurchase(t);
  const by = { signHex: hash => w.buyer.signHex(`demos-tx:v1:7:${hash}`) };
  await saveSigned(w, plan, otherCreate(w, plan, { by }));
  const failure = new Error('TEST signature domain unavailable');
  w.node.before = name => { if (name === 'getNetworkInfo') throw failure; };
  await held('agreement_delivery_unproven', error => {
    let cause = error.cause;
    while (cause && cause !== failure) cause = cause.cause;
    assert.equal(cause, failure);
  });
});

for (const [field, change] of [
  ['a nonzero amount', content => { content.amount = '1'; }],
  ['an unreadable fee', content => { content.transaction_fee.network_fee = '-1'; }],
  ['edits in an object', content => { content.gcr_edits = { ...content.gcr_edits, length: 4 }; }],
  ['an extra edit', content => { content.gcr_edits.push({ type: 'nonce' }); }],
  ['a different storage edit target', content => { content.gcr_edits[1].target = `stor-${'3'.repeat(40)}`; }],
  ['a different edit type', content => { content.gcr_edits[0].type = 'nonce'; }],
]) {
  test(`another signed CREATE with ${field} keeps the wallet held`, async t => {
    const { w, plan, held } = await fetchedPurchase(t);
    await saveSigned(w, plan, otherCreate(w, plan, { change }));
    await held('agreement_signed_record_present');
  });
}

test('a name index that answers no list, a full page or a program it does not let us read frees nothing, and neither does a complete answer', async (t) => {
  const { w, plan, held } = await fetchedPurchase(t), { fetch } = w.node, { hash, content } = w.signCreate(plan.payload.content);
  // Fifty programs of the same name that belong to somebody else: one full page, so there can be more.
  w.node.created = Array.from({ length: 50 }, (_, i) => ({ hash, content: { ...content, to: `stor-${String(i).padStart(40, '0')}`, from: w.w.seller.address } }));
  await held('agreement_handoff_issued', UNKNOWN_HASH);
  w.node.created = [];
  const { programName } = content.data[1], row = { storageAddress: `stor-${'1'.repeat(40)}`, programName };
  for (const response of [null, {}, 'none', [null], [{ ...row, storageAddress: 'stor-1' }], [{ ...row, programName: 'another name' }]]) {
    w.node.fetch = async (url, options) => (options?.body?.includes('searchStoragePrograms') ? Response.json({ result: 200, response, require_reply: false, extra: null }) : fetch(url, options));
    w.reopen();
    await held('agreement_handoff_issued', UNKNOWN_HASH);
  }
  w.node.fetch = fetch;
  w.reopen();
  for (const name of ['getAddressNonce', 'storage-program', 'searchStoragePrograms']) {
    w.node.before = (asked) => { if (asked === name) throw new Error(`TEST ${name} cannot be read`); };
    await held('agreement_handoff_issued', UNKNOWN_HASH);
  }
  w.node.before = undefined;
  await held('agreement_handoff_issued', UNKNOWN_HASH);
});

test('a matching program on an incomplete index leaves the delivery unproven', async t => {
  const { w, plan, held } = await fetchedPurchase(t), { fetch } = w.node;
  const { hash, content } = w.signCreate(plan.payload.content), to = `stor-${'1'.repeat(40)}`;
  w.node.created.push({ hash, content: { ...content, to } });
  const row = storageAddress => ({ storageAddress, programName: plan.programName });
  for (const response of [
    [row(to), row(`stor-${'2'.repeat(40)}`)],
    [row(plan.nativeAddress), null],
    Array.from({ length: 50 }, () => row(plan.nativeAddress)),
  ]) {
    w.node.fetch = async (url, options) => options?.body?.includes('searchStoragePrograms')
      ? Response.json({ result: 200, response, require_reply: false, extra: null }) : fetch(url, options);
    w.reopen();
    await held('agreement_handoff_issued', UNKNOWN_HASH);
  }
  w.node.fetch = fetch;
  w.reopen();
  await held('agreement_handoff_issued');
});

test('a fetched request saves no end, neither in the purchase nor in its plan, however often it is asked', async (t) => {
  const { w, id, plan, host } = await fetchedPurchase(t);
  let writes = 0;
  w.w.onPut = () => { writes += 1; };
  for (const nonce of [plan.nonce + 1, plan.nonce, plan.nonce + 1]) {
    w.node.nonce = nonce;
    await assert.rejects(w.retire(id), { code: 'agreement_handoff_issued' });
    w.reopen();
  }
  assert.deepEqual([(await w.planOf(id)).stage, w.events(id, NOT_ISSUED).length, host.reads, writes], ['handoff-issued', 0, 3, 0]);
});

test('a retained plan needs its own transaction proof before the wallet is free', async t => {
  const { w, id, plan, host } = await fetchedPurchase(t), next = w.purchase();
  const released = { ...plan, stage: 'never-included', retirement: { reason: 'nonce-passed', observedAccountNonce: plan.nonce + 1 } };
  await w.journal.put('sr2/adapter/' + plan.planId, released);
  await w.submit(next);
  assert.deepEqual([await w.planOf(id), await w.planOf(next)], [released, undefined]);
  w.reopen();
  for (const state of ['claimed', 'retired']) {
    host.record = answer => ({ ...answer, delivery: { ...answer.delivery, state } });
    await assert.rejects(w.retire(id), { code: 'agreement_handoff_issued' });
    assert.deepEqual(await w.planOf(id), released);
  }
  assert.deepEqual([host.reads, w.events(id, NOT_ISSUED), w.node.broadcasts], [0, [], 0]);
});

test('an issued request waits across restart for the host to confirm the exact unfetched request', async t => {
  const { w, id, host, held } = await fetchedPurchase(t);
  host.record = answer => ({ ...answer, delivery: null });
  await held('agreement_delivery_unproven');
  w.reopen();
  await held('agreement_delivery_unproven');
  assert.deepEqual(w.events(id, NOT_ISSUED), []);
  host.record = answer => ({ ...answer, delivery: { ...answer.delivery, state: 'issued' } });
  assert.deepEqual(await w.retire(id), { retired: true });
  assert.deepEqual(w.events(id, NOT_ISSUED).map(event => event.reason), ['request-not-fetched']);
  assert.equal((await w.planOf(id)).retirement.reason, 'purchase-ended-before-fetch');
});

const { keyCallLane, walletLane, walletLaneKey } = await import('../src/wallet/wallet-lane.mjs');
const { createNonceRefusal } = await import('../src/wallet/key-calls.mjs');
const { hasUncalledCopy } = await import('../src/dacs/uncalled-create.mjs');

// Only a two-sided order reads the whole signed history beside its uncalled request; an ordinary one keeps the Phase 0 rule. The order is
// marked once its plan is saved: these worlds have no records of both parties for the check itself.
const KINDS = [[false, ''], [true, ' (two-sided order)']];
function markTwoSided(w, id) {
  const { terms } = w.row(id), marked = { ...terms, protocol: { ...terms.protocol, partyCheck: 'two-sided' } };
  w.db.prepare('UPDATE operations SET terms = ?, terms_hash = ? WHERE id = ?').run(JSON.stringify(marked), contentHash(marked), id);
}

async function uncalledPurchase(t, hosted, { rotate = false, twoSided = true } = {}) {
  let requestHash, paymentBinding;
  const readAgreementDelivery = ({ operationId }) => ({ operationId, complete: true, delivery: { state: 'own-wallet', requestHash } });
  const w = scriptedSellerWorld(t, { directJournal: true, twoSidedStore: twoSided, readAgreementDelivery: hosted ? readAgreementDelivery : undefined });
  if (rotate) {
    // The earlier payment used the old pin. The new purchase and its retirement must share the new one.
    paymentBinding = await w.source.observeBinding();
    w.w.pinVersion = 'TEST-next-pin';
    w.reopen();
  }
  w.host.answer = request => { requestHash = agreementRequestHash(request.params[0]); return true; };
  const id = await w.leaveBehind(neverSigned), plan = await w.planOf(id);
  if (twoSided) markTwoSided(w, id);
  await w.cancel(id);
  const scope = { ...w.source.pins, address: plan.owner };
  const call = nativeAddress => walletLaneKey(keyCallLane({ ...scope, nativeAddress }));
  const key = call(plan.nativeAddress), lane = walletLaneKey(walletLane(scope));
  const taken = { stage: 'request-taken', requestId: 'TEST-uncalled', requestHash, nonce: plan.nonce };
  await w.journal.put(key, taken);
  return { w, id, plan, call, key, lane, taken, paymentBinding };
}

// Exclusive delivery also saves which request it closed and the rows it saw.
async function assertRetiredUncalled(w, id, hosted) {
  const { closedPrefix, ...retirement } = (await w.planOf(id)).retirement;
  assert.deepEqual(retirement, { reason: 'purchase-ended-key-never-called', ...(hosted ? { takenRequestId: 'TEST-uncalled' } : {}) });
  assert.equal(closedPrefix !== undefined, hosted);
}

for (const hosted of [false, true]) {
  test(`an uncalled CREATE retires beside a different signed CREATE at its number (${hosted ? 'exclusive delivery' : 'sending wallet'})`, async t => {
    const { w, id, plan, call, key, lane, taken } = await uncalledPurchase(t, hosted);
    const signed = otherCreate(w, plan, { change: content => { content.reference_block = w.node.head; } });
    const { content, hash } = signed, { from, to, nonce } = content;
    assert.notEqual(to, plan.nativeAddress);
    assert.notEqual(content.data[1].metadata.logicalAddress, plan.logicalAddress);
    assert.equal(nonce, plan.nonce);
    const called = { stage: 'key-called', requestId: 'TEST-other', requestHash: 'b'.repeat(64), nonce, hash,
      referenceBlock: content.reference_block, contentJson: JSON.stringify(content) };
    const saved = { stage: 'broadcast-started', hash, nonce, signedTransaction: signed };
    await saveSigned(w, plan, signed);
    await w.journal.put(call(to), called);
    await w.journal.put(lane, saved);
    const history = () => createEffectHistory({ journal: w.journal }).readLane({ lane: nativeWalletLaneKey(w.source.pins, from) });
    const records = await history(), spent = w.spent();
    const refusal = () => createNonceRefusal(w.journal, w.journal, w.source.pins, { from, nonce });
    assert.equal((await refusal()).code, 'create_number_held');
    w.reopen();
    assert.deepEqual(await w.retire(id), { retired: true });
    await assertRetiredUncalled(w, id, hosted);
    assert.deepEqual(await w.journal.get(key), { stage: 'key-closed', requestHash: taken.requestHash });
    assert.deepEqual([await w.journal.get(call(to)), await w.journal.get(lane), await history()], [called, saved, records]);
    assert.deepEqual(await refusal(), { code: 'create_number_held', key: call(to), row: called });
    assert.deepEqual(w.spent(), spent);
  });
}

for (const [twoSided, kind] of KINDS) test(`an uncalled row cannot exclude a shared address, incomplete target, unsupported record or unverified signature${kind}`, async t => {
  for (const [label, change, row] of [
    ['same address', (w, plan) => w.signCreate(plan.payload.content)],
    ['same logical address', (w, plan) => otherCreate(w, plan, { logicalAddress: plan.logicalAddress, nonce: plan.nonce + 1 })],
    ['missing logical address', (w, plan) => otherCreate(w, plan, { change: content => { delete content.data[1].metadata.logicalAddress; } })],
    ['contradictory edit', (w, plan) => otherCreate(w, plan, { change: content => { content.gcr_edits[1].context.data.metadata.logicalAddress = plan.logicalAddress; } })],
    ['unknown record', otherCreate, { kind: 'TEST-unknown' }],
    ['wrong signer', (w, plan) => otherCreate(w, plan, { by: w.w.seller })],
  ]) {
    const { w, id, plan, key, taken } = await uncalledPurchase(t, true, { twoSided });
    await saveSigned(w, plan, change(w, plan), row);
    const before = w.spent();
    await assert.rejects(w.retire(id), { code: 'agreement_handoff_issued' }, label);
    assert.deepEqual([await w.planOf(id), await w.journal.get(key), w.spent(), w.events(id, NOT_ISSUED)], [plan, taken, before, []], label);
  }
});

test('an ordinary uncalled handoff checks signed history before the unsigned lane record', async t => {
  const { w, id, plan, key, lane, taken } = await uncalledPurchase(t, false, { twoSided: false });
  await saveSigned(w, plan, otherCreate(w, plan));
  const record = { stage: 'broadcast-started', nonce: plan.nonce };
  await w.journal.put(lane, record);
  const before = w.spent();
  await assert.rejects(w.retire(id), { code: 'agreement_handoff_issued', message: 'the Agreement handoff has already been issued' });
  assert.deepEqual([await w.planOf(id), await w.journal.get(key), await w.journal.get(lane)], [plan, taken, record]);
  assert.deepEqual([w.spent(), w.events(id, NOT_ISSUED)], [before, []]);
});

for (const [twoSided, kind] of KINDS) test(`a sending wallet reports its own lane record before a generic handoff refusal${kind}`, async t => {
  const { w, id, plan, key, lane, taken } = await uncalledPurchase(t, false, { twoSided });
  const before = w.spent();
  for (const record of [
    { stage: 'broadcast-started', nonce: plan.nonce },
    { stage: 'broadcast-started', nonce: plan.nonce, approved: { logicalAddress: plan.logicalAddress }, signedTransaction: otherCreate(w, plan) },
  ]) {
    await w.journal.put(lane, record);
    await assert.rejects(w.retire(id), { code: 'agreement_signed_record_present' });
    assert.deepEqual([await w.planOf(id), await w.journal.get(key), await w.journal.get(lane)], [plan, taken, record]);
    assert.deepEqual([w.spent(), w.events(id, NOT_ISSUED)], [before, []]);
  }
});

for (const [twoSided, kind] of KINDS) test(`a different signed CREATE in history cannot vouch for a conflicting wallet lane${kind}`, async t => {
  const { w, id, plan, key, lane, taken } = await uncalledPurchase(t, true, { twoSided });
  const signed = otherCreate(w, plan);
  await saveSigned(w, plan, signed);
  const otherLane = otherCreate(w, plan, { logicalAddress: 'dacs4:deliverable:TEST-third' });
  await w.journal.put(lane, { stage: 'broadcast-started', nonce: plan.nonce, hash: otherLane.hash, signedTransaction: otherLane });
  await assert.rejects(w.retire(id), { code: 'agreement_handoff_issued' });
  assert.deepEqual([await w.planOf(id), await w.journal.get(key), w.events(id, NOT_ISSUED)], [plan, taken, []]);
});

async function savePayment(w, plan, outcome, paymentBinding) {
  const { owner: from, nonce } = plan, { pins } = w.source;
  const content = nativePaymentContent({ from, to: w.w.seller.address, amount: '1000000000', nonce, timestamp: plan.payload.content.timestamp });
  const signed = signedTransaction(content, hash => w.buyer.signHex(hash));
  const lane = nativeWalletLaneKey(pins, from), intent = 'devnet/native-transfer/' + signed.hash;
  const networkBinding = paymentBinding ?? await w.source.observeBinding();
  const saved = { hash: signed.hash, nonce, signedTransaction: signed, networkBinding, ...outcome };
  await saveSigned(w, plan, signed, { kind: 'native', pinVersion: networkBinding.pinVersion });
  await w.journal.put(intent, saved);
  await w.journal.put(lane, saved);
  return { lane, intent, saved };
}

for (const rotate of [false, true]) for (const withheld of [false, true]) {
  test(`a sending wallet retires an uncalled CREATE beside a ${withheld ? 'withheld' : 'proven unexecuted'} payment at its number${rotate ? ' after a pin change' : ''}`, async t => {
    const { w, id, plan, key, taken, paymentBinding } = await uncalledPurchase(t, false, { rotate, twoSided: false });
    const block = { number: w.node.head, hash: 'b'.repeat(64) };
    const outcome = withheld ? { failure: { withheld: true } }
      : { failure: { blockNumber: block.number, nonceFence: plan.nonce - 1 }, closing: { build: '1.0.0-rc.33', block } };
    const { lane, intent, saved } = await savePayment(w, plan, { stage: 'failed', ...outcome }, paymentBinding);
    const before = w.spent();
    w.reopen();
    assert.equal(w.source.pins.pinVersion, rotate ? 'TEST-next-pin' : saved.networkBinding.pinVersion);
    assert.equal(w.source.pins.pinVersion !== saved.networkBinding.pinVersion, rotate);
    assert.deepEqual(await w.retire(id), { retired: true });
    assert.deepEqual((await w.planOf(id)).retirement, { reason: 'purchase-ended-key-never-called' });
    assert.deepEqual(await w.journal.get(key), { stage: 'key-closed', requestHash: taken.requestHash });
    assert.deepEqual([await w.journal.get(lane), await w.journal.get(intent), w.spent()], [saved, saved, before]);
  });
}

// A two-sided order with a payment in its wallet's records is not proven unpaid, so its release is refused before the history is read.
// The rule for that history is asked directly too: `true` holds the number.
const paymentHolds = (w, plan) => hasUncalledCopy({ journal: w.journal, sourceCapability: w.source, sending: true }, plan);

test('a pin change cannot clear a different chain, invalid payment pin or unfinished proof', async t => {
  const { w, id, plan, key, taken, paymentBinding } = await uncalledPurchase(t, false, { rotate: true });
  const { lane, intent, saved } = await savePayment(w, plan, { stage: 'failed', failure: { withheld: true } }, paymentBinding);
  const before = w.spent();
  w.reopen();
  assert.equal(await paymentHolds(w, plan), false, 'the withheld payment itself does not hold the number');
  const bound = change => {
    const binding = { ...saved.networkBinding, ...change };
    return { ...binding, bindingId: bindingId(binding) };
  };
  for (const networkBinding of [
    bound({ network: 'other' }), bound({ chainIdentity: 'a'.repeat(64) }), bound({ pinVersion: null }), bound({ pinVersion: ' ' }),
    { ...saved.networkBinding, pinVersion: 'TEST-unbound' },
  ]) {
    const row = { ...saved, networkBinding };
    await w.journal.put(lane, row);
    await w.journal.put(intent, row);
    assert.equal(await paymentHolds(w, plan), true);
    await assert.rejects(w.retire(id), { code: 'unresolved_payment' });
  }
  const closing = { ...saved, closing: { block: null } };
  await w.journal.put(lane, closing);
  await w.journal.put(intent, closing);
  assert.equal(await paymentHolds(w, plan), true);
  await assert.rejects(w.retire(id), { code: 'unresolved_payment' });
  assert.deepEqual([await w.planOf(id), await w.journal.get(key), w.spent(), w.events(id, NOT_ISSUED)], [plan, taken, before, []]);
});

test('a pending payment or contradictory intent at this number still holds the sending wallet', async t => {
  for (const mismatch of [false, true]) {
    const { w, id, plan, key, taken } = await uncalledPurchase(t, false);
    const { lane, saved } = await savePayment(w, plan, { stage: 'broadcast-started' });
    if (mismatch) await w.journal.put(lane, { ...saved, stage: 'failed', failure: { withheld: true } });
    assert.equal(await paymentHolds(w, plan), true);
    await assert.rejects(w.retire(id), { code: 'unresolved_payment' });
    assert.deepEqual([await w.planOf(id), await w.journal.get(key), w.events(id, NOT_ISSUED)], [plan, taken, []]);
  }
});

for (const [twoSided, kind] of KINDS) test(`exclusive delivery can retire after an earlier page-signed CREATE without local dispatch history${kind}`, async t => {
  const { w, id, plan, key, lane, taken } = await uncalledPurchase(t, true, { twoSided });
  const nonce = plan.nonce - 1, signed = otherCreate(w, plan, { nonce });
  const saved = { stage: 'broadcast-accepted', nonce, hash: signed.hash, signedTransaction: signed, approved: { logicalAddress: other } };
  await w.journal.put(lane, saved);
  const history = () => createEffectHistory({ journal: w.journal }).readLane({ lane: nativeWalletLaneKey(w.source.pins, plan.owner) });
  assert.deepEqual(await history(), []);
  const before = w.spent();
  w.reopen();
  assert.deepEqual(await w.retire(id), { retired: true });
  await assertRetiredUncalled(w, id, true);
  assert.deepEqual(await w.journal.get(key), { stage: 'key-closed', requestHash: taken.requestHash });
  assert.deepEqual([await w.journal.get(lane), await history(), w.spent()], [saved, [], before]);
});

test('a lane alone cannot clear an accepted CREATE at this number or an invalid earlier signature', async t => {
  for (const earlier of [false, true]) {
    const { w, id, plan, key, lane, taken } = await uncalledPurchase(t, true);
    const nonce = earlier ? plan.nonce - 1 : plan.nonce;
    const signed = otherCreate(w, plan, { nonce, by: earlier ? w.w.seller : w.buyer });
    await w.journal.put(lane, { stage: 'broadcast-accepted', nonce, hash: signed.hash, signedTransaction: signed });
    await assert.rejects(w.retire(id), { code: 'agreement_handoff_issued' });
    assert.deepEqual([await w.planOf(id), await w.journal.get(key), w.events(id, NOT_ISSUED)], [plan, taken, []]);
  }
});

for (const [twoSided, kind] of KINDS) test(`matching lane and history bytes cannot clear malformed signed CREATE edits${kind}`, async t => {
  for (const [hosted, index, edit] of [[true, 0, { operation: 'add' }], [false, 2, { amount: '0' }], [false, 3, { operation: 'remove' }], [true, 3, { amount: 2 }]]) {
    const { w, id, plan, key, lane, taken } = await uncalledPurchase(t, hosted, { twoSided });
    const signed = otherCreate(w, plan, { change: content => Object.assign(content.gcr_edits[index], edit) });
    await saveSigned(w, plan, signed);
    const saved = { stage: 'broadcast-started', nonce: plan.nonce, hash: signed.hash, signedTransaction: signed };
    await w.journal.put(lane, saved);
    const before = w.spent();
    await assert.rejects(w.retire(id), { code: 'agreement_handoff_issued' });
    assert.deepEqual([await w.planOf(id), await w.journal.get(key), await w.journal.get(lane), w.spent(), w.events(id, NOT_ISSUED)], [plan, taken, saved, before, []]);
  }
});
