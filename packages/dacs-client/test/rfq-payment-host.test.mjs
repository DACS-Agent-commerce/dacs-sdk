import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { saveClosedTalk, talkedOrders, usePriceTalks } from './helpers/talked-order.mjs';

// The source keeps price talks off. Only this file's copy in memory turns them on.
usePriceTalks();

// The shared fixture names a buyer address without a key. Here the buyer signs a real approval, so the address gets one.
const key = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.alloc(32, 9)]), format: 'der', type: 'pkcs8' });
const wallet = '0x' + createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
const fixed = "const wallet = '0x' + 'cd'.repeat(32);";
registerHooks({ load(url, context, next) {
  const loaded = next(url, context);
  if (!url.endsWith('/test/helpers/rfq-buyer.mjs')) return loaded;
  const source = Buffer.from(loaded.source).toString('utf8');
  assert.equal(source.split(fixed).length, 2);
  return { ...loaded, source: source.replace(fixed, `const wallet = '${wallet}';`) };
} });
const { contentHash } = await import('@kynesyslabs/dacs');
const { expected, payment, unused } = await import('./helpers/negotiation-payment.mjs');
const { buyer, digest, end, generatedAt, iso, snapshot } = await import('./helpers/rfq-buyer.mjs');
const { transaction, isUniqueViolation } = await import('./helpers/purchase-integrity-database.mjs');
const { createPaidOrderCheck } = await import('../src/dacs/open-paid-orders.mjs');
const { buyerCommandsOf, createProtocolPurchases, paymentPossibleUntil, rfqPaymentLaneOf } = await import('../src/dacs/protocol-purchases.mjs');
const { valuesDigest } = await import('../src/dacs/rfq-approval.mjs');
const { HANDED_TO_WALLET, NO_PAYMENT_REQUEST } = await import('../src/dacs/unpaid-closing.mjs');
const { createCoordinateStore } = await import('../src/dacs/wallet-transactions.mjs');
const { createPurchaseChallenges } = await import('../src/host/purchase-challenges.mjs');
const { openRfqPaymentHost, withPaymentApproval } = await import('../src/host/rfq-payment-host.mjs');
const { approvalBinding, createRfqPayment } = await import('../src/purchases.mjs');
const { openDurableWalletJournal } = await import('../src/wallet/durable-journal.mjs');
const { registerPaymentLane } = await import('../src/wallet/payment-proof-lane.mjs');
// Every order here is a talked one, with the kind, the party check and the host of the product.
const talk = await talkedOrders();

const limits = { feeCeilingOs: '1000000010', buyerMandateCapOs: '3400000000',
  receiptFeeCeilings: { payFeeCeilingOs: '1000000010', anchorFeeCeilingOs: '5000000000' } };
const amountOs = '2300000000', start = generatedAt + 2000, purpose = 'approve-purchase';
const refused = (result, code) => assert.deepEqual(result, { ok: false, code });
const checking = { ok: true, value: { stage: 'checking', txHash: null } };

