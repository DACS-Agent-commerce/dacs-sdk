import assert from 'node:assert/strict';
import test from 'node:test';

// The fixed stage vector uses the two-sided Listing identity without a session nonce.
await import('../../../test/wire/privateProfile.mjs');
const { sha256Hex } = await import('@kynesyslabs/dacs');
const { inspectListingTerms } = await import('@kynesyslabs/dacs/wire');
const { differingListingTerms, listingTermsFromConfig, listingTermsFromListing, parseSellerConfig } = await import('../src/cli/config.mjs');
const { buildListingDraft, listingSigningMessage, purchaseSupport } = await import('../src/dacs/listing.mjs');
const { listingPin } = await import('../src/dacs/purchase-protocol.mjs');
const { band, config, draftInput: legacyDraftInput, seller, stageFields } = await import('./helpers/range-listing.mjs');

const draftInput = structuredClone(legacyDraftInput);
delete draftInput.identityBundle.sessionNonce;
const draftFor = pricing => buildListingDraft({ ...config(pricing).listing, ...draftInput, publicEndpoint: config().publicOrigin });
const parse = settings => parseSellerConfig(Buffer.from(JSON.stringify(settings)));

test('A range draft defaults only omitted timing and buyer fields and stays outside seller configuration', () => {
  const settings = config();
  const fixed = config({ priceDem: '2.5' });
  assert.equal(parse(fixed).listing.priceDem, '2.5');
  assert.throws(() => parse(settings), { code: 'seller_config_invalid' });
  const short = band();
  delete short.timeoutSec;
  delete short.rfqInitiator;
  const terms = listingTermsFromConfig(config({ band: short }), seller);
  assert.deepEqual(terms.band, { ...short, timeoutSec: 600, rfqInitiator: 'buyer' });
  assert.ok(!Object.hasOwn(terms, 'priceDem'));
  const input = { ...terms };
  delete input.deadlineSecAfterCommit;
  const draft = buildListingDraft({ ...input, ...draftInput });
  assert.deepEqual(draft.terms, { deadlineSecAfterCommit: 3600, cancellationPolicy: 'pre-commit', transcriptDisclosurePolicy: 'none' });
  assert.deepEqual(draft.pipeline[0], { kind: 'negotiate-rfq', parameters: { maxTurns: 4, timeoutSec: 600, rfqInitiator: 'buyer' } });
  assert.deepEqual(inspectListingTerms(draftFor({ band: band() })), {
    kind: 'rfq', range: { lower: '2', upper: '2.8' }, initiator: 'buyer', maxTurns: 4, timeoutSec: 300,
  });
  assert.equal(purchaseSupport(draft).supported, false);
  for (const pricing of [{}, { band: null }, { priceDem: undefined, band: band() }, { priceDem: '2', band: band() },
    ...[{ timeoutSec: null }, { rfqInitiator: undefined }, { maxTurns: 5 }, { fixedPriceFallback: false },
      { bandCenter: { currency: 'DEM', amount: '2.50' } }, { minPct: 100 }].map(change => ({ band: { ...band(), ...change } }))]) {
    assert.throws(() => draftFor(pricing));
    assert.throws(() => listingTermsFromConfig(config(pricing), seller), { code: 'seller_config_invalid' });
  }
});

test('Range drafts require a title of 1 to 200 characters and a public HTTPS origin', () => {
  const input = { ...listingTermsFromConfig(config(), seller), ...draftInput };
  for (const change of [{ title: '' }, { title: 'x'.repeat(201) }, { publicEndpoint: 'https://seller.example.invalid/path' }]) {
    assert.throws(() => buildListingDraft({ ...input, ...change }), /Invalid price range or RFQ terms/);
  }
});

test('Range drafts and represented terms retain both upper ends one OS apart', () => {
  for (const amount of ['9007199.254740991', '9007199.254740992']) {
    const pricing = { band: { ...band(), bandCenter: { amount, currency: 'DEM' }, minPct: 10, maxPct: 0 } };
    const draft = draftFor(pricing);
    assert.equal(inspectListingTerms(draft).range.upper, amount);
    assert.deepEqual(listingTermsFromListing(draft).band, pricing.band);
    assert.deepEqual(listingTermsFromConfig(config(pricing), seller).band, pricing.band);
  }
});

