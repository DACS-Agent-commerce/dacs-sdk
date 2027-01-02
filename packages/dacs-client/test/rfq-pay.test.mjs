import test from 'node:test';
import assert from 'node:assert/strict';
import { contentHash } from '@kynesyslabs/dacs';
import { classifyPurchase } from '@kynesyslabs/dacs/wire';
import { agreementChallengeScope } from '../src/dacs/agreement-context-consumer.mjs';
import { approvalDigest, valuesDigest } from '../src/dacs/rfq-approval.mjs';
import { negotiatedPayments } from '../src/dacs/rfq-pay.mjs';
import { NATIVE_AGREEMENT_PAYMENT } from '../src/dacs/native-agreement-payment-consumer.mjs';
import { OFFLINE_AGREEMENT_MODE, paymentPossibleUntil } from '../src/dacs/protocol-purchases.mjs';
import { SELLER_SR2_PUBLIC_PROJECTION } from '../src/dacs/seller-sr2-agreement-consumer.mjs';
import { NO_PAYMENT_REQUEST } from '../src/dacs/unpaid-closing.mjs';
import { buyerAdmission } from '../src/public-admission.mjs';
import { createCoordinateStore } from '../src/dacs/wallet-transactions.mjs';
import { createPurchaseService, createRfqPayment, PURCHASE_APPROVAL_TTL_MS } from '../src/purchases.mjs';
import { createSqlitePurchaseStore } from '../src/seams/purchase-store-not-wired.mjs';
import { PUBLIC_PROFILE, FIXTURE_PROFILE } from '../../dacs-seller/test/helpers/wire-authority-fixture.mjs';
import { openDatabase } from './helpers/purchase-integrity-database.mjs';
import { createOperationStore } from './helpers/purchase-integrity-operations.mjs';

const start = 1_900_000_000_000, end = start + 7_200_000, cutoff = end - 420_000;
const jobId = '01M5YKPJG0248H248H248H248H', chain = 'fixture';
const wallet = '0x' + 'cd'.repeat(32), payee = '0x' + 'ab'.repeat(32);
const seller ='did:demos:agent:' + payee.slice(2);
const iso = time => new Date(time).toISOString();
const rail = { railId: 'demos-native:DEM', railVersion: 1 };
const amountOs = '2300000000', txHash = contentHash({ transfer: 'pay' });
const termsPrice = amount => ({ amount, currency: 'DEM' });
const listing = {
  dacsVersion: '1', listingId: 'report', listingVersion: 1,
  seller: { displayName: 'Report', publicEndpoint: 'https://seller.example.test',
    identity: { bundleVersion: '1', presentedBy: seller, presentedAt: start, claims: [{ ref: seller }],
      presentation: { kind: 'per-claim', signatures: [{ ref: seller, signature: 'proof' }] } } },
  offering: { title: 'Report', description: 'Report', category: 'data.test', tags: ['report'],
    deliverable: { kind: 'storage-program', accessModel: 'public', expectedSizeBytes: 1024 } },
  buyerRequirement: { requirementVersion: '1', required: [] },
  pipeline: [{ kind: 'negotiate-rfq', parameters: { maxTurns: 4, timeoutSec: 300, rfqInitiator: 'buyer' } },
    { kind: 'commit-payee-bound-agreement' }, { kind: 'pay-dem', parameters: { rail: rail.railId } }, { kind: 'deliver-storage-program' }],
  pricing: { kind: 'negotiable', bandCenter: termsPrice('2.5'), minPct: 20, maxPct: 10 },
  acceptedRails: [rail], terms: { deadlineSecAfterCommit: 21600 }, validity: { notBefore: start - 1 },
  signature: { algorithm: 'ed25519', signer: seller, value: Buffer.alloc(64, 7).toString('base64url') },
};
const pin = { listingId: 'report', version: 1, contentHash: contentHash(listing) };

// Rows present when the service starts must bind the job and network to a kept wire profile.
const wireProfile = PUBLIC_PROFILE.revision === 'TP-1' ? PUBLIC_PROFILE : FIXTURE_PROFILE;
function adopted(feeLimits, reserve, profile, payer = wallet, joined = false) {
  const wallet = payer, buyer = 'did:demos:agent:' + wallet.slice(2);
  const accountId = 'local', id = 'purchase', generatedAt = start + 60_000;
  const original = { buyer: { accountId, wallet }, seller: { claim: seller, payee }, preparedAt: iso(start), approvalExpiresAt: iso(end),
    network: 'testnet', rail: rail.railId, domain: { network: 'testnet', rail: rail.railId, chainIdentity: profile?.chainIdentity ?? chain },
    listing: pin, protocol: { jobId, ...(joined && { partyCheck: 'two-sided', substrate: 'source-pinned-native-rfq' }), ...(profile && { wireProfile: profile }) } };
  const challengeScope = agreementChallengeScope({ operation: { terms: original }, buyer, listing });
  const contextScopeHash = approvalDigest(challengeScope);
  const scope = { jobId, buyer, seller, listingPin: pin, contextScopeHash, agreementHash: null, expiresAt: end };
  const sessionDelegation = { payload: { expiresAt: end }, signature: 'delegate' };
  const termsHash = contentHash(original);
  const approvalSnapshot = { purchaseId: id, buyer, termsHash, signedRev: approvalDigest(sessionDelegation),
    valuesDigest: valuesDigest({ terms: original, termsHash }, feeLimits), approved: null,
    originalDeadline: end, currentDeadline: end, expiresAt: end };
  const turns = { firstOffer: '2.1', counter: '2.3', accepted: '2.3', topPrice: '2.4' };
  const price = { ...termsPrice(turns.accepted), amountOs }, deadline = generatedAt + 21600 * 1000;
  const agreed = { jobId, listing: pin, buyer, seller, payee, paymentPhaseIndex: 2, rail: rail.railId, price, deadline };
  const agreementHash = contentHash({ terms: agreed, turns, generatedAt });
  const terms = { ...original, agreementHash, price, deadline };
  const row = { id, accountId, kind: 'purchase', status: 'awaiting_approval', terms, termsHash: contentHash(terms), expiresAt: iso(end) };
  const record = { jobId, agreementHash, signature: { signer: seller, value: 'committed' } };
  const anchorReceipt = { state: 'finalized', observationDisposition: 'established', block: 1 }, committedAt = generatedAt + 1000;
  const commitment = { contentHash: contentHash(record), signer: seller, committedAt, chain: original.domain.chainIdentity, anchorReceipt };
  row.state = { protocol: { listing, challengeScope, contextScopeHash, sessionBegin: { scope, challengeScope, approvalSnapshot },
    sessionDelegation, sessionCommandCapability: { expiresAt: end, generation: 1 }, agreementBinding: { agreementHash, generation: 1 },
    agreement: { hash: agreementHash, terms: agreed }, valuesDigest: valuesDigest(row, feeLimits),
    stage: 'seller-committed', sellerReceipt: { agreementHash, reservedMaximumOs: reserve }, commitment, paymentRequest: NO_PAYMENT_REQUEST } };
  return { row, value: { terms: agreed, output: { agreementHash, turnCount: 2 }, commitment: { record, committedAt, anchorReceipt } } };
}

