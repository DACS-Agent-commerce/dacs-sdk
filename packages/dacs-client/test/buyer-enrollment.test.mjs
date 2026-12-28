// The buyer host's enrollment opener from the package root, over the verified enrollment reader: its pin and connection refusals, and a
// signed current enrollment carried through the host inputs into the real authority reader. The node answers are scripted and signed
// with the seller tests' test-only node key; the purchase store is real and in memory.
import { scriptedNode as clientNode, setPurchaseAdmission, T0 } from './helpers/tp1-node-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { contentHash } from '@kynesyslabs/dacs';
import { assertTp1Authority, bindTp1Profile, TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
const { BUYER_HOST_TRANSPORT_AUTHORITY, createAuthorityReader, createBuyerHostInputs, createPurchaseOperations, createSqlitePurchaseStore, openBuyerEnrollment, PURCHASE_STATE_SCHEMA } = await import('@kynesyslabs/dacs-client');
const { createNodeAuthorityCapability, createNodeTransportOwner } = await import('@kynesyslabs/dacs-client/node-wallet');
const { openVerifiedEnrollmentReader } = await import('@kynesyslabs/dacs-client/host/verified-enrollment-reader');
const { NODE_ENDPOINT, jsonResponse, scriptedNode } = await import('../../dacs-seller/test/helpers/kit-wallet-session.mjs');
const { entryFor, signResponse, successEnvelope, testOnlyNodeKey, trustedNodeFor, unsignedResponse } = await import('../../dacs-seller/test/helpers/enrollment-signing.mjs');
const { fixtureListing } = await import('./fixtures/listings.mjs');
const { createEphemeralWallet } = await import('./fixtures/wallet.mjs');

const MESSAGE = 'getParticipantEnrollmentProof';
const HEIGHT = 120345;
const JOB = '01M5YKPJG0248H248H248H248H';
const sha256Hex = text => createHash('sha256').update(text, 'utf8').digest('hex');
const packageDir = fileURLToPath(new URL('..', import.meta.url));

/** The node's envelope for the live request `data` with `entries`, signed with the test-only key unless `signed` is false. */
function answerFor(data, { entries, signed = true } = {}) {
  const { sellerClaim, participantClaim, listingPin, nonce } = data;
  const unsigned = unsignedResponse({ request: { sellerClaim, participantClaim, listingPin, nonce }, observedBlock: { height: HEIGHT, blockHash: 'b'.repeat(64) } }, entries ?? [entryFor(participantClaim)]);
  return successEnvelope(signed ? signResponse(unsigned, testOnlyNodeKey()) : unsigned);
}

/** Installs a scripted signing node as the global fetch the opener's connection reads; `node.reply(data)` answers each enrollment read. */
function enrollmentNode(t) {
  const node = scriptedNode();
  Object.assign(node, { requests: [], reply: data => jsonResponse(JSON.stringify(answerFor(data))) });
  node.intercept = ({ call }) => {
    if (call.message !== MESSAGE) return undefined;
    node.requests.push(call.data);
    return node.reply(call.data);
  };
  t.mock.method(globalThis, 'fetch', (url, init) => node.fetch(url, init));
  return node;
}

/** A seller, its Listing and a buyer whose purchase of it the real store holds; the host inputs read that store. */
function purchaseWorld(t, enrollment) {
  const buyer = createEphemeralWallet(), seller = createEphemeralWallet(), listing = fixtureListing(seller, { listingId: 'TEST-listing', now: T0 });
  const listingPin = { listingId: listing.listingId, version: listing.listingVersion, contentHash: contentHash(listing) };
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(PURCHASE_STATE_SCHEMA);
  db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)').run('TEST-buyer', 'TEST', 'TEST-buyer', new Date(T0).toISOString());
  const ops = createPurchaseOperations({ db, store: createSqlitePurchaseStore(), handoffSecret: 'TEST-'.repeat(8), handoffTtlMs: 60_000, now: () => T0 });
  const terms = { operation: 'purchase', buyer: { accountId: 'TEST-buyer', wallet: buyer.address }, seller: { claim: seller.claim, payee: seller.address }, listing: listingPin, protocol: { jobId: JOB } };
  ops.createIdempotent({ accountId: 'TEST-buyer', kind: 'purchase', idempotencyKey: 'TEST-purchase', request: {}, status: 'agreement_pending', subjectId: `${seller.claim}/${listing.listingId}/v1`,
    terms, termsHash: 'd'.repeat(64), expiresAt: new Date(T0 + 420_000).toISOString(), jobId: JOB, state: { protocol: { stage: 'identity', listing: structuredClone(listing), attempts: [] } } });
  const host = enrollment && createBuyerHostInputs({ db, ops, selection: { listingId: listing.listingId }, publicOrigin: 'https://buyer.test', feeCeilingOs: '18000000000',
    stopped: () => false, approval: () => false, enrollment });
  return { buyer, seller, listingPin, host };
}