async function world(t, format) {
  const f = await payment(t, false, { talk }), { store, row, p, before } = f, { id, accountId } = row;
  if (format) {
    for (const saved of [before, row]) {
      saved.terms.protocol.approvalFormat = format;
      saved.termsHash = contentHash(saved.terms);
    }
    snapshot(row).termsHash = before.termsHash;
  }
  snapshot(row).valuesDigest = valuesDigest(before, limits);
  p.valuesDigest = valuesDigest(row, limits);
  p.paymentRequest = NO_PAYMENT_REQUEST;
  store.replace(row);
  store.db.prepare("UPDATE operations SET status = 'awaiting_approval' WHERE id = ?").run(id);
  const adoption = store.events()[0];
  store.db.prepare('UPDATE operation_events SET data = ? WHERE operation_id = ? AND seq = ?')
    .run(JSON.stringify({ ...adoption.data, valuesDigest: p.valuesDigest }), id, adoption.seq);
  await saveClosedTalk(store.db, row, { buyer, at: generatedAt });
  const s = { time: start, fee: 1000000005n, nonce: 5, balance: 3300000005n, stopped: false, signed: [], proofStart: undefined, seller: null, sellerNow: null, rechecked: [], readBacks: [],
    spend: { dayRemainingOs: '3300000010', purchaseRemainingOs: '3300000010', remainingFeeOs: '1000000010' } };
  store.state.time = start;
  const now = () => s.time;
  const chain = { network: 'testnet', pinnedIdentity: expected.chainIdentity, getTransactionFees: () => s.fee,
    getAddressBalance: () => s.balance, getAddressNonce: () => s.nonce };
  let journal = openDurableWalletJournal({ path: store.file + '.wallet', mode: 'create' });
  t.after(() => journal.close());
  function open(w, change = {}) {
    const { db, ops } = w, { source, sellerSr2Commitment } = f, coordinates = createCoordinateStore({ db, now });
    source.journal = journal;
    registerPaymentLane(source, { journal, laneLock: unused });
    const protocol = createProtocolPurchases({ db, ops, store: { transaction, isUniqueViolation }, coordinates, buyerAccess: w.buyerAccess, chain, now, ...limits,
      admission: { binding: w.approval.read().binding }, stopped: () => s.stopped, fetchImpl: unused,
      dacsProtocol: { ...talk.host({ db, ops, journal, now }), nativeAgreementPayment: source, nativeSellerCommitment: sellerSr2Commitment, rfqPaymentScreen: 'screen' in change ? change.screen : () => true,
        ...(change.payer && { sellerTransport: w.sellerTransport }),
        walletAgreement: { sourceCapability: source, journal, rpcUrl: expected.endpoint, bridgeFor: unused } } });
    const ports = { kind: 'node', withJob: (_, run) => run(), spend: () => s.spend, lease: () => ({ signWithinMs: 45000 }),
      readRfqCommitment: () => ({ ok: true, value: { terms: p.agreement.terms, output: { agreementHash: row.terms.agreementHash }, commitment: p.commitment } }),
      sign(request) { s.signed.push(request); throw new Error('the key belongs to the next piece'); },
      confirm: unused, broadcast: unused, readPayment: () => ({ status: 'absent', used: false }), judge: () => 'not known', ...change.payer?.(buyerCommandsOf(protocol), () => ops.get(accountId, id)), ...change.ports };
    const host = openRfqPaymentHost({ lane: rfqPaymentLaneOf(protocol), ports, db, ops, coordinates, transaction, chain, purpose, now,
      challenges: createPurchaseChallenges({ db, store: { transaction, isUniqueViolation }, origin: 'https://portal.invalid', purpose, ttlMs: 300_000, now }),
      open: () => assert.equal(s.stopped, false), paidOrders: createPaidOrderCheck({ db, ops, chain }),
      assertNoUnresolved: ({ id: own }) => assert.deepEqual(coordinates.unresolvedForSender(wallet, own, ['payment_handoff']), []),
      assertBoundDomain: saved => assert.equal(chain.pinnedIdentity, saved.terms.domain.chainIdentity),
      proofStart: () => s.proofStart, assertReceipt: protocol.assertSellerReceiptReservation, approvalBinding, paymentPossibleUntil,
      recheckSeller: async saved => { s.rechecked.push(saved.status); return s.seller; }, sellerRefusal: () => s.sellerNow,
      recoverPayment: async saved => { s.readBacks.push(saved.status); }, ...change.host });
    const service = withPaymentApproval(host, createRfqPayment(host)), read = () => ops.get(accountId, id);
    async function approved(signer = key) {
      const offer = await service.offer(read());
      assert.equal(offer.ok, true, offer.code);
      const { challengeId, message, approvalHash } = offer.approval;
      return { purpose: 'pay', challengeId, signature: sign(null, Buffer.from(message), signer).toString('base64url'),
        signer: wallet, approvedAt: s.time, approvalHash };
    }
    return { db, ops, coordinates, read, approved, host, offer: () => service.offer(read()), pay: proof => service.pay(read(), proof), recover: () => service.recover(read()), guard: () => service.guard(read()),
      record: () => db.prepare('SELECT * FROM buyer_payments WHERE operation_id = ?').get(id),
      events: type => ops.history(id).filter(e => e.type === type) };
  }
  const restart = (change, holder) => {
    journal.close();
    journal = openDurableWalletJournal({ path: store.file + '.wallet', mode: 'open' });
    return open(reopen(holder), change);
  };
  // Another connection keeps the time of the first one.
  function reopen(holder) {
    const next = store.reopen(holder);
    next.state.time = s.time;
    return next;
  }
  // Another program over the same files, while the first one still runs. `holder` is its own connection to the node.
  const another = (change, holder) => open(reopen(holder), change);
  return { ...f, s, id, chain, open: change => open(store, change), openOver: open, restart, another };
}