function fixture({ reserve = '2300000007', mandate = '2300000011', perWrite = '9', kind = 'node', profile, payer = wallet, joined = false } = {}) {
  const feeLimits = { feeCeilingOs: perWrite, receiptFeeCeilings: { payFeeCeilingOs: '9', anchorFeeCeilingOs: '100' }, buyerMandateCapOs: mandate };
  const { row, value } = adopted(feeLimits, reserve, profile, payer, joined);
  const counts = { signatures: 0, confirmations: 0, broadcasts: 0, claims: 0, deliveries: 0 };
  const f = { time: start + 120_000, counts, value: structuredClone(value), log: [], charges: [], released: 0,
    facts: { chain: row.terms.domain.chainIdentity, journalClear: true, nonceFence: 5, usedThrough: 4, feeOs: '7', gasOs: '2', remainingFeeOs: '9',
      balanceOs: '2300000007', dayRemainingOs: '2300000009', purchaseRemainingOs: '2300000009' },
    db: { revision: 1, row: structuredClone(row), payment: { stage: 'open', updatedAt: start, holdOs: '2400000009' } },
    evidence: { status: 'absent', used: false }, reads: [], signWithinMs: 45_000 };
  let tail = Promise.resolve(), accountLocked = false, jobLocked = false;
  const host = {
    feeLimits, kind, now: () => f.time, running: () => !f.stop,
    withPayer(address, run) {
      assert.equal(address, payer);
      const next = tail.then(async () => {
        accountLocked = true;
        try { return await run(); } finally { accountLocked = false; }
      });
      tail = next.catch(() => {});
      return next;
    },
    async withJob(id, run) {
      assert.ok(accountLocked && !jobLocked && id === jobId);
      jobLocked = true;
      try { return await run(); } finally { jobLocked = false; }
    },
    read() {
      assert.ok(accountLocked && jobLocked);
      return structuredClone(f.db);
    },
    compareAndSwap(before, updated, payment) {
      assert.ok(accountLocked && jobLocked);
      assert.deepEqual(before, f.db);
      const { stage } = payment;
      if (f.fault === stage + ':before') throw new Error('interrupted');
      if (stage === 'approved') f.used = payment.approval.challengeId;
      if (stage === 'settled') f.charges.push(payment.chargeOs);
      if (payment.holdOs === '0') f.released++;
      f.db = structuredClone({ revision: before.revision + 1, row: updated, payment });
      f.log.push(stage);
      f.after?.(stage);
      if (f.fault === stage + ':after') throw new Error('interrupted');
      return f.fault === stage + ':uncertain' ? undefined : true;
    },
    readRfqCommitment(id, agreementHash, purpose) {
      assert.equal(arguments.length, 3);
      assert.ok(jobLocked && id === jobId && agreementHash === row.terms.agreementHash && purpose === 'pay');
      f.log.push('deal');
      return { ok: true, value: structuredClone(f.value) };
    },
    verifyReceipt: saved => saved.state.protocol.sellerReceipt.reservedMaximumOs === reserve,
    checkGuard(guard, saved) {
      const { contentHash: commitmentHash, signer, committedAt } = saved.state.protocol.commitment;
      assert.deepEqual(guard, { agreementHash: row.terms.agreementHash, commitmentHash, signer, committedAt });
      return true;
    },
    paymentFeeCeilingOs() { f.log.push('ceiling'); return '9'; },
    funds() { f.log.push('funds'); return f.facts; },
    verifyApproval(proof, quote, saved) {
      return (saved ? f.used === proof.challengeId : !f.used) && proof.signature === approvalDigest({ quote, challengeId: proof.challengeId });
    },
    encode: JSON.stringify, decode: JSON.parse,
    lease: () => ({ signWithinMs: f.signWithinMs }),
    signOnly(unsigned) {
      counts.signatures++;
      assert.equal(f.db.payment.stage, 'handed');
      return { bytes: JSON.stringify({ ...JSON.parse(unsigned), txHash }), txHash };
    },
    confirm() {
      counts.confirmations++;
      assert.equal(f.db.payment.stage, 'issued');
      return true;
    },
    broadcast(bytes) {
      counts.broadcasts++;
      assert.equal(f.db.payment.stage, 'issued');
      assert.equal(f.db.payment.signed.bytes, bytes);
      assert.ok(jobLocked);
      if (f.lost) throw new Error('reply');
    },
    readPayment(saved, transfer, hash) {
      f.reads.push({ payer: transfer.payer, nonce: transfer.nonce, hash });
      return f.evidence;
    },
  };
  const service = () => negotiatedPayments(host, paymentPossibleUntil, PURCHASE_APPROVAL_TTL_MS);
  return Object.assign(f, { host, offer: () => service().offer(row), pay: proof => service().pay(row, proof),
    recover: () => service().recover(row), proof: async (challengeId = 'click') => {
      const answer = await f.offer();
      assert.equal(answer.ok, true, answer.code);
      const quote = answer.value;
      return { purpose: 'pay', challengeId, signer: payer, approvedAt: f.time, approvalHash: contentHash(quote),
        signature: approvalDigest({ quote, challengeId }) };
    } });
}

