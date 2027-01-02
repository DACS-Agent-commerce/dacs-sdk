import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { canonicalize, compositeVerificationAddress, contentHash, deriveRfqAgreement, identityBundleHash, openRfqSession, sha256Hex } from '@kynesyslabs/dacs';
import { baseUnits } from '@kynesyslabs/dacs/canonical';
import { classifyPurchase } from '@kynesyslabs/dacs/wire';
import { DEM_RAIL, PAGE_NETWORK, PURCHASE_PROFILE } from '../src/public/ingress/check.mjs';
import { agreementMessage, brokerChallengeMessage, buildIntent, describeIntent, DEVNET_SOURCE, intentProfile, OFFLINE_PROFILE, STEPS } from '../src/public/portal-intent/intent.mjs';
import { AGREEMENT_CONTEXT_SOURCE } from '../src/dacs/agreement-context-consumer.mjs';
import * as client from '../src/dacs/dem-delivery-context-consumer.mjs';
import { bootstrapOutcomeOf } from '../src/dacs/bootstrap-outcome.mjs';
import { PAYMENT_START_MIN_LEFT_MS } from '../src/dacs/protocol-purchases.mjs';
import { PAYMENT_SIGN_MIN_LEFT_MS } from '../src/wallet/approval-hold.mjs';
import { SellerRefusedError, SellerUnavailableError } from '../src/dacs/seller-http.mjs';
import { createDemosSr2WalletBridge, createPathOf, readClaimedAgreementCreate } from '../src/dacs/demos-sr2-wallet-bridge.mjs';
import { createDevnetAgreementTransport, DEVNET_AGREEMENT_KIND, DEVNET_AGREEMENT_PROFILE } from '../src/wallet/devnet-native-transport.mjs';
import { readOnlyBoundary } from './helpers/read-only-boundary.mjs';
import * as host from '../../dacs-seller/src/dacs/dem-delivery-context-consumer.mjs';
import { createPlannedAgreementReader } from '../../dacs-seller/src/dacs/seller-planned-agreement.mjs';

const prepared = 1793102400000, generated = prepared + 60000, duration = 7200000;
const sessionEnd = prepared + duration, talkEnd = sessionEnd - 1800000;
const iso = time => new Date(time).toISOString();
const jobId = '01M5YKPJG0248H248H248H248H', id = 'pur_page';
const buyer = 'did:demos:agent:' + 'cd'.repeat(32), seller = 'did:demos:agent:' + 'ab'.repeat(32);
const wallet = '0x' + 'cd'.repeat(32), payee = '0x' + 'ab'.repeat(32);
const rail = { railId: DEM_RAIL, railVersion: 1 };
const amount = value => ({ amount: value, currency: 'DEM' });
const price = amount('1.9');
const signature = Buffer.alloc(64, 7).toString('base64url');
const bundle = presentedBy => ({ bundleVersion: '1', presentedBy, presentedAt: prepared, claims: [{ ref: presentedBy }] });
const presentation = ref => ({ kind: 'per-claim', signatures: [{ ref, signature: 'proof' }] });
const identity = { ...bundle(buyer), sessionNonce: sha256Hex(`dacs-chatgpt-plugin:${id}:${jobId}:${buyer}:${prepared}`) };
const buyerBundle = { ...identity, presentation: presentation(buyer) };
const listing = {
  dacsVersion: '1', listingId: 'report', listingVersion: 1,
  seller: { identity: { ...bundle(seller), presentation: presentation(seller) }, displayName: 'Report', publicEndpoint: 'https://seller.example.test' },
  offering: { title: 'Report', description: 'Report', category: 'data.test', tags: ['report'],
    deliverable: { kind: 'storage-program', accessModel: 'public', expectedSizeBytes: 1024 } },
  buyerRequirement: { requirementVersion: '1', required: [] },
  pipeline: [{ kind: 'negotiate-rfq', parameters: { maxTurns: 4, timeoutSec: 300, rfqInitiator: 'buyer' } },
    { kind: 'commit-payee-bound-agreement' }, { kind: 'pay-dem', parameters: { rail: DEM_RAIL } }, { kind: 'deliver-storage-program' }],
  pricing: { kind: 'negotiable', bandCenter: amount('2.1'), minPct: 20, maxPct: 10 },
  acceptedRails: [rail], terms: { deadlineSecAfterCommit: duration / 1000 }, validity: { notBefore: prepared - 1, notAfter: prepared + 86400000 },
  signature: { algorithm: 'ed25519', signer: seller, value: signature },
};
const pin = { listingId: listing.listingId, version: 1, contentHash: contentHash(listing) };
const scope = { source: AGREEMENT_CONTEXT_SOURCE, wallet, jobId, buyer, seller, buyerBundleHash: identityBundleHash(buyerBundle), listingPin: pin, rail, payee };
const party = identityBundle => ({ identityBundle, vetRecordRef: { anchor: { kind: 'storage-program', locator: compositeVerificationAddress(jobId, identityBundle.presentedBy) },
  signer: seller, contentHash: sha256Hex(identityBundle.presentedBy) } });
