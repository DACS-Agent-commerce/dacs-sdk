import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { usePriceTalks } from './helpers/price-talks.mjs';

// The fixed stage vector uses the two-sided Listing identity without a session nonce.
usePriceTalks();
const { sha256Hex } = await import('@kynesyslabs/dacs');
const { inspectListingTerms, parseRelay } = await import('@kynesyslabs/dacs/wire');
const { parseSellerConfigForInstallation, assertSellerConfigComplete, differingListingTerms, listingTermsFromConfig, listingTermsFromListing, parseSellerConfig } = await import('../src/cli/config.mjs');
const { SellerConfigError } = await import('../src/cli/config-error.mjs');
const { assertTp1ListingTerms } = await import('../src/cli/listing-publish.mjs');
const { main } = await import('../src/cli/main.mjs');
const { publishListingStage, unsignedListingIdentity } = await import('../src/cli/listing-publication-record.mjs');
const { buildListingDraft, listingSigningMessage, purchaseSupport } = await import('../src/dacs/listing.mjs');
const { listingPin, protocolSupport } = await import('../src/dacs/purchase-protocol.mjs');
const { installedRelays, negotiation } = await import('./helpers/range-installation.mjs');
const { offlinePublisher } = await import('./helpers/range-publisher.mjs');
const { band, config, draftInput: legacyDraftInput, seller, stageFields } = await import('./helpers/range-listing.mjs');

const draftInput = structuredClone(legacyDraftInput);
delete draftInput.identityBundle.sessionNonce;
const draftFor = pricing => buildListingDraft({ ...config(pricing).listing, ...draftInput, publicEndpoint: config().publicOrigin });
const installation = { installedRelays, sellerRelay: parseRelay };
// Retain the original numeric lexemes for the range precision cases.
const enabled = bytes => parseSellerConfigForInstallation(
  Buffer.from('{"negotiation":' + JSON.stringify(negotiation) + ',' + bytes.toString().slice(1)), installation,
);

const parse = settings => parseSellerConfig(Buffer.from(JSON.stringify(settings)));