const refused = (result, code) => assert.deepEqual(result, { ok: false, code });
const effects = (f, signatures = 0, confirmations = 0, broadcasts = 0) =>
  assert.deepEqual(f.counts, { signatures, confirmations, broadcasts, claims: 0, deliveries: 0 });
const held = f => {
  assert.equal(f.released, 0);
  assert.equal(f.db.payment.holdOs, '2300000009');
  assert.deepEqual(f.charges, []);
};

test('Consent shows the exact negotiated payment and checks the four commitment fields before Pay', async () => {
  const selected = classifyPurchase({ disposition: 'verified', listing, pin });
  assert.deepEqual(selected.range, { lower: '2', upper: '2.8' });
  const f = fixture();
  const { value: quote } = await f.offer();
  assert.deepEqual(f.log, ['deal', 'ceiling', 'funds', 'offered']);
  assert.deepEqual([quote.chain, quote.payer, quote.payee, quote.amountOs, quote.feeOs, quote.totalOs, quote.feeAllowanceOs],
    [chain, wallet, payee, amountOs, '7', '2300000007', '7']);
  held(f);
  effects(f);
  const unavailable = fixture();
  delete unavailable.host.signOnly;
  refused(await unavailable.offer(), 'runtime');
  const old = fixture();
  old.host.checkGuard = () => false;
  refused(await old.offer(), 'runtime');
  effects(old);
});

test('Consent counts the payment reserve at both limits with gas included once', async () => {
  for (const [reserve, code] of [['2300000006', 'budget'], ['2300000007'], ['2300000009'], ['2300000010', 'budget']]) {
    const f = fixture({ reserve });
    const answer = await f.offer();
    if (code) refused(answer, code);
    else assert.equal(answer.value.holdOs, '2300000009');
    effects(f);
  }
  for (const hook of ['funds', 'paymentFeeCeilingOs']) {
    const f = fixture();
    f.host[hook] = async () => { throw new Error('unavailable'); };
    refused(await f.offer(), 'payment');
    effects(f);
  }
  const tight = fixture({ mandate: '2300000007', perWrite: '7' });
  assert.equal((await tight.offer()).value.feeAllowanceOs, '5');
  for (const options of [{ mandate: '2300000006' }, { perWrite: '6' }]) {
    const f = fixture(options);
    refused(await f.offer(), 'budget');
    effects(f);
  }
  for (const [field, value, code] of [
    ['remainingFeeOs', '6', 'budget'], ['balanceOs', '2300000006', 'budget'], ['dayRemainingOs', '2300000008', 'budget'],
    ['purchaseRemainingOs', '2300000008', 'budget'], ['journalClear', false, 'busy'], ['nonceFence', null, 'payment'],
    ['nonceFence', Number.MAX_SAFE_INTEGER, 'payment'], ['usedThrough', 6, 'payment'], ['balanceOs', undefined, 'payment'],
    ['gasOs', '8', 'payment'], ['feeOs', null, 'payment'], ['balanceOs', '1'.repeat(79), 'payment'],
    ['feeOs', '07', 'payment'], ['feeOs', 7, 'payment'], ['chain', 'other', 'changed'],
  ]) {
    const f = fixture();
    f.facts[field] = value;
    refused(await f.offer(), code);
    assert.equal(f.db.payment.holdOs, '2400000009');
    effects(f);
  }
});

test('Consent requires a separate current human Pay challenge for these terms and fee', async () => {
  for (const change of [{ purpose: 'accept' }, { purpose: 'complete' }, { purpose: 'renew' }, { signer: payee },
    { signature: 'other' }, { approvalHash: contentHash({ feeOs: '8' }) }, { challengeId: 'other' }, { extra: true }]) {
    const f = fixture();
    refused(await f.pay({ ...await f.proof(), ...change }), 'denied');
    effects(f);
    held(f);
  }
  const f = fixture();
  refused(await f.pay(), 'denied');
  const proof = await f.proof();
  refused(await f.pay(), 'denied');
  f.used = proof.challengeId;
  refused(await f.pay(proof), 'denied');
  f.used = null;
  f.time += PURCHASE_APPROVAL_TTL_MS;
  refused(await f.pay(proof), 'expired');
  assert.equal((await f.recover()).value.stage, 'paused');
  effects(f);
});

test('Consent binds the adopted projection, private result and finalized commitment', async () => {
  for (const change of [f => { f.value.terms.payee = wallet; }, f => { f.value.terms.price.amountOs = '2500000000'; },
    f => { f.value.terms.deadline++; }, f => { f.value.terms.listing.version++; }, f => { f.value.output.agreementHash = 'other'; },
    f => { f.db.row.state.protocol.valuesDigest = 'other'; }, f => { f.db.row.state.protocol.anchorWrite = {}; },
    f => { f.db.row.state.protocol.listing.pricing.kind = 'fixed'; }]) {
    const f = fixture();
    change(f);
    refused(await f.offer(), 'changed');
    effects(f);
  }
  for (const change of [f => { f.value.commitment.committedAt++; }, f => { f.value.commitment.anchorReceipt.block++; },
    f => { f.value.commitment.anchorReceipt = null; }, f => { f.value.commitment.anchorReceipt.state = 'included'; },
    f => { f.value.commitment.anchorReceipt.observationDisposition = 'indeterminate'; },
    f => { f.value.commitment.record.jobId = 'other'; }, f => { f.value.commitment.record.agreementHash = 'other'; },
    f => { f.host.verifyReceipt = () => false; }]) {
    const f = fixture();
    const proof = await f.proof();
    change(f);
    refused(await f.pay(proof), 'commitment');
    assert.equal(f.db.payment.stage, 'open');
    effects(f);
  }
});

