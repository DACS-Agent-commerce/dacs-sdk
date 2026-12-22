// The client's purchase admission switched on. The packed tests install the real client, core and dacs-node archives in an
// empty app and use no hook, setter, copy or environment variable: the shipped constant admits. The in-process tests flip the
// hold through the test seam at a point of an admitted action and check that nothing more is signed or sent, and that switching
// on again resumes nothing by itself.
import { setPurchaseAdmission, world, request, encode, code, OLD_REQUEST, T0 } from './helpers/wire-client-fixture.mjs';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256Hex } from '@kynesyslabs/dacs';
import * as wire from '@kynesyslabs/dacs/wire';
import { installPackedPair } from './helpers/packed-install.mjs';
import { createEphemeralWallet } from './fixtures/wallet.mjs';
import { fixtureListing, fixtureLocator, summaryFor } from './fixtures/listings.mjs';
import { world as nodeWorld } from './helpers/tp1-node-fixture.mjs';
import { gateWorld, openPass } from './helpers/effect-gate-world.mjs';
import { causeChain } from './helpers/node-wallet-signing-spy.mjs';
import { fetchClient } from './helpers/seller-https-rig.mjs';
import { PATHS, bodyFor, errorCode, reader, storedWorld, suspension } from './helpers/stored-request-fixture.mjs';

const { purchaseSupport } = await import('../src/dacs/listing.mjs');
const { createListingVerifier } = await import('../src/dacs/verification.mjs');
const { deliveryDeadlineView } = await import('../src/dacs/delivery-deadline-watch.mjs');
const { createSellerHttpsClient } = await import('../src/dacs/seller-http.mjs');

const HOLD_REASON = 'rail availability is not authenticated; purchase actions are held';
const PAST_DUE_MESSAGE = 'The delivery deadline was 1970-01-01T00:00:00.000Z (1 seconds ago). Delivery is not confirmed yet. verify_deal records the payment transfer and, '
  + 'while purchase actions are held, then answers profile_not_admitted; get_purchase_status shows the saved result. Delivery checking is held while purchase actions are held.';
const P = PATHS.proposals;
const CHECKED_AT = Date.UTC(2026, 2, 1);
// The Directory's catalog observation, one minute before the check: fresh.
const OBSERVED_AT = CHECKED_AT - 60_000;
const TESTNET = wire.TP1_APPROVED_IDENTITY_RECORD.chainIdentity;
// A fixed price in a currency other than DEM: the Listing is valid and stays unsupported for purchase in either state.
const OTHER_CURRENCY = Object.freeze({ kind: 'fixed', price: Object.freeze({ amount: '2.5', currency: 'USD' }) });
const KIT_TIMEOUT_MS = 120_000;
// The constant the client ships, read from the state module's bytes, never imported.
const SHIPPED = /^export const PURCHASE_ADMISSION = '([^']+)';$/m.exec(readFileSync(new URL('../src/dacs/purchase-admission-state.mjs', import.meta.url), 'utf8'))?.[1];

// ---------------------------------------------------------------- the packed app (35-6 to 35-8 and the packed Listing verifier)