const input = { jobId, buyer: party(buyerBundle), seller: party(listing.seller.identity), verifiedListing: { disposition: 'verified', listing, pin },
  selectedRail: rail, payoutBindings: [{ railId: DEM_RAIL, phaseIndex: 2, payeeAddress: payee }] };
const chain = { network: PAGE_NETWORK.name, chainIdentity: PAGE_NETWORK.chainIdentity };
const terms = { profile: PURCHASE_PROFILE, operation: 'purchase', network: chain.network, rail: DEM_RAIL, domain: { ...chain, mode: 'public-chain-read', rail: DEM_RAIL },
  protocol: { profile: OFFLINE_PROFILE, jobId, transportBinding: { source: DEVNET_SOURCE, ...chain } }, listing: pin, buyer: { accountId: 'acct_page', wallet },
  seller: { claim: seller, payee }, preparedAt: iso(prepared), approvalExpiresAt: iso(sessionEnd) };
const view = { id, terms, termsHash: contentHash(terms), expiresAt: iso(sessionEnd) };
const start = { intent: { id: 'public-start-record', expiresAt: iso(generated + 100000) }, listing, identity: { bundle: identity } };
const page = { view, start, wallet, now: prepared, verify: () => true };
const ok = value => ({ ok: true, value });
const answer = { disposition: 'present', value: { scope, input } };

async function fixture(generatedAt = generated) {
  const opened = await openRfqSession({ jobId, buyer: input.buyer, seller: input.seller, verifiedListing: input.verifiedListing,
    startedAt: prepared, buyerNonce: '1'.repeat(64), sellerNonce: '2'.repeat(64) }, () => 'pass');
  assert.equal(opened.decision, 'pass');
  const messageHash = sha256Hex('accept');
  const rfqSession = { ...opened.state, status: 'accepted', turnCount: 1, lastSequence: 2, lastMessageHash: messageHash,
    awaitingSince: prepared, expectedSender: seller, standingProposal: { rfqProposalVersion: '1', price, sequence: 1, proposer: buyer },
    agreed: { ...price, sequence: 2, messageHash } };
  const draft = deriveRfqAgreement({ ...input, session: rfqSession, generatedAt });
  const agreement = { ...draft, signatures: [buyer, seller].map(party => ({ party, algorithm: 'ed25519', value: signature })) };
  const agreementHash = contentHash(agreement), deadline = draft.terms.deadline;
  const projection = { jobId, agreementHash, price, payee, deadline };
  const sellerReceipt = { agreementHash, reservedMaximumOs: '1900000010' };
  const resolved = { agreement, agreementHash, rfqSession, output: { turnCount: 1 }, contextDelta: {}, phaseSummary: {}, live: true };
  const state = { now: generated, saved: null, received: [], signatures: 0, handoff: generated, verified: true };
  const privateDeal = {
    classifyPurchase, clock: () => state.now, plan: () => ok(draft), boundAgreementHashOf: () => agreementHash,
    resolve: (job, hash) => job === jobId && hash === agreementHash ? ok(resolved) : { ok: false, code: 'missing' },
    verifyCommitment: (local, hash) => state.verified && hash === agreementHash && canonicalize(local) === canonicalize(agreement) ? ok(sellerReceipt) : { ok: false, code: 'commitment' },
    project(request) {
      state.received.push(structuredClone(request));
      const implied = request.deadline - duration;
      const { range } = classifyPurchase(input.verifiedListing);
      const os = baseUnits(request.price.amount, 9);
      if (Object.keys(request).sort().join() !== 'agreementHash,deadline,jobId,payee,price' || request.jobId !== jobId
        || !/^[0-9a-f]{64}$/.test(request.agreementHash) || request.payee !== payee || !Number.isSafeInteger(request.deadline)
        || Object.keys(request.price).sort().join() !== 'amount,currency' || request.price.currency !== 'DEM'
        || BigInt(os) < BigInt(baseUnits(range.lower, 9)) || BigInt(os) > BigInt(baseUnits(range.upper, 9))
        || BigInt(os) > BigInt(Number.MAX_SAFE_INTEGER) || request.deadline <= sessionEnd || implied < prepared
        || implied > talkEnd - 330000 || state.handoff > talkEnd) return { ok: false, code: 'changed' };
      if (implied > state.handoff + 30000) return { ok: false, code: 'offline' };
      const adopted = { ...terms, agreementHash: request.agreementHash, price: { ...request.price, amountOs: os }, deadline: request.deadline };
      state.saved = structuredClone({ id, terms: adopted, termsHash: contentHash(adopted), sellerReceipt });
      return ok(null);
    },
  };
  const intent = await buildIntent({ ...page, privateDeal });
  async function pay(saved = state.saved) {
    const checked = await intent.checkPayment(saved);
    if (checked.ok) state.signatures++;
    return checked;
  }
  return { intent, privateDeal, agreementHash, projection, draft, agreement, resolved, state, pay };
}