test('Consent checks nonce, fee, funds, transfer and Stop at the signing and issue boundaries', async () => {
  for (const stage of ['approved', 'handed', 'signed', 'issued']) {
    for (const change of [f => { f.facts.nonceFence++; }, f => { f.facts.feeOs = '6'; }, f => { f.facts.balanceOs = '1'; },
      f => { f.facts.dayRemainingOs = '1'; }, f => { f.stop = true; }, f => { f.facts.chain = 'other'; },
      f => { f.host.decode = () => ({}); }, f => { f.host.verifyApproval = () => false; },
      f => { f.value.commitment.committedAt++; }]) {
      const f = fixture();
      f.after = point => { if (point === stage) change(f); };
      const answer = await f.pay(await f.proof());
      if (stage === 'approved') assert.equal(answer.ok, false);
      else assert.equal(answer.value?.stage, 'checking');
      effects(f, ['signed', 'issued'].includes(stage) ? 1 : 0, 0);
      held(f);
    }
  }
  for (const field of ['nonceFence', 'feeOs']) {
    const f = fixture();
    const proof = await f.proof(), original = f.facts[field];
    f.facts[field] = field === 'nonceFence' ? 6 : '6';
    refused(await f.pay(proof), 'changed');
    f.facts[field] = original;
    refused(await f.pay(proof), 'denied');
    effects(f);
    held(f);
  }
  const f = fixture();
  f.host.signOnly = () => {
    f.counts.signatures++;
    return { bytes: JSON.stringify({ ...f.db.payment.target, amountOs: '2300000001', txHash }), txHash };
  };
  await f.pay(await f.proof());
  effects(f, 1);
  held(f);
});

test('Consent ends unpaid after the cutoff through approval and permits handoff until thirty seconds before it', async () => {
  for (const delta of [-30_001, -30_000, 1]) {
    const f = fixture();
    f.time = cutoff + delta;
    if (delta > 0) {
      refused(await f.offer(), 'late');
      assert.equal(f.db.payment.stage, 'late');
      effects(f);
    } else {
      await f.pay(await f.proof());
      effects(f, 1, 1, 1);
    }
  }
  for (const stage of ['offered', 'approved']) {
    const f = fixture();
    f.time = cutoff;
    const proof = await f.proof();
    if (stage === 'approved') f.after = point => { if (point === stage) f.time++; };
    else f.time++;
    refused(await f.pay(proof), 'late');
    refused(await f.recover(), 'late');
    assert.equal(f.released, 1);
    effects(f);
  }
});

test('The page and the terminal have the same time for the signature: two minutes, a shorter lease, or the last safe start', async () => {
  for (const [kind, duration, limit, before] of ['page', 'node'].flatMap(kind => [[kind, 45_000, 45_000, 200_000], [kind, 150_000, 120_000, 200_000],
    [kind, 150_000, 60_000, 60_000], [kind, 9000, 9000, 200_000]])) {
    for (const delta of [-1, 0, 1]) {
      const f = fixture({ kind });
      f.time = cutoff - before;
      f.host.lease = () => {
        return { signWithinMs: duration };
      };
      f.after = stage => { if (stage === 'handed') f.time = cutoff - before + limit + delta; };
      const result = await f.pay(await f.proof());
      assert.equal(result.value.stage, 'checking');
      const count = delta < 0 ? 1 : 0;
      effects(f, count, count, count);
      held(f);
    }
  }
});

test('With too little time left the transfer is not asked for, so nothing is handed out', async () => {
  for (const [left, code, kind] of [[29_999, 'late', 'page'], [30_000, null, 'page'], [29_999, 'late', 'node'], [30_000, null, 'node']]) {
    const f = fixture({ kind }), { lease } = f.host;
    let asked = 0;
    f.host.lease = (...args) => { asked++; return lease(...args); };
    f.signWithinMs = 120_000;
    f.time = cutoff - left;
    const result = await f.pay(await f.proof());
    assert.equal(asked, code ? 0 : 1);
    if (code) refused(result, code);
    assert.equal(Object.hasOwn(f.db.payment, 'handedOffAt'), !code);
    if (!code) assert.equal(f.db.payment.signBefore, cutoff);
  }
  // An approval allows its payment for 15 minutes. An older one is asked again.
  for (const [age, code, kind] of [[840_000, null, 'page'], [870_001, 'expired', 'page'], [840_000, null, 'node'], [870_001, 'expired', 'node']]) {
    const f = fixture({ kind }), proof = await f.proof();
    f.signWithinMs = 120_000;
    f.time += age;
    const result = await f.pay(proof);
    if (code) refused(result, code);
    else assert.equal(f.db.payment.signBefore, proof.approvedAt + 900_000);
    assert.equal(Object.hasOwn(f.db.payment, 'handedOffAt'), !code);
  }
});

test('Once keeps a delayed signature private at the lease boundary and on restart', async () => {
  for (const kind of ['page', 'node']) {
    for (const stage of ['signed', 'issued']) {
      const f = fixture({ kind });
      const limit = f.time + 45_000;
      f.after = point => {
        if (point === 'handed') f.time = limit - 1;
        if (point === stage) f.time++;
      };
      const proof = await f.proof();
      await f.pay(proof);
      assert.equal((await f.recover()).value.txHash, txHash);
      await f.pay(proof);
      effects(f, 1, 0);
      held(f);
    }
  }
});

test('Once uses the durable handoff under the payer and job locks across calls', async () => {
  const f = fixture();
  const proof = await f.proof();
  await Promise.all([f.pay(proof), f.pay(proof)]);
  assert.equal(f.db.payment.stage, 'issued');
  assert.deepEqual(f.log.filter(item => !['deal', 'ceiling', 'funds'].includes(item)), ['offered', 'approved', 'handed', 'signed', 'issued']);
  assert.equal(f.db.payment.approvedAmountOs, amountOs);
  assert.equal(f.db.payment.target.nonce, 6);
  assert.equal((await f.pay(proof)).value.stage, 'checking');
  effects(f, 1, 1, 1);
  held(f);
});

test('Once holds each interrupted or uncertain write across a fresh reader and repeated Pay', async () => {
  for (const stage of ['approved', 'handed', 'signed', 'issued', 'open']) {
    for (const when of ['before', 'after', 'uncertain']) {
      const f = fixture();
      const proof = await f.proof();
      f.fault = stage + ':' + when;
      if (stage === 'open') f.facts.nonceFence++;
      await f.pay(proof);
      f.fault = null;
      const signed = ['signed', 'issued'].includes(stage) ? 1 : 0;
      effects(f, signed, 0);
      const marked = f.db.payment.handedOffAt !== undefined;
      assert.equal(marked, !!signed || (stage === 'handed' && when !== 'before'));
      await f.recover();
      effects(f, signed, 0);
      if (marked) {
        assert.equal((await f.pay(proof)).value.stage, 'checking');
        effects(f, signed, 0);
      } else {
        f.time = cutoff + 1;
        refused(await f.recover(), 'late');
        effects(f);
        continue;
      }
      held(f);
    }
  }
});