function handed(w, f) {
  const coords = w.coordinates.get(f.id), record = w.record(), row = w.read(), saved = JSON.parse(record.payment);
  assert.equal(row.status, 'payment_handoff');
  assert.equal(row.state.protocol.paymentRequest, HANDED_TO_WALLET);
  assert.equal(saved.stage, 'handed');
  assert.equal(coords.amountOs, amountOs);
  assert.equal(coords.payload.content.amount, row.state.protocol.agreement.terms.price.amountOs);
  assert.deepEqual([coords.target, coords.from, coords.expectedNonce, coords.handoffs], [row.terms.seller.payee, wallet, 6, 1]);
  assert.equal(record.request_hash, coords.payloadHash);
  assert.deepEqual(w.events('payment_handoff').map(e => e.data.payloadHash), [record.request_hash]);
  assert.equal(w.events('approved').length, 1);
  assert.notEqual(saved.holdOs, '0');
  return { coords, record, row, saved };
}
function notHanded(w, f, status) {
  assert.equal(w.coordinates.get(f.id), null);
  assert.equal(w.record().request_hash, null);
  assert.deepEqual(w.events('payment_handoff'), []);
  assert.equal(w.read().status, status);
  assert.equal(w.read().state.protocol.paymentRequest, NO_PAYMENT_REQUEST);
}

test('One write saves the transfer record, the request hash and the handoff, and the guard takes the same request', async t => {
  const f = await world(t), w = f.open();
  const offer = await w.offer();
  assert.deepEqual([offer.value.amountOs, offer.value.feeOs, offer.value.totalOs, offer.value.nonce], [amountOs, '1000000005', '3300000005', 6]);
  assert.match(offer.approval.message, new RegExp(`payment-hash: ${contentHash(offer.value)}`));
  assert.match(offer.approval.message, /amount-os: 2300000000\n/);
  notHanded(w, f, 'awaiting_approval');
  assert.deepEqual(await w.pay(await w.approved()), checking);
  const { record, row, coords } = handed(w, f);
  assert.equal(row.state.protocol.nativePaymentRequestHash, record.request_hash);
  assert.deepEqual(w.events('protocol_native_wallet_guard_issued').map(e => e.data), [f.guard]);
  assert.equal(f.s.signed.length, 1);
  assert.deepEqual(f.s.signed[0], { operationId: f.id, requestHash: record.request_hash, payload: coords.payload, guard: f.guard });
});

test('A repeat of the offer or the approval after the handoff only reads back', async t => {
  const f = await world(t), w = f.open(), proof = await w.approved();
  assert.deepEqual(await w.pay(proof), checking);
  const { record, coords } = handed(w, f);
  for (const again of [() => w.pay(proof), () => w.offer(), () => w.recover(), () => w.pay(proof)]) assert.deepEqual(await again(), checking);
  assert.deepEqual(w.record(), record);
  assert.deepEqual(w.coordinates.get(f.id), coords);
  assert.equal(f.s.signed.length, 1);
  assert.equal(w.events('protocol_native_wallet_guard_issued').length, 1);
});

test('A restart finds either no part of the handoff or all of it', async t => {
  const f = await world(t), w = f.open(), proof = await w.approved();
  w.db.exec("CREATE TEMP TRIGGER halt BEFORE INSERT ON operation_events WHEN NEW.type = 'payment_handoff' BEGIN SELECT RAISE(ABORT, 'interrupted'); END");
  assert.deepEqual(await w.pay(proof), checking);
  notHanded(w, f, 'approved');
  assert.deepEqual(f.s.signed, []);
  const second = f.restart();
  notHanded(second, f, 'approved');
  second.db.exec("CREATE TEMP TRIGGER halt BEFORE INSERT ON operation_events WHEN NEW.type = 'protocol_native_wallet_guard_issued' BEGIN SELECT RAISE(ABORT, 'interrupted'); END");
  assert.deepEqual(await second.pay(proof), checking);
  const { record } = handed(second, f);
  assert.equal(second.read().state.protocol.nativePaymentLaneIssued, undefined);
  const third = f.restart();
  f.s.time = end + 1;
  for (const again of [() => third.recover(), () => third.pay(proof), () => third.offer()]) assert.deepEqual(await again(), checking);
  assert.deepEqual(third.record(), record);
  assert.equal(third.read().status, 'payment_handoff');
  assert.deepEqual(f.s.signed, []);
});

