import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as turn } from 'node:timers/promises';
import * as wire from '@kynesyslabs/dacs/wire';
import { answer, createListingEligibilityReader, discoveryWorld, FIXED_TEXT, ListingIneligibleError, refusedResult, serveDiscovery, T0, transactableResult } from './helpers/discovery-fixture.mjs';
import { fixtureListing, fixtureLocator, summaryFor } from './fixtures/listings.mjs';
import { createListingVerifier } from '../src/dacs/verification.mjs';
import { observeWithDeadline, OutboundError, settleOnAbort } from '../src/util/http.mjs';

const MODULE_SERVICE = Object.freeze({ kind: 'pure-synchronous-text-module', configured: true, pure: true, deterministic: true, synchronous: true });
const LISTING_READ_DEADLINE_MS = 10_000;
const HOUR_MS = 3_600_000;
const ineligible = (checkName) => (error) => error instanceof ListingIneligibleError && error.code === 'listing_ineligible' && error.checks.some((check) => check.name === checkName && check.ok === false);
const deferred = () => { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; };
const rejection = (promise) => promise.then(() => assert.fail('expected a refusal'), (error) => error);
const omit = (record, key) => Object.fromEntries(Object.entries(record).filter(([name]) => name !== key));

/** A world whose seller serves a valid ready document, and a proof obtained through `reader`. */
async function provenWorld(t, service = FIXED_TEXT) {
  const world = await discoveryWorld();
  await serveDiscovery(t, answer(await world.document()));
  const reader = createListingEligibilityReader({ verifier: world.verifier, service });
  const { proof } = await world.obtain(reader);
  return { world, reader, proof };
}

/** Holds the host verifier's next answer open; `asked` settles when the reader has called it. */
function holdNextAnswer(world) {
  const asked = deferred(), late = deferred();
  world.verifier.answer = () => { asked.resolve(); return late.promise; };
  return { asked: asked.promise, late };
}

test('the reader derives its decision from the verified chain Listing and never from discovery', async (t) => {
  const { world, reader } = await provenWorld(t);
  const { chainListing, listing } = world;
  assert.deepEqual(world.verifier.queries, [{ listingId: chainListing.listingId, version: chainListing.listingVersion, seller: world.seller.claim, fresh: true }]);
  const decision = await reader({ ...listing, now: T0 });
  assert.deepEqual(decision, {
    seller: listing.seller, publicEndpoint: listing.publicEndpoint, listingPin: listing.listingPin, pricingKind: 'fixed', negotiation: 'negotiate-fixed-price',
    commitPhase: wire.TP1_COMMIT_PHASE, rail: 'pay-dem', delivery: wire.TP1_CAPABILITIES.delivery, service: FIXED_TEXT, output: wire.TP1_CAPABILITIES.output,
    buyerRequestInput: false, notBefore: chainListing.validity.notBefore, expiresAt: chainListing.validity.notAfter,
  });
  world.verifier.answer = async () => transactableResult({ ...chainListing, listingVersion: chainListing.listingVersion + 1 });
  await assert.rejects(reader({ ...listing, now: T0 }), ineligible('chain-listing-pin'));
  world.verifier.answer = async () => transactableResult({ ...chainListing, seller: { ...chainListing.seller, publicEndpoint: 'https://elsewhere.example.test' } });
  await assert.rejects(reader({ ...listing, now: T0 }), ineligible('chain-listing-endpoint'));
  world.verifier.answer = async () => transactableResult({ ...chainListing, pipeline: chainListing.pipeline.slice(0, 3) });
  await assert.rejects(reader({ ...listing, now: T0 }), ineligible('tp1-protocol-support'));
});

test('a chain Listing without notAfter gives a decision open until the largest safe time', async () => {
  const world = await discoveryWorld();
  const chainListing = { ...world.chainListing, validity: omit(world.chainListing.validity, 'notAfter') };
  const pin = { listingId: chainListing.listingId, version: chainListing.listingVersion, contentHash: transactableResult(chainListing).contentHash };
  world.verifier.answer = async () => transactableResult(chainListing);
  const decision = await createListingEligibilityReader({ verifier: world.verifier, service: FIXED_TEXT })({ ...world.listing, listingPin: pin, now: T0 });
  assert.deepEqual([decision.notBefore, decision.expiresAt], [chainListing.validity.notBefore, Number.MAX_SAFE_INTEGER]);
});

test('constructing the reader with `{kind:\'pure-synchronous-text-module\',configured:true,pure:true,deterministic:true,synchronous:true}` returns that exact service in a valid eligibility decision accepted by real `verifyEndpointProof`; replacing any true flag or removing the admitted module branch refuses', async (t) => {
  const { world, reader, proof } = await provenWorld(t, MODULE_SERVICE);
  assert.equal(proof.ready, true);
  assert.deepEqual((await reader({ ...world.listing, now: T0 })).service, MODULE_SERVICE);
  for (const flag of ['configured', 'pure', 'deterministic', 'synchronous']) {
    for (const service of [{ ...MODULE_SERVICE, [flag]: false }, { ...MODULE_SERVICE, [flag]: 'true' }, omit(MODULE_SERVICE, flag)]) {
      assert.throws(() => createListingEligibilityReader({ verifier: world.verifier, service }), TypeError, flag);
    }
  }
});

test('a reader returning a Promise of a valid decision admits the purchase', async (t) => {
  const { world, reader, proof } = await provenWorld(t);
  assert.ok(reader({ ...world.listing, now: T0 }) instanceof Promise);
  const signed = await world.signRequest(proof);
  assert.equal(signed.payload.path, wire.DACS_SELLER_HTTP_PATHS.proposals);
  assert.equal(world.state.keySignatures, 1);
});