test('Once accepts only a complete unsigned judgment after session end', async () => {
  for (const gap of ['missing hook', 'missing', 'extra', 'unreadable', 'empty', 'cut off', 'signed', 'complete']) {
    const f = fixture();
    f.fault = 'handed:after';
    const proof = await f.proof();
    await f.pay(proof);
    f.fault = null;
    if (gap !== 'missing hook') f.host.judge = () => {
      if (gap === 'unreadable') throw new Error('unreadable');
      return gap === 'complete' ? 'unsigned' : gap === 'signed' ? 'signed' : 'not known';
    };
    f.time = end - 1;
    assert.equal((await f.recover()).value.stage, 'checking');
    held(f);
    f.time++;
    const answer = await f.recover();
    await f.recover();
    await f.pay(proof);
    if (gap === 'complete') {
      refused(answer, 'late');
      assert.equal(f.released, 1);
      assert.equal(f.db.payment.holdOs, '0');
    } else {
      assert.equal(answer.value?.stage, 'checking');
      held(f);
    }
    effects(f);
  }
});

test('Once retains nonce evidence after a lost reply and charges one verified result', async () => {
  for (const block of [end, start + 60_000 + 21600 * 1000]) {
    for (const delta of [-1, 0, 1]) {
      const f = fixture();
      await f.pay(await f.proof());
      f.time = block + 500;
      f.evidence = { status: 'verified', outcome: 'external-result', txHash, includedAt: block + delta,
        feeOs: '7', transfer: f.db.payment.target };
      assert.deepEqual((await f.recover()).value, { stage: 'external-result', txHash });
      assert.deepEqual(f.charges, ['2300000007']);
      effects(f, 1, 1, 1);
    }
  }
  for (const status of ['verified', 'failed']) {
    const f = fixture();
    f.lost = true;
    const proof = await f.proof();
    assert.equal((await f.pay(proof)).value.txHash, txHash);
    f.time = end + 1;
    f.evidence = { status: 'conflict', used: true };
    await f.recover();
    f.evidence = { status: 'absent', used: false };
    await f.recover();
    assert.equal(f.db.payment.used, true);
    assert.deepEqual(f.reads.at(-1), { payer: wallet, nonce: 6, hash: txHash });
    await f.pay(proof);
    const outcome = status === 'verified' ? 'settled_verified' : 'payment_failed';
    f.evidence = { status, txHash, outcome, feeOs: '6', transfer: { ...f.db.payment.target, nonce: 7 } };
    await f.recover();
    held(f);
    f.evidence.transfer.nonce = 6;
    f.fault = 'settled:uncertain';
    await f.recover();
    assert.deepEqual((await f.recover()).value, { stage: outcome, txHash });
    assert.equal(f.released, 1);
    assert.deepEqual(f.charges, [status === 'verified' ? '2300000006' : '6']);
    effects(f, 1, 1, 1);
  }
});

test('Recover releases pre-handoff rows ended elsewhere once without altering row status', async () => {
  for (const paymentStage of ['open', 'offered', 'approved']) {
    for (const status of ['expired', 'cancelled', 'terms_changed', 'agreement_rejected']) {
      const f = fixture();
      if (paymentStage !== 'open') {
        const proof = await f.proof();
        if (paymentStage === 'approved') {
          f.fault = 'handed:before';
          await f.pay(proof);
          f.fault = null;
        }
      }
      f.db.row.status = status;
      refused(await f.recover(), 'late');
      refused(await f.recover(), 'late');
      assert.equal(f.db.row.status, status);
      assert.equal(f.db.payment.stage, 'late');
      assert.equal(f.db.payment.holdOs, '0');
      assert.equal(f.released, 1);
      effects(f);
    }
  }
  const handed = fixture();
  handed.fault = 'handed:after';
  await handed.pay(await handed.proof());
  handed.fault = null;
  handed.db.row.status = 'expired';
  assert.equal((await handed.recover()).value.stage, 'checking');
  held(handed);
  effects(handed);
});

test('Host readRfqCommitment follows the three-argument contract without lock re-entry', async () => {
  const f = fixture();
  const baseRead = f.host.readRfqCommitment;
  let seenHanded;
  async function protocolStyle(host, id, agreementHash, purpose) {
    if (arguments.length !== 4 || !['commit', 'pay', 'deliver'].includes(purpose)) return { ok: false, code: 'invalid' };
    seenHanded = f.db.payment.handedOffAt;
    return baseRead.call(host, id, agreementHash, purpose);
  }
  f.host.readRfqCommitment = (...args) => protocolStyle(f.host, ...args);
  await f.pay(await f.proof());
  assert.equal(seenHanded, f.db.payment.handedOffAt);
  assert.equal(typeof seenHanded, 'number');
  effects(f, 1, 1, 1);
});

test('Confirm failure or refusal leaves the saved issued stage checking without broadcast', async () => {
  for (const mode of ['false', 'throw']) {
    const f = fixture();
    f.host.confirm = () => {
      f.counts.confirmations++;
      assert.equal(f.db.payment.stage, 'issued');
      if (mode === 'throw') throw new Error('confirm failed');
      return false;
    };
    assert.equal((await f.pay(await f.proof())).value.stage, 'checking');
    assert.equal(f.db.payment.stage, 'issued');
    held(f);
    effects(f, 1, 1, 0);
  }
});