test('Page starts unpriced and matches the whole locally planned draft', async () => {
  const { intent, draft, agreementHash, privateDeal } = await fixture();
  for (const key of ['price', 'draft', 'generatedAt']) assert.equal(Object.hasOwn(intent, key), false);
  assert.deepEqual(intent.writes, []);
  assert.deepEqual(intent.steps, ['identity']);
  assert.match(describeIntent(intent), /1[.]7 to 2[.]3 DEM/);
  const options = { ...intent.identity, now: generated };
  assert.deepEqual(await agreementMessage(intent, draft, options), { agreementHash, message: 'dacs-payee-bound-agreement:v1:' + agreementHash });
  const changed = structuredClone(draft);
  changed.derivedFromChannel.lastMessageHash = sha256Hex('other');
  await assert.rejects(agreementMessage(intent, changed, options), { field: 'agreement' });
  await assert.rejects(buildIntent({ ...page, privateDeal, start: { ...start, wallet: { plannedNonce: 1 } } }), { field: 'agreement' });
  await assert.rejects(buildIntent(page), { field: 'agreement' });
  privateDeal.plan = () => { throw new Error('private-marker'); };
  await assert.rejects(agreementMessage(intent, draft, options), { message: 'Nothing was signed: Check the saved job.' });
});

test('Page retries the same five fields at the clock boundary through the original talk end', async () => {
  const { intent, projection, agreementHash, state } = await fixture();
  state.handoff = generated - 30001;
  assert.deepEqual(await intent.project(agreementHash), { ok: false, code: 'offline' });
  assert.equal(state.saved, null);
  state.handoff++;
  assert.deepEqual(await intent.project(agreementHash), ok(projection));
  state.now = talkEnd;
  assert.equal((await intent.project(agreementHash)).ok, true);
  state.now++;
  assert.deepEqual(await intent.project(agreementHash), { ok: false, code: 'late' });
  assert.deepEqual(state.received, [projection, projection, projection]);
  assert.equal(intent.talkEnd, talkEnd);
  assert.equal(state.signatures, 0);
});

test('Page requires a deadline strictly beyond the session before handing off', async () => {
  const { intent, agreementHash, state } = await fixture(prepared);
  assert.equal((await intent.project(agreementHash)).ok, false);
  assert.deepEqual(state.received, []);
  assert.equal(state.signatures, 0);
});

test('Page checks principal, price, payee and deadline even with a matching terms digest and Agreement hash', async () => {
  const { intent, agreementHash, state, pay } = await fixture();
  assert.equal((await intent.project(agreementHash)).ok, true);
  for (const vary of [t => t.price.amountOs = '1900000001', t => t.price.amount = '2', t => t.seller.payee = wallet, t => t.deadline++]) {
    const saved = structuredClone(state.saved);
    vary(saved.terms);
    saved.termsHash = contentHash(saved.terms);
    assert.equal((await pay(saved)).ok, false);
    assert.equal(state.signatures, 0);
  }
  assert.equal((await pay()).ok, true);
  assert.equal(state.signatures, 1);
});

test('Page requires the independently verified seller receipt and a fresh private final for Pay', async () => {
  const { intent, agreementHash, privateDeal, state, pay } = await fixture();
  assert.equal((await intent.project(agreementHash)).ok, true);
  for (const edit of [{ agreementHash: sha256Hex('unrelated') }, { reservedMaximumOs: '1900000020' }, { extra: true }]) {
    const saved = structuredClone(state.saved);
    Object.assign(saved.sellerReceipt, edit);
    assert.equal((await pay(saved)).ok, false);
  }
  state.verified = false;
  assert.equal((await pay()).ok, false);
  state.verified = true;
  privateDeal.resolve = () => { throw new Error('private-marker'); };
  assert.deepEqual(await pay(), { ok: false, code: 'changed' });
  assert.equal(state.signatures, 0);
});

function prepare(privateDeal, edit) {
  const request = { ...page, privateDeal, ...structuredClone({ view, start }) };
  edit(request.view.terms, request.start, request.view);
  request.view.terms.listing.contentHash = contentHash(request.start.listing);
  request.view.termsHash = contentHash(request.view.terms);
  return buildIntent(request);
}