// Runs in the empty app over the installed archives. It reads the Listing fixture the test wrote and prints one line of JSON.
const PACKED_APP = `
import { readFileSync } from 'node:fs';
import { bindTp1Profile, TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { createListingVerifier, createProtocolPurchases, createSqlitePurchaseStore } from '@kynesyslabs/dacs-client';
const local = { endpoint: 'https://rpc.example.invalid/', transportAuthority: 'vector-authority', connectionId: 'vector-conn-1' };
const binding = await bindTp1Profile({ record: TP1_APPROVED_IDENTITY_RECORD, local, readAuthority: async (scope) => ({ local: { ...scope.local },
  chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, provenance: 'TEST-authority', sessionId: scope.sessionId, participants: [] }) });
const admission = { binding, currentLocal: () => ({ ...local }) };
const fee = { feeCeilingOs: '50000000000', chain: { getTransactionFees: async () => 1n } };
const purchases = createProtocolPurchases({ store: createSqlitePurchaseStore(), admission, dacsProtocol: {}, ...fee });
const report = { actionsAdmitted: purchases.actionsAdmitted };

// 35-8: no caller-supplied profile, record, identity or admission flag is taken.
report.untrusted = Object.fromEntries(['profile', 'record', 'identityRecord', 'actionsAdmitted'].map((name) => {
  try { createProtocolPurchases({ store: createSqlitePurchaseStore(), admission, dacsProtocol: {}, ...fee, [name]: TP1_APPROVED_IDENTITY_RECORD }); return [name, 'built']; }
  catch (error) { return [name, error.message]; }
}));

// The packed Listing verifier over directory and storage-program doubles: a supported fixed-price DEM listing and a control priced in another currency.
const fixture = JSON.parse(readFileSync(new URL('./listings.json', import.meta.url), 'utf8'));
report.verified = {};
for (const [name, { listing, summary, owner, request }] of Object.entries(fixture.listings)) {
  const directory = { findSummary: async () => summary, getListingDetail: async () => listing };
  const { chainIdentity } = TP1_APPROVED_IDENTITY_RECORD;
  const chain = { pinnedIdentity: chainIdentity, networkIdentity: async () => ({ identity: chainIdentity }), readStorageProgram: async () => ({ status: 'found', owner, data: listing }) };
  const verified = await createListingVerifier({ admission, directory, chain, now: () => fixture.now }).verify(request);
  report.verified[name] = { checks: verified.checks, price: verified.price, payee: verified.payee, transactable: verified.transactable, disposition: verified.disposition };
}
process.stdout.write(JSON.stringify(report) + '\\n');
`;

const packedCleanups = [];
after(() => { for (const cleanup of packedCleanups) cleanup(); });
let packedReport;
// The supported fixed-price DEM listing and a control priced in another currency, each signed by its own seller, with the summary
// and the storage-program owner the doubles answer, and the request that names it.
function listingsFixture() {
  const signed = (name, listingOf) => {
    const seller = createEphemeralWallet(), listing = listingOf(seller), locator = fixtureLocator(`TEST-switch-${name}`);
    return [name, { listing, summary: summaryFor(listing, locator, { observedAt: OBSERVED_AT }), owner: seller.address,
      request: { listingId: listing.listingId, version: listing.listingVersion, seller: seller.claim } }];
  };
  const otherCurrency = (seller) => fixtureListing(seller, { now: CHECKED_AT, pricing: OTHER_CURRENCY });
  return { now: CHECKED_AT, listings: Object.fromEntries([signed('supported', (seller) => fixtureListing(seller, { now: CHECKED_AT })), signed('otherCurrency', otherCurrency)]) };
}
// One packed install and one app run serve every packed test.
function packedApp() {
  if (packedReport) return packedReport;
  const { app, run } = installPackedPair({ after: (cleanup) => packedCleanups.push(cleanup) });
  writeFileSync(join(app, 'listings.json'), JSON.stringify(listingsFixture()));
  writeFileSync(join(app, 'switch.mjs'), PACKED_APP);
  const output = run(process.execPath, ['switch.mjs'], app);
  packedReport = JSON.parse(String(output).trim().split('\n').at(-1));
  return packedReport;
}

// The public factory wrapper over a stand-in factory whose one action records each call and returns `answer()`, built with a real
// binding and a connection read that is counted; purchase actions are admitted in this process.
async function wrappedAction(t) {
  setPurchaseAdmission('testnet-tp1');
  t.after(() => setPurchaseAdmission('held'));
  const { admitPublicFactory } = await import('../src/public-admission.mjs');
  const local = { endpoint: 'https://rpc.example.invalid/', transportAuthority: 'vector-authority', connectionId: 'vector-conn-1' };
  const binding = await wire.bindTp1Profile({ record: wire.TP1_APPROVED_IDENTITY_RECORD, local, readAuthority: async (scope) => ({ local: { ...scope.local },
    chainIdentity: wire.TP1_APPROVED_IDENTITY_RECORD.chainIdentity, provenance: 'TEST-authority', sessionId: scope.sessionId, participants: [] }) });
  const stand = { reads: 0, acts: [], answer: () => stand.endpoint, endpoint: Object.freeze({ TEST: 'endpoint' }) };
  const admission = { binding, currentLocal: () => { stand.reads += 1; return { ...local }; } };
  function recordingAct(...args) { stand.acts.push({ receiver: this, args }); return stand.answer(); }
  const admitted = admitPublicFactory(() => ({ act: recordingAct }), { purchase: true });
  return { stand, binding, admission, admitted, wrapped: admitted({ admission }) };
}

