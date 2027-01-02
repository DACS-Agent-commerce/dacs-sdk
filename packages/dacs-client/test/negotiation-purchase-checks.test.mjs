import assert from 'node:assert/strict';
import test from 'node:test';
import { registerHooks } from 'node:module';
import { talkedOrders, usePriceTalks } from './helpers/talked-order.mjs';

// The source keeps price talks off. Only this file's copy in memory turns them on.
usePriceTalks();
const { contentHash } = await import('@kynesyslabs/dacs');
const { DACS_SELLER_HTTP_PATHS } = await import('@kynesyslabs/dacs/wire');
const { adoptedProjection, commitmentFields, retainedDeal } = await import('../src/dacs/rfq-purchase-checks.mjs');
const { end, generatedAt, iso, jobId, payee, projection, seller } = await import('./helpers/rfq-buyer.mjs');
const { chain, prepared: plainPrepared, sellerAnswer } = await import('./helpers/negotiation-purchase.mjs');
const { publicSignedCreatesFor } = await import('../../dacs-seller/src/dacs/public-signed-creates.mjs');
// Every order here is a talked one, with the kind, the party check and the host of the product.
const talk = await talkedOrders();
const prepared = (t, options) => plainPrepared(t, { ...options, talk });

const hook = registerHooks({ resolve(specifier, parent, next) {
  if (!parent.parentURL.endsWith('/buyer-chain-readback.mjs?retained')) return next(specifier, parent);
  const stub = {
    './purchase-protocol.mjs': 'export const commitmentVerifier = () => "valid";',
    '../wallet/devnet-native-transport.mjs': 'export const isDevnetAgreementTransport = () => true;',
  }[specifier];
  if (!stub) return next(specifier, parent);
  const source = 'export * from ' + JSON.stringify(next(specifier, parent).url) + '; ' + stub;
  return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) };
} });
const { createBuyerChainReadback } = await import('../src/dacs/buyer-chain-readback.mjs?retained').finally(() => hook.deregister());

test('Retained terms and evidence identify one adopted purchase after the session ends', async t => {
  const w = prepared(t);
  assert.equal((await w.project(projection)).ok, true);
  const row = w.read(), p = row.state.protocol, answer = sellerAnswer(row);
  assert.deepEqual(adoptedProjection(row), projection);
  assert.equal(retainedDeal(row), null);
  const committedAt = generatedAt + 1000;
  p.commitment = { ...commitmentFields(row, answer, committedAt), verifiedAt: iso(end + 1) };
  p.sellerReceipt = answer.sellerReceipt;
  assert.deepEqual(retainedDeal(row), p.agreement);
  for (const change of [
    q => { q.agreement.terms.price.amountOs = '1'; },
    q => { q.agreement.terms.rail = 'other'; },
    q => { q.agreement.terms.paymentPhaseIndex = 1; },
    q => { q.agreement.terms.deadline++; },
    q => { q.agreement.terms.payee = 'other'; },
    q => { q.agreement.ref = {}; },
    q => { q.agreement.artifact = {}; },
    q => { q.anchorWrite = {}; },
    q => { q.commitment.committedAt++; },
    q => { q.commitment.chain = 'other'; },
    q => { q.commitment.record.jobId = 'other'; },
    q => { q.commitment.anchorReceipt.writer = 'other'; },
    q => { q.sellerReceipt.agreementHash = 'other'; },
    q => { q.sellerReceipt.reservedMaximumOs = '1'; },
  ]) {
    const next = structuredClone(row);
    change(next.state.protocol);
    assert.equal(retainedDeal(next), null, String(change));
  }
  for (const change of [
    a => { a.receipt.blockRef.timestamp++; },
    a => { a.sellerReceipt.extra = true; },
    a => { a.projection = projection; },
    a => { a.publicSignedCreates = {}; },
    a => { a.commitment.record.pattern = 'fixed-price'; },
  ]) {
    const next = structuredClone(answer);
    change(next);
    assert.throws(() => commitmentFields(row, next, committedAt), /commitment/);
  }
});

test('The seller publishes exactly the three commitment fields for a negotiated price', async t => {
  const w = prepared(t);
  assert.equal((await w.project(projection)).ok, true);
  const row = w.read(), answer = sellerAnswer(row), address = answer.receipt.logicalAddress;
  const publish = publicSignedCreatesFor({ retainedSignedCreate: metadata => ({ content: { data: ['create', { metadata }] } }) });
  const route = DACS_SELLER_HTTP_PATHS.commitments;
  const sent = await publish(jobId, answer, route);
  assert.deepEqual(Object.keys(sent).sort(), ['commitment', 'receipt', 'sellerReceipt']);
  assert.equal(commitmentFields(row, sent, sent.commitment.committedAt).address, address);
  const fixed = { commitment: { record: { pattern: 'fixed-price' } } };
  assert.deepEqual(Object.keys((await publish(jobId, fixed, route)).publicSignedCreates), [address]);
});