test('A changed fee ends the approval, and only a new approval of the new quote hands the payment out', async t => {
  const f = await world(t), w = f.open(), proof = await w.approved();
  w.db.exec("CREATE TEMP TRIGGER halt BEFORE INSERT ON operation_events WHEN NEW.type = 'payment_handoff' BEGIN SELECT RAISE(ABORT, 'interrupted'); END");
  assert.deepEqual(await w.pay(proof), checking);
  w.db.exec('DROP TRIGGER halt');
  f.s.fee = 1000000006n;
  f.s.balance++;
  refused(await w.pay(proof), 'changed');
  notHanded(w, f, 'awaiting_approval');
  refused(await w.pay(proof), 'denied');
  assert.deepEqual(await w.pay(await w.approved()), checking);
  assert.equal(handed(w, f).saved.quote.feeOs, '1000000006');
  assert.equal(f.s.signed.length, 1);
});

test('Funds, fee, caps, another payment and a missing proof start each refuse the offer', async t => {
  const f = await world(t), w = f.open(), good = { ...f.s };
  for (const [change, code] of [
    [{ balance: 3300000004n }, 'budget'], [{ fee: 1000000011n }, 'budget'], [{ fee: 999999999n }, 'payment'], [{ balance: 3300000005 }, 'payment'],
    [{ spend: { ...good.spend, dayRemainingOs: '3300000009' } }, 'budget'], [{ spend: { ...good.spend, remainingFeeOs: '1000000004' } }, 'budget'],
    [{ spend: undefined }, 'payment'], [{ proofStart: null }, 'busy'],
  ]) {
    Object.assign(f.s, change);
    refused(await w.offer(), code);
    Object.assign(f.s, good);
  }
  f.chain.pinnedIdentity = digest('elsewhere');
  refused(await w.offer(), 'payment');
  f.chain.pinnedIdentity = expected.chainIdentity;
  w.db.prepare('INSERT INTO wallet_nonce_consumptions VALUES (?, ?, ?, ?, ?, ?)').run(wallet, 'testnet', 6, digest('used'), f.id, iso(start));
  refused(await w.offer(), 'busy');
  notHanded(w, f, 'awaiting_approval');
});

test('A foreign, changed or stopped approval hands nothing out', async t => {
  const f = await world(t), w = f.open(), proof = await w.approved();
  const other = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.alloc(32, 8)]), format: 'der', type: 'pkcs8' });
  for (const change of [{ signature: Buffer.alloc(64, 1).toString('base64url') }, { challengeId: 'other' }, { approvalHash: digest('other') }]) {
    refused(await w.pay({ ...proof, ...change }), 'denied');
  }
  refused(await w.pay(await w.approved(other)), 'denied');
  refused(await w.pay(proof), 'denied');
  const last = await w.approved();
  f.s.stopped = true;
  refused(await w.pay(last), 'stopped');
  f.s.stopped = false;
  notHanded(w, f, 'awaiting_approval');
  assert.deepEqual(f.s.signed, []);
});

test('The seller checks run before the approval and at the handoff, and again in the write itself', async t => {
  const f = await world(t), w = f.open();
  f.s.seller = 'held';
  refused(await w.offer(), 'held');
  f.s.seller = null;
  const proof = await w.approved();
  f.s.sellerNow = { code: 'admission_ended' };
  refused(await w.pay(proof), 'store');
  notHanded(w, f, 'awaiting_approval');
  f.s.sellerNow = null;
  f.s.rechecked.length = 0;
  assert.deepEqual(await w.recover(), { ok: true, value: { stage: 'paused' } });
  assert.deepEqual([f.s.rechecked, f.s.readBacks], [[], []]);
  assert.deepEqual(await w.pay(proof), checking);
  assert.deepEqual(f.s.rechecked, ['awaiting_approval', 'approved']);
  handed(w, f);
  assert.deepEqual(await w.recover(), checking);
  assert.deepEqual(f.s.readBacks, ['payment_handoff']);
});