test('admitted, an action through the public factory wrapper runs once with its receiver and arguments and resolves its result', async (t) => {
  assert.equal(packedApp().actionsAdmitted, true, 'the shipped package admits');
  const { stand, wrapped } = await wrappedAction(t);
  const savedApply = Function.prototype.apply, applied = [];
  const observed = async (claim) => {
    Function.prototype.apply = function recordApply(receiver, args) { applied.push({ fn: this, receiver, args }); return Reflect.apply(savedApply, this, [receiver, args]); };
    try { return await wrapped.act(claim); } finally { Function.prototype.apply = savedApply; }
  };
  const claim = Object.freeze({ TEST: 'claim-1' }), otherClaim = Object.freeze({ TEST: 'claim-2' });
  const result = await observed(claim);
  const first = applied.filter((call) => call.args?.[0] === claim);
  const readsOfOne = stand.reads, actsOfOne = stand.acts.length;
  await observed(otherClaim);
  const second = applied.filter((call) => call.args?.[0] === otherClaim);
  assert.deepEqual({ calls: actsOfOne, sameArgument: stand.acts[0].args[0] === claim, sameResult: result === stand.endpoint },
    { calls: 1, sameArgument: true, sameResult: true }, 'the original ran once with the caller\'s own argument and its result is the answer');
  assert.equal(readsOfOne, 2, 'the binding check and its synchronous recheck each read the connection once');
  assert.deepEqual({ applied: first.length, argsLength: first[0]?.args.length, receiverIsPublic: first[0]?.receiver === wrapped, receiverOwnsAction: first[0]?.receiver.act === first[0]?.fn,
    sameReceiverAgain: second[0]?.receiver === first[0]?.receiver, recordedReceiver: stand.acts[0].receiver === first[0]?.receiver },
  { applied: 1, argsLength: 1, receiverIsPublic: false, receiverOwnsAction: true, sameReceiverAgain: true, recordedReceiver: true },
  'the wrapper applies the original once to the object that owns it, with the caller\'s arguments');
});

test('admitted, an action\'s own error is the rejection, with its identity kept', async (t) => {
  const { stand, wrapped } = await wrappedAction(t);
  const thrown = new Error('TEST-thrown'), rejected = new Error('TEST-rejected');
  const identityOf = async (make, error) => { stand.answer = make; return wrapped.act({ TEST: 'claim-1' }).then(() => 'resolved', (reason) => reason === error); };
  assert.deepEqual({ thrown: await identityOf(() => { throw thrown; }, thrown), rejected: await identityOf(() => Promise.reject(rejected), rejected) }, { thrown: true, rejected: true });
});

test('admitted, a caller-supplied profile, record or identity cannot authorize, and a copied binding refuses', async (t) => {
  const { untrusted } = packedApp();
  assert.deepEqual(untrusted, { profile: 'admission_input_untrusted', record: 'admission_input_untrusted', identityRecord: 'admission_input_untrusted', actionsAdmitted: 'admission_input_untrusted' });
  const { stand, binding, admission, admitted } = await wrappedAction(t);
  const copied = admitted({ admission: { binding: structuredClone(binding), currentLocal: admission.currentLocal } });
  const refusal = await copied.act({ TEST: 'claim-1' }).then(() => null, (error) => ({ code: error.code, cause: error.cause?.code }));
  assert.deepEqual([refusal, stand.acts.length], [{ code: 'profile_not_admitted', cause: 'tp1_binding_required' }, 0], 'a structured copy of the binding refuses before the original runs');
});

test('from the packed admitted client, the Listing verifier\'s v0.1-purchase-support check passes for a supported fixed-price DEM listing', () => {
  const { supported, otherCurrency } = packedApp().verified;
  assert.deepEqual(supported.checks.find((check) => check.name === 'v0.1-purchase-support'), { name: 'v0.1-purchase-support', ok: true });
  assert.ok(supported.price && supported.payee, 'price and payee are set');
  // The packed client resolves the DEM rail from the steward-signed record it carries, so the standard reader's check passes with the others.
  for (const check of supported.checks) assert.equal(check.ok, true, `${check.name}: ${check.detail ?? ''}`);
  assert.deepEqual([supported.transactable, supported.disposition], [true, 'verified']);
  const control = otherCurrency.checks.find((check) => check.name === 'v0.1-purchase-support');
  assert.deepEqual([control.ok, otherCurrency.transactable], [false, false], 'a listing priced in another currency is not supported');
  assert.ok(!control.detail.includes(HOLD_REASON), `the control's detail names its own reason: ${control.detail}`);
});