function delegate(t, record) {
  t.protocol.sellerTransport = { delegation: true };
  record.delegation = { payload: { version: '1', kind: 'seller-session-delegation', buyer, seller, listingPin: pin, jobId,
    sessionPublicKey: sha256Hex('app'), notBefore: prepared, expiresAt: sessionEnd } };
}

test('Page covers retained Vet contexts only for a private range Start', async () => {
  const { privateDeal, draft } = await fixture();
  for (const agreementContext of [client.DEM_DELIVERY_CONTEXT_SOURCE, AGREEMENT_CONTEXT_SOURCE]) {
    const intent = await prepare(privateDeal, t => { t.protocol.agreementContext = agreementContext; });
    assert.equal(intent.vet.mode, 'retained');
    assert.deepEqual(intent.steps, ['identity']);
    assert.deepEqual(intent.writes, []);
    assert.equal(intentProfile({ ...terms, protocol: { ...terms.protocol, agreementContext } }), null);
    await assert.rejects(prepare(privateDeal, (t, record) => {
      t.protocol.agreementContext = agreementContext;
      record.listing.pricing = { kind: 'fixed', price };
    }), { field: 'profile' });
    await assert.rejects(prepare(null, t => { t.protocol.agreementContext = agreementContext; }), { field: 'profile' });
    const plan = structuredClone(draft);
    if (agreementContext === AGREEMENT_CONTEXT_SOURCE) plan.parties[1].vetRecordRef.signer = buyer;
    privateDeal.plan = () => ok(plan);
    assert.equal((await agreementMessage(intent, plan, { ...intent.identity, now: generated })).agreementHash, contentHash(plan));
  }
  await assert.rejects(prepare(privateDeal, t => { t.protocol.agreementContext = 'other'; }), { field: 'profile' });
});

test('Page identifies the purchase, inclusive range, signing steps and their deadlines', async () => {
  const { privateDeal } = await fixture();
  const intent = await prepare(privateDeal, delegate);
  const text = describeIntent(intent);
  const { deliverable } = intent.agreement;
  for (const value of [id, pin.listingId, 'version 1', pin.contentHash, seller, payee, deliverable.hash, deliverable.deliverableType,
    chain.network, chain.chainIdentity, wallet, terms.buyer.accountId, jobId, intent.termsHash, intent.delegation.sessionPublicKey,
    iso(prepared), iso(sessionEnd), iso(talkEnd), iso(talkEnd - 330000), iso(intent.expiresAt), 'Centre 2.1 DEM', '1.7 to 2.3 DEM inclusive',
    'The buyer makes the first offer', '1. ' + STEPS.identity, '2. ' + STEPS.delegation]) assert.ok(text.includes(value), value);
  assert.doesNotMatch(text, /CREATE/);
  assert.throws(() => brokerChallengeMessage(intent, '', {}), { field: 'broker', message: 'Nothing was signed: This action is blocked.' });
});

test('Page Start requires unpriced terms and local classification', async () => {
  const { privateDeal } = await fixture();
  for (const field of ['price', 'amountOs', 'agreementHash', 'deadline', 'generatedAt']) {
    await assert.rejects(prepare(privateDeal, t => { t[field] = null; }), { field: 'agreement' });
  }
  await assert.rejects(prepare(privateDeal, (_, record) => { record.agreement = null; }), { field: 'agreement' });
  await assert.rejects(buildIntent({ ...page, privateDeal: {} }), { field: 'listing' });
});

test('Page session stays within two hours, delivery duration, Listing and approval, with the same delegation end', async () => {
  const { privateDeal } = await fixture();
  for (const change of [
    (t, record, saved) => { record.listing.terms.deadlineSecAfterCommit = 21600; saved.expiresAt = t.approvalExpiresAt = iso(sessionEnd + 1); },
    (_, record) => { record.listing.terms.deadlineSecAfterCommit--; },
    (_, record) => { record.listing.validity.notAfter = sessionEnd - 1; },
    t => { t.approvalExpiresAt = iso(sessionEnd - 1); },
    (t, record) => { delegate(t, record); record.delegation.payload.expiresAt--; },
  ]) await assert.rejects(prepare(privateDeal, change), { field: 'deadline' });
});