async function directory(t) {
  const dir = await mkdtemp(join(tmpdir(), 'publish-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const tooLong = 'This price talk could take longer than a purchase may last. Use fewer turns, a shorter time per turn or a longer delivery time.';
const invalidBandReason = 'Give either priceDem or one complete band.';
const invalidBandNumbers = [['minPct', '1e-400'], ['maxPct', '9007199254740992'], ['maxTurns', '4.0000000000000001'],
  ['timeoutSec', '300.000000000000001']];

function bandStageOne(settings, sessionNonce) {
  const presentedAt = 1700000000000;
  const terms = listingTermsFromConfig(settings, seller);
  const { bundle, bundleHash, message } = unsignedListingIdentity(terms, { address: seller.split(':').at(-1), presentedAt, sessionNonce });
  return { listingVersion: 1, terms, presentedAt, notBefore: presentedAt - 60000, notAfter: presentedAt + 86400000,
    unsignedIdentityBundle: bundle, bundleHash, message };
}

test('SellerConfigError.bandReason explains band and talk-too-long refusals only', () => {
  assert.equal(SellerConfigError.bandReason('talk-too-long', 'listing.band'), tooLong);
  assert.equal(SellerConfigError.bandReason('seller_config_invalid', 'listing.band'), invalidBandReason);
  assert.equal(SellerConfigError.bandReason('seller_config_invalid', 'listing.band.maxTurns'), invalidBandReason);
  assert.equal(SellerConfigError.bandReason('seller_config_invalid', 'listing.priceDem'), undefined);
  assert.equal(SellerConfigError.bandReason('other', 'listing.band'), undefined);
});

test('Talk-too-long refuses with preview before any write or signature; a valid band is published without a session nonce', async t => {
  const withoutEffects = await offlinePublisher(t, { effects: false });
  const withEffects = await offlinePublisher(t);
  for (const [maxTurns, timeoutSec, deadline, accepted] of [
    [2, 895, 21600, true], [2, 896, 21600, false], [4, undefined, 6630, true], [4, undefined, 6629, false], [4, 300, 3600, false],
    [2, 295, 3600, true], [2, 296, 3600, false],
  ]) {
    const settings = config({ band: { ...band(), maxTurns, timeoutSec } });
    settings.listing.deadlineSecAfterCommit = deadline;
    const state = withoutEffects(await directory(t), settings);
    // Without the mocked effects a valid band ends where the real ones ask for deployment evidence, with its intent saved and unsigned.
    await assert.rejects(state.run(), accepted
      ? { code: 'listing_evidence_invalid' }
      : { code: 'talk-too-long', field: 'listing.band' });
    const kept = await state.read();
    assert.deepEqual(kept.map(record => record.stage), accepted ? [1] : []);
    assert.ok(kept.every(record => !Object.hasOwn(record.unsignedIdentityBundle, 'sessionNonce')));
    assert.equal(state.events.filter(event => event === 'identity').length, accepted ? 1 : 0);
    assert.deepEqual(state.events.filter(event => event === 'create' || event === 'presentation' || event === 'listing'), []);
    const preview = 'Centre 2.5 DEM. Offers from 2 to 2.8 DEM, including both ends. Buyer starts. '
      + `Up to ${maxTurns} turns, ${timeoutSec ?? 600} seconds per turn. Delivery time ${deadline.toLocaleString('en-US')} seconds. No price agreed.\n`
      + (deadline === 3600 ? 'That delivery time leaves at most 30 minutes for the talk.\n' : '');
    assert.equal(state.output, preview);
    if (accepted) {
      const mocked = withEffects(await directory(t), settings);
      await mocked.run();
      const saved = await mocked.read();
      assert.deepEqual(saved.map(record => record.stage), [1, 2, 3, 4, 5]);
      assert.equal(Object.hasOwn(saved[0].unsignedIdentityBundle, 'sessionNonce'), false);
      assert.deepEqual(saved[0].terms.band, { ...settings.listing.band, timeoutSec: timeoutSec ?? 600, rfqInitiator: 'buyer' });
      assert.equal(saved[1].presentationSignature, Buffer.alloc(64, 1).toString('base64url'));
      assert.deepEqual(saved[2].draft.pipeline[0], { kind: 'negotiate-rfq', parameters: { maxTurns, timeoutSec: timeoutSec ?? 600, rfqInitiator: 'buyer' } });
      assert.equal(Object.hasOwn(saved[2].draft.seller.identity, 'sessionNonce'), false);
      assert.equal(mocked.events.filter(event => event === 'identity').length, 1);
      assert.deepEqual(mocked.events.filter(event => event === 'create' || event === 'presentation' || event === 'listing'), ['presentation', 'listing', 'create']);
      assert.ok(mocked.output.startsWith(preview));
    }
  }
});

test('Fit precedes sizing on retry for a stored band intent', async t => {
  const setup = await offlinePublisher(t, { effects: false });
  const settings = config();
  const dir = await directory(t);
  await publishListingStage(dir, settings.listing.listingId, 1, bandStageOne(settings));
  settings.listing.band.timeoutSec = 900;
  const state = setup(dir, settings);
  const before = await state.read();
  await assert.rejects(state.run(), { code: 'talk-too-long', field: 'listing.band' });
  assert.match(state.output, /900 seconds per turn/);
  assert.equal(state.events.includes('identity'), false);
  assert.equal(state.events.includes('size'), false);
  assert.deepEqual(await state.read(), before);
});

test('Seller configuration keeps a complete band as written', () => {
  const settings = config(), { listing } = enabled(Buffer.from(JSON.stringify(settings)));
  assert.throws(() => parse(settings), { code: 'seller_config_invalid' }, 'a band needs the settings of the talk');
  assert.deepEqual(listing.band, band());
  assert.equal(Object.hasOwn(listing, 'priceDem'), false);
});

test('A range draft and seller configuration default only omitted timing and buyer fields', () => {
  const fixed = config({ priceDem: '2.5' });
  assert.equal(parse(fixed).listing.priceDem, '2.5');
  const short = band();
  delete short.timeoutSec;
  delete short.rfqInitiator;
  const terms = listingTermsFromConfig(config({ band: short }), seller);
  assert.deepEqual(terms.band, { ...short, timeoutSec: 600, rfqInitiator: 'buyer' });
  const settings = config({ band: short });
  assert.throws(() => parse(settings), { code: 'seller_config_invalid' });
  assert.deepEqual(enabled(Buffer.from(JSON.stringify(settings))).listing.band, terms.band);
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

test('Seller configuration requires one price form and validates the entire band', () => {
  const invalid = { code: 'seller_config_invalid', field: 'listing.band' };
  for (const pricing of [{ band: null }, { priceDem: null, band: band() }, { priceDem: '2', band: band() }]) {
    assert.throws(() => parse(config(pricing)), invalid);
  }
  assert.throws(() => parse(config({})), { code: 'seller_config_invalid', field: 'listing.priceDem' });
  const partial = parse(config({ priceDem: null }));
  assert.throws(() => assertSellerConfigComplete(partial), { code: 'seller_config_incomplete', field: 'listing.priceDem' });
  for (const change of [{ maxTurns: 1 }, { maxTurns: 5 }, { timeoutSec: 59 }, { timeoutSec: 14401 },
    { timeoutSec: null }, { rfqInitiator: null }, { rfqInitiator: 'seller' }, { fixedPriceFallback: false },
    { minPct: 100 }, { minPct: undefined }, { maxPct: -1 }, { bandCenter: { ...band().bandCenter, unit: 'x' } },
    { bandCenter: { amount: '2.50', currency: 'DEM' } }, { bandCenter: { amount: '2', currency: 'other' } },
    { bandCenter: { amount: '999999999999999999', currency: 'DEM' } },
    { bandCenter: { amount: '0.000000001', currency: 'DEM' }, minPct: 51 }]) {
    assert.throws(() => parse(config({ band: { ...band(), ...change } })), invalid);
  }
  const settings = config();
  for (const deadline of [undefined, 9_007_199_254_741, 60]) {
    settings.listing.deadlineSecAfterCommit = deadline;
    assert.throws(() => enabled(Buffer.from(JSON.stringify(settings))), { code: 'seller_config_invalid', field: 'listing.deadlineSecAfterCommit' });
  }
});

test('Band numbers are checked at JSON admission before rounding', () => {
  for (const [name, raw] of invalidBandNumbers) {
    const bytes = Buffer.from(JSON.stringify(config({ band: { ...band(), [name]: 'raw' } })).replace('"raw"', raw));
    assert.throws(() => parseSellerConfig(bytes), { code: 'seller_config_invalid', field: 'listing.band.' + name });
  }
});

const percentageFields = ['minPct', 'maxPct'];
const lossyPercentages = ['9.9999999999999999', '9.999999999999999', '0.100000000000000005', '10.0000000000000001'];
const percentageBytes = (name, raw) => Buffer.from(JSON.stringify(config({ band: { ...band(), [name]: 'raw' } })).replace('"raw"', raw));

test('Band percentages must keep their exact decimal value', () => {
  for (const name of percentageFields) {
    for (const raw of lossyPercentages) {
      assert.throws(() => parseSellerConfig(percentageBytes(name, raw)), error => {
        assert.equal(error.code, 'seller_config_invalid');
        assert.equal(error.field, 'listing.band.' + name);
        assert.match(error.hint ?? '', /exact decimal/);
        assert.match(error.message, /exact decimal/);
        return true;
      }, `${name}=${raw}`);
    }
  }
  for (const [raw, expected] of [['10.000', 10], ['1e1', 10], ['2.5e-1', 0.25], ['0.1', 0.1], ['0.00', 0], ['0e-400', 0]]) {
    assert.equal(enabled(percentageBytes('maxPct', raw)).listing.band.maxPct, expected, raw);
  }
});

test('CLI reports the exact decimal refusal for both band percentages', async t => {
  const alias = join(await directory(t), 'data');
  await symlink(await directory(t), alias, 'dir');
  const dir = await realpath(alias);
  for (const name of percentageFields) {
    for (const raw of lossyPercentages) {
      let stderr = '';
      const status = await main(['syn', '--data-dir', dir], {
        stdout: { write() {} },
        stderr: { write(chunk) { stderr += chunk; } },
        commands: { syn: { run: async () => { parseSellerConfig(percentageBytes(name, raw)); }, effect: false } },
      });
      assert.equal(status, 1, `${name}=${raw}`);
      assert.deepEqual(JSON.parse(stderr), {
        code: 'seller_config_invalid',
        field: 'listing.band.' + name,
        hint: 'Use a percentage that keeps its exact decimal value.',
      }, `${name}=${raw}`);
    }
  }
});

test('Range delivery seconds must be integral before JSON rounding', () => {
  const bytes = raw => Buffer.from(JSON.stringify(config()).replace('21600', raw));
  for (const raw of ['21600.00000000000001', '9007199254740.00000000000001', '2160000000000000001e-14']) {
    assert.throws(() => parseSellerConfig(bytes(raw)), { code: 'seller_config_invalid', field: 'listing.deadlineSecAfterCommit' });
  }
  for (const raw of ['21600.000', '216000e-1', '2.16e4']) assert.equal(enabled(bytes(raw)).listing.deadlineSecAfterCommit, 21600);
});

test('Range preflight identifies the invalid origin, title or delivery duration', () => {
  const terms = listingTermsFromConfig(config(), seller);
  for (const [field, change] of [['publicOrigin', { publicEndpoint: terms.publicEndpoint + '/path' }], ['listing.title', { title: '' }],
    ['listing.deadlineSecAfterCommit', { deadlineSecAfterCommit: 9_007_199_254_741 }],
    ['listing.deadlineSecAfterCommit', { deadlineSecAfterCommit: 60 }]]) {
    assert.throws(() => assertTp1ListingTerms({ ...terms, ...change }), { code: 'seller_config_invalid', field });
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
    assert.equal(assertTp1ListingTerms(listingTermsFromConfig(config(pricing), seller)).range.upper, amount);
    assert.equal(purchaseSupport(draft, 'rfq').supported, true);
    assert.equal(protocolSupport(draft, 'rfq').supported, true);
    assert.equal(protocolSupport(draft).supported, false);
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

test('range publication saves and reuses a session-free intent before signing', async t => {
  const publish = await offlinePublisher(t);
  const state = publish(await directory(t), config());
  state.stop = 'after 1';
  await assert.rejects(state.run(), /interrupted at after 1/);
  const saved = await state.read();
  assert.equal(saved.length, 1);
  assert.deepEqual(saved[0].terms.band, band());
  assert.equal(Object.hasOwn(saved[0].unsignedIdentityBundle, 'sessionNonce'), false);
  state.stop = 'open';
  await assert.rejects(state.run(), /interrupted at open/);
  assert.deepEqual(await state.read(), saved);
  assert.equal(state.events.filter(event => event === 'after 1').length, 1);
  assert.equal(state.events.includes('presentation'), false);
});

test('range publication retries without mocked effects and refuses pre-existing nonce-bearing stage 1', async t => {
  const publish = await offlinePublisher(t, { effects: false });
  const state = publish(await directory(t), config());
  state.stop = 'after 1';
  await assert.rejects(state.run(), /interrupted at after 1/);
  const saved = await state.read();
  assert.equal(saved.length, 1);
  assert.deepEqual(saved[0].terms.band, band());
  assert.equal(Object.hasOwn(saved[0].unsignedIdentityBundle, 'sessionNonce'), false);
  await assert.rejects(state.run(), { code: 'listing_evidence_invalid' });
  assert.deepEqual(await state.read(), saved);
  assert.equal(state.events.filter(event => event === 'after 1').length, 1);
  assert.equal(state.events.includes('presentation'), false);
  assert.equal(state.events.includes('listing'), false);

  const settings = config(), { listingId } = settings.listing, dir = await directory(t);
  const withNonce = bandStageOne(settings, 'ef'.repeat(16)), retry = publish(dir, settings);
  assert.equal(withNonce.unsignedIdentityBundle.sessionNonce, 'ef'.repeat(16));
  await assert.rejects(publishListingStage(dir, listingId, 1, withNonce), { code: 'listing_records_disagree' });
  assert.deepEqual(await retry.read(), [], 'it is not even saved');
  // One that is on the disk already is refused when it is read, before anything is signed, and stays as it is.
  await publishListingStage(dir, listingId, 1, bandStageOne(settings));
  const path = join(dir, 'listing', listingId, '1-intent.json'), before = JSON.stringify({ ...JSON.parse(await readFile(path, 'utf8')), ...withNonce });
  await writeFile(path, before);
  await assert.rejects(retry.run(), { code: 'listing_records_disagree' });
  assert.equal(await readFile(path, 'utf8'), before);
  assert.equal(retry.events.includes('presentation'), false);
  assert.equal(retry.events.includes('listing'), false);

  // A nonce put into a finished intent disagrees with its hash, so such a stage 1 is never saved.
  for (const sessionNonce of ['ef'.repeat(16), null, '']) {
    const other = await directory(t), record = bandStageOne(settings);
    record.unsignedIdentityBundle = { ...record.unsignedIdentityBundle, sessionNonce };
    await assert.rejects(publishListingStage(other, listingId, 1, record), { code: 'listing_records_disagree' });
    assert.deepEqual(await publish(other, settings).read(), []);
  }
});

for (const policy of ['none', 'encrypted-anchored-recommended', 'encrypted-anchored-required']) {
  test('Buyer and seller admit a fixed DEM listing with ' + policy, async () => {
    const buyer = await import('../../dacs-client/src/dacs/listing.mjs');
    const protocol = await import('../../dacs-client/src/dacs/purchase-protocol.mjs');
    const listing = structuredClone(draftFor({ priceDem: '2.5' }));
    listing.terms.transcriptDisclosurePolicy = policy;
    for (const check of [purchaseSupport, protocolSupport, buyer.purchaseSupport, protocol.protocolSupport]) {
      const result = check(listing);
      assert.equal(result.supported, true, result.reasons.join(', '));
    }
  });
}
