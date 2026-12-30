import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { canonicalize, compositeVerificationAddress, contentHash, identityBundleHash, isPayeeBoundAgreementDocument, sha256Hex } from '@kynesyslabs/dacs';
import { publishListingStage, readListingPublication, validateListingStageRecord } from '../src/cli/listing-publication-record.mjs';
import { resolveProducerReportSize } from '../src/cli/service-producer.mjs';
import { assertListingFitsStorage, buildUnsignedIdentityBundle, listingSigningMessage, signedListingBytes } from '../src/dacs/listing.mjs';
import { MAX_STORAGE_ARTIFACT_BYTES } from '../src/dacs/wallet-transactions.mjs';
import { createDevnetPurchasedReportProducer, purchasedReportSize } from '../src/devnet-demo/deliverable.mjs';
import { config, draftInput, seller, stageFields } from './helpers/range-listing.mjs';

const listingId = 'text';
const disagree = { code: 'listing_records_disagree' };

test('Range intent requires the normalized band and valid product terms in stage one alone', () => {
  const [intent] = stageFields();
  const record = { format: 'dacs-seller-listing-stage/v1', stage: 1, listingId, ...intent };
  const { terms } = record;
  const validate = changes => validateListingStageRecord({ ...record, terms: { ...terms, ...changes } });
  assert.deepEqual(validate({}), record);
  const unsized = structuredClone(record);
  delete unsized.terms.expectedSizeBytes;
  assert.equal(validateListingStageRecord(unsized), unsized);
  for (const field of Object.keys(terms.band)) {
    const band = { ...terms.band };
    delete band[field];
    assert.throws(() => validate({ band }), TypeError, field);
  }
  for (const change of [{ minPct: -1 }, { minPct: 100 }, { maxPct: -1 }, { maxPct: '1' }, { maxTurns: 1 }, { maxTurns: 5 },
    { timeoutSec: 59 }, { timeoutSec: 14401 }, { timeoutSec: null }, { rfqInitiator: 'seller' }, { channelSubnet: 'extra' },
    ...[{ amount: 2.5 }, { amount: '2.50' }, { currency: 'USD' }, { unit: 'item' }].map(value => ({ bandCenter: { ...terms.band.bandCenter, ...value } }))]) {
    assert.throws(() => validate({ band: { ...terms.band, ...change } }), TypeError);
  }
  for (const change of [{ band: null }, { priceDem: '2' }, { other: true }, { expectedSizeBytes: 0 },
    { expectedSizeBytes: 1.5 }, { expectedSizeBytes: Number.MAX_SAFE_INTEGER + 1 }, { deadlineSecAfterCommit: 9007199254741 },
    { seller: 'other' }, { listingId: 'other' }]) assert.throws(() => validate(change), TypeError);
});

test('Stage one requires a terms record before checking the price form', () => {
  const [intent] = stageFields();
  const record = { format: 'dacs-seller-listing-stage/v1', stage: 1, listingId, ...intent };
  for (const terms of [null, undefined]) {
    assert.throws(() => validateListingStageRecord({ ...record, terms }), { name: 'TypeError', message: 'Listing stage 1 holds invalid values' });
  }
  delete record.terms;
  assert.throws(() => validateListingStageRecord(record), /closed record/);
});