test('Page checks draft age through ten minutes and the offer cutoff after planning', async () => {
  const { intent, privateDeal, state, draft } = await fixture();
  const sign = now => agreementMessage(intent, draft, { ...intent.identity, now });
  state.now = generated + 600000;
  assert.ok((await sign(state.now)).message);
  state.now++;
  await assert.rejects(sign(state.now), { field: 'agreement' });
  state.now = generated;
  await assert.rejects(sign(generated - 1), { field: 'agreement' });
  let plans = 0;
  privateDeal.plan = () => { plans++; return ok(draft); };
  await assert.rejects(sign(prepared - 1), { field: 'agreement' });
  await assert.rejects(sign(intent.offerEnd + 1), { field: 'agreement' });
  assert.equal(plans, 0);
  draft.generatedAt = state.now = intent.offerEnd;
  draft.terms.deadline = draft.generatedAt + duration;
  assert.equal((await sign(state.now)).agreementHash, contentHash(draft));
  privateDeal.plan = async () => { state.now++; return ok(draft); };
  await assert.rejects(sign(intent.offerEnd), { field: 'agreement' });
});

test('Page checks channel, parties and retained Vet records before returning the signing message', async () => {
  const { intent, privateDeal, draft } = await fixture();
  for (const change of [
    d => d.derivedFromChannel.subnet = '', d => d.derivedFromChannel.subnet = 1, d => d.parties[0].extra = true,
    d => d.parties[0].vetRecordRef.anchor.locator = 'other', d => d.parties[1].vetRecordRef.signer = buyer,
    d => d.parties[0].vetRecordRef.contentHash = contentHash({ marker: 'dacs-chatgpt-plugin/vet-not-performed/v1', jobId, party: buyer }),
    d => d.parties[1].vetRecordRef.extra = true, d => d.parties = null, d => d.terms = null,
  ]) {
    const plan = structuredClone(draft);
    change(plan);
    privateDeal.plan = () => ok(plan);
    await assert.rejects(agreementMessage(intent, plan, { ...intent.identity, now: generated }), { field: 'agreement' });
  }
});

test('Page checks canonical DEM within the band and the payment ceiling independently', async () => {
  const { privateDeal, draft } = await fixture();
  for (const [centre, values] of [['2.1', ['1.6', '2.4', '0', '1.9000000001', '1.90']], ['9007200', ['9007199.254740992']]]) {
    const intent = await prepare(privateDeal, (_, record) => { record.listing.pricing.bandCenter = amount(centre); });
    const plan = structuredClone(draft);
    plan.listingRef = intent.listing;
    privateDeal.plan = () => ok(plan);
    const sign = () => agreementMessage(intent, plan, { ...intent.identity, now: generated });
    plan.terms.price = amount(centre === '2.1' ? '1.7' : '9007199.254740991');
    assert.ok((await sign()).message);
    for (const value of values) {
      plan.terms.price = amount(value);
      await assert.rejects(sign(), { field: 'agreement' });
    }
  }
});

test('Page requires live adoption and ordered contributions bound to the accepted channel', async () => {
  const { intent, agreementHash, resolved, state } = await fixture();
  resolved.live = false;
  assert.equal((await intent.project(agreementHash)).ok, false);
  resolved.live = true;
  const signatures = resolved.agreement.signatures;
  for (const invalid of [{ ...signatures, length: 2 }, [...signatures].reverse(), [{ ...signatures[0], value: '' }, signatures[1]],
    [signatures[0], { ...signatures[1], algorithm: null }]]) {
    resolved.agreement.signatures = invalid;
    assert.deepEqual(await intent.project(agreementHash), { ok: false, code: 'agreement' });
  }
  resolved.agreement.signatures = signatures;
  resolved.rfqSession.channelId = 'other';
  assert.deepEqual(await intent.project(agreementHash), { ok: false, code: 'agreement' });
  assert.equal(state.received.length, 0);
});

test('Page keeps known refusal codes and holds uncertain projection outcomes without private text', async () => {
  const { privateDeal, intent, agreementHash, state, pay } = await fixture();
  const project = () => intent.project(agreementHash);
  assert.ok((await project()).ok);
  for (const code of ['late', 'offline', 'denied', 'busy', 'unknown']) {
    privateDeal.project = () => ({ ok: false, code, reason: 'private-marker' });
    assert.deepEqual(await project(), { ok: false, code });
  }
  privateDeal.project = () => { throw new Error('private-marker'); };
  assert.deepEqual(await project(), { ok: false, code: 'unknown' });
  privateDeal.project = () => { throw Object.assign(new Error('private-marker'), { code: 'offline' }); };
  assert.deepEqual(await project(), { ok: false, code: 'offline' });
  for (const code of ['stopped', 'late', 'expired', 'limits', 'denied', 'store', 'private-marker']) {
    privateDeal.resolve = () => ({ ok: false, code, reason: 'private-marker' });
    const expected = { ok: false, code: code === 'private-marker' ? 'changed' : code };
    assert.deepEqual(await project(), expected);
    assert.deepEqual(await pay(), expected);
  }
  assert.equal(state.signatures, 0);
});

