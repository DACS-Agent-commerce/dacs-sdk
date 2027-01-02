// The buyer's own Stop, saved after both signatures and before any payment was handed out. It means no payment question and no
// payment, whether the buyer's talk asked a person ('ask') or answered by its saved rules ('rules'). The purchase service, the
// payment host, the wallet journal and the saved talk are the product's. No seller program and no network is used.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { halt, purpose, sent, wallet, world } from './helpers/rfq-payment-world.mjs';

const { baseUnits, canonicalize, contentHash } = await import('@kynesyslabs/dacs/canonical');
const { createDurableRfqLifecycleClient } = await import('@kynesyslabs/dacs/negotiate');
const { jobId: talkJob, purchaseWorld } = await import('./helpers/buyer-talk-purchase-world.mjs');
const { checkpoint } = await import('./helpers/payment-proof-world.mjs');
const { isUniqueViolation, transaction } = await import('./helpers/purchase-integrity-database.mjs');
const { createProtocolPurchases, buyerTalkOf, unpaidProofOf } = await import('../src/dacs/protocol-purchases.mjs?talk');
const { createPurchaseService } = await import('../src/purchases.mjs?talk');
const { createBuyerJournal } = await import('../src/dacs/negotiation-store.mjs');
const { createCoordinateStore } = await import('../src/dacs/wallet-transactions.mjs');
const { createPurchaseChallenges } = await import('../src/host/purchase-challenges.mjs');
const { buyerAdmission } = await import('../src/public-admission.mjs');
const { createDevnetNativeCommitmentCapability } = await import('../src/devnet-demo/commitment-consumer.mjs');
const sellerCommitment = createDevnetNativeCommitmentCapability({ authority: 'TEST-RUN-payment-record' });

const MODES = ['ask', 'rules'];
// Every case here also ends the order (cancelStopped in rfq-adoption.mjs). A Stop against the hand-over itself is tested in
// rfq-stop-handover.test.mjs.
const limits = { feeCeilingOs: '2000000010', buyerMandateCapOs: '4400000000',
  receiptFeeCeilings: { payFeeCeilingOs: '2000000010', anchorFeeCeilingOs: '5000000000' } };
// The real store reads a talk only in its canonical form.
function change(db, edit) {
  const talk = JSON.parse(db.prepare('SELECT talk FROM buyer_talks').get().talk);
  edit(talk);
  db.prepare('UPDATE buyer_talks SET talk = ?').run(canonicalize({ ...talk, revision: talk.revision + 1 }));
}
const saveStop = db => change(db, talk => Object.assign(talk, { buyerStopped: true, paused: true }));
const setMode = (db, mode) => change(db, talk => { talk.limits.answerMode = mode; });
const questions = db => db.prepare('SELECT id FROM challenges').all().map(row => row.id);
// A Stop is saved by this program's own step, or it is already saved when the next step reads the talk.
const STOPS = { 'the stop step': w => w.step('stop'), 'a saved Stop': w => saveStop(w.db) };
const yes = { purpose: 'pay', challengeId: 'chl_none', signature: 'AA', signer: wallet, approvedAt: 1, approvalHash: '0'.repeat(64) };

// Every later call, also after a restart, asks nothing, signs nothing and sends nothing. The order ends once.
async function staysUnpaid({ open, asked, proof = yes, counts }, w) {
  for (let round = 0; round < 2; round++) {
    const answers = [];
    for (const action of ['run', 'offer', 'pay', 'run', 'stop', 'offer', 'pay', 'recover']) {
      const answer = await w.step(action, action === 'pay' ? proof : undefined);
      answers.push(action + ' ' + answer.code);
      assert.equal(answer.ok, false, answers.join(', '));
      assert.equal(answer.approval, undefined);
    }
    assert.equal(w.read().status, 'cancelled', answers.join(', '));
    assert.equal(w.events('cancelled').length, 1, 'the order ends and its amount is free once');
    assert.deepEqual(questions(w.db).filter(id => !asked.includes(id)), [], 'no further question');
    assert.deepEqual(counts(), [0, 0, 0]);
    const payment = w.payment();
    assert.ok(payment === null || (payment.stage === 'late' && payment.holdOs === '0'), 'no amount is held');
    w = await open(w);
  }
}