const openFor = (t, { seller, listingPin }, changes = {}) => openBuyerEnrollment({ endpoint: NODE_ENDPOINT, transportAuthority: BUYER_HOST_TRANSPORT_AUTHORITY, claim: seller.claim, listingPin,
  trustedNode: trustedNodeFor(testOnlyNodeKey()), ...changes }).then(reader => { t.after(() => reader.close()); return reader; });

// Runs in a fresh child: refuses any seller or native module the root or the opener would load, and reports whether the enrollment
// reader module was loaded by the root import and by the opener's first call, and that call's refusal of a missing pin.
const CHILD_SCRIPT = `
import { registerHooks } from 'node:module';
const resolved = [];
const forbidden = (text) => /better-sqlite3|@kynesyslabs\\/dacs-seller|\\/packages\\/dacs-seller\\//.test(text) || text.endsWith('.node');
registerHooks({ resolve(specifier, context, next) {
  if (forbidden(specifier)) throw new Error('the root loads ' + specifier);
  const result = next(specifier, context);
  if (forbidden(result.url)) throw new Error('the root loads ' + result.url);
  resolved.push(result.url);
  return result;
} });
const readerLoaded = () => resolved.some((url) => url.endsWith('/src/host/verified-enrollment-reader.mjs'));
const root = await import('@kynesyslabs/dacs-client');
const atImport = readerLoaded();
const refusal = await root.openBuyerEnrollment({ endpoint: 'https://rpc.example.invalid/', transportAuthority: root.BUYER_HOST_TRANSPORT_AUTHORITY }).then(() => null, (error) => error.code);
process.stdout.write(JSON.stringify({ atImport, afterCall: readerLoaded(), refusal }));
`;

test('the buyer enrollment opener reads only through the verified reader and refuses unpinned, unverified or changed reads', async t => {
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', CHILD_SCRIPT], { cwd: packageDir, encoding: 'utf8', timeout: 60_000 });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), { atImport: false, afterCall: true, refusal: 'enrollment_invalid' }, 'the opener loads the portable reader with no seller or native module');
  setPurchaseAdmission('testnet-tp1');
  const node = enrollmentNode(t), world = purchaseWorld(t, { entriesFor: () => [] });
  const owner = createNodeTransportOwner({ endpoint: NODE_ENDPOINT, transportAuthority: BUYER_HOST_TRANSPORT_AUTHORITY, fetchImpl: async () => assert.fail('nothing is read') });
  t.after(() => owner.close());
  assert.equal(world.host.transportAuthority, BUYER_HOST_TRANSPORT_AUTHORITY);
  assert.equal(owner.currentLocal().transportAuthority, BUYER_HOST_TRANSPORT_AUTHORITY);
  const refusalOf = async promise => { try { await promise; } catch (error) { return { code: error.code, message: error.message }; } return null; };
  const readerRefusal = changes => { try { openVerifiedEnrollmentReader({ endpoint: NODE_ENDPOINT, transportAuthority: BUYER_HOST_TRANSPORT_AUTHORITY, claim: world.seller.claim, listingPin: world.listingPin, ...changes }); } catch (error) { return { code: error.code, message: error.message }; } return null; };
  const otherChain = { ...trustedNodeFor(testOnlyNodeKey()), chainIdentity: 'e'.repeat(64) };
  for (const [name, changes, code] of [['a missing trusted node pin', { trustedNode: undefined }, 'enrollment_invalid'], ['a malformed trusted node pin', { trustedNode: { chainIdentity: 'TEST' } }, 'enrollment_invalid'],
    ['a pin naming another chain', { trustedNode: otherChain }, 'enrollment_unverified']]) {
    const refused = await refusalOf(openFor(t, world, changes));
    assert.equal(refused?.code, code, name);
    assert.deepEqual(refused, readerRefusal(changes), `${name}: the reader's own refusal`);
  }
  for (const [name, changes] of [['plain http', { endpoint: 'http://rpc.example.invalid/' }], ['a path', { endpoint: 'https://rpc.example.invalid/path' }], ['another label', { transportAuthority: 'TEST-other' }]]) {
    assert.equal((await refusalOf(openFor(t, world, changes)))?.code, 'transport_mismatch', name);
  }
  assert.deepEqual(node.calls, [], 'every refusal came before any read');
  const reader = await openFor(t, world);
  node.reply = data => jsonResponse(JSON.stringify(answerFor(data, { signed: false })));
  assert.equal((await refusalOf(reader.entriesFor(world.buyer.claim)))?.code, 'enrollment_invalid', 'an unsigned answer is a refusal, not an empty set');
  const base = node.fetch;
  let changed = false;
  node.reply = data => { changed = true; return jsonResponse(JSON.stringify(answerFor(data))); };
  node.fetch = async (url, init) => {
    const call = JSON.parse(init.body).params[0];
    if (!changed || call.message !== 'getBlockByNumber' || call.data.blockNumber >= 2) return base(url, init);
    return jsonResponse(JSON.stringify({ result: 200, response: { number: call.data.blockNumber, status: 'confirmed', hash: sha256Hex('another chain'), content: { previousHash: sha256Hex('another chain') } }, require_reply: false, extra: null }));
  };
  assert.equal((await refusalOf(reader.entriesFor(world.buyer.claim)))?.code, 'enrollment_connection_changed');
  node.fetch = base;
  node.reply = data => jsonResponse(JSON.stringify(answerFor(data, { entries: [] })));
  assert.deepEqual(await reader.entriesFor(world.buyer.claim), [], 'only a signed empty answer is an empty set');
  let entered;
  const reached = new Promise(resolve => { entered = resolve; });
  node.reply = () => { entered(); return new Promise(() => {}); };
  const pending = reader.entriesFor(world.buyer.claim);
  await reached;
  reader.close();
  assert.equal((await refusalOf(pending))?.code, 'enrollment_connection_changed', 'close ends a pending read');
});