test('Page checks Pay after verification at the same inclusive cutoff as the wallet guard, and a start keeps the longer one', async () => {
  const { intent, agreementHash, privateDeal, pay, state } = await fixture();
  assert.equal(PAYMENT_SIGN_MIN_LEFT_MS, 120000);
  assert.equal(PAYMENT_START_MIN_LEFT_MS, 420000);
  assert.ok((await intent.project(agreementHash)).ok);
  state.now = sessionEnd - PAYMENT_SIGN_MIN_LEFT_MS - 1;
  assert.ok((await intent.checkPayment(state.saved)).ok);
  state.now++;
  assert.ok((await pay()).ok);
  const verify = privateDeal.verifyCommitment;
  privateDeal.verifyCommitment = (...args) => { state.now++; return verify(...args); };
  assert.deepEqual(await pay(), { ok: false, code: 'late' });
  assert.equal(state.signatures, 1);
});

test('Page checks original terms and canonical reservation even on a matching receipt', async () => {
  const { intent, agreementHash, privateDeal, pay, state } = await fixture();
  assert.ok((await intent.project(agreementHash)).ok);
  const changed = structuredClone(state.saved);
  changed.terms.buyer.accountId = 'acct_other';
  changed.termsHash = contentHash(changed.terms);
  assert.deepEqual(await pay(changed), { ok: false, code: 'changed' });
  for (const reservedMaximumOs of ['1899999999', '01900000000', '1'.repeat(79), 1900000000]) {
    const sellerReceipt = { agreementHash, reservedMaximumOs };
    privateDeal.verifyCommitment = () => ok(sellerReceipt);
    assert.deepEqual(await pay({ ...state.saved, sellerReceipt }), { ok: false, code: reservedMaximumOs === '1899999999' ? 'budget' : 'commitment' });
  }
  assert.equal(state.signatures, 0);
});

const operation = { ...view, accountId: terms.buyer.accountId };
const routeContext = (route, options) => client.resolveDemDeliveryBuyerContext(
  client.createDemDeliveryContextRouteCaller({ authority: 'TEST-page' }),
  { operation, listing, buyerBundle, writable: () => true, route, ...options });

test('Fixed context checks the purchase before sending without a Listing', async () => {
  const fixed = { ...operation, terms: { ...terms, price: { ...price, amountOs: '1900000000' } } };
  const result = await routeContext(assert.fail, { operation: fixed, listing: null, generatedAt: generated, writable: () => 'purchase is cancelled' });
  assert.deepEqual(result, { disposition: 'indeterminate', reason: 'DEM delivery context route not sent: purchase is cancelled' });
  const capability = client.createDemDeliveryContext({ authority: 'TEST-page', resolveBuyer: assert.fail, resolveSeller: assert.fail });
  const missing = await client.resolveDemDeliverySellerContext(capability, { jobId, listing: null, generatedAt: generated, buyerBundle });
  assert.equal(missing.disposition, 'indeterminate');
});

test('Page preserves local route errors and classifies seller refusals without private text', async () => {
  const stop = new Error('stop');
  await assert.rejects(routeContext(() => { throw stop; }), error => error === stop);
  for (const [error, kind] of [
    [new SellerRefusedError('peer_unknown_job', 'private-marker', 404), 'definite-refusal'],
    [new SellerRefusedError('context_job_closed', 'private-marker', 409, 'failed-bootstrap'), 'failed-bootstrap'],
    [new SellerUnavailableError('private-marker'), 'held'],
  ]) {
    const result = await routeContext(() => { throw error; });
    assert.equal(bootstrapOutcomeOf(result).kind, kind);
    assert.equal(result.reason, 'Check the saved job.');
    assert.doesNotMatch(JSON.stringify(result), /private-marker/);
  }
});

test('Page keeps the Vet outcome and legacy code while omitting seller text', async () => {
  const refusal = { disposition: 'rejected', reason: 'private-marker', code: 'party_vet_non_pass', errorClass: 'permanent' };
  const result = await routeContext(() => refusal);
  assert.equal(bootstrapOutcomeOf(result).kind, 'vet-non-pass');
  assert.deepEqual(result, { ...refusal, reason: 'Check the saved job.' });
  assert.equal((await routeContext(() => ({ ...refusal, extra: true }))).disposition, 'indeterminate');
  const code = 'legacy_party_vet_state_missing';
  assert.deepEqual(await routeContext(() => ({ disposition: 'absent', code })), { disposition: 'absent', code, reason: 'Check the saved job.' });
});