test('Reconcile holds fee overruns and tampered state and settles handed verified transfers', async () => {
  const overrun = fixture();
  await overrun.pay(await overrun.proof());
  overrun.evidence = { status: 'verified', outcome: 'settled_verified', txHash, feeOs: '8', transfer: overrun.db.payment.target };
  assert.equal((await overrun.recover()).value.stage, 'checking');
  held(overrun);

  for (const tamper of [
    f => { f.db.row.terms.price.amountOs = '2300000001'; },
    f => { f.db.payment.approvedAmountOs = '2300000001'; },
  ]) {
    const f = fixture();
    await f.pay(await f.proof());
    tamper(f);
    f.evidence = { status: 'verified', outcome: 'settled_verified', txHash, feeOs: '7', transfer: f.db.payment.target };
    assert.equal((await f.recover()).value.stage, 'checking');
    held(f);
  }

  const handedOnly = fixture();
  handedOnly.fault = 'handed:after';
  await handedOnly.pay(await handedOnly.proof());
  handedOnly.fault = null;
  assert.equal(handedOnly.db.payment.signed, undefined);
  handedOnly.evidence = { status: 'failed', outcome: 'payment_failed', txHash, feeOs: '7', transfer: handedOnly.db.payment.target };
  assert.equal((await handedOnly.recover()).value.stage, 'checking');
  assert.equal(handedOnly.released, 0);
  assert.deepEqual(handedOnly.charges, []);
  handedOnly.evidence = { status: 'verified', outcome: 'settled_verified', txHash, feeOs: '7', transfer: handedOnly.db.payment.target };
  assert.deepEqual((await handedOnly.recover()).value, { stage: 'settled_verified', txHash });
  assert.deepEqual(handedOnly.charges, ['2300000007']);
  assert.equal(handedOnly.released, 1);
  effects(handedOnly);
});

test('A signed fee below the shown limit goes out once, a higher one is held', async () => {
  for (const [feeOs, sent] of [['6', 1], ['8', 0]]) {
    const f = fixture(), proof = await f.proof();
    f.host.decode = bytes => { const read = JSON.parse(bytes); return read.txHash ? { ...read, feeOs } : read; };
    assert.equal((await f.pay(proof)).value.stage, 'checking', feeOs);
    effects(f, 1, sent, sent);
    held(f);
  }
});

test('Expired or commitment-invalidated approval reopens cleanly before cutoff', async () => {
  const expired = fixture();
  const consumed = new Set();
  expired.after = stage => { if (stage === 'approved') consumed.add(expired.db.payment.approval.challengeId); };
  expired.host.verifyApproval = (proof, quote, saved) =>
    (saved ? consumed.has(proof.challengeId) : !consumed.has(proof.challengeId))
    && proof.signature === approvalDigest({ quote, challengeId: proof.challengeId });
  expired.fault = 'handed:before';
  const oldProof = await expired.proof();
  await expired.pay(oldProof);
  expired.fault = null;
  assert.equal(expired.db.payment.stage, 'approved');
  expired.time += PURCHASE_APPROVAL_TTL_MS;
  refused(await expired.pay(oldProof), 'expired');
  assert.equal(expired.db.payment.stage, 'open');
  assert.equal(expired.db.row.status, 'awaiting_approval');
  assert.equal(expired.db.payment.quote, null);
  assert.equal(expired.db.payment.target, null);
  assert.equal(expired.db.payment.unsigned, null);
  refused(await expired.pay(oldProof), 'denied');
  await expired.pay(await expired.proof('click-2'));
  effects(expired, 1, 1, 1);

  const changed = fixture();
  const changedProof = await changed.proof();
  const originalCommittedAt = changed.value.commitment.committedAt;
  changed.value.commitment.committedAt++;
  refused(await changed.pay(changedProof), 'commitment');
  assert.equal(changed.db.payment.stage, 'open');
  changed.value.commitment.committedAt = originalCommittedAt;
  refused(await changed.pay(changedProof), 'denied');
  effects(changed);
});

test('Validation guards clock rollback, deadline, offeredAt, identity, lease overflow and payer lock', async () => {
  const back = fixture();
  back.time = start - 1;
  refused(await back.offer(), 'store');

  const badDeadline = fixture();
  badDeadline.db.row.terms.deadline = end;
  badDeadline.db.row.termsHash = contentHash(badDeadline.db.row.terms);
  refused(await badDeadline.offer(), 'changed');

  const older = fixture();
  const proof = await older.proof();
  older.time += 1000;
  const freshProof = { ...proof, approvedAt: older.db.payment.offeredAt - 1 };
  refused(await older.pay(freshProof), 'denied');

  const nullOffer = fixture();
  const nullProof = await nullOffer.proof();
  nullOffer.db.payment.offeredAt = null;
  refused(await nullOffer.pay(nullProof), 'denied');

  const badId = fixture();
  const service = negotiatedPayments(badId.host, paymentPossibleUntil, PURCHASE_APPROVAL_TTL_MS);
  refused(await service.offer(null), 'invalid');
  refused(await service.offer({ accountId: 'local', id: 'p', terms: {} }), 'invalid');

  const overflow = fixture({ kind: 'page' });
  const overflowProof = await overflow.proof();
  overflow.host.lease = () => ({ signWithinMs: Number.MAX_SAFE_INTEGER });
  refused(await overflow.pay(overflowProof), 'payment');

  const first = fixture();
  const active = [];
  let maxConcurrent = 0;
  const secondRow = structuredClone(first.db.row);
  secondRow.id = 'second';
  secondRow.terms.protocol.jobId = '01M5YKPJG0248H248H248H249J';
  const origWithPayer = first.host.withPayer;
  const shared = {
    ...first.host,
    withPayer(payer, run) {
      return origWithPayer(payer, async () => {
        active.push(payer);
        maxConcurrent = Math.max(maxConcurrent, active.length);
        await Promise.resolve();
        try { return await run(); } finally { active.pop(); }
      });
    },
    withJob(_id, run) { return run(); },
  };
  const sharedSvc = negotiatedPayments(shared, paymentPossibleUntil, PURCHASE_APPROVAL_TTL_MS);
  await Promise.all([sharedSvc.offer(first.db.row), sharedSvc.offer(secondRow)]);
  assert.equal(maxConcurrent, 1);

  const ends = fixture();
  ends.db.row.state.protocol.sessionDelegation.payload.expiresAt = end - 60_000;
  assert.equal(paymentPossibleUntil(ends.db.row), end - 60_000 - 420_000);
  ends.db.row.state.protocol.sessionCommandCapability.expiresAt = end - 120_000;
  assert.equal(paymentPossibleUntil(ends.db.row), end - 120_000 - 420_000);
});