// ---------------------------------------------------------------- in process, through the test seam

test('admitted, only a TP-1 purchase under the r2 record on the bound connection runs; any other revision is unknown and refused', async (t) => {
  const w = await world(t);
  assert.equal(SHIPPED, 'testnet-tp1', 'the shipped constant admits');
  const signed = await request(w);
  const response = (profile = w.binding.profile) => {
    const payload = { ...signed.payload, kind: 'response', profile, bodyHash: sha256Hex('{"ok":true}'), requestHash: wire.wireRequestHash(signed.payload), status: 200, expiresAt: w.state.time + 30000 };
    return { payload, header: encode(payload, w.seller, wire.DACS_SELLER_HTTP_DOMAINS.response), status: 200, body: Buffer.from('{"ok":true}') };
  };
  assert.deepEqual((await w.auth.verifyResponse(signed.payload, response())).body, { ok: true }, 'the r2 answer on the bound connection is admitted');
  await assert.rejects(w.auth.verifyResponse(signed.payload, response({ ...w.binding.profile, revision: 'TP-1.1' })), code('tp1_profile_revision_unknown'));
  await assert.rejects(w.auth.verifyResponse(signed.payload, response({ ...w.binding.profile, pinVersion: 'dacs-demos-testnet-identity/2026-10-20' })), code('tp1_profile_mismatch'));
  const signs = w.state.signs.length;
  w.local.connectionId = 'TEST-other-connection';
  await assert.rejects(request(w), code('tp1_local_binding_changed'));
  assert.equal(w.state.signs.length, signs, 'another connection signs nothing');
});

test('the hold flipped back between admission and signature, between signature and transmission, and during restart recovery', async (t) => {
  t.after(() => setPurchaseAdmission('held'));
  // After the wrapper's recheck admitted the send and before the wallet's signature: nothing is signed or sent.
  const atSignature = await gateWorld(t, { qualify: async ({ phase }) => { if (phase === 'sign') setPurchaseAdmission('held'); return atSignature.currentOwner().local.connectionId; } });
  const refused = await (await openPass(atSignature)).run(() => atSignature.send());
  assert.deepEqual([refused.success, refused.error?.code], [false, 'profile_not_admitted'], JSON.stringify(refused));
  assert.deepEqual([atSignature.signsInsideSign, atSignature.node.confirms.length + atSignature.node.broadcasts.length], [0, 0], 'no signature and nothing sent');

  // After the signature is stored and before the broadcast: the signed bytes are held and never broadcast.
  setPurchaseAdmission('testnet-tp1');
  const atBroadcast = await gateWorld(t, { qualify: async ({ phase }) => { if (phase === 'broadcastTx') setPurchaseAdmission('held'); return atBroadcast.currentOwner().local.connectionId; } });
  const held = await (await openPass(atBroadcast)).run(() => atBroadcast.send());
  assert.ok(causeChain(atBroadcast.session.internalCauseOf(held)).some((error) => error.code === 'profile_not_admitted'), JSON.stringify(held));
  assert.deepEqual([atBroadcast.node.confirms.length, atBroadcast.node.broadcasts.length], [1, 0], 'signed and confirmed, never broadcast');
  assert.equal((await atBroadcast.lane()).signedTransaction.hash, atBroadcast.node.confirms[0].hash, 'the signed bytes stay retained');

  // During restart recovery: a custody capability issued while admitted, re-held, then the session restarted over the same journal.
  setPurchaseAdmission('testnet-tp1');
  const w = await nodeWorld(t), retained = w.session.walletFactory(), laneBefore = await w.lane();
  setPurchaseAdmission('held');
  await w.restart();
  for (const [label, wallet] of [['the restarted session', w.session.walletFactory()], ['the retained grant', retained]]) {
    await assert.rejects(wallet.request(w.request), (error) => error.code === 'profile_not_admitted', label);
  }
  assert.deepEqual([w.node.broadcasts.length, w.node.confirms.length], [0, 0], 'readback only: nothing confirmed or broadcast');
  assert.deepEqual(await w.lane(), laneBefore, 'the native wallet lane gained no entry');
});