async function directory(t) {
  const dir = await mkdtemp(join(tmpdir(), 'range-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

// A newly published Listing has no session. Keep the intent and both copies of its identity in sync.
function publicationFields(claims = []) {
  const fields = stageFields(config(), claims);
  const [intent, , { draft }, , published] = fields;
  const { bundle, bundleHash, message } = buildUnsignedIdentityBundle({
    address: seller.split(':').at(-1), presentedAt: intent.presentedAt, claims,
  });
  Object.assign(intent, { unsignedIdentityBundle: bundle, bundleHash, message });
  draft.seller.identity = { ...bundle, presentation: draft.seller.identity.presentation };
  published.contentHash = contentHash(published.listing);
  return fields;
}

function fixtureVerifier(t, [intent, presentation, { draft }, { signature }]) {
  const expected = new Map([[intent.message, presentation.presentationSignature], [listingSigningMessage(draft), signature.value]]);
  const verify = t.mock.method(crypto, 'verify', (algorithm, bytes, _public, value) =>
    algorithm === null && expected.get(Buffer.from(bytes).toString('utf8')) === value.toString('base64url'));
  syncBuiltinESMExports();
  t.after(() => { verify.mock.restore(); syncBuiltinESMExports(); });
}

test('Five stops preserve each range prefix and check its presentation, full draft, signature and published bytes', async t => {
  const fields = publicationFields();
  fixtureVerifier(t, fields);
  const dir = await directory(t);
  const read = () => readListingPublication(dir, listingId);
  const files = ['1-intent', '2-presentation', '3-draft', '4-listing-signature', '5-published'];
  const records = [];
  for (const [index, stage] of fields.entries()) {
    const saved = await publishListingStage(dir, listingId, index + 1, stage);
    records.push(saved);
    assert.deepEqual(await read(), records);
    const path = join(dir, 'listing', listingId, files[index] + '.json');
    const original = await readFile(path);
    assert.deepEqual(await publishListingStage(dir, listingId, index + 1, stage), saved);
    assert.deepEqual(await readFile(path), original);
    const altered = structuredClone(saved);
    if (index === 0) delete altered.terms.band.timeoutSec;
    if (index === 1) altered.presentationSignature = fields[3].signature.value;
    if (index === 2) altered.draft.validity.notAfter += 1;
    if (index === 3) altered.signature.value = fields[1].presentationSignature;
    if (index === 4) {
      altered.listing.offering.title = 'Another report';
      altered.contentHash = contentHash(altered.listing);
    }
    await writeFile(path, JSON.stringify(altered));
    await assert.rejects(read, disagree, files[index]);
    await writeFile(path, original);
  }
  const changed = structuredClone(fields[0]);
  changed.terms.band.maxTurns = 2;
  await assert.rejects(publishListingStage(dir, listingId, 1, changed), { code: 'listing_stage_conflict' });
  assert.deepEqual(await read(), records);
  const adopted = await directory(t);
  const saved = await publishListingStage(adopted, listingId, 5, { ...fields[4], origin: 'adopted' });
  assert.deepEqual(await readListingPublication(adopted, listingId), [saved]);
});

async function rejectStages(t, stages) {
  const dir = await directory(t);
  for (const [index, fields] of stages.entries()) {
    if (fields) await publishListingStage(dir, listingId, index + 1, fields);
  }
  await assert.rejects(readListingPublication(dir, listingId), disagree);
}

test('Range stages preserve the seller’s additional credential claim through publication', async t => {
  const claim = { ref: 'cci-web2:twitter:report' };
  const fields = publicationFields([claim]);
  fixtureVerifier(t, fields);
  const dir = await directory(t);
  for (const [index, stage] of fields.entries()) await publishListingStage(dir, listingId, index + 1, stage);
  const stages = await readListingPublication(dir, listingId);
  const expected = [{ ref: seller }, claim];
  assert.deepEqual(stages[0].unsignedIdentityBundle.claims, expected);
  assert.deepEqual(stages[2].draft.seller.identity.claims, expected);
  assert.deepEqual(stages[4].listing.seller.identity.claims, expected);
});

test('The stored range presentation signature must match the attached base64url text', async t => {
  const fields = stageFields();
  fixtureVerifier(t, fields);
  const presentationSignature = Buffer.from(fields[1].presentationSignature, 'base64url').toString('hex');
  await rejectStages(t, [fields[0], { presentationSignature }]);
});

test('The saved draft and published Listing must each match the price form of the intent', async t => {
  const range = stageFields(), fixed = stageFields(config({ priceDem: '2.5' }));
  fixtureVerifier(t, range);
  for (const [first, other] of [[range, fixed], [fixed, range]]) {
    await rejectStages(t, [first[0], first[1], other[2]]);
    await rejectStages(t, [...first.slice(0, 4), other[4]]);
  }
});

test('Range stages must be consecutive and the fourth stage must name the draft seller', async t => {
  const fields = stageFields();
  fixtureVerifier(t, fields);
  await rejectStages(t, [fields[0], undefined, fields[2]]);
  const signature = { ...fields[3].signature, signer: 'did:demos:agent:' + '34'.repeat(32) };
  await rejectStages(t, [...fields.slice(0, 3), { signature }]);
});

test('Range storage accepts the exact signed Listing and stage limits and rejects one more byte', async t => {
  const [intent, , { draft }] = stageFields();
  draft.offering.category += 'a'.repeat(MAX_STORAGE_ARTIFACT_BYTES - await signedListingBytes(draft));
  assert.equal(await signedListingBytes(draft), MAX_STORAGE_ARTIFACT_BYTES);
  await assertListingFitsStorage(draft);
  draft.offering.category += 'b';
  await assert.rejects(assertListingFitsStorage(draft), { code: 'listing_too_large' });
  const dir = await directory(t);
  const saved = await publishListingStage(dir, listingId, 1, intent);
  const path = join(dir, 'listing', listingId, '1-intent.json');
  const bytes = JSON.stringify(saved).padEnd(131072);
  await writeFile(path, bytes);
  assert.deepEqual(await readListingPublication(dir, listingId), [saved]);
  await writeFile(path, bytes + ' ');
  await assert.rejects(readListingPublication(dir, listingId), disagree);
});

const sizeOf = (settings, produce) => resolveProducerReportSize(settings, seller, 1,
  createDevnetPurchasedReportProducer({ producer: seller, produce }));

test('Fixed delivery samples produce the exact canonical reports at the declared size', () => {
  const settings = { ...config({ priceDem: '2.50' }), service: { kind: 'text-module', expectedSizeBytes: 587 } };
  const produce = createDevnetPurchasedReportProducer({ producer: seller, produce: () => 'report' });
  const reports = [];
  // The pinned reports size a previously published Listing whose identity includes a session nonce.
  const identity = draftInput.identityBundle;
  const size = resolveProducerReportSize(settings, seller, 1, input => {
    const report = produce(input);
    reports.push(report);
    return report;
  }, { identity });
  assert.equal(size, 587);
  assert.equal(sha256Hex(canonicalize(reports)), 'd2fb63bab5c0dfccee0feb9c24177666fde78c4b26862b8d6ec2001498370e77');
});

test('Two module probes use the exact lower and upper RFQ prices with each sample’s own Agreement and deadline', () => {
  const settings = { ...config(), service: { kind: 'text-module' } };
  const probes = [];
  const size = sizeOf(settings, input => { probes.push(input); return 'report'; });
  assert.equal(size, purchasedReportSize(settings.listing, 1, 'report'));
  assert.deepEqual(probes.map(({ agreement }) => agreement.terms.price.amount), ['2', '2.8', '2', '2.8']);
  assert.equal(probes.at(-1).listing.offering.deliverable.expectedSizeBytes, size);
  assert.notEqual(probes[0].agreement.jobId, probes[1].agreement.jobId);
  for (const [index, { agreement, listing }] of probes.entries()) {
    assert.ok(isPayeeBoundAgreementDocument(agreement));
    assert.deepEqual(agreement.listingRef, { listingId, version: 1, contentHash: contentHash(listing) });
    assert.equal(agreement.derivedFromPattern, 'rfq');
    const { subnet, lastMessageHash } = agreement.derivedFromChannel;
    assert.match(subnet, /^[a-f0-9]{64}$/);
    assert.match(lastMessageHash, /^[a-f0-9]{64}$/);
    assert.notEqual(subnet, lastMessageHash);
    const generatedAt = [1700000060000, 1800123516000][index % 2];
    assert.equal(agreement.generatedAt, generatedAt);
    assert.equal(agreement.terms.deadline, generatedAt + 21600000);
    assert.equal(agreement.terms.price.currency, 'DEM');
    assert.deepEqual(agreement.terms.rail, listing.acceptedRails[0]);
    assert.deepEqual(agreement.terms.payoutBindings, [{ railId: 'demos-native:DEM', phaseIndex: 2, payeeAddress: '0x' + '12'.repeat(32) }]);
    const { deliverable } = listing.offering;
    assert.deepEqual(agreement.terms.deliverable, { deliverableType: deliverable.kind, schemaUrl: deliverable.schemaUrl, hash: sha256Hex(canonicalize(deliverable)) });
    assert.equal(agreement.parties[1].bundleHash, identityBundleHash(listing.seller.identity));
    assert.deepEqual(agreement.parties.map(party => party.role), ['buyer', 'seller']);
    for (const [i, party] of agreement.parties.entries()) {
      assert.equal(party.vetRecordRef.anchor.locator, compositeVerificationAddress(agreement.jobId, party.primaryClaim));
      assert.equal(party.vetRecordRef.signer, seller);
      assert.equal(agreement.signatures[i].party, party.primaryClaim);
    }
  }
});

test('Sizing uses the exact upper price one OS above the payment limit', () => {
  const settings = { ...config(), service: { kind: 'text-module' } };
  const upper = '9007199.254740992';
  Object.assign(settings.listing.band, { bandCenter: { amount: upper, currency: 'DEM' }, minPct: 10, maxPct: 0 });
  const prices = [];
  assert.equal(sizeOf(settings, ({ agreement }) => { prices.push(agreement.terms.price.amount); return 'x'; }),
    purchasedReportSize(settings.listing, 1, 'x'));
  assert.deepEqual(prices, ['8106479.329266893', upper]);
});

test('Every range sample deadline must fit before the service runs', () => {
  const settings = { ...config(), service: { kind: 'text-module' } };
  for (const seconds of [9_005_499_254_680, 9_007_199_254_741]) {
    settings.listing.deadlineSecAfterCommit = seconds;
    let calls = 0;
    assert.throws(() => sizeOf(settings, () => { calls += 1; return 'x'; }),
      { code: 'seller_config_invalid', field: 'listing.deadlineSecAfterCommit' });
    assert.equal(calls, 0);
  }
});

test('Range sizing checks unequal probes, fallback, mismatch, convergence, invalid reports, async results and overflow', () => {
  const settings = { ...config(), service: { kind: 'text-module' } };
  const unequal = ({ agreement }) => agreement.terms.price.amount;
  const required = { code: 'service_report_size_required', detail: 'size-varies' };
  assert.throws(() => sizeOf(settings, unequal), required);
  const minimum = purchasedReportSize(settings.listing, 1, 'x');
  assert.throws(() => sizeOf(settings, ({ listing }) => listing.offering.deliverable.expectedSizeBytes === minimum ? 'xx' : 'x'), required);
  settings.service.expectedSizeBytes = minimum;
  assert.equal(sizeOf(settings, unequal), minimum);
  assert.equal(sizeOf(settings, () => { throw new Error('sample'); }), minimum);
  assert.throws(() => sizeOf(settings, () => 'xx'), { code: 'service_report_size_mismatch' });
  assert.throws(() => sizeOf(settings, () => ''), { code: 'service_report_invalid' });
  assert.throws(() => sizeOf(settings, async () => 'x'), { code: 'service_module_async' });
  settings.listing.deadlineSecAfterCommit = 9007199254740;
  let calls = 0;
  assert.throws(() => sizeOf(settings, () => { calls += 1; return 'x'; }), { code: 'seller_config_invalid', field: 'listing.deadlineSecAfterCommit' });
  assert.equal(calls, 0);
});