// What a purchase service with a price talk host adds: the two-sided check, its payment checks and the admission of this account's talked orders.
const unasked = name => () => assert.fail('TEST this order asks for no ' + name);
const talkHost = {
  protocol: { vetStep: unasked('check step'), usePaymentClock: async () => {} },
  purchaseChecks: Object.fromEntries(['admission', 'requiredCredentials', 'provenUnpaid', 'walletFactsSync', 'closeUnpaid', 'closingText', 'proofStart', 'provePayment']
    .map(name => [name, unasked(name)])),
  admission: accountId => [() => false, false, buyerAdmission({ accountId })],
};

test('Purchase service separates negotiated rows from fixed approval, handoff and lane routes', async t => {
  const f = fixture({ profile: wireProfile, joined: true });
  const db = openDatabase(':memory:', { twoSided: true }), store = createSqlitePurchaseStore();
  t.after(() => { try { db.close(); } catch {} });
  const ops = createOperationStore({ db, handoffSecret: 'local-'.repeat(8) });
  const coordinates = createCoordinateStore({ db });
  db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)').run('local', 'local', 'buyer', iso(start));
  const row = f.db.row;
  const opTerms = { ...row.terms, protocol: { ...row.terms.protocol,
    profile: 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1',
    nativePayment: NATIVE_AGREEMENT_PAYMENT,
    sellerAgreementProjection: SELLER_SR2_PUBLIC_PROJECTION } };
  const op = ops.createIdempotent({ accountId: 'local', kind: 'purchase', idempotencyKey: 'rfq-gate', request: {}, jobId,
    status: 'awaiting_approval', terms: opTerms, termsHash: contentHash(opTerms), expiresAt: row.expiresAt, state: row.state }).operation;
  const token = ops.handoffTokenFor(op.id);
  let laneEntered = 0;
  const protocol = {
    ...talkHost.protocol,
    available: true,
    usesNativeAgreementPayment: () => true,
    withNativePaymentLane: (_o, run) => { laneEntered++; return run(); },
  };
  const svc = createPurchaseService({ db, ops, coordinates, store, chain: { getAddressNonce: async () => 5 },
    config: {}, purposes: { APPROVE_PURCHASE: 'pay' }, protocol, admission: { binding: null, currentLocal: () => ({}) }, purchaseChecks: talkHost.purchaseChecks,
    paymentInclusionMarginMs: 180_000 },
  ...talkHost.admission('local'));
  const rfqPay = createRfqPayment(f.host);
  assert.equal((await rfqPay.offer(row)).ok, true);
  await assert.rejects(() => svc.issueApprovalChallenge({ operationId: op.id, token, address: wallet }),
    { code: 'invalid_state', message: /negotiated payment approval/ });
  await assert.rejects(() => svc.approve({ operationId: op.id, token, challengeId: 'c', signature: 's', address: wallet }),
    { code: 'invalid_state', message: /negotiated payment approval/ });
  await assert.rejects(() => svc.prepareHandoff({ operationId: op.id, token }),
    { code: 'invalid_state', message: /negotiated payment approval/ });
  assert.equal(laneEntered, 0);
  await assert.rejects(() => svc.nativePaymentLane({ operationId: op.id, token, key: 'k' }),
    { code: 'native_payment_lane_held' });
});

async function openNegotiatedPayment(t, status, { interrupted = false, talk = false } = {}) {
  const f = fixture({ profile: wireProfile, joined: talk });
  const db = openDatabase(':memory:', { twoSided: talk });
  t.after(() => db.close());
  const { row } = f.db;
  const { accountId, id: operationId } = row;
  const ops = createOperationStore({ db, handoffSecret: 'local-'.repeat(6), now: f.host.now });
  const coordinates = createCoordinateStore({ db });
  db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)').run(accountId, 'local', 'buyer', iso(start));
  const svc = createPurchaseService({ db, ops, coordinates, store: createSqlitePurchaseStore(), now: f.host.now,
    config: {}, purposes: { APPROVE_PURCHASE: 'pay' }, protocol: { supportsMode: () => true, ...(talk && talkHost.protocol) },
    accounts: { listWallets: () => [{ address: wallet }] }, verifier: { verify: () => ({ transactable: false }) }, ...(talk && { purchaseChecks: talkHost.purchaseChecks }) },
  ...(talk ? talkHost.admission(accountId) : []));
  db.prepare(`INSERT INTO operations (id, account_id, kind, idempotency_key, request_hash, status, terms, terms_hash,
    state, handoff_token_hash, expires_at, created_at, updated_at, job_id)
    VALUES (?, ?, 'purchase', 'first', 'request', ?, ?, ?, ?, 'local', ?, ?, ?, ?)`)
    .run(operationId, accountId, row.status, JSON.stringify(row.terms), row.termsHash, JSON.stringify(row.state),
      row.expiresAt, iso(start), iso(start), jobId);
  const update = db.prepare('UPDATE operations SET status = ?, state = ? WHERE id = ?');
  f.after = () => update.run(f.db.row.status, JSON.stringify(f.db.row.state), operationId);
  const proof = await f.proof();
  if (interrupted) f.fault = 'handed:after';
  assert.equal((await createRfqPayment(f.host).pay(row, proof)).value.stage, 'checking');
  f.fault = null;
  assert.equal(ops.get(accountId, operationId).status, 'payment_handoff');
  if (status === 'payment_uncertain') {
    f.db.row.status = status;
    f.after();
  }
  assert.ok(!coordinates.get(operationId));
  const prepare = () => svc.prepare({ accountId, listingId: 'report', version: 1, seller, idempotencyKey: 'next', protocol: OFFLINE_AGREEMENT_MODE });
  return { f, svc, ops, accountId, operationId, prepare };
}

test('Cancellation holds each open negotiated payment without write coordinates', async t => {
  for (const status of ['payment_handoff', 'payment_uncertain']) {
    const { f, svc, ops, accountId, operationId } = await openNegotiatedPayment(t, status, { talk: true });
    const before = ops.get(accountId, operationId);
    const result = await svc.cancel({ accountId, operationId });
    assert.equal(result.cancelled, false);
    assert.equal(result.operation.status, status);
    assert.deepEqual(ops.get(accountId, operationId), before);
    held(f);
    effects(f, 1, 1, 1);
  }
});