test('a signed current enrollment reaches the authority reader through the installed enrollment opener and admits the seller', async t => {
  setPurchaseAdmission('testnet-tp1');
  const node = enrollmentNode(t), sources = { enrollment: null }, world = purchaseWorld(t, { entriesFor: (...args) => sources.enrollment.entriesFor(...args) });
  sources.enrollment = await openFor(t, world);
  const { buyer, seller, host } = world;
  assert.deepEqual(await host.participantImplementations.entriesFor(seller.claim), [entryFor(seller.claim)]);
  assert.equal(node.requests.length, 1, 'one signed enrollment read');
  assert.equal(node.requests[0].sellerClaim, seller.claim);
  const authorityNode = clientNode(), owner = createNodeTransportOwner({ endpoint: NODE_ENDPOINT, transportAuthority: BUYER_HOST_TRANSPORT_AUTHORITY, fetchImpl: authorityNode.fetch });
  t.after(() => owner.close());
  const authority = createNodeAuthorityCapability({ owner, claim: () => buyer.claim });
  const reader = createAuthorityReader({ authority, identityRecord: TP1_APPROVED_IDENTITY_RECORD, claim: authority.claim,
    listings: host.listings, purchases: host.purchases, participantImplementations: host.participantImplementations });
  const binding = await bindTp1Profile({ record: TP1_APPROVED_IDENTITY_RECORD, local: owner.currentLocal(), readAuthority: reader }), current = owner.currentLocal();
  const answer = await reader({ local: { ...current }, sessionId: JOB, participants: [buyer.claim, seller.claim] }), signed = entryFor(seller.claim);
  assert.deepEqual(answer.participants.map(entry => entry.claim), [buyer.claim, seller.claim]);
  assert.deepEqual([answer.participants[1].profile, answer.participants[1].modules], [signed.profile, signed.modules]);
  await assertTp1Authority(binding, current, [buyer.claim, seller.claim], JOB);
  // The control: the same world with a signed empty enrollment admits nobody.
  node.reply = data => jsonResponse(JSON.stringify(answerFor(data, { entries: [] })));
  assert.deepEqual((await reader({ local: { ...current }, sessionId: JOB, participants: [buyer.claim, seller.claim] })).participants, []);
  await assert.rejects(assertTp1Authority(binding, current, [buyer.claim, seller.claim], JOB), { code: 'tp1_participant_profile_mismatch' });
});
