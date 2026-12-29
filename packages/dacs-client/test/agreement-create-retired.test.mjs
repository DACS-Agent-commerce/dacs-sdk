// A wallet whose Agreement request was fetched, while the host's delivery record says `retired`: the hash of what a signer may have signed
// for it is not known here, so the wallet stays held. The purchase store and the wallet journal are real files.
import test from 'node:test';
import assert from 'node:assert/strict';
import { logicalToStorageProgramName, sha256Hex } from '@kynesyslabs/dacs';
import { deriveStorageAddress } from '../src/dacs/wallet-transactions.mjs';
import { releaseNetworkInfo } from './helpers/network-info.mjs';
import { LEFT_BEHIND, scriptedSellerWorld } from './helpers/scripted-agreement-seller.mjs';

const { agreementRequestHash } = await import('../src/index.mjs');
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