test('A missing port, an older screen, a fixed price and a lost record refuse', async t => {
  const f = await world(t);
  for (const name of ['recheckSeller', 'sellerRefusal']) refused(await f.open({ host: { [name]: undefined } }).offer(), 'runtime');
  for (const name of ['withJob', 'readRfqCommitment', 'spend', 'lease', 'sign', 'confirm', 'broadcast', 'readPayment'])
    refused(await f.open({ ports: { [name]: undefined } }).offer(), 'runtime');
  refused(await createRfqPayment(openRfqPaymentHost({})).offer(f.row), 'runtime');
  refused(await f.open({ screen: undefined }).offer(), 'runtime');
  // The question for the approval asks the seller's admission once more in its own write.
  f.s.sellerNow = { code: 'admission_ended' };
  refused(await f.open().offer(), 'store');
  f.s.sellerNow = null;
  const w = f.open(), saved = w.read(), range = structuredClone(saved);
  saved.state.protocol.listing.pricing = { kind: 'fixed', price: { amount: '2.3', currency: 'DEM' } };
  f.store.replace(saved);
  refused(await w.offer(), 'missing');
  f.store.replace(range);
  assert.deepEqual(await w.pay(await w.approved()), checking);
  w.db.prepare('DELETE FROM write_coordinates WHERE operation_id = ?').run(f.id);
  for (const again of [() => w.recover(), () => w.offer()]) refused(await again(), 'store');
  assert.equal(w.read().status, 'payment_handoff');
  assert.equal(f.s.signed.length, 1);
});

// From here on each program asks the real checkPayer before each step, and a wallet stand-in counts its signatures and sends.
// `program` names who signed. The page's wallet needs the one guard first; the Node wallet signs inside the payment step.
function payer(kind, program, wallets) {
  const signedBy = payload => { wallets.signed.push(program); return digest(payload); };
  const readSigned = bytes => {
    const { payload: { content }, txHash } = JSON.parse(bytes);
    return { chain: expected.chainIdentity, payer: content.from, payee: content.to, amountOs: content.amount, nonce: content.nonce, feeOs: '1000000005', txHash };
  };
  return { ports: kind === 'page' ? { kind, sign: undefined, confirm: undefined, broadcast: undefined } : {
    sign: ({ payload }) => { const txHash = signedBy(payload); return { bytes: JSON.stringify({ payload, txHash }), txHash }; },
    decodeSigned: readSigned, confirm: () => true, broadcast: () => { wallets.sent.push(program); },
  }, payer: (commands, read) => ({ handedOut: commands.handedOut, readRfqCommitment() {
    const row = read(), p = row.state.protocol;
    try { commands.checkPayer(row); } catch { return { ok: false, code: 'denied' }; }
    return { ok: true, value: { terms: p.agreement.terms, output: { agreementHash: row.terms.agreementHash }, commitment: p.commitment } };
  } }) };
}
// The window of the page: without the guard it signs nothing and sends nothing.
async function pageWallet(w, program, wallets) {
  const guard = await w.guard();
  if (!guard.ok) return guard.code;
  wallets.signed.push(program);
  wallets.sent.push(program);
  return 'paid';
}
const noHandoff = "CREATE TEMP TRIGGER halt BEFORE INSERT ON operation_events WHEN NEW.type = 'payment_handoff' BEGIN SELECT RAISE(ABORT, 'interrupted'); END";
async function readBackOnly(w, proof, program, wallets) {
  const before = structuredClone(wallets);
  for (const again of [() => w.pay(proof), () => w.offer(), () => w.recover()]) {
    const { ok, value } = await again();
    assert.deepEqual([ok, value.stage], [true, 'checking']);
  }
  assert.notEqual(await pageWallet(w, program, wallets), 'paid');
  assert.deepEqual(wallets, before);
}

test('Two programs on one store: one passes the payer check while nothing is paid, the other hands out, and only that one signs and sends', async t => {
  for (const [kind, holder] of [['page', 'first'], ['page', 'third'], ['node', 'first'], ['node', 'third']]) {
    const f = await world(t), wallets = { signed: [], sent: [] }, name = kind + ' ' + holder;
    const a = holder === 'first' ? f.open(payer(kind, 'A', wallets)) : f.another(payer(kind, 'A', wallets), holder);
    const b = f.another(payer(kind, 'B', wallets), 'second');
    // B passes the check while the order is unpaid.
    const proof = await b.approved();
    assert.equal(b.read().status, 'awaiting_approval', name);
    // Then A saves the handoff.
    const paid = await a.pay(await a.approved());
    assert.equal(paid.value?.stage, kind === 'page' ? 'handed' : 'checking', name);
    assert.equal(a.read().status, 'payment_handoff', name);
    // Then B goes on.
    await readBackOnly(b, proof, 'B', wallets);
    if (kind === 'page') assert.equal(await pageWallet(a, 'A', wallets), 'paid', name);
    assert.deepEqual(wallets, { signed: ['A'], sent: ['A'] }, name);
    assert.equal(a.events('payment_handoff').length, 1);
    assert.equal(a.events('protocol_native_wallet_guard_issued').length, 1);
  }
});