test('after the switch, an old-domain request or response is refused by both kit and client with a named error', async (t) => {
  // The kit half, in one child with the kit guard as shipped and no guard loader.
  const options = (process.env.NODE_OPTIONS ?? '').split(' ').filter((option) => option !== '' && !option.includes('kit-guard-fixture')).join(' ');
  const child = spawnSync(process.execPath, ['--experimental-vm-modules', fileURLToPath(new URL('./helpers/old-domain-kit-child.mjs', import.meta.url))],
    { encoding: 'utf8', timeout: KIT_TIMEOUT_MS, env: { ...process.env, NODE_OPTIONS: options } });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout.trim().split('\n').at(-1)), { guard: 'testnet-tp1', admitted: true,
    answer: { status: 401, error: 'peer_signature_invalid', signed: false }, unchanged: true }, 'the kit refuses the old domain unsigned and writes nothing');

  // The client half: an answer signed under the old domain is refused peer_signature_invalid, never verified under a fallback.
  const w = await world(t), signed = await request(w);
  const answer = { ...signed.payload, kind: 'response', bodyHash: sha256Hex('{"ok":true}'), requestHash: wire.wireRequestHash(signed.payload), status: 200, expiresAt: w.state.time + 30000 };
  await assert.rejects(w.auth.verifyResponse(signed.payload, { payload: answer, header: encode(answer, w.seller, OLD_REQUEST), status: 200, body: Buffer.from('{"ok":true}') }),
    code('peer_signature_invalid'));
  // Through the seller client, the same answer leaves the outcome unknown for a failed response authentication, and nothing is
  // sent again under the old domain.
  let calls = 0;
  const client = fetchClient(createSellerHttpsClient)({ url: w.publicEndpoint, authentication: w.auth, fetchImpl: async (_url, init) => {
    calls += 1;
    const { payload } = JSON.parse(Buffer.from(init.headers[wire.DACS_SELLER_HTTP_HEADER], 'base64url'));
    const answer = { ...payload, kind: 'response', bodyHash: sha256Hex('{"ok":true}'), requestHash: wire.wireRequestHash(payload), status: 200, expiresAt: w.state.time + 30000 };
    return new Response('{"ok":true}', { headers: { 'content-type': 'application/json', [wire.DACS_SELLER_HTTP_HEADER]: encode(answer, w.seller, OLD_REQUEST) } });
  } });
  await assert.rejects(client.agreementState({ jobId: w.delegation.payload.jobId }), (error) => error.name === 'SellerUnavailableError' && error.causeCode === 'response-auth');
  assert.equal(calls, 1, 'one request, never retried under the old domain');
  assert.ok(w.state.signs.every((bytes) => bytes.toString().startsWith(wire.DACS_SELLER_HTTP_DOMAINS.request)), 'every signature is under the current request domain');
});

test('re-enabled after a re-hold, suspended queued work stays suspended until a fresh explicit admitted request names it', async (t) => {
  // The fixture clock, which the handoff link's expiry is checked against.
  t.mock.method(Date, 'now', () => T0);
  // A paid purchase: the named resume reads its protocol state.
  const s = await storedWorld(t, { paid: true });
  // Queued work: an unknown answer leaves the request to retry; the hold turns held while the retry waits.
  await assert.rejects(s.client({ respond: (init) => s.reply(init, 503, { error: 'seller_effect_pending' }) }).propose(bodyFor(P)), (error) => error.answerClass === 'unknown');
  setPurchaseAdmission('held');
  await assert.rejects(s.client().propose(bodyFor(P)), errorCode('profile_not_admitted'));
  const held = suspension(s);
  assert.equal(held.cause, 'profile_not_admitted');
  // Switched on again and restarted: an ordinary request resumes nothing.
  setPurchaseAdmission('testnet-tp1');
  s.restart();
  await assert.rejects(s.client().propose(bodyFor(P)), errorCode('invalid_state'));
  assert.deepEqual([suspension(s), s.fetches.length], [held, 1]);
  // Readback signs and sends nothing; a recheck with no suspension id leaves it.
  const { service, counters, request: named } = reader(s), signs = s.w.state.signs.length;
  await service.verifyDeal(named);
  await s.p.service.recheck(s.p.get());
  assert.deepEqual([counters.broadcasts, s.w.state.signs.length - signs, s.fetches.length, suspension(s)], [0, 0, 1, held], 'readback only');
  // The named resume checks admission again: held, it refuses and changes nothing; admitted, it clears the suspension once.
  setPurchaseAdmission('held');
  await assert.rejects(service.protocolRecheck(named), errorCode('profile_not_admitted'));
  assert.deepEqual([suspension(s), counters.broadcasts, s.fetches.length], [held, 0, 1]);
  setPurchaseAdmission('testnet-tp1');
  await service.protocolRecheck(named);
  assert.equal(suspension(s), undefined, 'the explicit admitted request cleared the suspension');
  await s.client({ readbackReplay: true }).propose(bodyFor(P));
  assert.equal(s.fetches.length, 2);
  assert.equal(s.fetches[1].body, s.fetches[0].body, 'the same retained body is sent once more');
});