test('Retained commitment time and storage coordinates follow the signed listing', async t => {
  const w = prepared(t, { duration: 86400 });
  assert.equal((await w.project({ ...projection, deadline: generatedAt + 86400000 })).ok, true);
  const row = w.read(), last = row.state.protocol.listing.validity.notAfter;
  assert.equal(commitmentFields(row, sellerAnswer(row, last), last).committedAt, last);
  assert.throws(() => commitmentFields(row, sellerAnswer(row, last + 1), last + 1), /commitment/);
  for (const change of [
    a => { a.commitment.record.createdAt = generatedAt - 1; },
    a => { a.receipt.substrate = 'other'; },
    a => { a.receipt.transactionRef.kind = 'other'; },
  ]) {
    const answer = sellerAnswer(row);
    change(answer);
    answer.receipt.contentHash = contentHash(answer.commitment.record);
    answer.commitment.anchorReceipt = structuredClone(answer.receipt);
    assert.throws(() => commitmentFields(row, answer, answer.commitment.committedAt), /commitment/, String(change));
  }
});

async function retained(t) {
  const w = prepared(t);
  assert.equal((await w.project(projection)).ok, true);
  const purchase = w.read(), p = purchase.state.protocol, answer = sellerAnswer(purchase);
  p.sellerReceipt = answer.sellerReceipt;
  p.commitment = { ...commitmentFields(purchase, answer, answer.commitment.committedAt), verifiedAt: iso(end) };
  const { record, nativeAddress, anchorTxRef, anchorReceipt, address } = p.commitment;
  const anchored = { record, nativeAddress, anchorTxRef, anchorReceipt };
  const hash = anchorTxRef.writeTxHash, artifactKind = 'FinalityCommitmentRecord';
  const metadata = { logicalAddress: address, artifactKind, contentHash: anchorReceipt.contentHash };
  const signedProjection = { hash, content: { from: payee, to: nativeAddress, data: ['create', { metadata, data: record }] } };
  const args = { purchase, listing: p.listing, seller, signedProjection };
  const state = { reads: 0, checks: 0, verdict: 'valid', kind: artifactKind };
  const sourceCapability = { pins: { chainIdentity: chain }, observeBinding() {} };
  const reader = {
    read() {
      state.reads++;
      return { status: 'present', artifactKind: state.kind, artifact: record, receipt: anchorReceipt };
    },
    verifyReceipt(input) {
      assert.deepEqual(input.receipt, anchorReceipt);
      state.checks++;
      return state.verdict;
    },
    verifyOfferedCommitment(input) {
      assert.deepEqual(input.artifact, record);
      state.checks++;
      return { verdict: state.verdict, txHash: hash, nativeAddress, artifactHash: anchorReceipt.contentHash };
    },
  };
  return { args, anchored, state, sourceCapability, api: createBuyerChainReadback({ sourceCapability, reader }) };
}

test('The retained purchase authenticates a fresh commitment without the Agreement body', async t => {
  const { api, args, anchored, state, sourceCapability } = await retained(t);
  const result = await api.readCommitment(args);
  assert.equal(result.status, 'verified', result.reason);
  assert.deepEqual(result.anchored, anchored);
  state.verdict = 'indeterminate';
  assert.equal((await api.readCommitment(args)).status, 'indeterminate');
  assert.equal(state.checks, 2);
  sourceCapability.pins.chainIdentity = 'other';
  assert.equal((await api.readCommitment(args)).status, 'indeterminate');
  assert.equal(state.reads, 2);
});

test('The offered tuple matches the retained commitment before a fresh receipt check', async t => {
  const { api, args, anchored, state } = await retained(t);
  const verify = input => api.verifyOfferedCommitment({ ...args, anchored, ...input });
  assert.equal(await verify(), 'valid');
  state.verdict = 'invalid';
  assert.equal(await verify(), 'invalid');
  const other = structuredClone(anchored);
  other.anchorReceipt.blockRef.timestamp++;
  assert.equal(await verify({ anchored: other }), 'indeterminate');
  assert.equal(await verify({ seller: 'other' }), 'indeterminate');
  assert.equal(state.checks, 2);
});

test('Delivery evidence requires the retained listing and seller before reading', async t => {
  const { api, args } = await retained(t);
  const listing = structuredClone(args.listing);
  listing.listingVersion++;
  for (const change of [{ listing }, { seller: 'other' }]) {
    const result = await api.readDeliveryEvidence({ ...args, ...change, signedProjection: undefined });
    assert.equal(result.status, 'indeterminate');
    assert.equal(result.pointer, undefined);
  }
});