// After adoption the order waits for its payment. These cases use the real keystore wallet and its counted signatures.
async function adopted(t, mode) {
  const f = await world(t);
  const dress = w => Object.assign(w, { payment: () => w.record() ? w.saved() : null });
  const w = dress(await f.open());
  setMode(w.db, mode);
  return { f, w, open: async old => dress(await old.restart()), counts: () => sent(f) };
}

for (const mode of MODES) for (const [name, stop] of Object.entries(STOPS)) {
  test(`(b) ${mode}: ${name} after the adoption and before the question asks and pays nothing`, async t => {
    const s = await adopted(t, mode), { f, w } = s;
    assert.equal(w.read().status, 'awaiting_approval');
    assert.ok(w.read().terms.price);
    await stop(w);
    await staysUnpaid({ ...s, asked: [] }, w);
    assert.deepEqual(f.s.asked, []);
  });

  test(`(c) ${mode}: ${name} beside an open question ends the order`, async t => {
    const s = await adopted(t, mode), { f, w } = s, proof = await w.approved(), asked = questions(w.db);
    assert.equal(asked.length, 1);
    assert.deepEqual([w.payment().stage, w.payment().holdOs], ['offered', '4300000010']);
    await stop(w);
    await staysUnpaid({ ...s, asked, proof }, w);
    assert.deepEqual(f.s.asked, []);
  });

  test(`(c) ${mode}: ${name} after a saved approval, with nothing handed out, ends the order`, async t => {
    const s = await adopted(t, mode), { w } = s, proof = await w.approved(), asked = questions(w.db);
    halt(w, 'handed');
    await w.step('pay', proof);
    w.db.exec('DROP TRIGGER halt');
    assert.deepEqual([w.read().status, w.payment().stage, w.coords()], ['approved', 'approved', null]);
    await stop(w);
    await staysUnpaid({ ...s, asked, proof }, w);
  });
}