test('Listing support carries the hold reason only while held, and caller rail availability never changes admitted support or transactable status', async (t) => {
  t.after(() => setPurchaseAdmission('held'));
  assert.equal(SHIPPED, 'testnet-tp1', 'the shipped constant admits');
  const seller = createEphemeralWallet(), listing = fixtureListing(seller, { now: CHECKED_AT }), locator = fixtureLocator('TEST-switch-support');
  const other = fixtureListing(seller, { now: CHECKED_AT, listingId: 'TEST-switch-other', pricing: OTHER_CURRENCY });
  const verifierFor = (forListing, railAuthority) => {
    const directory = { findSummary: async () => summaryFor(forListing, locator, { observedAt: OBSERVED_AT }), getListingDetail: async () => forListing };
    const chain = { pinnedIdentity: TESTNET, networkIdentity: async () => ({ identity: TESTNET }), readStorageProgram: async () => ({ status: 'found', owner: seller.address, data: forListing }) };
    return createListingVerifier({ directory, chain, ...(railAuthority === undefined ? {} : { railAuthority }), now: () => CHECKED_AT });
  };
  const verify = async (forListing, railAuthority) => {
    const result = await verifierFor(forListing, railAuthority).verify({ listingId: forListing.listingId, version: forListing.listingVersion, seller: seller.claim });
    return { support: result.checks.find((check) => check.name === 'v0.1-purchase-support'), transactable: result.transactable };
  };

  setPurchaseAdmission('testnet-tp1');
  const admitted = purchaseSupport(listing);
  assert.deepEqual([admitted.supported, admitted.reasons], [true, []]);
  assert.ok(admitted.price && admitted.payee, 'price and payee stay');
  assert.equal(purchaseSupport(other).reasons.includes(HOLD_REASON), false, 'admitted, an unsupported listing gives only its own reasons');
  // The verifier's own support check passes; whether the whole result is transactable is the standard reader's to decide.
  const verified = await verify(listing);
  assert.deepEqual(verified.support, { name: 'v0.1-purchase-support', ok: true });
  for (const availability of [undefined, 'disabled', 'failed', 'mocked', 'live']) {
    const railAuthority = { availability };
    const support = purchaseSupport(listing, { railAuthority });
    assert.deepEqual([support.supported, support.reasons], [admitted.supported, admitted.reasons], `rail ${availability}: support`);
    assert.deepEqual(await verify(listing, railAuthority), verified, `rail ${availability}: verifier`);
  }

  setPurchaseAdmission('held');
  const held = purchaseSupport(listing);
  assert.deepEqual([held.supported, held.reasons, held.price, held.payee], [false, [HOLD_REASON], admitted.price, admitted.payee], 'held, the hold reason comes first and the rest is unchanged');
  assert.equal(purchaseSupport(other).supported, false);
  const heldVerified = await verify(listing);
  assert.deepEqual([heldVerified.support.ok, heldVerified.transactable], [false, false]);
  assert.ok(heldVerified.support.detail.includes(HOLD_REASON));
});

test('the past-due delivery message says delivery checking is held only while purchase actions are held, whichever state the client is in', (t) => {
  t.after(() => setPurchaseAdmission('held'));
  const operation = { state: { protocol: { agreement: { artifact: { terms: { deadline: 0 } } } } } };
  for (const state of ['testnet-tp1', 'held']) {
    setPurchaseAdmission(state);
    const { message } = deliveryDeadlineView(operation, { now: () => 1000, enabled: true });
    assert.equal(message, PAST_DUE_MESSAGE, state);
    assert.doesNotMatch(message, /remains held/, state);
  }
});