test('A program that starts again before the handoff pays once', async t => {
  for (const kind of ['page', 'node']) for (const status of ['awaiting_approval', 'approved']) {
    const f = await world(t), wallets = { signed: [], sent: [] }, name = kind + ' ' + status;
    const w = f.open(payer(kind, 'old', wallets));
    let proof = await w.approved();
    if (status === 'approved') {
      w.db.exec(noHandoff);
      assert.deepEqual(await w.pay(proof), checking, name);
    }
    notHanded(w, f, status);
    const next = f.restart(payer(kind, 'new', wallets), 'second');
    if (status === 'awaiting_approval') proof = await next.approved();
    const paid = await next.pay(proof);
    assert.equal(paid.value?.stage, kind === 'page' ? 'handed' : 'checking', name);
    // Still the same program, after its handoff and before the guard was given out.
    assert.equal(next.read().status, 'payment_handoff', name);
    if (kind === 'page') {
      assert.deepEqual(wallets, { signed: [], sent: [] }, name);
      assert.equal(await pageWallet(next, 'new', wallets), 'paid', name);
    }
    assert.deepEqual(wallets, { signed: ['new'], sent: ['new'] }, name);
    await readBackOnly(next, proof, 'new', wallets);
  }
});

test('A program that starts again after the saved handoff only reads back', async t => {
  for (const kind of ['page', 'node']) {
    const f = await world(t), wallets = { signed: [], sent: [] }, w = f.another(payer(kind, 'old', wallets), 'second'), proof = await w.approved();
    if (kind === 'node') w.db.exec("CREATE TEMP TRIGGER halt BEFORE INSERT ON operation_events WHEN NEW.type = 'protocol_native_wallet_guard_issued' BEGIN SELECT RAISE(ABORT, 'interrupted'); END");
    assert.equal((await w.pay(proof)).ok, true, kind);
    assert.ok(Number.isSafeInteger(JSON.parse(w.record().payment).handedOffAt), kind);
    await readBackOnly(f.restart(payer(kind, 'new', wallets), 'third'), proof, 'new', wallets);
    assert.deepEqual(wallets, { signed: [], sent: [] }, kind);
  }
});

test('Another program does not pay when more than its connection differs, the time is over or the approval was withdrawn', async t => {
  const changes = {
    'another node': (f, next) => { next.approval.read().binding.local.endpoint = 'https://other.example.invalid/'; },
    'another journal': f => { snapshot(f.row).recoveryDigest = digest('another journal'); f.store.replace(f.row); },
    'another approved value': f => { snapshot(f.row).valuesDigest = digest('another value'); f.store.replace(f.row); },
    'the end of the time': f => { f.s.time = end; },
    'a withdrawn approval': (f, next) => { next.state.answer = { withdrawn: true }; },
  };
  for (const [name, change] of Object.entries({ nothing: () => {}, ...changes })) {
    const f = await world(t), wallets = { signed: [], sent: [] }, next = f.store.reopen('second');
    change(f, next);
    const w = f.openOver(next, payer('node', 'new', wallets)), offer = await w.offer();
    assert.equal(offer.ok, name === 'nothing', name);
    if (offer.ok) continue;
    assert.equal(w.coordinates.get(f.id), null, name);
    assert.deepEqual(wallets, { signed: [], sent: [] }, name);
  }
});

test('A separate start is never paid by another program', async t => {
  for (const format of [undefined, 'separate-start/v1']) {
    const f = await world(t, format), wallets = { signed: [], sent: [] };
    assert.equal((await f.open(payer('node', 'own', wallets)).offer()).ok, true, 'the program that agreed');
    const other = await f.another(payer('node', 'other', wallets), 'second').offer();
    assert.deepEqual([other.ok, other.code], format ? [false, 'denied'] : [true, undefined]);
  }
});