test('Draft and config accept the maximum percentage at one OS and refuse larger or nonfinite percentages', () => {
  const limit = { ...band(), bandCenter: { amount: '0.000000001', currency: 'DEM' }, minPct: 0, maxPct: Number.MAX_SAFE_INTEGER };
  assert.equal(draftFor({ band: limit }).pricing.maxPct, Number.MAX_SAFE_INTEGER);
  assert.deepEqual(listingTermsFromConfig(config({ band: limit }), seller).band, limit);
  for (const value of [Number.MAX_SAFE_INTEGER + 1, 1e16, Infinity, NaN]) {
    for (const field of ['minPct', 'maxPct']) {
      const pricing = { band: { ...limit, [field]: value } };
      assert.throws(() => draftFor(pricing), /Invalid price range or RFQ terms/);
      assert.throws(() => listingTermsFromConfig(config(pricing), seller), { code: 'seller_config_invalid', field: 'listing.band' });
    }
  }
});

test('Range config names the delivery deadline when its milliseconds exceed the safe limit', () => {
  const settings = config();
  settings.listing.deadlineSecAfterCommit = 9_007_199_254_740;
  assert.equal(listingTermsFromConfig(settings, seller).deadlineSecAfterCommit, settings.listing.deadlineSecAfterCommit);
  settings.listing.deadlineSecAfterCommit += 1;
  assert.throws(() => listingTermsFromConfig(settings, seller), { code: 'seller_config_invalid', field: 'listing.deadlineSecAfterCommit' });
});

test('Only declared Listing fields enter the terms and draft from a constructed config', () => {
  for (const settings of [config(), config({ priceDem: '2.5' })]) {
    settings.service = { kind: 'text-module' };
    const expected = listingTermsFromConfig(settings, seller);
    Object.assign(settings.listing, { seller: 'other', extra: true, expectedSizeBytes: 123, credentialAges: 'other' });
    const terms = listingTermsFromConfig(settings, seller);
    assert.deepEqual(terms, expected);
    assert.deepEqual(buildListingDraft({ ...terms, ...draftInput }), buildListingDraft({ ...expected, ...draftInput }));
  }
});

test('Represented terms compare both price forms and every band field before report size', () => {
  const [intent, , { draft }, , { listing }] = stageFields();
  const terms = listingTermsFromListing(listing);
  assert.deepEqual(terms, intent.terms);
  const fixed = listingTermsFromConfig(config({ priceDem: '2.5' }), seller);
  assert.deepEqual(differingListingTerms(terms, fixed), ['band', 'priceDem']);
  assert.deepEqual(differingListingTerms(fixed, terms), ['priceDem', 'band']);
  const resized = { ...terms, expectedSizeBytes: terms.expectedSizeBytes + 1 };
  assert.deepEqual(differingListingTerms(terms, resized), ['expectedSizeBytes']);
  for (const [field, value] of Object.entries({ bandCenter: { amount: '3', currency: 'DEM' }, minPct: 5, maxPct: 1.5,
    maxTurns: 3, timeoutSec: 60, rfqInitiator: 'seller' })) {
    assert.deepEqual(differingListingTerms(terms, { ...resized, band: { ...band(), [field]: value } }), ['band']);
  }
  for (const mutate of [
    copy => { delete copy.pipeline[0].parameters.rfqInitiator; },
    copy => { copy.pipeline[0].parameters.fixedPriceFallback = false; },
    copy => { copy.terms.transcriptDisclosurePolicy = 'encrypted-anchored-recommended'; },
    copy => { copy.pipeline[2].parameters.rail = 'other'; },
    copy => { copy.buyerRequirement.preferredPresentation = 'other'; },
  ]) {
    const copy = structuredClone(draft);
    mutate(copy);
    assert.throws(() => listingTermsFromListing(copy), { code: 'listing_terms_unrecognized' });
  }
});

test('Fixed bytes cover the draft, signing message, signature, pin, stage fields and price verdict', () => {
  const stages = stageFields(config({ priceDem: '2.50' }));
  const { draft } = stages[2], { listing } = stages[4];
  const hash = '518eb8307c0077606e884c64c3a45fe3d1aabc869f2493f0a1c7cb2b4687711c';
  assert.equal(sha256Hex(JSON.stringify(draft)), '7833bb20a459847e46c5320b76f6590b584b1010db839d71f2967cb0228cc65e');
  assert.equal(listingSigningMessage(draft), 'dacs-listing:v1:' + hash);
  assert.equal(listing.signature.value, Buffer.alloc(64, 2).toString('base64url'));
  assert.deepEqual(listingPin(listing), { listingId: 'text', version: 1, contentHash: hash });
  assert.equal(sha256Hex(JSON.stringify(stages)), 'b2999deb8dc06c70ee64d14b13da8a43d391d836d59934d209b351931d9abb12');
  assert.deepEqual(purchaseSupport(listing), { supported: true, reasons: [], payee: '0x' + '12'.repeat(32),
    price: { amount: '2.5', currency: 'DEM', amountOs: '2500000000' } });
});