test('An open negotiated payment holds the payer across purchases and approval requests', async t => {
  for (const status of ['payment_handoff', 'payment_uncertain']) {
    const { f, svc, ops, accountId, operationId, prepare } = await openNegotiatedPayment(t, status);
    const openPaidOrders = [{ operationId, listingId: 'report', version: 1, payment: 'unknown', paidAt: null, txHash: null }];
    const blocked = { code: 'unresolved_payment', details: { operationId, status, openPaidOrders } };
    await assert.rejects(prepare, blocked);
    const terms = { ...f.db.row.terms, protocol: { jobId: 'next', profile: 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1',
      nativePayment: NATIVE_AGREEMENT_PAYMENT, sellerAgreementProjection: SELLER_SR2_PUBLIC_PROJECTION } };
    const next = ops.createIdempotent({ accountId, kind: 'purchase', idempotencyKey: 'second', request: {},
      status: 'awaiting_approval', terms, termsHash: contentHash(terms), expiresAt: iso(end) }).operation;
    await assert.rejects(() => svc.issueApprovalChallenge({ operationId: next.id, token: ops.handoffTokenFor(next.id), address: wallet }), blocked);
    effects(f, 1, 1, 1);
  }
});

test('A complete unsigned judgment after expiry releases the negotiated payer once', async t => {
  const { f, ops, accountId, operationId, prepare } = await openNegotiatedPayment(t, 'payment_uncertain', { interrupted: true });
  f.time = end;
  f.host.judge = () => 'not known';
  assert.equal((await f.recover()).value.stage, 'checking');
  assert.equal(ops.get(accountId, operationId).status, 'payment_uncertain');
  await assert.rejects(prepare, { code: 'unresolved_payment' });
  held(f);
  f.host.judge = () => 'unsigned';
  refused(await f.recover(), 'late');
  refused(await f.recover(), 'late');
  assert.equal(ops.get(accountId, operationId).status, 'expired');
  assert.equal(f.released, 1);
  await assert.rejects(prepare, { code: 'listing_not_transactable' });
  effects(f);
});

test('The next purchase after a wallet CREATE pays the closed price once across restarts', async t => {
  const { finalizedWorld } = await import('./helpers/finalized-node-world.mjs');
  const { SECOND_JOB, agreementConfiguration, agreementInput, readableNode } = await import('./helpers/agreement-bridge-world.mjs');
  const { createDemosSr2WalletBridge } = await import('../src/dacs/demos-sr2-wallet-bridge.mjs');
  const { buyerTalkService } = await import('../src/dacs/rfq-adoption.mjs');
  // A preceding fixed order goes through the wallet. The negotiated order must never publish an Agreement.
  const w = await finalizedWorld(t);
  await w.build();
  readableNode(w.node, w.session.transport.pins.chainIdentity);
  const bridge = createDemosSr2WalletBridge({ ...agreementConfiguration(w), walletFactory: options => w.session.walletFactory(options),
    fetchImpl: w.node.fetch, now: w.clock.now });
  const result = await bridge.anchor(await agreementInput(w, SECOND_JOB));
  assert.equal(result.status, 'native-read-visible');
  assert.equal(w.node.broadcasts.length, 1);
  assert.equal(w.node.broadcasts[0].content.data[1].operation, 'CREATE_STORAGE_PROGRAM');
  const payer = w.session.wallet.getPublicAccount().address;
  const f = fixture({ payer, joined: true, profile: wireProfile });
  const { row } = f.db;
  const { accountId, id: operationId, terms } = row;
  const { agreementHash, price } = terms;
  const auth = { operationId, jobId, token: 'buyer' };
  const talk = { revision: 0, lastClock: start + 80_000, accountId, operationId, jobId, closedAt: start + 80_000, end: end - 1800000,
    limits: { topPrice: '2.4', listing: pin }, terms: { preparedAt: start },
    binding: { operationId, accountId, jobId, seller, authority: { verifiedListing: { listing, pin } } },
    plan: { agreementHash, draft: { terms: { price: { amount: price.amount, currency: price.currency } } } },
    purchase: { operationId, jobId, agreementHash } };
  const control = { stopped: false, unclearMessage: false };
  // A withdrawal found by the pay step is saved as a Stop. This store confirms that save and keeps nothing, so each case below starts anew.
  const host = { accountId, buyer: 'did:demos:agent:' + payer.slice(2), clock: { read: () => f.time },
    store: { talk: { compareAndSwap: (_role, _job, _revision, record) => ({ status: 'written', record }) } },
    withJobLock: (id, run) => run({ ...control, talk: structuredClone(talk) }) };
  const step = (action, proof) => buyerTalkService({ host, payment: createRfqPayment(f.host),
    read: () => structuredClone(f.db.row) }).talkStep({ ...auth, action, proof });
  const quote = await step('offer');
  assert.equal(quote.value?.amountOs, price.amountOs, quote.code);
  const proof = { purpose: 'pay', challengeId: 'click', signer: payer, approvedAt: f.time,
    approvalHash: contentHash(quote.value), signature: approvalDigest({ quote: quote.value, challengeId: 'click' }) };
  for (const [object, field, change] of [[talk, 'closedAt', undefined], [talk.purchase, 'jobId', 'wrong'],
    [talk.limits, 'topPrice', '2.29'], [f.db.row.terms.price, 'amountOs', '2300000001'],
    [talk.plan.draft.terms.price, 'amount', '2.29'], [talk.plan, 'draft', undefined],
    [control, 'stopped', undefined], [control, 'unclearMessage', true], [talk, 'terminalCause', 'late'],
    [talk, 'stop', { reason: 'withdrawn' }]]) {
    const saved = object[field];
    object[field] = change;
    assert.equal((await step('pay', proof)).ok, false);
    effects(f);
    object[field] = saved;
  }
  const both = await Promise.all([step('pay', proof), step('pay', proof)]);
  assert.ok(both.some(answer => answer.value?.stage === 'checking'));
  effects(f, 1, 1, 1);
  await step('pay', proof);
  await step('recover');
  effects(f, 1, 1, 1);
  assert.equal(w.node.broadcasts.length, 1);
});