test('Page rejects priced context requests before calling a resolver', async () => {
  let calls = 0;
  const resolveSeller = () => { calls++; };
  const capability = client.createDemDeliveryContext({ authority: 'TEST-page', resolveBuyer: assert.fail, resolveSeller });
  const invalid = { ...listing, pipeline: listing.pipeline.slice(1) };
  for (const options of [{ generatedAt: 0 }, { listing: invalid }]) {
    const result = await client.resolveDemDeliverySellerContext(capability, { jobId, listing, buyerBundle, ...options });
    assert.equal(result.disposition, 'rejected');
    assert.equal((await routeContext(resolveSeller, options)).disposition, 'rejected');
  }
  assert.equal(calls, 0);
});

test('Page sends the selected context fields and checks the exact echo and unpriced input', async () => {
  const capability = client.createDemDeliveryContextRouteCaller({ authority: 'TEST-page' });
  let reply = answer;
  const requests = [];
  const read = () => client.resolveDemDeliveryBuyerContext(capability, { operation: { ...view, accountId: terms.buyer.accountId }, listing, buyerBundle,
    writable: () => true, route(body) { requests.push(body); return reply; } });
  assert.deepEqual((await read()).input, input);
  assert.deepEqual(requests, [{ scope, buyerIdentityBundle: buyerBundle }]);
  for (const change of [v => v.scope.price = price, v => v.input.generatedAt = generated, v => v.input.payoutBindings[0].payeeAddress = wallet]) {
    reply = structuredClone(answer);
    change(reply.value);
    assert.equal((await read()).disposition, 'rejected');
  }
  reply = { disposition: 'rejected', reason: 'private-marker' };
  assert.equal((await read()).reason, 'Check the saved job.');
});

test('Page party contexts omit generation time and bind the seller payout in both consumers', async () => {
  const { privateDeal } = await fixture();
  for (const consumer of [client, host]) {
    const requests = [];
    const reply = structuredClone({ disposition: 'present', value: { input, vetRequirements: [] } });
    const capability = consumer.createDemDeliveryContext({ authority: 'TEST-page', vetMode: 'tp1-g3-orchestrator', resolveBuyer: () => null,
      resolveSeller(request) { requests.push(request); return reply; } });
    const read = () => consumer.resolveDemDeliverySellerContext(capability, { jobId, listing, buyerBundle, privateDeal });
    assert.deepEqual((await read()).input, input);
    assert.deepEqual(requests, [{ jobId, listingPin: pin, buyerIdentityBundle: buyerBundle }]);
    if (consumer === host) {
      const missing = await host.resolveDemDeliverySellerContext(capability, { jobId, listing, buyerBundle });
      assert.equal(missing.disposition, 'rejected');
      assert.equal(requests.length, 1);
      reply.value.input.generatedAt = 0;
      assert.equal((await read()).disposition, 'rejected');
      delete reply.value.input.generatedAt;
    }
    reply.value.input.payoutBindings[0].payeeAddress = wallet;
    assert.equal((await read()).disposition, 'rejected');
  }
});

function planned(privateDeal, stored = answer, bodyScope = scope, completedScope = scope) {
  const read = createPlannedAgreementReader({ listing, privateDeal, admissionRecord: () => ({ jobId, buyer, seller }),
    completedOutcomeOf: () => ({ status: 200, text: canonicalize(stored) }), revalidate: async () => {},
    records: { completedScope: () => completedScope, retainedBody: () => ({ scope: bodyScope, buyerIdentityBundle: buyerBundle }) } });
  return read({ jobId });
}

test('Planned reader requires all three scopes and a range Listing', async () => {
  const { privateDeal } = await fixture();
  const other = { ...scope, payee: wallet };
  for (const result of [
    await planned(privateDeal, answer, other), await planned(privateDeal, answer, scope, other),
    await planned(privateDeal, { ...answer, value: { ...answer.value, scope: other } }),
    await planned(privateDeal, { ...answer, value: null }), await planned(privateDeal, { ...answer, value: { input } }),
  ]) {
    assert.equal(result.kind, 'absent');
    assert.equal(result.cause.code, 'context_binding_mismatch');
  }
  const changed = structuredClone(answer);
  changed.value.input.verifiedListing.listing.pipeline.shift();
  assert.equal((await planned(privateDeal, changed)).kind, 'absent');
});