// Before adoption: a price that both signed, in the real talk store, beside its real unpriced order.
async function signed(t, mode) {
  const f = await world(t), { source, composed, nodeWallet } = await f.open();
  // The talk helpers sign with inert bytes. Everything around those signatures is checked.
  const verify = t.mock.method(crypto, 'verify', () => true);
  syncBuiltinESMExports();
  t.after(() => { verify.mock.restore(); syncBuiltinESMExports(); });
  const services = [], effects = [];
  const unexpected = name => async () => { effects.push(name); throw new Error('unexpected ' + name); };
  let p = await purchaseWorld(t);
  setMode(p.db, mode);
  p.live.limits.answerMode = mode;
  p.cut = 'no save is cut';
  // The link and the order's end are also checked against the process clock. It gets the fixed time of the talk helpers.
  t.mock.method(Date, 'now', () => p.time);
  // The helper's order names no buyer profile. A talked order is two-sided and is paid by the wallet's own transfer.
  const { terms } = p.read();
  Object.assign(terms.protocol, { partyCheck: 'two-sided', substrate: 'source-pinned-native-rfq' });
  p.db.prepare('UPDATE operations SET terms = ?, terms_hash = ?').run(JSON.stringify(terms), contentHash(terms));
  t.after(async () => { for (const service of services) await service.closeTalks(); });
  function serve() {
    const { db, ops, host, id } = p, { accountId, buyer } = host, now = () => p.time, stores = { transaction, isUniqueViolation };
    const own = '0x' + buyer.split(':').at(-1), coordinates = createCoordinateStore({ db, now });
    const talkHost = { ...host, createDurableRfqLifecycleClient, openRelay: unexpected('relay'), verifyPrimary: unexpected('primary'),
      mayBuyerSign: unexpected('signature'), verifyEntry: unexpected('entry'),
      journal: createBuyerJournal({ accountId, ...host.store, withJobLock: host.withJobLock, withCapacityLock: run => run(), wallMs: now, monotonicMs: () => 0 }),
      payment: { withJob: (_, run) => run(), spend: () => ({ dayRemainingOs: '4300000010', purchaseRemainingOs: '4300000010', remainingFeeOs: '2000000010' }),
        readRfqCommitment: unexpected('commitment'), wallet: nodeWallet } };
    const protocol = createProtocolPurchases({ db, ops, store: stores, coordinates, now, buyerAccess: { assertWallet() {} }, ...limits,
      dacsProtocol: { nativeAgreementPayment: source, nativeSellerCommitment: sellerCommitment, rfqPaymentScreen: () => true, buyerTalk: talkHost,
        twoSidedVet: { usePaymentClock() {}, vetStep: unexpected('vet'), refreshCredentials: async () => true, step: async (_, save) => save() },
        walletAgreement: { sourceCapability: source, journal: composed.journal, rpcUrl: source.pins.endpoint, bridgeFor: unexpected('wallet') } } });
    const service = createPurchaseService({ db, ops, store: stores, coordinates, protocol, now, chain: {}, config: { demAmountEncoding: 'os-string' },
      purchaseChecks: { admission: () => ({ status: 'ok' }), requiredCredentials: () => 'current', walletFactsSync: () => ({ signed: 'none', claim: 'none' }),
        closeUnpaid: unexpected('close'), closingText: () => '', provePayment: unexpected('payment read'),
        provenUnpaid: unpaidProofOf(protocol), proofStart: () => checkpoint(0), finalResultFrom: 1_000_000 },
      paymentInclusionMarginMs: 1000, purposes: { APPROVE_PURCHASE: purpose }, accounts: { listWallets: () => [{ address: own }] },
      verifier: { verify: unexpected('listing') }, challenges: createPurchaseChallenges({ db, store: stores, origin: 'https://portal.invalid', purpose, ttlMs: 300_000, now }) },
    () => false, false, buyerAdmission(buyerTalkOf(protocol)));
    services.push(service);
    const record = db.prepare('SELECT payment FROM buyer_payments WHERE operation_id = ?');
    return { db, talk: p.talk, read: p.read, events: type => ops.history(id).filter(event => event.type === type),
      payment: () => { const row = record.get(id); return row ? JSON.parse(row.payment) : null; },
      step: (action, proof) => service.talkStep({ operationId: id, token: ops.handoffTokenFor(id), jobId: talkJob, action, proof }) };
  }
  const first = serve();
  assert.equal(first.read().status, 'agreement_pending');
  assert.ok(Number.isSafeInteger(first.talk().closedAt));
  return { w: first, effects, counts: () => sent(f), commands: () => p.sent,
    async open() { p = await p.restart(); return serve(); } };
}

for (const mode of MODES) for (const [name, stop] of Object.entries(STOPS)) {
  test(`(a) ${mode}: ${name} after both signatures and before the adoption buys nothing`, async t => {
    const s = await signed(t, mode), { w } = s;
    assert.equal(w.talk().limits.answerMode, mode);
    await stop(w);
    await staysUnpaid({ ...s, asked: [] }, w);
    assert.equal(w.talk().purchase, undefined, 'the signed price is never adopted');
    assert.equal(w.read().terms.price, undefined);
    assert.deepEqual([s.effects, s.commands()], [[], []], 'nothing is signed, opened or asked of the seller');
  });

  test(`(b) ${mode}: ${name} after the adoption and before the seller's commitment buys nothing`, async t => {
    const s = await signed(t, mode), { w } = s, { terms } = w.read(), { agreementHash, draft: { terms: { price } } } = w.talk().plan;
    change(w.db, talk => { talk.purchase = { operationId: w.read().id, jobId: talkJob, agreementHash }; });
    Object.assign(terms, { agreementHash, price: { ...price, amountOs: baseUnits(price.amount, 9) } });
    w.db.prepare('UPDATE operations SET terms = ?, terms_hash = ?').run(JSON.stringify(terms), contentHash(terms));
    await stop(w);
    await staysUnpaid({ ...s, asked: [] }, w);
    assert.deepEqual([s.effects, s.commands()], [[], []], 'nothing is signed, opened or asked of the seller');
  });
}
