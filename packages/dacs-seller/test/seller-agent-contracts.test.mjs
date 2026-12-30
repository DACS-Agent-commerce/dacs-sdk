import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { canonicalize, contentHash, isListing } from '@kynesyslabs/dacs';
import { SellerAgentError, buildReport, canonicalSignature, proposalTimeProblem } from '../src/dacs/seller-agent.mjs';
import { canonicalSignature as anchorSignature } from '../src/dacs/fixture-anchors.mjs';
import { proposalTimeProblem as timeProblem } from '../src/dacs/seller-proposal-time.mjs';
import { agreementTerms } from '../src/dacs/purchase-protocol.mjs';
import { protocolFixture, JOB } from './helpers/protocol-fixture.mjs';

test('error contract preserves code, message and default or custom status', () => {
  for (const [status, expected] of [[undefined, 422], [503, 503]]) {
    const error = new SellerAgentError('test_refusal', 'specific cause', status);
    assert.ok(error instanceof Error);
    assert.equal(error.code, 'test_refusal');
    assert.equal(error.message, 'specific cause');
    assert.equal(error.status, expected);
  }
});
test('report contract binds the Agreement and Listing without mutating inputs', async () => {
  const { agreement, listing } = await protocolFixture();
  const input = { agreement, listing, settlementId: 'test-settlement' }, original = structuredClone(input);
  const report = buildReport(input);
  const { signature: _signature, signatures: _signatures, ...scope } = agreement;
  const expectedHash = createHash('sha256').update(canonicalize(scope)).digest('hex');
  assert.deepEqual(report, {
    reportVersion: '1', kind: 'dacs-chatgpt-plugin/fixture-test-report', jobId: JOB,
    agreementHash: expectedHash, listing: agreement.listingRef,
    title: listing.offering.title, settlementId: input.settlementId,
    body: [`Deterministic fixture report for job ${JOB}.`,
      `Listing ${listing.listingId}@v${listing.listingVersion}, price ${listing.pricing.price.amount} DEM.`,
      'SIMULATED offline fixture content; not a real market report.'],
  });
  assert.equal(JSON.stringify(buildReport(input)), JSON.stringify(report));
  assert.deepEqual(input, original);
  report.listing.contentHash = 'changed';
  assert.deepEqual(input, original);
});
test('report refuses malformed jobs before building output', async () => {
  const input = await protocolFixture();
  for (const jobId of [undefined, '', 'invalid', JOB.toLowerCase(), ` ${JOB}`]) {
    assert.throws(() => buildReport({ ...input, agreement: { ...input.agreement, jobId } }), { code: 'job_invalid' });
  }
});
test('report refuses a malformed Agreement with a coded error that keeps the cause', async () => {
  const input = await protocolFixture(), { agreement } = input;
  const change = (edit) => { const value = structuredClone(agreement); edit(value); return value; };
  for (const [label, malformed] of [
    ['no Listing pin', change((a) => { delete a.listingRef; })], ['no parties', change((a) => { delete a.parties; })], ['no buyer', change((a) => { a.parties = a.parties.filter((p) => p.role !== 'buyer'); })],
    ['no terms', change((a) => { delete a.terms; })], ['no payout', change((a) => { a.terms.payoutBindings = []; })],
    ['no price', change((a) => { delete a.terms.price; })], ['a price that is no amount', change((a) => { a.terms.price.amount = 'TEST'; })],
    ['a member JSON cannot hold', change((a) => { a.terms.TEST = 1n; })],
  ]) {
    assert.throws(() => buildReport({ ...input, agreement: malformed, settlementId: 'TEST' }), (error) => {
      assert.ok(error instanceof SellerAgentError, label);
      assert.deepEqual([error.code, error.status], ['agreement_invalid', 422], label);
      assert.ok(error.cause instanceof Error, label);
      return true;
    });
  }
});
test('report and terms copy only the known members of the Listing pin', async () => {
  const input = await protocolFixture();
  const agreement = { ...input.agreement, listingRef: { ...input.agreement.listingRef, TEST: 'extra' } };
  assert.deepEqual(buildReport({ ...input, agreement, settlementId: 'TEST' }).listing, input.agreement.listingRef);
  assert.deepEqual(agreementTerms(agreement).listing, input.agreement.listingRef);
});
test('report refuses a mismatched or malformed Listing', async () => {
  const input = await protocolFixture();
  for (const listing of [null, {}, { ...input.listing, offering: { ...input.listing.offering, title: 'substituted' } }]) {
    assert.throws(() => buildReport({ ...input, listing }), { code: 'listing_invalid' });
  }
});
test('report refuses a Listing signed by a signer the seller does not claim, though its content hash matches the pin', async () => {
  const input = await protocolFixture();
  const listing = { ...input.listing, signature: { ...input.listing.signature, signer: `did:demos:agent:${'b'.repeat(64)}` } };
  assert.equal(contentHash(listing), input.agreement.listingRef.contentHash);
  assert.equal(isListing(listing), false);
  assert.throws(() => buildReport({ ...input, listing }), { code: 'listing_invalid' });
});
test('report refuses an Agreement whose Listing pin names another ID or version', async () => {
  const input = await protocolFixture();
  for (const change of [{ listingId: 'other-offering' }, { version: 999 }, { listingId: undefined }, { version: String(input.agreement.listingRef.version) }]) {
    const agreement = { ...input.agreement, listingRef: { ...input.agreement.listingRef, ...change } };
    assert.throws(() => buildReport({ ...input, agreement }), { code: 'listing_invalid' });
  }
});
test('report refuses a settlement ID that is missing, empty, not a string or longer than the store binds', async () => {
  const input = await protocolFixture();
  for (const settlementId of [undefined, null, '', 7, { id: 'TEST' }, ['TEST'], 's'.repeat(513)]) {
    assert.throws(() => buildReport({ ...input, settlementId }), error => error instanceof SellerAgentError && error.code === 'settlement_invalid');
  }
  assert.equal(buildReport({ ...input, settlementId: 's'.repeat(512) }).settlementId.length, 512);
});
test("report prints the Agreement's own currency", async () => {
  const input = await protocolFixture();
  const agreement = structuredClone(input.agreement); agreement.terms.price.currency = 'TESTCOIN';
  assert.equal(buildReport({ ...input, agreement, settlementId: 'TEST' }).body[1],
    `Listing ${input.listing.listingId}@v${input.listing.listingVersion}, price ${agreement.terms.price.amount} TESTCOIN.`);
});
test('contract re-exports preserve module identity', () => {
  assert.equal(canonicalSignature, anchorSignature);
  assert.equal(proposalTimeProblem, timeProblem);
});