test('Uncertain private reads hold the seller context and the planned Agreement', async () => {
  const { privateDeal } = await fixture();
  const capability = host.createDemDeliveryContext({ authority: 'TEST-page', vetMode: 'tp1-g3-orchestrator', resolveBuyer: assert.fail,
    resolveSeller: () => ({ disposition: 'present', value: { input, vetRequirements: [] } }) });
  const fail = () => { throw new Error('private-marker'); };
  for (const change of [{ resolve: () => ({ ok: false, code: 'store' }) }, { resolve: fail }, { boundAgreementHashOf: fail }]) {
    const deal = { ...privateDeal, ...change };
    const result = await planned(deal);
    assert.deepEqual(result, { kind: 'unavailable', cause: { code: 'operation_uncertain', status: 503, message: 'Check the saved job.' } });
    const context = await host.resolveDemDeliverySellerContext(capability, { jobId, listing, buyerBundle, privateDeal: deal });
    assert.deepEqual(context, { disposition: 'indeterminate', reason: 'Check the saved job.' });
  }
  assert.equal((await planned({ ...privateDeal, boundAgreementHashOf: () => null })).kind, 'absent');
});

test('Page and planned reader use the same local final and retained Vet references on every read', async () => {
  const { privateDeal, agreement, agreementHash, resolved } = await fixture();
  resolved.live = false;
  assert.deepEqual(await planned(privateDeal), { kind: 'present', agreement, retained: { jobId, buyer, seller, agreementHash } });
  const stored = structuredClone(answer);
  stored.value.input.seller.vetRecordRef.contentHash = sha256Hex('other');
  assert.equal((await planned(privateDeal, stored)).kind, 'absent');
  privateDeal.resolve = () => { throw new Error('private-marker'); };
  const failed = await planned(privateDeal);
  assert.equal(failed.kind, 'unavailable');
  assert.doesNotMatch(JSON.stringify(failed), /private-marker/);
});

const privatePriceMessage = 'This record is marked as part of a price discussion. This attempt did not write it to the public network. Check the purchase status.';

test('Page Agreements remain private at the storage bridge', async () => {
  const { agreement } = await fixture();
  await assert.rejects(readClaimedAgreementCreate({}, { artifactKind: 'Agreement', artifact: agreement }, {}),
    { code: 'invalid', message: privatePriceMessage });
});

test('Range Agreement CREATE stops before the bridge requests a write', async t => {
  const { agreement } = await fixture();
  const { pins } = JSON.parse(readFileSync(new URL('./fixtures/sr2-public-creates.json', import.meta.url)));
  const { network, endpoint, transportAuthority } = pins;
  const context = { network, endpoint, transportAuthority, connectionId: 'TEST-page' };
  let calls = 0;
  const unexpected = () => { calls++; assert.fail('Unexpected write or network request'); };
  const sign = t.mock.fn(unexpected), access = t.mock.fn(unexpected), transport = t.mock.fn(unexpected);
  const journal = { get: access, put: access, entries: access, withWalletLock: access };
  const sourceCapability = createDevnetAgreementTransport({
    boundary: readOnlyBoundary, expected: pins, now: () => generated, fetchImpl: transport, journal,
    transportOwner: { getContext: () => context, acquireConnectionFence: () => ({ context, release() {} }) },
  });
  try {
    const config = { network, rpcUrl: endpoint, journal, sourceCapability, now: () => generated };
    const bridge = createDemosSr2WalletBridge({ ...config, signer: { claim: buyer, sign },
      fetchImpl: transport, walletFactory: () => ({ request: sign, getPublicAccount: () => ({ address: wallet }),
        getWriteProfile: () => ({ profile: DEVNET_AGREEMENT_PROFILE, network, transactionKinds: [DEVNET_AGREEMENT_KIND] }) }) });
    await assert.rejects(bridge.anchor({ artifactKind: 'Agreement', artifact: agreement, writer: buyer, logicalAddress: 'dacs3:agreement:' + jobId }),
      { code: 'invalid', message: privatePriceMessage });
    const typed = { ...agreement, artifactType: 'Agreement' };
    for (const record of [
      { artifact: typed },
      { artifact: agreement, artifactKind: 'SettlementEvidence' },
      { artifact: typed, artifactKind: 'Deliverable' },
    ]) {
      const input = { ...record, writer: buyer, logicalAddress: 'dacs3:agreement:' + jobId };
      // A record sent as settlement evidence is refused for its form, before its content is read.
      const refusal = { code: 'invalid', message: record.artifactKind === 'SettlementEvidence' ? 'SettlementEvidence must be a stable signed record' : privatePriceMessage };
      await assert.rejects(readClaimedAgreementCreate(config, input, {}), refusal);
      await assert.rejects(bridge.anchor(input), refusal);
      await assert.rejects(bridge.resume(input), refusal);
      await assert.rejects(createPathOf(bridge).observe('plan', input), refusal);
      await assert.rejects(bridge.retireDenied(input), refusal);
      assert.equal(sign.mock.callCount(), 0);
      assert.equal(access.mock.callCount(), 0);
      assert.equal(transport.mock.callCount(), 0);
    }
    assert.equal(calls, 0);
  } finally { await sourceCapability.close(); }
});