test('a rejecting reader stops the purchase with its error as cause and no signature', async (t) => {
  const { world, proof } = await provenWorld(t);
  const failure = new OutboundError('not-found', 'TEST listing not found', { status: 404 });
  world.verifier.answer = async () => { throw failure; };
  await assert.rejects(world.signRequest(proof), (error) => error === failure);
  assert.equal(world.state.keySignatures, 0);
});

test('a stalled reader times out at 10,000 ms and a late result authorizes nothing (mock timers)', async (t) => {
  const { world, proof } = await provenWorld(t);
  const { asked, late } = holdNextAnswer(world);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let settled = false;
  const signing = world.signRequest(proof);
  signing.catch(() => {}).finally(() => { settled = true; });
  await asked;
  t.mock.timers.tick(LISTING_READ_DEADLINE_MS - 1);
  await turn();
  assert.equal(settled, false);
  t.mock.timers.tick(1);
  await assert.rejects(signing, (error) => error instanceof OutboundError && error.kind === 'timeout');
  late.resolve(transactableResult(world.chainListing));
  await turn();
  assert.equal(world.state.keySignatures, 0);
});

test('revocation appearing after proof creation refuses the next signing because the reader runs at every new-purchase signing', async (t) => {
  const { world, proof } = await provenWorld(t);
  world.verifier.answer = async () => refusedResult(world.chainListing, { name: 'standard-reader-verified', ok: false, detail: 'revoked at step 2: revocation marker found' });
  await assert.rejects(world.signRequest(proof), ineligible('standard-reader-verified'));
  assert.equal(world.state.keySignatures, 0);
  assert.equal(world.verifier.queries.length, 2);
  assert.ok(world.verifier.queries.every((query) => query.fresh === true));
});

test('missing Directory revocation context stops new signatures with the reader cause', async (t) => {
  const { world, proof } = await provenWorld(t);
  const missing = { name: 'catalog-observation-fresh', ok: false, detail: 'catalog observation older than 24h, in the future or missing; revocation absence cannot be established' };
  world.verifier.answer = async () => refusedResult(world.chainListing, missing);
  const error = await rejection(world.signRequest(proof));
  assert.ok(error instanceof ListingIneligibleError);
  assert.deepEqual(error.checks, [missing]);
  assert.equal(world.state.keySignatures, 0);
});

test('a service option outside the two TP-1 shapes is refused at construction', async () => {
  const { verifier } = await discoveryWorld();
  for (const service of [undefined, null, 'fixed-text', [], { kind: 'other' }, { kind: 'fixed-text', extra: true }, { ...MODULE_SERVICE, network: false }]) {
    assert.throws(() => createListingEligibilityReader({ verifier, service }), TypeError, JSON.stringify(service) ?? 'undefined');
  }
  assert.throws(() => createListingEligibilityReader({ verifier: {}, service: FIXED_TEXT }), TypeError);
});

test('the Base verifier\'s non-transactable result throws ListingIneligibleError retaining failed checks', async () => {
  const world = await discoveryWorld();
  // A second accepted rail, which the client does not implement: no admission state makes this Listing transactable.
  const chainListing = fixtureListing(world.seller, { now: T0, publicEndpoint: world.listing.publicEndpoint,
    acceptedRails: [{ railId: 'demos-native:DEM', railVersion: 1 }, { railId: 'x402:default', railVersion: 1 }] });
  const locator = fixtureLocator('eligibility-reader');
  const verifier = createListingVerifier({
    now: () => T0,
    directory: { origin: 'https://directory.example.test', evidenceMode: 'TEST', findSummary: async () => summaryFor(chainListing, locator, { observedAt: T0 - HOUR_MS }), getListingDetail: async () => chainListing },
    chain: { rpcOrigin: 'https://rpc.example.test', network: 'testnet', evidenceMode: 'TEST', readStorageProgram: async () => ({ status: 'found', data: chainListing, owner: world.seller.address }) },
  });
  const reference = await verifier.verify({ listingId: chainListing.listingId, version: chainListing.listingVersion, seller: world.seller.claim, fresh: true });
  assert.equal(reference.transactable, false);
  const reader = createListingEligibilityReader({ verifier, service: FIXED_TEXT });
  const error = await rejection(reader({ ...world.listing, now: T0 }));
  // Whichever checks the verifier failed (purchase support only while purchase actions are held), the reader keeps exactly those.
  const failed = reference.checks.filter((check) => !check.ok);
  assert.ok(failed.length > 0, 'the verifier names at least one failed check');
  for (const check of failed) assert.ok(ineligible(check.name)(error), `${check.name} is retained`);
  assert.deepEqual(error.checks, failed);
});

test('the timeout remains OutboundError timeout with the Listing message and an omitted timeoutMessage keeps host chain read timed out', async (t) => {
  const world = await discoveryWorld();
  const { asked } = holdNextAnswer(world);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const reading = createListingEligibilityReader({ verifier: world.verifier, service: FIXED_TEXT })({ ...world.listing, now: T0 });
  await asked;
  t.mock.timers.tick(LISTING_READ_DEADLINE_MS);
  await assert.rejects(reading, (error) => error instanceof OutboundError && error.kind === 'timeout' && error.message === 'Listing eligibility read timed out');
  const hostRead = observeWithDeadline(({ signal }) => settleOnAbort(new Promise(() => {}), signal), { timeoutMs: 5 });
  t.mock.timers.tick(5);
  await assert.rejects(hostRead, (error) => error instanceof OutboundError && error.kind === 'timeout' && error.message === 'host chain read timed out');
});
